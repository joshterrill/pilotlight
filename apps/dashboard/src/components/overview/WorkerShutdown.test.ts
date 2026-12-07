import { errorBody, flush, jsonResponse, makeContext, mountWith } from "../../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API, CONFIRM, WorkerStopAccepted } from "@lab/contracts";
import { Value } from "@sinclair/typebox/value";

const { default: WorkerShutdown } = await import("./WorkerShutdown.vue");

const accepted = {
  state: "shutting_down",
  message: "Worker shutting down.",
  restart_command: "./start-worker.sh",
  gpu_note: "The GPU is not touched; its own idle guard keeps running.",
} as const;

async function openDialog(handler: Parameters<typeof makeContext>[0]) {
  const env = makeContext(handler);
  const wrapper = mountWith(WorkerShutdown, env.ctx);
  await wrapper.get("[data-testid='worker-shutdown-open']").trigger("click");
  return { ...env, wrapper };
}

describe("worker shutdown control (§23.1)", () => {
  test("fixture matches the API contract", () => {
    expect(Value.Check(WorkerStopAccepted, accepted)).toBe(true);
  });

  test("is labelled as the worker, separate from GPU controls, and sends nothing until confirmed", async () => {
    const env = makeContext();
    const wrapper = mountWith(WorkerShutdown, env.ctx);
    const button = wrapper.get("[data-testid='worker-shutdown-open']");
    expect(button.text()).toBe("Shut down worker");
    expect(wrapper.text()).toContain("Worker instance");
    expect(wrapper.find("[role='dialog']").exists()).toBe(false);
    expect(env.calls.length).toBe(0);
  });

  test("the confirmation explains exactly what stops, what survives and how to get back", async () => {
    const { wrapper } = await openDialog(() => undefined);
    const text = wrapper.get("[role='dialog']").text();
    for (const phrase of [
      "stops the EC2 instance",
      "OpenCode",
      "this dashboard",
      "management API",
      "inference gateway",
      "become unavailable",
      "agent sessions will end",
      "./start-worker.sh",
      "repository root",
      "EBS volumes",
      "remain intact",
      "EBS charges continue",
    ]) {
      expect(text).toContain(phrase);
    }
    expect(text.toLowerCase()).not.toContain("force");
  });

  test("stays disabled until STOP-WORKER is typed exactly", async () => {
    const { wrapper, calls } = await openDialog(() => undefined);
    const submit = wrapper.get("[data-testid='confirm-submit']");
    expect(submit.attributes("disabled")).toBeDefined();

    await wrapper.get("[data-testid='confirm-input']").setValue("stop-worker");
    expect(submit.attributes("disabled")).toBeDefined();
    await wrapper.get("[data-testid='confirm-input']").setValue(CONFIRM.stopWorker);
    expect(submit.attributes("disabled")).toBeUndefined();
    expect(calls.length).toBe(0);
  });

  test("on 202 it records the terminal shutdown state and stops all polling", async () => {
    const { wrapper, ctx, calls, clock } = await openDialog((call) =>
      call.path === API.workerStop ? jsonResponse(accepted, 202) : undefined,
    );
    ctx.pollers.acquire("status", async () => ({}));
    await flush();

    await wrapper.get("[data-testid='confirm-input']").setValue(CONFIRM.stopWorker);
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();

    const stop = calls.filter((c) => c.path === API.workerStop);
    expect(stop.length).toBe(1);
    expect(stop[0]!.method).toBe("POST");
    expect(stop[0]!.body).toEqual({ confirm: "STOP-WORKER" });
    expect(ctx.state.workerShutdown).toEqual(accepted);
    expect(ctx.pollers.isHalted).toBe(true);

    const before = calls.length;
    await clock.advance(600_000);
    expect(calls.length).toBe(before);
    expect(clock.pendingTimers).toBe(0);
  });

  test("on 409 it shows the server's explanation and leaves the dashboard live", async () => {
    const { wrapper, ctx } = await openDialog((call) =>
      call.path === API.workerStop
        ? jsonResponse(errorBody("worker_busy", "1 inference stream and 1 download job are active. Finish or cancel them first."), 409)
        : undefined,
    );
    await wrapper.get("[data-testid='confirm-input']").setValue(CONFIRM.stopWorker);
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();

    expect(wrapper.get("[data-testid='dialog-error']").text()).toContain("1 inference stream and 1 download job are active");
    expect(ctx.state.workerShutdown).toBeNull();
    expect(ctx.pollers.isHalted).toBe(false);
    expect(wrapper.find("[role='dialog']").exists()).toBe(true);
  });

  test("cancel closes the dialog without sending anything", async () => {
    const { wrapper, calls } = await openDialog(() => undefined);
    await wrapper.get("[data-testid='confirm-cancel']").trigger("click");
    expect(wrapper.find("[role='dialog']").exists()).toBe(false);
    expect(calls.length).toBe(0);
  });
});
