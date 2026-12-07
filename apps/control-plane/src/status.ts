/**
 * Everything here is assembled from SQLite: no AWS call, no GPU call, so polling these at any rate cannot wake
 * the GPU or move its idle timer (L03, L14).
 */
import type {
  Alert,
  Ec2State,
  GpuInventory,
  GpuMetricsResponse,
  GpuSample,
  GpuStatus,
  HostSample,
  InstancesResponse,
  InventoryResponse,
  JobSummary,
  ModelRef,
  StatusResponse,
  StopReason,
} from "@lab/contracts";
import type { Store } from "@lab/db";
import type { Catalog } from "./catalog.ts";
import type { Config } from "./config.ts";
import type { Costs } from "./costs.ts";
import { averageFields } from "./reconcile.ts";
import { type Clock, iso } from "./types.ts";
import type { WakeCoordinator } from "./wake.ts";

const GPU_FIELDS = ["gpu_utilization_percent", "memory_used_bytes", "power_watts", "temperature_celsius",
  "decode_tokens_per_second", "ttft_seconds", "active_requests", "queued_requests"] as const;
const WORKER_FIELDS = ["cpu_percent", "memory_used_bytes", "swap_used_bytes", "data_disk_used_bytes"] as const;
const MAX_POINTS = 2000;

interface InstanceRow {
  role: "worker" | "gpu";
  instance_id: string | null;
  instance_type: string | null;
  availability_zone: string | null;
  private_ip: string | null;
  ec2_state: Ec2State;
  launch_time: string | null;
  observed_at: string;
}

interface Deps {
  store: Store;
  clock: Clock;
  config: Config;
  wake: WakeCoordinator;
  costs: Costs;
  catalog: Catalog;
  startedAt: Date;
}

export class StatusService {
  constructor(private readonly deps: Deps) {}

  private ageSeconds(observedAt: string | undefined): number {
    return observedAt ? (this.deps.clock.now().getTime() - Date.parse(observedAt)) / 1000 : Number.POSITIVE_INFINITY;
  }

  desired(): { desired: ModelRef | null; lastLoaded: ModelRef | null; lastStop: { reason: StopReason; at: string } | null } {
    const row = this.deps.store.get<Record<string, string | null>>("SELECT * FROM desired_state WHERE id = 1")!;
    const ref = (prefix: string): ModelRef | null =>
      row[`${prefix}profile_id`] ? { profile_id: row[`${prefix}profile_id`]!, repo_id: row[`${prefix}repo_id`]!, revision: row[`${prefix}revision`]! } : null;
    return {
      desired: ref(""),
      lastLoaded: ref("last_loaded_"),
      lastStop: row.last_stop_reason && row.last_stop_at ? { reason: row.last_stop_reason as StopReason, at: row.last_stop_at } : null,
    };
  }

  private freshGpuStatus(): { status: GpuStatus; age: number } | null {
    const { store, config } = this.deps;
    if (store.get<{ ec2_state: string }>("SELECT ec2_state FROM instances WHERE role = 'gpu'")?.ec2_state !== "running") return null;
    const observation = store.observation<GpuStatus>("gpu_status");
    const age = this.ageSeconds(observation?.observedAt);
    return observation && age <= config.staleAfterSeconds ? { status: observation.body, age } : null;
  }

  status(): StatusResponse {
    const { store, clock, config, wake, costs } = this.deps;
    const now = clock.now();
    const gpuRow = store.get<InstanceRow>("SELECT * FROM instances WHERE role = 'gpu'");
    const ec2State: Ec2State = gpuRow?.ec2_state ?? "unknown";
    const running = ec2State === "running";
    const fresh = this.freshGpuStatus();
    const s = fresh?.status ?? null;
    const sample = store.observation<GpuSample>("gpu_sample");
    const sampleFresh = running && this.ageSeconds(sample?.observedAt) <= config.staleAfterSeconds;
    const { desired, lastLoaded, lastStop } = this.desired();
    const wakeStatus = wake.status();
    const remaining = s?.idle.remaining_seconds == null ? null : Math.max(0, s.idle.remaining_seconds - fresh!.age);
    const budget = costs.canStart();

    return {
      observed_at: iso(now),
      mock: config.mode === "mock",
      ec2_state: ec2State,
      ec2_observed_at: gpuRow?.observed_at ?? null,
      // A running instance with no recent supervisor answer is never reported as ready.
      service_state: !running ? "offline" : s ? s.service_state : wakeStatus && wakeStatus.phase !== "failed" ? "starting" : "offline",
      model_state: s?.model_state ?? "none",
      boot_id: s?.boot_id ?? null,
      desired_model: desired,
      loaded_model: s?.loaded_model
        ? { ...s.loaded_model, vram_used_bytes: sampleFresh ? (sample!.body.devices[0]?.memory_used_bytes ?? null) : null,
            host_ram_used_bytes: sampleFresh ? sample!.body.host.memory_used_bytes : null }
        : null,
      last_loaded_model: lastLoaded,
      last_model_error: s?.last_model_error ?? null,
      active_requests: s?.leases.by_kind.inference ?? 0,
      queued_requests: wake.pendingCount(),
      active_jobs: store.all<JobSummary>(
        "SELECT job_id, type, state, created_at, profile_id FROM jobs WHERE state IN ('queued', 'running', 'cancel_requested') ORDER BY created_at"),
      idle: {
        timeout_seconds: config.idleSeconds,
        remaining_seconds: remaining,
        reason: !running ? "instance_stopped" : s ? s.idle.reason : "offline",
        last_work_ended_at: s?.idle.last_work_ended_at ?? null,
        next_eligible_stop_at: remaining === null ? null : iso(new Date(now.getTime() + remaining * 1000)),
      },
      keep_alive: s?.keep_alive ? { remaining_seconds: Math.max(0, s.keep_alive.remaining_seconds - fresh!.age), reason: s.keep_alive.reason } : null,
      last_stop: lastStop,
      wake: wakeStatus,
      metrics: { available: sampleFresh, stale: !sampleFresh, last_sample_at: sample?.observedAt ?? null },
      budget: { can_start: budget.ok, reason: budget.reason, hard_limit_usd: costs.hardLimit(), month_to_date_usd: costs.monthToDateGpuUsd() },
      worker: {
        state: store.get("SELECT 1 FROM worker_shutdown WHERE id = 1") ? "shutting_down" : "running",
        version: config.version,
        started_at: iso(this.deps.startedAt),
      },
      alerts: store.all<Omit<Alert, "id">>("SELECT code, severity, message, raised_at FROM alerts ORDER BY raised_at").map((alert) => ({ id: alert.code, ...alert })),
    };
  }

  metrics(windowSeconds: number, stepSeconds: number): GpuMetricsResponse {
    const { store, clock, config } = this.deps;
    const step = Math.max(stepSeconds, Math.ceil(windowSeconds / MAX_POINTS), config.sampleSeconds);
    const end = Math.floor(clock.now().getTime() / 1000 / step) * step + step;
    const start = end - Math.ceil(windowSeconds / step) * step;
    const resolution = step >= 60 && windowSeconds > 6 * 3600 ? 60 : config.sampleSeconds;
    const sample = store.observation<GpuSample>("gpu_sample");
    const running = store.get<{ ec2_state: string }>("SELECT ec2_state FROM instances WHERE role = 'gpu'")?.ec2_state === "running";
    const sampleFresh = running && this.ageSeconds(sample?.observedAt) <= config.staleAfterSeconds;

    const series = <F extends readonly string[]>(source: string, fields: F) => {
      const buckets = new Map<number, Array<Record<string, number | null>>>();
      for (const row of store.all<{ t: number; body: string }>(
        "SELECT t, body FROM metrics_samples WHERE source = ? AND resolution = ? AND t >= ? AND t < ? ORDER BY t", source, resolution, start, end)) {
        const bucket = Math.floor(row.t / step) * step;
        buckets.set(bucket, [...(buckets.get(bucket) ?? []), JSON.parse(row.body)]);
      }
      const t: number[] = [];
      const columns = Object.fromEntries(fields.map((field) => [field, [] as Array<number | null>])) as Record<F[number], Array<number | null>>;
      for (let bucket = start; bucket < end; bucket += step) {
        t.push(bucket);
        const averaged = buckets.has(bucket) ? averageFields(buckets.get(bucket)!) : {};
        for (const field of fields) columns[field as F[number]].push(averaged[field] ?? null); // no data => gap
      }
      return { t, ...columns };
    };

    return {
      window_seconds: windowSeconds,
      step_seconds: step,
      live: running,
      stale: !sampleFresh,
      last_sample_at: sample?.observedAt ?? null,
      current: sampleFresh ? sample!.body : null,
      gpu: series("gpu", GPU_FIELDS),
      worker: series("worker", WORKER_FIELDS),
    };
  }

  instances(): InstancesResponse {
    const { store, config } = this.deps;
    const rows = new Map(store.all<InstanceRow>("SELECT * FROM instances").map((row) => [row.role, row]));
    const worker = store.observation<HostSample>("worker_sample");
    const gpu = store.observation<GpuSample>("gpu_sample");
    const build = (role: "worker" | "gpu", system: HostSample | null, systemAt: string | null) => {
      const row = rows.get(role);
      const stale = !row || this.ageSeconds(systemAt ?? undefined) > config.staleAfterSeconds || (role === "gpu" && row.ec2_state !== "running");
      return {
        role, instance_id: row?.instance_id ?? null, instance_type: row?.instance_type ?? null, region: config.region,
        availability_zone: row?.availability_zone ?? null, ec2_state: row?.ec2_state ?? ("unknown" as const),
        private_ip: row?.private_ip ?? null, launch_time: row?.launch_time ?? null, system, system_observed_at: systemAt, stale,
      };
    };
    return { instances: [build("worker", worker?.body ?? null, worker?.observedAt ?? null), build("gpu", gpu?.body.host ?? null, gpu?.observedAt ?? null)] };
  }

  inventory(): InventoryResponse {
    const { store, catalog } = this.deps;
    const observation = store.observation<GpuInventory>("gpu_inventory");
    const { desired } = this.desired();
    const loaded = this.freshGpuStatus()?.status.loaded_model ?? null;
    return {
      observed_at: observation?.observedAt ?? null,
      stale: this.freshGpuStatus() === null,
      volume: observation?.body.volume ?? null,
      desired_model: desired,
      items: (observation?.body.items ?? []).map((item) => ({
        ...item,
        compatible_profiles: catalog.profiles.filter((profile) => profile.repo_id === item.repo_id && profile.revision === item.revision).map((profile) => profile.id),
        loaded: loaded?.repo_id === item.repo_id && loaded.revision === item.revision,
        desired: desired?.repo_id === item.repo_id && desired.revision === item.revision,
      })),
    };
  }
}
