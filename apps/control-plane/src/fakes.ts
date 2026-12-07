/** MOCK EC2 + MOCK GPU supervisor for unit tests (fake clock) and the local mock mode (LAB_MODE=mock, real clock). */
import type {
  Ec2State,
  GpuDrainRequest,
  GpuInventory,
  GpuJob,
  GpuJobRequest,
  GpuLoadedModel,
  GpuReservation,
  GpuReserveRequest,
  GpuSample,
  GpuStatus,
  LogLine,
  StopReason,
} from "@lab/contracts";
import { type Clock, type Ec2, Ec2Error, GpuApiError, type GpuClient, GpuUnreachable, type InstanceObservation, type Role, iso } from "./types.ts";

export class FakeClock implements Clock {
  private seconds = 1000;
  private wall = Date.parse("2026-12-06T20:00:00Z");
  now = () => new Date(this.wall);
  mono = () => this.seconds;
  advance(seconds: number): void {
    this.seconds += seconds;
    this.wall += seconds * 1000;
  }
  async sleep(seconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    this.advance(seconds);
    await Promise.resolve();
  }
}

interface FakeJob {
  job: GpuJob;
  startedAt: number;
  durationSeconds: number;
  outcome: "succeeded" | "failed";
  failure?: { code: string; message: string };
}

export interface FakeProfile {
  repo_id: string;
  revision: string;
  engine: "vllm" | "sglang" | "llamacpp";
  downloaded: boolean;
  blocked?: string;
  loadFails?: { code: string; message: string };
}

export class FakeLab {
  ec2State: Ec2State = "stopped";
  bootSeconds = 40;
  supervisorSeconds = 20;
  stopSeconds = 15;
  idleSeconds = 900;
  loadSeconds = 30;
  downloadSeconds = 60;
  startError: Ec2Error | null = null;
  supervisorNeverReady = false;
  supervisorDown = false;
  profiles = new Map<string, FakeProfile>();

  startCalls = 0;
  stopCalls = 0;
  describeCalls = 0;
  statusCalls = 0;
  submitted: GpuJobRequest[] = [];

  private transitionAt = 0;
  private bootCount = 0;
  private bootedAt = 0;
  private sequence = 0;
  private idleSince: number | null = null;
  private draining = false;
  private drainReason: StopReason | null = null;
  private previous: GpuStatus["previous_shutdown"] = null;
  private loaded: GpuLoadedModel | null = null;
  private epoch = 0;
  private modelError: GpuStatus["last_model_error"] = null;
  private jobs = new Map<string, FakeJob>();
  private reservations = new Map<string, { kind: "reservation" | "keep_alive"; expiresAt: number; reason: string; requestId: string }>();
  inferenceLeases = 0;

  constructor(
    readonly clock: Clock,
    readonly instanceId = "i-0mockgpu0000000000",
  ) {}

  get bootId(): string {
    return `mock-boot-${this.bootCount}`;
  }

  step(): void {
    const now = this.clock.mono();
    if (this.ec2State === "pending" && now >= this.transitionAt) {
      this.ec2State = "running";
      this.bootCount++;
      this.bootedAt = now;
      this.idleSince = null;
      this.draining = false;
      this.drainReason = null;
      this.loaded = null;
      this.jobs.clear();
      this.reservations.clear();
      this.inferenceLeases = 0;
    }
    if (this.ec2State === "stopping" && now >= this.transitionAt) this.ec2State = "stopped";
    if (this.ec2State !== "running" || !this.supervisorUp()) return;

    for (const [id, reservation] of this.reservations) if (now >= reservation.expiresAt) this.reservations.delete(id);
    for (const entry of this.jobs.values()) this.advanceJob(entry, now);

    const busy = this.activeLeases() > 0;
    if (busy) this.idleSince = null;
    else this.idleSince ??= now;

    if (this.draining ? !busy : this.idleSince !== null && now - this.idleSince >= this.idleSeconds) {
      this.powerOff(this.draining ? (this.drainReason ?? "unknown") : "idle_timeout");
    }
  }

  private supervisorUp(): boolean {
    return !this.supervisorDown && !this.supervisorNeverReady && this.clock.mono() >= this.bootedAt + this.supervisorSeconds;
  }

  private activeLeases(): number {
    const running = [...this.jobs.values()].filter((entry) => entry.job.state === "running").length;
    return running + this.reservations.size + this.inferenceLeases;
  }

  private powerOff(reason: StopReason): void {
    this.previous = { reason, at: iso(this.clock.now()), boot_id: this.bootId };
    this.ec2State = "stopping";
    this.transitionAt = this.clock.mono() + this.stopSeconds;
    this.loaded = null;
  }

  private advanceJob(entry: FakeJob, now: number): void {
    const { job } = entry;
    if (job.state !== "running") return;
    const elapsed = now - entry.startedAt;
    if (job.type === "download") {
      const total = 96 * 2 ** 30;
      const done = Math.min(total, (elapsed / entry.durationSeconds) * total);
      job.progress = { phase: "downloading", bytes_done: done, bytes_total: total, bytes_per_second: total / entry.durationSeconds, eta_seconds: Math.max(0, entry.durationSeconds - elapsed) };
    }
    if (elapsed < entry.durationSeconds) return;
    job.state = entry.outcome;
    job.finished_at = iso(this.clock.now());
    if (entry.outcome === "failed") {
      job.error = entry.failure ?? { code: "failed", message: "mock failure" };
      if (job.type === "load") this.modelError = { ...job.error, at: iso(this.clock.now()) };
      return;
    }
    const profileId = String(job.params.profile_id ?? "");
    const profile = this.profiles.get(profileId);
    if (job.type === "load" && profile) {
      this.epoch++;
      this.modelError = null;
      this.loaded = {
        profile_id: profileId, repo_id: profile.repo_id, revision: profile.revision, engine: profile.engine,
        engine_version: "mock", quantization: null, epoch: this.epoch, loaded_at: iso(this.clock.now()),
        context_limit_tokens: 32768, output_limit_tokens: 8192, capabilities: { tools: true, reasoning: null, images: null },
      };
      job.result = { epoch: this.epoch };
    } else if (job.type === "unload") {
      this.loaded = null;
    } else if (job.type === "download") {
      for (const candidate of this.profiles.values()) if (candidate.repo_id === job.params.repo_id) candidate.downloaded = true;
      job.result = { inventory_id: `mock-${String(job.params.revision).slice(0, 8)}` };
    }
  }

  readonly ec2: Ec2 = {
    describe: async (role: Role): Promise<InstanceObservation> => {
      this.describeCalls++;
      this.step();
      if (role === "worker") {
        return { instanceId: "i-0mockworker00000000", instanceType: "r8i-flex.large", availabilityZone: "us-west-2a", privateIp: "10.42.10.10", state: "running", launchTime: null };
      }
      return { instanceId: this.instanceId, instanceType: "g7e.8xlarge", availabilityZone: "us-west-2a", privateIp: "10.42.10.20", state: this.ec2State, launchTime: this.ec2State === "running" ? iso(new Date(this.clock.now().getTime() - (this.clock.mono() - this.bootedAt) * 1000)) : null };
    },
    startGpu: async () => {
      this.startCalls++;
      this.step();
      if (this.startError) throw this.startError;
      if (this.ec2State !== "stopped") throw new Ec2Error("incorrect_state", `instance is ${this.ec2State}`);
      this.ec2State = "pending";
      this.transitionAt = this.clock.mono() + this.bootSeconds;
    },
    stopGpu: async () => {
      this.stopCalls++;
      this.step();
      if (this.ec2State === "running" || this.ec2State === "pending") this.powerOff("external");
    },
  };

  private reach(): void {
    this.step();
    if (this.ec2State !== "running" || !this.supervisorUp()) throw new GpuUnreachable("mock supervisor is not reachable");
  }

  private admit(): void {
    if (this.draining) throw new GpuApiError(503, "admission_closed", `GPU is not accepting work (${this.drainReason}).`, true, true);
  }

  readonly gpu: GpuClient = {
    status: async (): Promise<GpuStatus> => {
      this.statusCalls++;
      this.reach();
      return this.snapshot();
    },

    metrics: async (): Promise<GpuSample> => {
      this.reach();
      const used = this.loaded ? 78 * 2 ** 30 : 2 ** 30;
      return {
        sampled_at: iso(this.clock.now()), boot_id: this.bootId, sequence: ++this.sequence,
        devices: [{
          index: 0, name: "MOCK GPU (synthetic data)", uuid: "GPU-mock", driver_version: "0.0-mock", cuda_driver_version: null,
          compute_capability: null, memory_total_bytes: 96 * 2 ** 30, memory_used_bytes: used, memory_free_bytes: 96 * 2 ** 30 - used,
          gpu_utilization_percent: this.inferenceLeases ? 90 : 2, memory_utilization_percent: null, temperature_celsius: this.inferenceLeases ? 70 : 40,
          power_watts: this.inferenceLeases ? 420 : 65, power_limit_watts: 600, fan_percent: null, clock_graphics_mhz: null, clock_memory_mhz: null,
          ecc_errors_uncorrected: null, pcie_tx_bytes_per_second: null, pcie_rx_bytes_per_second: null,
        }],
        host: { cpu_percent: 3, memory_total_bytes: 256 * 2 ** 30, memory_used_bytes: this.loaded ? 60 * 2 ** 30 : 4 * 2 ** 30, swap_used_bytes: 0,
          disks: [{ mount: "/srv/models", total_bytes: 1024 * 2 ** 30, used_bytes: this.downloadedBytes() }] },
        engine: { profile_id: this.loaded?.profile_id ?? null, decode_tokens_per_second: null, ttft_seconds: null,
          running_requests: this.inferenceLeases, queued_requests: 0, cache_reuse_ratio: null, speculative_acceptance_ratio: null, host_ram_used_bytes: null },
        idle: { remaining_seconds: this.idleSince === null ? null : Math.max(0, this.idleSeconds - (this.clock.mono() - this.idleSince)) },
        errors: [],
      };
    },

    inventory: async (): Promise<GpuInventory> => {
      this.reach();
      const total = 1024 * 2 ** 30;
      return {
        observed_at: iso(this.clock.now()), boot_id: this.bootId,
        volume: { total_bytes: total, free_bytes: total - this.downloadedBytes(), reserve_bytes: Math.round(total * 0.1) },
        items: [...this.profiles.values()].filter((profile) => profile.downloaded).map((profile) => ({
          inventory_id: `mock-${profile.revision.slice(0, 8)}`, repo_id: profile.repo_id, revision: profile.revision, state: "verified" as const,
          artifact_format: "safetensors", quantization: null, logical_bytes: 96 * 2 ** 30, reclaimable_bytes: 96 * 2 ** 30,
          verified_at: iso(this.clock.now()), verification: { files_total: 24, files_sha256: 21, files_git_sha1: 3, files_size_only: 0 },
          loaded: this.loaded?.repo_id === profile.repo_id,
        })),
      };
    },

    reserve: async (request: GpuReserveRequest): Promise<GpuReservation> => {
      this.reach();
      this.admit();
      const existing = [...this.reservations].find(([, value]) => value.requestId === request.request_id);
      const id = existing?.[0] ?? `mock-res-${this.reservations.size + 1}-${request.request_id}`;
      if (!existing) this.reservations.set(id, { kind: request.kind, expiresAt: this.clock.mono() + request.ttl_seconds, reason: request.reason, requestId: request.request_id });
      this.idleSince = null;
      return { reservation_id: id, kind: request.kind, remaining_seconds: request.ttl_seconds, boot_id: this.bootId };
    },

    releaseReservation: async (id: string) => {
      this.reach();
      this.reservations.delete(id);
    },

    submitJob: async (request: GpuJobRequest): Promise<GpuJob> => {
      this.reach();
      const existing = this.jobs.get(request.job_id);
      if (existing) return existing.job;
      const profile = this.profiles.get(String(request.params.profile_id ?? ""));
      if (request.type === "load" || request.type === "benchmark") {
        if (!profile) throw new GpuApiError(422, "invalid_request", "Unknown profile.", false, true);
        if (profile.blocked) throw new GpuApiError(422, "profile_blocked", profile.blocked, false, true);
        if (!profile.downloaded) throw new GpuApiError(422, "profile_blocked", "Model snapshot is not downloaded and verified.", false, true);
      }
      if ([...this.jobs.values()].some((entry) => entry.job.state === "running")) {
        throw new GpuApiError(409, "conflict", "Another job is still running on the GPU.", false, true);
      }
      this.admit();
      this.submitted.push(request);
      const fails = request.type === "load" ? profile?.loadFails : undefined;
      const job: GpuJob = { job_id: request.job_id, type: request.type, state: "running", created_at: iso(this.clock.now()), finished_at: null, params: request.params, progress: null, error: null, result: null };
      this.jobs.set(request.job_id, {
        job, startedAt: this.clock.mono(), outcome: fails ? "failed" : "succeeded", failure: fails,
        durationSeconds: request.type === "download" ? this.downloadSeconds : request.type === "load" ? this.loadSeconds : 5,
      });
      this.idleSince = null;
      return job;
    },

    job: async (id: string): Promise<GpuJob> => {
      this.reach();
      const entry = this.jobs.get(id);
      if (!entry) throw new GpuApiError(404, "not_found", "No such job.", false, true);
      return entry.job;
    },

    cancelJob: async (id: string): Promise<GpuJob> => {
      this.reach();
      const entry = this.jobs.get(id);
      if (!entry) throw new GpuApiError(404, "not_found", "No such job.", false, true);
      if (entry.job.state === "running") {
        entry.job.state = "canceled";
        entry.job.finished_at = iso(this.clock.now());
      }
      return entry.job;
    },

    drain: async (request: GpuDrainRequest): Promise<GpuStatus> => {
      this.reach();
      if (!this.draining) {
        this.draining = true;
        this.drainReason = request.reason;
      }
      if (request.reason === "force_stop") {
        this.drainReason = "force_stop";
        for (const entry of this.jobs.values()) if (entry.job.state === "running") entry.job.state = "canceled";
        this.reservations.clear();
        this.inferenceLeases = 0;
      }
      return this.snapshot();
    },

    logs: async (service: string, limit: number): Promise<LogLine[]> => {
      this.reach();
      return [{ at: iso(this.clock.now()), level: "info" as const, message: `MOCK ${service} log line (synthetic)` }].slice(0, limit);
    },
  };

  private snapshot(): GpuStatus {
    const now = this.clock.mono();

    const keep = [...this.reservations.values()].find((reservation) => reservation.kind === "keep_alive");
    const running = [...this.jobs.values()].filter((entry) => entry.job.state === "running");
    const byKind: Record<string, number> = {};
    for (const entry of running) byKind[entry.job.type] = (byKind[entry.job.type] ?? 0) + 1;
    for (const reservation of this.reservations.values()) byKind[reservation.kind] = (byKind[reservation.kind] ?? 0) + 1;
    if (this.inferenceLeases) byKind.inference = this.inferenceLeases;
    const reason = this.draining ? "draining" : byKind.inference ? "active_inference" : byKind.download ? "download"
      : byKind.load ? "load" : byKind.benchmark ? "benchmark" : byKind.keep_alive ? "keep_alive" : this.activeLeases() ? "other_work" : "idle";
    return {
      boot_id: this.bootId, sequence: ++this.sequence, service_state: this.draining ? "draining" : "ready",
      model_state: running.some((entry) => entry.job.type === "load") ? "loading" : this.loaded ? "ready"
        : byKind.download ? "downloading" : this.modelError ? "failed" : [...this.profiles.values()].some((p) => p.downloaded) ? "verified" : "none",
      admission_closed: this.draining, draining: this.draining, drain_reason: this.drainReason,
      loaded_model: this.loaded, last_model_error: this.modelError,
      leases: { active: this.activeLeases(), by_kind: byKind },
      idle: {
        timeout_seconds: this.idleSeconds,
        remaining_seconds: this.idleSince === null || this.draining ? null : Math.max(0, this.idleSeconds - (now - this.idleSince)),
        idle_for_seconds: this.idleSince === null ? null : now - this.idleSince,
        reason, last_work_ended_at: null,
      },
      keep_alive: keep ? { remaining_seconds: keep.expiresAt - now, reason: keep.reason } : null,
      jobs: running.map((entry) => entry.job), uptime_seconds: now - this.bootedAt, guard_healthy: true,
      previous_shutdown: this.previous,
    };
  }

  private downloadedBytes(): number {
    return [...this.profiles.values()].filter((profile) => profile.downloaded).length * 96 * 2 ** 30;
  }

  bootIn(seconds: number): void {
    this.ec2State = "pending";
    this.transitionAt = this.clock.mono() + seconds;
  }

  bootNow(): void {
    this.ec2State = "pending";
    this.transitionAt = this.clock.mono();
    this.step();
    this.bootedAt = this.clock.mono() - this.supervisorSeconds;
  }

  loadNow(profileId: string): void {
    const profile = this.profiles.get(profileId);
    if (!profile) throw new Error(`unknown mock profile ${profileId}`);
    this.epoch++;
    this.loaded = {
      profile_id: profileId, repo_id: profile.repo_id, revision: profile.revision, engine: profile.engine, engine_version: "mock",
      quantization: null, epoch: this.epoch, loaded_at: iso(this.clock.now()), context_limit_tokens: 32768, output_limit_tokens: 8192,
      capabilities: { tools: true, reasoning: null, images: null },
    };
  }
}
