/** The GPU-side job uses the same job ID, so resubmitting after a hiccup cannot run the work twice. */
import type { GpuJob, Job, JobDetail, JobState, JobType } from "@lab/contracts";
import type { Store } from "@lab/db";
import type { Logger } from "@lab/observability";
import type { Reconciler } from "./reconcile.ts";
import { type Clock, type Ec2, GpuApiError, type GpuClient, GpuUnreachable, iso } from "./types.ts";
import { type WakeCoordinator, WakeError } from "./wake.ts";

export class JobError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

interface JobRow {
  job_id: string;
  type: JobType;
  state: JobState;
  owner: string;
  params: string;
  profile_id: string | null;
  repo_id: string | null;
  revision: string | null;
  progress: string | null;
  error: string | null;
  result: string | null;
  gpu_submitted: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface NewJob {
  type: JobType;
  params: Record<string, unknown>;
  idempotencyKey: string;
  actor: string;
  profileId?: string | null;
  repoId?: string | null;
  revision?: string | null;
}

interface Deps {
  store: Store;
  wake: WakeCoordinator;
  ec2: Ec2;
  gpu: GpuClient;
  clock: Clock;
  log: Logger;
  reconciler: Pick<Reconciler, "refreshInventory" | "tick">;
  stopWaitSeconds: number;
}

const ACTIVE = "('queued', 'running', 'cancel_requested')";
const GPU_JOB_TYPE: Partial<Record<JobType, GpuJob["type"]>> = {
  model_download: "download", model_load: "load", model_unload: "unload", model_delete: "delete", benchmark: "benchmark",
};

export class JobService {
  private readonly aborts = new Map<string, AbortController>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: Deps) {}

  submit(input: NewJob): { job: Job; created: boolean } {
    const { store, clock } = this.deps;
    const result = store.tx(() => {
      const existing = store.get<JobRow>("SELECT * FROM jobs WHERE idempotency_key = ?", input.idempotencyKey);
      if (existing) return { row: existing, created: false };
      if (store.get("SELECT 1 FROM worker_shutdown WHERE id = 1")) {
        throw new JobError(503, "worker_shutting_down", "The worker is shutting down and is not accepting new jobs.");
      }
      // gpu_stop may always be requested; everything else is one-at-a-time so switches and downloads never interleave.
      if (input.type !== "gpu_stop") {
        const busy = store.get<{ job_id: string; type: string }>(`SELECT job_id, type FROM jobs WHERE state IN ${ACTIVE} AND type != 'gpu_stop' LIMIT 1`);
        if (busy) throw new JobError(409, "conflict", `Job ${busy.job_id} (${busy.type}) is still in progress. Wait for it or cancel it first.`);
      }
      const jobId = crypto.randomUUID();
      store.run(
        `INSERT INTO jobs (job_id, type, state, owner, idempotency_key, params, profile_id, repo_id, revision, created_at)
         VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
        jobId, input.type, input.actor, input.idempotencyKey, JSON.stringify(input.params), input.profileId ?? null,
        input.repoId ?? null, input.revision ?? null, iso(clock.now()),
      );
      return { row: store.get<JobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId)!, created: true };
    });
    if (result.created) this.launch(result.row);
    return { job: toJob(result.row), created: result.created };
  }

  cancel(jobId: string): Job {
    const { store, gpu } = this.deps;
    const row = store.get<JobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId);
    if (!row) throw new JobError(404, "not_found", "No such job.");
    if (row.state === "queued" || row.state === "running") {
      store.run("UPDATE jobs SET state = 'cancel_requested' WHERE job_id = ?", jobId);
      this.event(jobId, "warning", "Cancellation requested.");
      this.aborts.get(jobId)?.abort(new Error("canceled"));
      if (row.gpu_submitted) void gpu.cancelJob(jobId).catch(() => undefined);
    }
    return toJob(store.get<JobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId)!);
  }

  get(jobId: string): JobDetail | null {
    const row = this.deps.store.get<JobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId);
    if (!row) return null;
    return { ...toJob(row), events: this.deps.store.all("SELECT seq, at, level, message FROM job_events WHERE job_id = ? ORDER BY seq", jobId) };
  }

  events(jobId: string, afterSeq: number) {
    return this.deps.store.all<{ seq: number; at: string; level: "info" | "warning" | "error"; message: string }>(
      "SELECT seq, at, level, message FROM job_events WHERE job_id = ? AND seq > ? ORDER BY seq", jobId, afterSeq);
  }

  list(filter: { state?: string; type?: string; cursor?: string; limit: number }): { items: Job[]; next_cursor: string | null } {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.state) (where.push("state = ?"), params.push(filter.state));
    if (filter.type) (where.push("type = ?"), params.push(filter.type));
    if (filter.cursor) (where.push("created_at || '|' || job_id < ?"), params.push(filter.cursor));
    const rows = this.deps.store.all<JobRow>(
      `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, job_id DESC LIMIT ?`, ...params, filter.limit + 1);
    const page = rows.slice(0, filter.limit);
    const last = page.at(-1);
    return { items: page.map(toJob), next_cursor: rows.length > filter.limit && last ? `${last.created_at}|${last.job_id}` : null };
  }

  activeCount(): number {
    return this.deps.store.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE state IN ${ACTIVE}`)!.n;
  }

  /** Nothing unfinished is re-run or re-queued on its own (§23.2.6). */
  recover(): void {
    const { store } = this.deps;
    for (const row of store.all<JobRow>(`SELECT * FROM jobs WHERE state IN ${ACTIVE}`)) {
      if (row.gpu_submitted && GPU_JOB_TYPE[row.type]) {
        this.event(row.job_id, "warning", "Worker restarted; re-attaching to the GPU job.");
        this.track(this.finish(row, () => this.followGpuJob(row, new AbortController().signal)));
      } else {
        this.finalize(row.job_id, "interrupted", { code: "worker_restarted", message: "The worker restarted before this job reached the GPU. Submit it again if still wanted." });
      }
    }
  }

  async settled(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  private launch(row: JobRow): void {
    const abort = new AbortController();
    this.aborts.set(row.job_id, abort);
    this.track(this.finish(row, () => this.run(row, abort.signal)).finally(() => this.aborts.delete(row.job_id)));
  }

  private track(promise: Promise<void>): void {
    this.running.add(promise);
    void promise.finally(() => this.running.delete(promise));
  }

  private async finish(row: JobRow, work: () => Promise<Record<string, unknown>>): Promise<void> {
    const { store, clock, log } = this.deps;
    store.run("UPDATE jobs SET state = 'running', started_at = COALESCE(started_at, ?) WHERE job_id = ? AND state = 'queued'", iso(clock.now()), row.job_id);
    try {
      const result = await work();
      this.finalize(row.job_id, "succeeded", null, result);
    } catch (error) {
      const canceled = store.get<{ state: string }>("SELECT state FROM jobs WHERE job_id = ?", row.job_id)?.state === "cancel_requested";
      if (canceled || (error instanceof WakeError && error.code === "canceled")) {
        this.finalize(row.job_id, "canceled", null);
      } else if (error instanceof GpuUnreachable) {
        this.finalize(row.job_id, "interrupted", { code: "gpu_unreachable", message: "Lost contact with the GPU; the outcome of this job is unknown. Check the model inventory before retrying." });
      } else {
        const code = error instanceof WakeError || error instanceof JobError || error instanceof GpuApiError ? error.code : "internal_error";
        this.finalize(row.job_id, "failed", { code, message: error instanceof Error ? error.message : String(error) });
        log.error("job_failed", { job_id: row.job_id, type: row.type, code });
      }
    }
  }

  private async run(row: JobRow, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { wake, gpu, store, clock } = this.deps;
    const params = JSON.parse(row.params) as Record<string, unknown>;

    if (row.type === "gpu_stop") return this.stopGpu(row, params);

    if (row.type === "model_unload" && !(await this.gpuReachable())) {
      this.event(row.job_id, "info", "The GPU is not running, so nothing is loaded. It was not started.");
      return { already_unloaded: true };
    }

    this.event(row.job_id, "info", "Waiting for the GPU.");
    const ready = await wake.ensureReady({ kind: row.type === "gpu_start" ? "manual" : "job", requestId: row.job_id, needModel: false, signal });
    await this.deps.reconciler.tick().catch(() => undefined); // the worker's view of EC2/GPU is current before the job proceeds
    try {
      if (row.type === "gpu_start") {
        const preload = params.preload_profile_id;
        if (typeof preload !== "string") return { boot_id: ready.bootId };
        await this.submitGpuJob(row, "load", { profile_id: preload });
        const outcome = await this.followGpuJob(row, signal);
        this.commitDesired(row);
        return { boot_id: ready.bootId, ...outcome };
      }

      await this.submitGpuJob(row, GPU_JOB_TYPE[row.type]!, params);
      const outcome = await this.followGpuJob(row, signal);
      if (row.type === "model_load") this.commitDesired(row);
      if (row.type === "benchmark") {
        store.run("INSERT INTO benchmarks (benchmark_id, job_id, completed_at, body) VALUES (?, ?, ?, ?)", crypto.randomUUID(), row.job_id, iso(clock.now()), JSON.stringify(outcome));
      }
      if (row.type === "model_download" || row.type === "model_delete") await this.deps.reconciler.refreshInventory().catch(() => undefined);
      return outcome;
    } finally {
      await wake.release(ready.demandId);
    }
  }

  private async gpuReachable(): Promise<boolean> {
    try {
      await this.deps.gpu.status();
      return true;
    } catch (error) {
      if (error instanceof GpuUnreachable) return false;
      throw error;
    }
  }

  private async submitGpuJob(row: JobRow, type: GpuJob["type"], params: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.gpu.submitJob({ job_id: row.job_id, type, params });
    } catch (error) {
      if (error instanceof GpuApiError) throw new JobError(error.status, error.code, error.message, error.retryable);
      throw error;
    }
    this.deps.store.run("UPDATE jobs SET gpu_submitted = 1 WHERE job_id = ?", row.job_id);
    this.event(row.job_id, "info", `Submitted to the GPU as ${type}.`);
  }

  private async followGpuJob(row: JobRow, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { gpu, clock, store } = this.deps;
    let misses = 0;
    let lastPhase: string | null = null;
    for (;;) {
      let job: GpuJob;
      try {
        job = await gpu.job(row.job_id);
        misses = 0;
      } catch (error) {
        if (!(error instanceof GpuUnreachable) || ++misses >= 10) throw error;
        await clock.sleep(3);
        continue;
      }
      if (job.progress) {
        store.run("UPDATE jobs SET progress = ? WHERE job_id = ?", JSON.stringify(job.progress), row.job_id);
        if (job.progress.phase && job.progress.phase !== lastPhase) this.event(row.job_id, "info", `Phase: ${(lastPhase = job.progress.phase)}.`);
      }
      if (job.state === "succeeded") return job.result ?? {};
      if (job.state === "failed") throw new JobError(500, job.error?.code ?? "failed", job.error?.message ?? "The GPU job failed.");
      if (job.state === "canceled") throw new WakeError("canceled", "Canceled.");
      if (job.state === "interrupted") throw new JobError(500, "interrupted", "The GPU supervisor restarted during the job.");
      await clock.sleep(2, signal.aborted ? undefined : signal).catch(() => undefined);
    }
  }

  /** Desired model changes only after a successful load, never on request alone. */
  private commitDesired(row: JobRow): void {
    const { store, clock } = this.deps;
    if (!row.profile_id || !row.repo_id || !row.revision) return;
    store.run(
      `UPDATE desired_state SET profile_id = ?, repo_id = ?, revision = ?, last_loaded_profile_id = ?, last_loaded_repo_id = ?,
         last_loaded_revision = ?, updated_at = ? WHERE id = 1`,
      row.profile_id, row.repo_id, row.revision, row.profile_id, row.repo_id, row.revision, iso(clock.now()),
    );
  }

  private async stopGpu(row: JobRow, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { gpu, ec2, clock, stopWaitSeconds } = this.deps;
    const observed = await ec2.describe("gpu");
    if (observed.state === "stopped" || observed.state === "stopping") return { already: observed.state };
    const reason = params.force === true ? "force_stop" : "manual_stop";
    let via = "supervisor_drain";
    this.deps.store.setSetting("pending_stop_reason", reason);
    try {
      await gpu.drain({ request_id: `stop-${row.job_id}`, reason });
      this.event(row.job_id, "info", reason === "force_stop" ? "Force stop requested: in-flight work is being cancelled." : "Drain requested: existing work will finish, new work is refused.");
    } catch (error) {
      if (!(error instanceof GpuUnreachable)) throw error;
      via = "ec2_stop";
      this.event(row.job_id, "warning", "The GPU supervisor is unreachable; using EC2 StopInstances at the operator's request.");
      await ec2.stopGpu();
    }
    const deadline = clock.mono() + stopWaitSeconds;
    for (;;) {
      const state = (await ec2.describe("gpu")).state;
      if (state === "stopped") {
        void this.deps.reconciler.tick().catch(() => undefined);
        return { via };
      }
      if (clock.mono() >= deadline) {
        throw new JobError(504, "stop_timeout", `The GPU is still ${state} after ${stopWaitSeconds}s. Work may still be draining; check Jobs and the GPU status.`);
      }
      await clock.sleep(5);
    }
  }

  private finalize(jobId: string, state: JobState, error: { code: string; message: string } | null, result: Record<string, unknown> | null = null): void {
    const { store, clock } = this.deps;
    store.run("UPDATE jobs SET state = ?, error = ?, result = ?, finished_at = ? WHERE job_id = ?", state, error && JSON.stringify(error), result && JSON.stringify(result), iso(clock.now()), jobId);
    this.event(jobId, error ? "error" : "info", error ? `${state}: ${error.message}` : `${state}.`);
  }

  event(jobId: string, level: "info" | "warning" | "error", message: string): void {
    const { store, clock } = this.deps;
    // No-op if the job row is gone, so a late event can never fail the caller.
    store.run(
      `INSERT INTO job_events (job_id, seq, at, level, message)
       SELECT ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM job_events WHERE job_id = ?), ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM jobs WHERE job_id = ?)`,
      jobId, jobId, iso(clock.now()), level, message.slice(0, 2000), jobId,
    );
  }
}

function toJob(row: JobRow): Job {
  const started = row.started_at ? Date.parse(row.started_at) : null;
  const finished = row.finished_at ? Date.parse(row.finished_at) : null;
  return {
    job_id: row.job_id, type: row.type, state: row.state, owner: row.owner, created_at: row.created_at,
    started_at: row.started_at, finished_at: row.finished_at,
    duration_seconds: started !== null && finished !== null ? (finished - started) / 1000 : null,
    profile_id: row.profile_id, repo_id: row.repo_id, revision: row.revision,
    progress: row.progress ? JSON.parse(row.progress) : null,
    error: row.error ? JSON.parse(row.error) : null,
    cancelable: row.state === "queued" || row.state === "running",
  };
}
