import { flush, flushPromises, jsonResponse, makeContext, mountWith, type Handler } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API } from "@lab/contracts";
import { costs, gpuMetrics, instances, statusRunningIdle, statusStopped } from "../test/fixtures.ts";

const { default: OverviewPage } = await import("./OverviewPage.vue");

const stubs = {
  RouterLink: { template: "<a><slot /></a>" },
  TimeSeriesChart: { props: ["title"], template: "<figure data-testid='chart' />" },
};

function api(status = statusStopped(), metrics = gpuMetrics({ live: false, stale: true, current: null })): Handler {
  return (call) => {
    if (call.method !== "GET") return undefined;
    if (call.path === API.status) return jsonResponse(status);
    if (call.path === API.gpuMetrics) return jsonResponse(metrics);
    if (call.path === API.instances) return jsonResponse(instances());
    if (call.path === API.costs) return jsonResponse(costs());
    return undefined;
  };
}

async function mountOverview(handler: Handler = api()) {
  const env = makeContext(handler);
  const wrapper = mountWith(OverviewPage, env.ctx, { global: { stubs } });
  await flushPromises();
  await flush();
  return { ...env, wrapper };
}

const count = (calls: { path: string }[], path: string) => calls.filter((c) => c.path === path).length;
const RESOURCES = [API.status, API.gpuMetrics, API.instances, API.costs];

describe("overview page", () => {
  test("a stopped GPU is rendered as stopped: no loaded model, no countdown, cached metrics", async () => {
    const { wrapper } = await mountOverview();
    expect(wrapper.get("[data-testid='pill-ec2']").text()).toContain("stopped");
    expect(wrapper.get("[data-testid='pill-service']").text()).toContain("offline");
    expect(wrapper.get("[data-testid='loaded-model']").text()).toBe("None");
    expect(wrapper.get("[data-testid='desired-model']").text()).toContain("qwen-flash-primary");
    expect(wrapper.find("[data-testid='idle-countdown']").exists()).toBe(false);
    expect(wrapper.get("[data-testid='last-stop']").text()).toContain("idle timeout");
    expect(wrapper.get("[data-testid='metrics-source']").text()).toContain("Cached history");
    expect(wrapper.find("[data-testid='gpu-no-sample']").exists()).toBe(true);
    expect(wrapper.text()).not.toContain("Live");
  });

  test("a running GPU shows the countdown and live labels", async () => {
    const { wrapper } = await mountOverview(api(statusRunningIdle(), gpuMetrics()));
    expect(wrapper.get("[data-testid='idle-countdown']").text()).toBe("10m 00s");
    expect(wrapper.get("[data-testid='metrics-source']").text()).toBe("Live");
    expect(wrapper.get("[data-testid='gpu-sample-source']").text()).toBe("Live");
    expect(wrapper.text()).toContain("N/A");
  });

  test("telemetry freshness is stated: unavailable when stopped, stale when samples stop arriving", async () => {
    const stopped = await mountOverview();
    expect(stopped.wrapper.get("[data-testid='pill-telemetry']").text()).toContain("unavailable");

    const stale = statusRunningIdle();
    stale.metrics = { available: true, stale: true, last_sample_at: "2026-12-06T19:50:00Z" };
    const running = await mountOverview(api(stale, gpuMetrics({ stale: true })));
    expect(running.wrapper.get("[data-testid='pill-telemetry']").text()).toContain("stale");
    expect(running.wrapper.text()).toContain("2026-12-06 19:50:00 UTC");
    expect(running.wrapper.get("[data-testid='metrics-source']").text()).toContain("Stale");
    expect(running.wrapper.get("[data-testid='gpu-sample-source']").text()).toContain("not live");
  });

  test("GPU controls and the worker shutdown control are separate labelled regions", async () => {
    const { wrapper } = await mountOverview();
    const gpu = wrapper.get("section[aria-labelledby='gpu-controls-title']");
    const worker = wrapper.get("section[aria-labelledby='worker-controls-title']");
    expect(gpu.find("[data-testid='worker-shutdown-open']").exists()).toBe(false);
    expect(worker.find("[data-testid='gpu-start']").exists()).toBe(false);
    expect(worker.find("[data-testid='gpu-stop']").exists()).toBe(false);
    expect(gpu.classes().join(" ")).not.toBe(worker.classes().join(" "));
  });

  test("each resource is requested once per interval, read-only, with the metrics window in the query", async () => {
    const { calls, clock } = await mountOverview();
    for (const path of RESOURCES) expect(count(calls, path)).toBe(1);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.find((c) => c.path === API.gpuMetrics)!.url).toBe(`${API.gpuMetrics}?window=900&step=5`);

    await clock.advance(15_000);
    for (const path of RESOURCES) expect(count(calls, path)).toBe(2);
    await clock.advance(14_999);
    for (const path of RESOURCES) expect(count(calls, path)).toBe(2);
  });

  test("two mounted overviews share pollers instead of doubling requests", async () => {
    const env = makeContext(api());
    mountWith(OverviewPage, env.ctx, { global: { stubs } });
    mountWith(OverviewPage, env.ctx, { global: { stubs } });
    await flushPromises();
    await flush();
    for (const path of RESOURCES) expect(count(env.calls, path)).toBe(1);
    await env.clock.advance(15_000);
    for (const path of RESOURCES) expect(count(env.calls, path)).toBe(2);
  });

  test("changing the history window re-requests metrics with the new window", async () => {
    const { wrapper, calls } = await mountOverview();
    await wrapper.get("[data-testid='metric-window']").setValue("86400");
    await flush();
    expect(calls.filter((c) => c.path === API.gpuMetrics).at(-1)!.url).toBe(`${API.gpuMetrics}?window=86400&step=300`);
  });

  test("leaving the page stops its polling", async () => {
    const { wrapper, calls, clock } = await mountOverview();
    wrapper.unmount();
    const before = calls.length;
    await clock.advance(300_000);
    expect(calls.length).toBe(before);
    expect(clock.pendingTimers).toBe(0);
  });

  test("without a rate file there are no dollar figures, and the unset budget is called out", async () => {
    const { wrapper } = await mountOverview();
    expect(wrapper.get("[data-testid='rates-missing']").text()).toContain("No rate file configured");
    expect(wrapper.get("[data-testid='budget-state']").text()).toBe("No hard GPU budget is set");
    expect(wrapper.get("section[aria-labelledby='costs-title']").text()).not.toContain("$");
  });

  test("a status failure before any data shows an error with retry, not empty cards", async () => {
    const { wrapper } = await mountOverview((call) =>
      call.path === API.status ? jsonResponse({ code: "internal", message: "database is locked", request_id: "r1", retryable: true }, 500) : api()(call),
    );
    expect(wrapper.get("[role='alert']").text()).toContain("database is locked");
    expect(wrapper.find("[data-testid='gpu-start']").exists()).toBe(false);
  });
});
