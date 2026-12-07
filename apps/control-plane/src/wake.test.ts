import { describe, expect, test } from "bun:test";
import { Store } from "@lab/db";
import { silentLogger } from "@lab/observability";
import { FakeClock, FakeLab } from "./fakes.ts";
import { Ec2Error } from "./types.ts";
import { WakeCoordinator, WakeError, type WakeOptions } from "./wake.ts";

const PROFILE = { profile_id: "qwen-flash-primary", repo_id: "nvidia/Qwen3.8-Flash-Next-FP4-Local", revision: "b".repeat(40) };

function rig(options: Partial<WakeOptions> = {}, budgetOk = true) {
  const clock = new FakeClock();
  const lab = new FakeLab(clock);
  lab.profiles.set(PROFILE.profile_id, { repo_id: PROFILE.repo_id, revision: PROFILE.revision, engine: "vllm", downloaded: true });
  const store = new Store(":memory:");
  store.run("UPDATE desired_state SET profile_id = ?, repo_id = ?, revision = ? WHERE id = 1", PROFILE.profile_id, PROFILE.repo_id, PROFILE.revision);
  const budget = { ok: budgetOk };
  const make = () =>
    new WakeCoordinator({
      store, ec2: lab.ec2, gpu: lab.gpu, clock, log: silentLogger,
      budget: { canStart: () => (budget.ok ? { ok: true, reason: null } : { ok: false, reason: "Monthly GPU budget reached." }) },
      options: { wakeDeadlineSeconds: 1200, modelLoadSeconds: 1200, reservationSeconds: 600, queueCap: 8, ...options },
    });
  return { clock, lab, store, budget, wake: make(), make };
}

const inference = (requestId: string, signal?: AbortSignal) => ({ kind: "inference" as const, requestId, workspace: "ws1", needModel: true, signal });
const loads = (lab: FakeLab) => lab.submitted.filter((job) => job.type === "load").length;

async function rejection(promise: Promise<unknown>): Promise<WakeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WakeError);
    return error as WakeError;
  }
  throw new Error("expected the wake to fail");
}

describe("wake coordinator", () => {
  test("L12: simultaneous requests cause exactly one StartInstances and one model load", async () => {
    const { lab, wake } = rig();
    const ready = await Promise.all([wake.ensureReady(inference("req-a")), wake.ensureReady(inference("req-b")), wake.ensureReady(inference("req-c"))]);
    expect(lab.startCalls).toBe(1);
    expect(loads(lab)).toBe(1);
    expect(new Set(ready.map((r) => r.bootId)).size).toBe(1);
    expect((await lab.gpu.status()).loaded_model?.profile_id).toBe(PROFILE.profile_id);
  });

  test("L12: the pending queue is capped", async () => {
    const { lab, wake } = rig({ queueCap: 2 });
    const first = wake.ensureReady(inference("req-1"));
    const second = wake.ensureReady(inference("req-2"));
    const overflow = await rejection(wake.ensureReady(inference("req-3")));
    expect([overflow.code, overflow.status, overflow.retryable]).toEqual(["queue_full", 429, true]);
    await Promise.all([first, second]);
    expect(lab.startCalls).toBe(1);
  });

  test("fast path: a ready GPU with the desired model needs no EC2 call, start or reservation", async () => {
    const { lab, wake } = rig();
    lab.bootNow();
    lab.loadNow(PROFILE.profile_id);
    const ready = await wake.ensureReady(inference("req-fast"));
    expect(ready.bootId).toBe(lab.bootId);
    expect([lab.startCalls, lab.describeCalls, loads(lab)]).toEqual([0, 0, 0]);
    expect((await lab.gpu.status()).leases.by_kind.reservation).toBeUndefined();
  });

  test.each([
    ["capacity_unavailable", "InsufficientInstanceCapacity"],
    ["quota_exceeded", "VcpuLimitExceeded"],
    ["not_authorized", "UnauthorizedOperation"],
  ] as const)("L13: %s is surfaced once, with no paid retry loop", async (code, awsMessage) => {
    const { lab, wake, store } = rig();
    lab.startError = new Ec2Error(code, awsMessage);
    const error = await rejection(wake.ensureReady(inference("req-1")));
    expect(error.code).toBe(code);
    expect(error.retryable).toBe(false);
    expect(lab.startCalls).toBe(1);
    expect(wake.status()).toMatchObject({ phase: "failed", error: { code } });
    expect(store.get<{ state: string }>("SELECT state FROM demands")!.state).toBe("failed");

    lab.startError = null;
    await wake.ensureReady(inference("req-2"));
    expect(lab.startCalls).toBe(2);
    expect(wake.status()).toBeNull();
  });

  test("L22: a GPU that never becomes ready fails at the deadline", async () => {
    const { lab, wake, clock } = rig();
    lab.supervisorNeverReady = true;
    const began = clock.mono();
    const error = await rejection(wake.ensureReady(inference("req-1")));
    expect(error.code).toBe("boot_timeout");
    expect(clock.mono() - began).toBeLessThanOrEqual(1200 + 60);
    expect(lab.startCalls).toBe(1);
  });

  test("an instance that stops again after being started is not started a second time", async () => {
    const { lab, wake } = rig();
    lab.supervisorNeverReady = true;
    lab.idleSeconds = 100;
    const original = lab.ec2.describe;
    lab.ec2.describe = async (role) => {
      const observed = await original(role);
      if (observed.state === "running" && lab.clock.mono() > 1200) lab.ec2State = "stopped";
      return observed;
    };
    const error = await rejection(wake.ensureReady(inference("req-1")));
    expect(error.code).toBe("gpu_stopped_during_wake");
    expect(lab.startCalls).toBe(1);
  });

  test("L05: a request racing a drain waits for stopped, then starts once", async () => {
    const { lab, wake } = rig();
    lab.bootNow();
    lab.loadNow(PROFILE.profile_id);
    const oldBoot = lab.bootId;
    await lab.gpu.drain({ request_id: "stop-0001", reason: "manual_stop" });

    const ready = await wake.ensureReady(inference("req-after-drain"));
    expect(lab.startCalls).toBe(1);
    expect(ready.bootId).not.toBe(oldBoot);
    expect((await lab.gpu.status()).loaded_model?.profile_id).toBe(PROFILE.profile_id);
  });

  test("terminated instances are reported, never recreated", async () => {
    const { lab, wake } = rig();
    lab.ec2State = "terminated";
    expect((await rejection(wake.ensureReady(inference("req-1")))).code).toBe("instance_terminated");
    expect(lab.startCalls).toBe(0);
  });

  test("L23: over the hard GPU budget, demand is denied before any start", async () => {
    const { lab, wake } = rig({}, false);
    const error = await rejection(wake.ensureReady(inference("req-1")));
    expect([error.code, error.retryable]).toEqual(["budget_exhausted", false]);
    expect(lab.startCalls).toBe(0);
  });

  test("L23: over budget, new inference is denied even when the GPU is already running", async () => {
    const { lab, wake } = rig({}, false);
    lab.bootNow();
    lab.loadNow(PROFILE.profile_id);
    expect((await rejection(wake.ensureReady(inference("req-1")))).code).toBe("budget_exhausted");
  });

  test("no selected model fails before waking the GPU", async () => {
    const { lab, wake, store } = rig();
    store.run("UPDATE desired_state SET profile_id = NULL, repo_id = NULL, revision = NULL WHERE id = 1");
    expect((await rejection(wake.ensureReady(inference("req-1")))).code).toBe("no_model_selected");
    expect(lab.startCalls).toBe(0);
  });

  test("a model the last inventory says is not on disk fails before waking the GPU (no implicit download)", async () => {
    const { lab, wake, store } = rig();
    store.observe("gpu_inventory", "2026-12-06T19:00:00Z", { items: [] });
    expect((await rejection(wake.ensureReady(inference("req-1")))).code).toBe("model_not_downloaded");
    expect([lab.startCalls, lab.submitted.length]).toEqual([0, 0]);
  });

  test("model load failure is surfaced with the original error and not retried", async () => {
    const { lab, wake } = rig();
    lab.profiles.get(PROFILE.profile_id)!.loadFails = { code: "engine_exited", message: "CUDA out of memory" };
    const error = await rejection(wake.ensureReady(inference("req-1")));
    expect(error.code).toBe("model_load_failed");
    expect(error.message).toContain("CUDA out of memory");
    expect(loads(lab)).toBe(1);
  });

  test("job demand wakes the GPU without loading a model", async () => {
    const { lab, wake } = rig();
    const ready = await wake.ensureReady({ kind: "job", requestId: "job-1", needModel: false });
    expect(lab.startCalls).toBe(1);
    expect(loads(lab)).toBe(0);
    expect((await lab.gpu.status()).leases.by_kind.reservation).toBe(1);
    await wake.release(ready.demandId);
    expect((await lab.gpu.status()).leases.by_kind.reservation).toBeUndefined();
  });

  test("a client that disconnects before admission cancels only its own demand", async () => {
    const { lab, wake, store } = rig();
    const abort = new AbortController();
    const leaving = wake.ensureReady(inference("req-leaving", abort.signal));
    const staying = wake.ensureReady(inference("req-staying"));
    abort.abort(new Error("client disconnected"));
    expect((await rejection(leaving)).code).toBe("canceled");
    await staying;
    expect(lab.startCalls).toBe(1);
    const states = store.all<{ request_id: string; state: string }>("SELECT request_id, state FROM demands ORDER BY request_id");
    expect(states).toEqual([{ request_id: "req-leaving", state: "canceled" }, { request_id: "req-staying", state: "ready" }]);
  });

  test("L19: after a worker restart, pending demand fails clearly and the GPU is not started twice", async () => {
    const { lab, store, wake, make } = rig();
    lab.bootSeconds = 10_000;
    const lost = wake.ensureReady(inference("req-before-crash")).catch(() => undefined);
    for (let i = 0; i < 100 && lab.startCalls === 0; i++) await Promise.resolve();
    expect(lab.startCalls).toBe(1);
    expect(store.get<{ phase: string }>("SELECT phase FROM wake_state")!.phase).not.toBe("idle");

    wake.close();
    const restarted = make();
    restarted.recover();
    expect(store.get<{ state: string; error_code: string }>("SELECT state, error_code FROM demands")).toEqual({ state: "failed", error_code: "worker_restarted" });
    expect(store.get<{ phase: string }>("SELECT phase FROM wake_state")!.phase).toBe("idle");
    expect(lab.startCalls).toBe(1);
    expect(lab.submitted.length).toBe(0);

    lab.bootIn(40); // the instance our predecessor started is still coming up
    await restarted.ensureReady(inference("req-after-restart"));
    expect(lab.startCalls).toBe(1);
    void lost;
  });

  test("§23: demand is refused while a worker shutdown has been accepted", async () => {
    const { lab, wake, store } = rig();
    store.run("INSERT INTO worker_shutdown (id, requested_at, actor) VALUES (1, 't', 'operator')");
    const error = await rejection(wake.ensureReady(inference("req-1")));
    expect(error.code).toBe("worker_shutting_down");
    expect(lab.startCalls).toBe(0);
    expect(store.all("SELECT 1 FROM demands")).toEqual([]);
  });

  test("L14: reading wake status never touches EC2 or the GPU", () => {
    const { lab, wake } = rig();
    for (let i = 0; i < 100; i++) wake.status();
    expect([lab.startCalls, lab.describeCalls, lab.statusCalls]).toEqual([0, 0, 0]);
  });
});
