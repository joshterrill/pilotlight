import { flush, jsonResponse, makeContext, mountWith } from "../../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API, CONFIRM } from "@lab/contracts";
import { statusRunningIdle, statusStopped } from "../../test/fixtures.ts";

const { default: GpuControls } = await import("./GpuControls.vue");

const accepted = (type: string) => jsonResponse({ job_id: "j-1", state: "queued", type, status_url: "/api/v1/jobs/j-1" }, 202);

function mountControls(status = statusStopped(), handler: Parameters<typeof makeContext>[0] = () => undefined) {
  const env = makeContext(handler);
  const wrapper = mountWith(GpuControls, env.ctx, { props: { status, receivedAt: env.clock.nowMs } });
  return { ...env, wrapper };
}

describe("GPU lifecycle controls", () => {
  test("start asks for cost confirmation and then sends confirm_cost", async () => {
    const { wrapper, calls } = mountControls(statusStopped(), (call) => (call.path === API.gpuStart ? accepted("gpu_start") : undefined));
    await wrapper.get("[data-testid='gpu-start']").trigger("click");
    const dialog = wrapper.get("[role='dialog']");
    expect(dialog.text()).toContain("compute charges");
    expect(calls.filter((c) => c.method !== "GET").length).toBe(0);

    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    const start = calls.filter((c) => c.path === API.gpuStart);
    expect(start.length).toBe(1);
    expect(start[0]!.body).toEqual({ confirm_cost: true });
    expect(wrapper.find("[role='dialog']").exists()).toBe(false);
  });

  test("start is disabled with the server's budget reason", () => {
    const status = statusStopped();
    status.budget = { can_start: false, reason: "GPU hard budget of $200.00 reached for this month", hard_limit_usd: 200, month_to_date_usd: 201.5 };
    const { wrapper } = mountControls(status);
    expect(wrapper.get("[data-testid='gpu-start']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='gpu-start-reason']").text()).toContain("GPU hard budget of $200.00 reached");
  });

  test("disabled actions always say why", () => {
    const stopped = mountControls(statusStopped()).wrapper;
    expect(stopped.get("[data-testid='gpu-stop']").attributes("disabled")).toBeDefined();
    expect(stopped.get("[data-testid='gpu-stop-reason']").text()).toContain("not running");

    const running = mountControls(statusRunningIdle()).wrapper;
    expect(running.get("[data-testid='gpu-start']").attributes("disabled")).toBeDefined();
    expect(running.get("[data-testid='gpu-start-reason']").text()).toContain("running");
    expect(running.get("[data-testid='gpu-stop']").attributes("disabled")).toBeUndefined();
  });

  test("graceful stop explains draining and sends no force flag", async () => {
    const { wrapper, calls } = mountControls(statusRunningIdle({ active_requests: 1 }), (call) =>
      call.path === API.gpuStop ? accepted("gpu_stop") : undefined,
    );
    await wrapper.get("[data-testid='gpu-stop']").trigger("click");
    expect(wrapper.get("[role='dialog']").text()).toContain("drain");
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    expect(calls.find((c) => c.path === API.gpuStop)!.body).toEqual({});
  });

  test("force stop is separate and needs the typed phrase", async () => {
    const { wrapper, calls } = mountControls(statusRunningIdle(), (call) => (call.path === API.gpuStop ? accepted("gpu_stop") : undefined));
    await wrapper.get("[data-testid='gpu-force-stop']").trigger("click");
    expect(wrapper.get("[role='dialog']").text()).toContain("cancels");
    const submit = wrapper.get("[data-testid='confirm-submit']");
    expect(submit.attributes("disabled")).toBeDefined();
    await wrapper.get("[data-testid='confirm-input']").setValue(CONFIRM.forceStopGpu);
    await submit.trigger("click");
    await flush();
    expect(calls.find((c) => c.path === API.gpuStop)!.body).toEqual({ force: true, confirm: "FORCE-STOP-GPU" });
  });

  test("keep-alive is finite, shows a countdown and can be cancelled", async () => {
    const status = statusRunningIdle({ keep_alive: { remaining_seconds: 1800, reason: "long benchmark review" } });
    const { wrapper, ctx, clock, calls } = mountControls(status, (call) =>
      call.path === API.gpuKeepAlive ? jsonResponse({ active: false, remaining_seconds: null, reason: null }) : undefined,
    );
    expect(wrapper.get("[data-testid='keep-alive-remaining']").text()).toBe("30m 00s");
    expect(wrapper.text()).toContain("long benchmark review");
    ctx.nowMs.value = clock.nowMs + 60_000;
    await wrapper.vm.$nextTick();
    expect(wrapper.get("[data-testid='keep-alive-remaining']").text()).toBe("29m 00s");

    await wrapper.get("[data-testid='keep-alive-cancel']").trigger("click");
    await flush();
    expect(calls.find((c) => c.path === API.gpuKeepAlive)!.method).toBe("DELETE");
  });

  test("requesting keep-alive sends a bounded duration and a reason", async () => {
    const { wrapper, calls } = mountControls(statusRunningIdle(), (call) =>
      call.path === API.gpuKeepAlive ? jsonResponse({ active: true, remaining_seconds: 900, reason: "pairing" }) : undefined,
    );
    await wrapper.get("[data-testid='keep-alive-open']").trigger("click");
    const durations = wrapper.findAll("[data-testid='keep-alive-duration'] option").map((o) => Number(o.attributes("value")));
    expect(durations.every((d) => d >= 60 && d <= 3600)).toBe(true);
    expect(wrapper.get("[role='dialog']").text().toLowerCase()).not.toContain("indefinite");

    await wrapper.get("[data-testid='keep-alive-reason']").setValue("pairing");
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    const put = calls.find((c) => c.path === API.gpuKeepAlive)!;
    expect(put.method).toBe("PUT");
    expect(put.body).toEqual({ duration_seconds: 900, reason: "pairing" });
  });

  test("the keep-alive dialog starts from the operator's configured default duration", async () => {
    const { wrapper, ctx, calls } = mountControls(statusRunningIdle(), (call) =>
      call.path === API.gpuKeepAlive ? jsonResponse({ active: true, remaining_seconds: 1800, reason: "review" }) : undefined,
    );
    ctx.state.keepAliveDefaultSeconds = 1800;
    await wrapper.get("[data-testid='keep-alive-open']").trigger("click");
    expect((wrapper.get("[data-testid='keep-alive-duration']").element as HTMLSelectElement).value).toBe("1800");
    await wrapper.get("[data-testid='keep-alive-reason']").setValue("review");
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    expect(calls.find((c) => c.path === API.gpuKeepAlive)!.body).toEqual({ duration_seconds: 1800, reason: "review" });
  });

  test("a wake shows the real phase and elapsed time, never a percentage", async () => {
    const status = statusStopped({
      ec2_state: "pending",
      service_state: "starting",
      wake: { phase: "waiting_for_supervisor", started_at: "2026-12-06T19:58:00Z", elapsed_seconds: 120, error: null },
    });
    const { wrapper, ctx, clock } = mountControls(status);
    const progress = wrapper.get("[data-testid='wake-progress']");
    expect(progress.text()).toContain("waiting for supervisor");
    expect(progress.text()).toContain("2m 00s");
    expect(progress.text()).not.toContain("%");
    expect(wrapper.find("progress").exists()).toBe(false);

    ctx.nowMs.value = clock.nowMs + 30_000;
    await wrapper.vm.$nextTick();
    expect(wrapper.get("[data-testid='wake-progress']").text()).toContain("2m 30s");
  });

  test("a failed wake shows the server error", () => {
    const status = statusStopped({
      wake: { phase: "failed", started_at: "2026-12-06T19:58:00Z", elapsed_seconds: 40, error: { code: "insufficient_capacity", message: "No g7e.8xlarge capacity in us-west-2b" } },
    });
    const { wrapper } = mountControls(status);
    expect(wrapper.get("[data-testid='wake-progress']").text()).toContain("No g7e.8xlarge capacity in us-west-2b");
  });

  test("a rejected action shows the server message in the dialog", async () => {
    const { wrapper } = mountControls(statusStopped(), (call) =>
      call.path === API.gpuStart
        ? jsonResponse({ code: "budget_exhausted", message: "Hard budget reached", request_id: "r9", retryable: false }, 503)
        : undefined,
    );
    await wrapper.get("[data-testid='gpu-start']").trigger("click");
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    expect(wrapper.get("[data-testid='dialog-error']").text()).toContain("Hard budget reached");
  });
});
