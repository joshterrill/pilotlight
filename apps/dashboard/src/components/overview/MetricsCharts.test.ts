import { makeContext, mountWith } from "../../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { gpuMetrics } from "../../test/fixtures.ts";

const { default: MetricsCharts } = await import("./MetricsCharts.vue");

// uPlot needs a real canvas; the chart component is replaced by a probe.
const stubs = {
  TimeSeriesChart: {
    props: ["title", "t", "series", "unit"],
    template: `<figure data-testid="chart" :data-title="title" :data-values="JSON.stringify(series.map(s => s.values))"></figure>`,
  },
};

function mountCharts(metrics: ReturnType<typeof gpuMetrics> | null, error: string | null = null) {
  const { ctx } = makeContext();
  return mountWith(MetricsCharts, ctx, { props: { metrics, error, stale: false }, global: { stubs } });
}

describe("metrics charts", () => {
  test("live data is labelled live and offers the five history windows", () => {
    const wrapper = mountCharts(gpuMetrics());
    expect(wrapper.get("[data-testid='metrics-source']").text()).toBe("Live");
    const windows = wrapper.findAll("[data-testid='metric-window'] option").map((o) => o.text());
    expect(windows).toEqual(["15 minutes", "1 hour", "6 hours", "24 hours", "7 days"]);
    expect((wrapper.get("[data-testid='metric-window']").element as HTMLSelectElement).value).toBe("900");
  });

  test("a stopped GPU's history is labelled cached, with the last sample time, never live", () => {
    const wrapper = mountCharts(gpuMetrics({ live: false, stale: true, current: null }));
    const label = wrapper.get("[data-testid='metrics-source']").text();
    expect(label).toContain("Cached history");
    expect(label).toContain("GPU is not running");
    expect(label).not.toContain("Live");
    expect(wrapper.text()).toContain("2026-12-06 19:59:58 UTC");
  });

  test("running but stale data is labelled stale", () => {
    const wrapper = mountCharts(gpuMetrics({ live: true, stale: true }));
    expect(wrapper.get("[data-testid='metrics-source']").text()).toContain("Stale");
  });

  test("gaps reach the charts as nulls, not zeros", () => {
    const wrapper = mountCharts(gpuMetrics());
    const utilization = wrapper.findAll("[data-testid='chart']").find((c) => c.attributes("data-title") === "GPU utilization")!;
    expect(JSON.parse(utilization.attributes("data-values")!)).toEqual([[1, null, null, 4]]);
  });

  test("renders GPU and worker chart groups separately", () => {
    const titles = mountCharts(gpuMetrics())
      .findAll("[data-testid='chart']")
      .map((c) => c.attributes("data-title"));
    expect(titles).toEqual([
      "GPU utilization",
      "VRAM used",
      "Power draw",
      "Temperature",
      "Decode throughput",
      "Time to first token",
      "Requests",
      "Worker CPU",
      "Worker memory",
      "Worker swap",
      "Worker data disk",
    ]);
  });

  test("selecting a window stores the preference", async () => {
    const { ctx, storage } = makeContext();
    const wrapper = mountWith(MetricsCharts, ctx, { props: { metrics: gpuMetrics(), error: null, stale: false }, global: { stubs } });
    await wrapper.get("[data-testid='metric-window']").setValue("3600");
    expect(ctx.state.metricWindow).toBe(3600);
    expect(storage["lab.metricWindowSeconds"]).toBe("3600");
  });

  test("with no data yet it shows an empty state instead of empty charts", () => {
    const wrapper = mountCharts(null);
    expect(wrapper.findAll("[data-testid='chart']").length).toBe(0);
    expect(wrapper.text()).toContain("No metrics");
  });
});
