/**
 * The one place in the worker that may call StartInstances (SPEC §6.3). Failures are reported to the waiters and
 * are never retried automatically: a new attempt needs new, explicit demand.
 */
import type { ModelRef, WakePhase } from "@lab/contracts";
import type { Store } from "@lab/db";
import type { Logger } from "@lab/observability";
import { type Clock, type Ec2, Ec2Error, GpuApiError, type GpuClient, GpuUnreachable, iso } from "./types.ts";

export interface WakeOptions {
  wakeDeadlineSeconds: number;
  modelLoadSeconds: number;
  reservationSeconds: number;
  queueCap: number;
}

export interface Demand {
  kind: "inference" | "job" | "manual";
  requestId: string;
  workspace?: string;
  needModel: boolean;
  signal?: AbortSignal;
}

export interface Ready {
  demandId: string;
  bootId: string;
  wakeSeconds: number;
}

export class WakeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly status = 503,
  ) {
    super(message);
  }
}

export interface BudgetGate {
  canStart(): { ok: boolean; reason: string | null };
}

interface Deps {
  store: Store;
  ec2: Ec2;
  gpu: GpuClient;
  clock: Clock;
  log: Logger;
  budget: BudgetGate;
  options: WakeOptions;
}

const EC2_MESSAGES: Record<string, string> = {
  capacity_unavailable: "AWS has no capacity for the GPU instance type in this Availability Zone right now. Nothing was started; try again later.",
  quota_exceeded: "The account's vCPU quota for GPU instances is too low to start the instance. Request a quota increase.",
  not_authorized: "The worker role is not authorized to start the GPU instance. Check the lifecycle IAM policy.",
  aws_error: "AWS rejected the start request.",
};

export class WakeCoordinator {
  private attempt: Promise<string> | null = null;
  private modelLoad: Promise<void> | null = null;
  private reservationId: string | null = null;
  private closed = false;

  constructor(private readonly deps: Deps) {}

  /** Demand from before a restart has no client left to serve, so it fails clearly; nothing is started or
   *  replayed on its behalf (L19, §23.2.6). */
  recover(): void {
    const { store } = this.deps;
    store.tx(() => {
      store.run("UPDATE demands SET state = 'failed', error_code = 'worker_restarted' WHERE state IN ('pending', 'ready')");
      store.run("UPDATE wake_state SET phase = 'idle', attempt_id = NULL, error_code = NULL, error_message = NULL WHERE id = 1");
    });
  }

  close(): void {
    this.closed = true;
  }

  status(): { phase: WakePhase; started_at: string; elapsed_seconds: number; error: { code: string; message: string } | null } | null {
    const row = this.deps.store.get<{ phase: WakePhase | "idle"; started_at: string | null; error_code: string | null; error_message: string | null }>(
      "SELECT phase, started_at, error_code, error_message FROM wake_state WHERE id = 1",
    );
    if (!row || row.phase === "idle" || !row.started_at) return null;
    return {
      phase: row.phase,
      started_at: row.started_at,
      elapsed_seconds: Math.max(0, (this.deps.clock.now().getTime() - Date.parse(row.started_at)) / 1000),
      error: row.error_code ? { code: row.error_code, message: row.error_message ?? "" } : null,
    };
  }

  pendingCount(): number {
    return this.deps.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM demands WHERE state = 'pending'")!.n;
  }

  activeCount(): number {
    return this.deps.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM demands WHERE state IN ('pending', 'ready')")!.n;
  }

  async ensureReady(demand: Demand): Promise<Ready> {
    const { store, clock } = this.deps;
    const began = clock.mono();
    const demandId = this.register(demand);
    try {
      if (demand.needModel) this.requireModelOnDisk();
      const bootId = await abortable(this.awake(), demand.signal);
      if (demand.needModel) await abortable(this.ensureModel(), demand.signal);
      store.run("UPDATE demands SET state = 'ready' WHERE demand_id = ?", demandId);
      return { demandId, bootId, wakeSeconds: clock.mono() - began };
    } catch (error) {
      const failure = toWakeError(error);
      store.run("UPDATE demands SET state = ?, error_code = ? WHERE demand_id = ?", failure.code === "canceled" ? "canceled" : "failed", failure.code, demandId);
      void this.releaseReservationIfUnused();
      throw failure;
    }
  }

  /** The caller's work is now protected by its own GPU lease, or is over. */
  async release(demandId: string): Promise<void> {
    this.deps.store.run("UPDATE demands SET state = 'done' WHERE demand_id = ? AND state IN ('pending', 'ready')", demandId);
    await this.releaseReservationIfUnused();
  }

  /** Shutdown, budget and queue checks share one transaction with the insert, so new work cannot slip in
   *  beside an accepted worker shutdown. */
  private register(demand: Demand): string {
    const { store, clock, options, budget } = this.deps;
    return store.tx(() => {
      if (store.get("SELECT 1 FROM worker_shutdown WHERE id = 1")) {
        throw new WakeError("worker_shutting_down", "The worker is shutting down and is not accepting new work.");
      }
      const allowed = budget.canStart();
      if (!allowed.ok) throw new WakeError("budget_exhausted", allowed.reason ?? "GPU budget reached.");
      if (this.pendingCount() >= options.queueCap) {
        throw new WakeError("queue_full", `Too many requests are waiting for the GPU (limit ${options.queueCap}).`, true, 429);
      }
      const demandId = crypto.randomUUID();
      const now = clock.now();
      store.run(
        "INSERT INTO demands (demand_id, kind, request_id, workspace, state, created_at, deadline_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
        demandId, demand.kind, demand.requestId, demand.workspace ?? null, iso(now), iso(new Date(now.getTime() + options.wakeDeadlineSeconds * 1000)),
      );
      return demandId;
    });
  }

  private desired(): ModelRef | null {
    const row = this.deps.store.get<{ profile_id: string | null; repo_id: string | null; revision: string | null }>(
      "SELECT profile_id, repo_id, revision FROM desired_state WHERE id = 1",
    );
    return row?.profile_id && row.repo_id && row.revision ? { profile_id: row.profile_id, repo_id: row.repo_id, revision: row.revision } : null;
  }

  private requireModelOnDisk(): void {
    const desired = this.desired();
    if (!desired) {
      throw new WakeError("no_model_selected", "No model has been loaded yet. Download and load one from the Models page first.");
    }
    const inventory = this.deps.store.observation<{ items: Array<{ repo_id: string; revision: string; state: string }> }>("gpu_inventory");
    if (inventory && !inventory.body.items.some((item) => item.repo_id === desired.repo_id && item.revision === desired.revision && item.state === "verified")) {
      throw new WakeError("model_not_downloaded", `The selected model ${desired.repo_id}@${desired.revision.slice(0, 12)} is not on the GPU's disk. Download it explicitly first.`);
    }
  }

  private awake(): Promise<string> {
    this.attempt ??= this.runAttempt().finally(() => {
      this.attempt = null;
    });
    return this.attempt;
  }

  private async runAttempt(): Promise<string> {
    const { ec2, gpu, clock, options, store, log } = this.deps;

    const current = await this.tryStatus();
    if (current && current.service_state === "ready" && !current.draining) {
      this.setPhase("idle");
      return current.boot_id;
    }

    const attemptId = crypto.randomUUID();
    store.run(
      "UPDATE wake_state SET phase = 'waiting_for_ec2', attempt_id = ?, started_at = ?, start_calls = 0, error_code = NULL, error_message = NULL, updated_at = ? WHERE id = 1",
      attemptId, iso(clock.now()), iso(clock.now()),
    );
    const deadline = clock.mono() + options.wakeDeadlineSeconds;
    let started = false;
    let delay = 2;
    try {
      for (;;) {
        if (this.closed) throw new WakeError("worker_restarted", "The worker restarted during the wake.");
        const observed = await ec2.describe("gpu");

        if (observed.state === "terminated" || observed.state === "shutting-down") {
          throw new WakeError("instance_terminated", "The GPU instance is terminated. It is never recreated automatically; see docs/operations.md.");
        }
        if (observed.state === "stopped") {
          if (started) {
            throw new WakeError("gpu_stopped_during_wake", "The GPU stopped again before it became ready (bootstrap or supervisor failure). Check its logs over SSM before retrying.");
          }
          this.setPhase("starting_instance");
          store.run("UPDATE wake_state SET start_calls = start_calls + 1 WHERE id = 1");
          try {
            await ec2.startGpu();
            started = true;
            log.info("gpu_start_requested", { attempt_id: attemptId });
          } catch (error) {
            if (!(error instanceof Ec2Error)) throw error;
            if (error.code !== "incorrect_state") throw new WakeError(error.code, `${EC2_MESSAGES[error.code] ?? EC2_MESSAGES.aws_error} (${error.message})`);
          }
          this.setPhase("waiting_for_ec2");
        } else if (observed.state === "running") {
          this.setPhase("waiting_for_supervisor");
          const status = await this.tryStatus();
          if (status && status.service_state === "ready" && !status.draining) {
            this.setPhase("reserving");
            try {
              const reservation = await gpu.reserve({ request_id: `wake-${attemptId}`, kind: "reservation", ttl_seconds: options.reservationSeconds, reason: "worker wake" });
              this.reservationId = reservation.reservation_id;
              this.setPhase("idle");
              return reservation.boot_id;
            } catch (error) {
              // Draining won the race: wait for the instance to stop, then start it once.
              if (!(error instanceof GpuUnreachable) && !(error instanceof GpuApiError && error.preAdmission)) throw error;
            }
          }
        }

        if (clock.mono() >= deadline) {
          throw new WakeError("boot_timeout", `The GPU did not become ready within ${options.wakeDeadlineSeconds}s (EC2 state: ${observed.state}).`);
        }
        await clock.sleep(delay * (0.8 + Math.random() * 0.4));
        delay = Math.min(delay * 1.5, 15);
      }
    } catch (error) {
      const failure = toWakeError(error);
      store.run("UPDATE wake_state SET phase = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = 1", failure.code, failure.message, iso(clock.now()));
      log.error("gpu_wake_failed", { attempt_id: attemptId, code: failure.code });
      throw failure;
    }
  }

  private async tryStatus() {
    try {
      return await this.deps.gpu.status();
    } catch (error) {
      if (error instanceof GpuUnreachable) return null;
      throw error;
    }
  }

  private setPhase(phase: WakePhase | "idle"): void {
    this.deps.store.run("UPDATE wake_state SET phase = ?, updated_at = ? WHERE id = 1", phase, iso(this.deps.clock.now()));
  }

  private async ensureModel(): Promise<void> {
    const desired = this.desired();
    if (!desired) throw new WakeError("no_model_selected", "No model is selected.");
    const status = await this.deps.gpu.status();
    if (status.loaded_model?.profile_id === desired.profile_id && status.loaded_model.revision === desired.revision) return;
    this.modelLoad ??= this.loadDesired(desired).finally(() => {
      this.modelLoad = null;
    });
    await this.modelLoad;
  }

  private async loadDesired(desired: ModelRef): Promise<void> {
    const { gpu, clock, options, store } = this.deps;
    const startedAt = store.get<{ started_at: string | null }>("SELECT started_at FROM wake_state WHERE id = 1")?.started_at;
    store.run("UPDATE wake_state SET phase = 'loading_model', started_at = ?, error_code = NULL, error_message = NULL WHERE id = 1", startedAt ?? iso(clock.now()));
    const jobId = crypto.randomUUID();
    try {
      let job;
      try {
        job = await gpu.submitJob({ job_id: jobId, type: "load", params: { profile_id: desired.profile_id } });
      } catch (error) {
        if (!(error instanceof GpuApiError)) throw error;
        if (error.status === 422) throw new WakeError("model_unavailable", `The selected model cannot be loaded: ${error.message}`);
        throw new WakeError(error.status === 409 ? "gpu_busy" : "gpu_draining", error.message, true);
      }
      const deadline = clock.mono() + options.modelLoadSeconds;
      while (job.state === "queued" || job.state === "running" || job.state === "cancel_requested") {
        if (clock.mono() >= deadline) {
          await gpu.cancelJob(jobId).catch(() => undefined);
          throw new WakeError("model_load_timeout", `The model did not become ready within ${options.modelLoadSeconds}s.`);
        }
        await clock.sleep(2);
        job = await gpu.job(jobId);
      }
      if (job.state !== "succeeded") {
        throw new WakeError("model_load_failed", `Model load failed: ${job.error?.message ?? job.state}`);
      }
      store.run(
        "UPDATE desired_state SET last_loaded_profile_id = ?, last_loaded_repo_id = ?, last_loaded_revision = ?, updated_at = ? WHERE id = 1",
        desired.profile_id, desired.repo_id, desired.revision, iso(clock.now()),
      );
      this.setPhase("idle");
    } catch (error) {
      const failure = toWakeError(error);
      store.run("UPDATE wake_state SET phase = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = 1", failure.code, failure.message, iso(clock.now()));
      throw failure;
    }
  }

  private async releaseReservationIfUnused(): Promise<void> {
    if (this.reservationId === null || this.activeCount() > 0) return;
    const id = this.reservationId;
    this.reservationId = null;
    await this.deps.gpu.releaseReservation(id).catch(() => undefined); // it also expires on its own
  }
}

function toWakeError(error: unknown): WakeError {
  if (error instanceof WakeError) return error;
  if (error instanceof GpuUnreachable) return new WakeError("gpu_unreachable", "The GPU supervisor stopped responding during the wake.", true);
  if (error instanceof GpuApiError) return new WakeError(error.code, error.message, error.retryable && error.preAdmission);
  return new WakeError("internal_error", error instanceof Error ? error.message : String(error));
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const canceled = () => new WakeError("canceled", "The client disconnected before the GPU was ready.");
  if (signal.aborted) return Promise.reject(canceled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(canceled());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
