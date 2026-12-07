/**
 * The reconciler observes. It never calls StartInstances (only the wake coordinator does) and never calls
 * StopInstances. Missing or stale GPU data is recorded as stale — it is never read as "idle" (L25).
 */
import type { Alert, GpuInventory, GpuSample, GpuStatus, HostSample } from "@lab/contracts";
import type { Store } from "@lab/db";
import type { Logger } from "@lab/observability";
import type { Config } from "./config.ts";
import type { Costs } from "./costs.ts";
import { type Clock, type Ec2, type GpuClient, GpuUnreachable, iso } from "./types.ts";

type AlertInput = Omit<Alert, "id" | "raised_at">;
export type WorkerSampler = () => HostSample;

const RAW_RETENTION_SECONDS = 7 * 86400;
const ROLLUP_RETENTION_SECONDS = 30 * 86400;
const AUDIT_RETENTION_SECONDS = 90 * 86400;
const INVENTORY_REFRESH_SECONDS = 300;
const GPU_LOG_SERVICES = ["supervisor", "idle-guard", "engine", "firstboot"];

interface Deps {
  store: Store;
  ec2: Ec2;
  gpu: GpuClient;
  clock: Clock;
  log: Logger;
  costs: Costs;
  config: Pick<Config, "staleAfterSeconds" | "gpuSessionAlertHours" | "sampleSeconds" | "dataDir">;
  workerSampler: WorkerSampler;
}

export class Reconciler {
  private lastInventoryAt = -Infinity;
  private lastLogsAt = -Infinity;
  private lastRollupMinute = 0;

  constructor(private readonly deps: Deps) {}

  async tick(): Promise<void> {
    const { store, ec2, gpu, clock, costs, log } = this.deps;
    const now = iso(clock.now());

    let gpuRunning = false;
    try {
      const observed = await ec2.describe("gpu");
      const previous = store.get<{ ec2_state: string }>("SELECT ec2_state FROM instances WHERE role = 'gpu'")?.ec2_state;
      this.saveInstance("gpu", observed, now);
      costs.recordGpuState(observed.state, observed.launchTime);
      gpuRunning = observed.state === "running";
      if (previous === "running" && !gpuRunning) this.recordStop(now);
    } catch (error) {
      log.warn("ec2_describe_failed", { detail: String(error) });
    }
    try {
      this.saveInstance("worker", await ec2.describe("worker"), now);
    } catch {
      // The worker's own row is informational.
    }

    let status: GpuStatus | null = null;
    if (gpuRunning) {
      try {
        status = await gpu.status();
        store.observe("gpu_status", now, status, status.boot_id, status.sequence);
        if (status.previous_shutdown?.at) {
          // The GPU's own record of why its previous boot ended is authoritative.
          store.run("UPDATE desired_state SET last_stop_reason = ?, last_stop_at = ? WHERE id = 1 AND (last_stop_at IS NULL OR last_stop_at <= ?)",
            status.previous_shutdown.reason, status.previous_shutdown.at, status.previous_shutdown.at);
        }
        if (clock.mono() - this.lastInventoryAt >= INVENTORY_REFRESH_SECONDS) await this.refreshInventory();
        if (clock.mono() - this.lastLogsAt >= 60) await this.cacheGpuLogs(now);
        if (costs.budget().state === "hard_limit" && !status.draining) {
          await gpu.drain({ request_id: `budget-${crypto.randomUUID()}`, reason: "budget_stop" });
          store.setSetting("pending_stop_reason", "budget_stop");
          store.audit(now, "system", "gpu.budget_stop", "requested", null, { boot_id: status.boot_id });
          log.warn("budget_hard_limit_drain", { boot_id: status.boot_id });
        }
      } catch (error) {
        if (!(error instanceof GpuUnreachable)) log.warn("gpu_status_failed", { detail: String(error) });
      }
    }

    this.evaluateAlerts(gpuRunning, status);
    this.rollUpAndPrune();
  }

  async refreshInventory(): Promise<void> {
    const inventory: GpuInventory = await this.deps.gpu.inventory();
    this.deps.store.observe("gpu_inventory", iso(this.deps.clock.now()), inventory, inventory.boot_id);
    this.lastInventoryAt = this.deps.clock.mono();
  }

  async sample(): Promise<void> {
    const { store, gpu, clock, workerSampler } = this.deps;
    const t = Math.floor(clock.now().getTime() / 1000);
    const worker = workerSampler();
    store.observe("worker_sample", iso(clock.now()), worker);
    this.saveSample("worker", t, {
      cpu_percent: worker.cpu_percent, memory_used_bytes: worker.memory_used_bytes, swap_used_bytes: worker.swap_used_bytes,
      data_disk_used_bytes: worker.disks.find((disk) => disk.mount === this.deps.config.dataDir)?.used_bytes ?? null,
    });

    if (store.get<{ ec2_state: string }>("SELECT ec2_state FROM instances WHERE role = 'gpu'")?.ec2_state !== "running") return;
    let sample: GpuSample;
    try {
      sample = await gpu.metrics();
    } catch {
      return; // a gap in the series, not a zero
    }
    store.observe("gpu_sample", iso(clock.now()), sample, sample.boot_id, sample.sequence);
    const device = sample.devices[0];
    this.saveSample("gpu", t, {
      gpu_utilization_percent: device?.gpu_utilization_percent ?? null, memory_used_bytes: device?.memory_used_bytes ?? null,
      power_watts: device?.power_watts ?? null, temperature_celsius: device?.temperature_celsius ?? null,
      decode_tokens_per_second: sample.engine.decode_tokens_per_second, ttft_seconds: sample.engine.ttft_seconds,
      active_requests: sample.engine.running_requests, queued_requests: sample.engine.queued_requests,
    });
  }

  private saveInstance(role: "worker" | "gpu", observed: Awaited<ReturnType<Ec2["describe"]>>, now: string): void {
    this.deps.store.run(
      `INSERT INTO instances (role, instance_id, instance_type, availability_zone, private_ip, ec2_state, launch_time, observed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (role) DO UPDATE SET instance_id = excluded.instance_id, instance_type = excluded.instance_type,
         availability_zone = excluded.availability_zone, private_ip = excluded.private_ip, ec2_state = excluded.ec2_state,
         launch_time = excluded.launch_time, observed_at = excluded.observed_at`,
      role, observed.instanceId, observed.instanceType, observed.availabilityZone, observed.privateIp, observed.state, observed.launchTime, now,
    );
  }

  private recordStop(now: string): void {
    const { store, config } = this.deps;
    const requested = store.setting<string | null>("pending_stop_reason", null);
    store.setSetting("pending_stop_reason", null);
    const last = store.observation<GpuStatus>("gpu_status");
    const body = last?.body;
    const age = last ? (Date.parse(now) - Date.parse(last.observedAt)) / 1000 : Infinity;
    const nearlyIdleOut = body && age <= config.staleAfterSeconds && body.leases.active === 0
      && body.idle.remaining_seconds !== null && body.idle.remaining_seconds <= age + 10;
    const reason = requested ?? (body?.draining && body.drain_reason ? body.drain_reason : nearlyIdleOut ? "idle_timeout" : "unknown");
    store.run("UPDATE desired_state SET last_stop_reason = ?, last_stop_at = ? WHERE id = 1", reason, now);
  }

  private async cacheGpuLogs(now: string): Promise<void> {
    const { store, gpu, clock } = this.deps;
    this.lastLogsAt = clock.mono();
    for (const service of GPU_LOG_SERVICES) {
      try {
        const lines = await gpu.logs(service, 200);
        store.tx(() => {
          store.run("DELETE FROM log_cache WHERE service = ?", service);
          lines.forEach((line, index) =>
            store.run("INSERT INTO log_cache (service, seq, at, level, message, cached_at) VALUES (?, ?, ?, ?, ?, ?)", service, index, line.at, line.level, line.message, now));
        });
      } catch {
        // keep the previous cache
      }
    }
  }

  private saveSample(source: "gpu" | "worker", t: number, body: Record<string, number | null>): void {
    this.deps.store.run("INSERT OR REPLACE INTO metrics_samples (source, resolution, t, body) VALUES (?, ?, ?, ?)", source, this.deps.config.sampleSeconds, t, JSON.stringify(body));
  }

  private evaluateAlerts(gpuRunning: boolean, status: GpuStatus | null): void {
    const { store, clock, costs, config } = this.deps;
    const alerts: AlertInput[] = [];
    const lastStatus = store.observation<GpuStatus>("gpu_status");
    const statusAge = lastStatus ? (clock.now().getTime() - Date.parse(lastStatus.observedAt)) / 1000 : Infinity;

    if (gpuRunning && statusAge > config.staleAfterSeconds) {
      alerts.push({ code: "stale_observations", severity: "warning", message: "The GPU is running but its supervisor has not answered recently. State shown is stale; the GPU's own idle guard still applies." });
    }
    if (status && !status.guard_healthy) {
      alerts.push({ code: "idle_guard_unhealthy", severity: "critical", message: "The GPU idle guard has not ticked recently. Check lab-idle-guard.service over SSM; stop the GPU manually if it cannot be fixed." });
    }
    if (status?.last_model_error) {
      alerts.push({ code: "model_load_failed", severity: "warning", message: `Last model load failed: ${status.last_model_error.message}` });
    }
    if (status?.service_state === "bootstrapping" && status.uptime_seconds > 45 * 60) {
      alerts.push({ code: "bootstrap_failed", severity: "critical", message: "GPU provisioning has not completed after 45 minutes." });
    }
    const session = costs.gpuSeconds(new Date(0)).openSince;
    if (gpuRunning && session && clock.now().getTime() - Date.parse(session) > config.gpuSessionAlertHours * 3_600_000) {
      alerts.push({ code: "gpu_session_long", severity: "warning", message: `The GPU has been running for more than ${config.gpuSessionAlertHours} hours.` });
    }
    const budget = costs.budget();
    if (budget.state === "hard_limit") alerts.push({ code: "budget_hard_limit", severity: "critical", message: "The monthly GPU budget is reached; new GPU work is denied." });
    else if (budget.state === "soft_alert") alerts.push({ code: "budget_threshold", severity: "warning", message: `Estimated GPU spend is at ${budget.percentUsed!.toFixed(0)}% of the monthly budget.` });

    const worker = store.observation<HostSample>("worker_sample")?.body;
    if (worker?.swap_used_bytes) alerts.push({ code: "swap_in_use", severity: "warning", message: "The worker is using swap; it is under memory pressure." });
    const disks = [...(worker?.disks ?? []), ...(store.observation<GpuSample>("gpu_sample")?.body.host.disks ?? [])];
    const full = disks.find((disk) => disk.total_bytes > 0 && disk.used_bytes / disk.total_bytes > 0.9);
    if (full) alerts.push({ code: "disk_high", severity: "warning", message: `Disk ${full.mount} is more than 90% full.` });
    const wake = store.get<{ phase: string; error_message: string | null }>("SELECT phase, error_message FROM wake_state WHERE id = 1");
    if (wake?.phase === "failed") alerts.push({ code: "gpu_start_failed", severity: "critical", message: wake.error_message ?? "The last GPU wake failed." });

    const now = iso(clock.now());
    store.tx(() => {
      const codes = alerts.map((alert) => alert.code);
      store.run(`DELETE FROM alerts WHERE code NOT IN (${codes.map(() => "?").join(",") || "''"})`, ...codes);
      for (const alert of alerts) {
        store.run("INSERT INTO alerts (code, severity, message, raised_at) VALUES (?, ?, ?, ?) ON CONFLICT (code) DO UPDATE SET severity = excluded.severity, message = excluded.message",
          alert.code, alert.severity, alert.message, now);
      }
    });
  }

  private rollUpAndPrune(): void {
    const { store, clock, config } = this.deps;
    const nowSeconds = Math.floor(clock.now().getTime() / 1000);
    const minute = Math.floor(nowSeconds / 60) * 60;
    if (minute === this.lastRollupMinute) return;
    const from = this.lastRollupMinute || minute - 3600;
    this.lastRollupMinute = minute;
    for (const source of ["gpu", "worker"] as const) {
      const rows = store.all<{ t: number; body: string }>(
        "SELECT t, body FROM metrics_samples WHERE source = ? AND resolution = ? AND t >= ? AND t < ?", source, config.sampleSeconds, from, minute);
      const buckets = new Map<number, Array<Record<string, number | null>>>();
      for (const row of rows) {
        const bucket = Math.floor(row.t / 60) * 60;
        buckets.set(bucket, [...(buckets.get(bucket) ?? []), JSON.parse(row.body)]);
      }
      for (const [bucket, samples] of buckets) {
        store.run("INSERT OR REPLACE INTO metrics_samples (source, resolution, t, body) VALUES (?, 60, ?, ?)", source, bucket, JSON.stringify(averageFields(samples)));
      }
    }
    store.run("DELETE FROM metrics_samples WHERE resolution < 60 AND t < ?", nowSeconds - RAW_RETENTION_SECONDS);
    store.run("DELETE FROM metrics_samples WHERE resolution = 60 AND t < ?", nowSeconds - ROLLUP_RETENTION_SECONDS);
    const auditCutoff = iso(new Date((nowSeconds - AUDIT_RETENTION_SECONDS) * 1000));
    store.run("DELETE FROM audit_events WHERE at < ?", auditCutoff);
    store.run("DELETE FROM inference_requests WHERE ingress_at < ?", auditCutoff);
    store.run("DELETE FROM model_plans WHERE expires_at < ?", iso(clock.now()));
    store.run("DELETE FROM sessions WHERE expires_at < ?", iso(clock.now()));
    store.run("DELETE FROM demands WHERE state NOT IN ('pending', 'ready') AND created_at < ?", auditCutoff);
  }
}

export function averageFields(samples: Array<Record<string, number | null>>): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const key of new Set(samples.flatMap((sample) => Object.keys(sample)))) {
    const values = samples.map((sample) => sample[key]).filter((value): value is number => typeof value === "number");
    out[key] = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  }
  return out;
}
