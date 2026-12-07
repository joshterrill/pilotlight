import { flush, makeContext, mountWith } from "../../test/harness.ts";
import { beforeAll, describe, expect, test } from "bun:test";

/** happy-dom has no canvas, so drawing goes to a no-op 2D context. */
beforeAll(() => {
  const state: Record<string | symbol, unknown> = {};
  const context = new Proxy(state, {
    get: (target, key) => (key === "measureText" ? () => ({ width: 8 }) : key in target ? target[key] : () => undefined),
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  (globals.HTMLCanvasElement as { prototype: { getContext: unknown } }).prototype.getContext = () => context;
  globals.Path2D ??= class {
    moveTo() {}
    lineTo() {}
    rect() {}
    arc() {}
    closePath() {}
    bezierCurveTo() {}
    quadraticCurveTo() {}
  };
});

const { default: TimeSeriesChart } = await import("./TimeSeriesChart.vue");

const t = [1_765_051_200, 1_765_051_205, 1_765_051_210, 1_765_051_215];

describe("time series chart", () => {
  test("builds a uPlot chart from series with gaps and summarises the latest real value", async () => {
    const { ctx } = makeContext();
    const wrapper = mountWith(TimeSeriesChart, ctx, {
      props: { title: "VRAM used", unit: "GiB", scale: 1 / 1024 ** 3, t, series: [{ label: "VRAM", values: [1024 ** 3, null, null, 88 * 1024 ** 3] }] },
      attachTo: document.body,
    });
    await flush();
    expect(wrapper.find(".uplot").exists()).toBe(true);
    expect(wrapper.find("canvas").exists()).toBe(true);
    expect(wrapper.get("figure").attributes("aria-label")).toBe("VRAM used (GiB). VRAM: 88 GiB");
    expect(wrapper.text()).not.toContain("No samples");
    wrapper.unmount();
  });

  test("accepts new data, a theme change and a timezone change without rebuilding errors", async () => {
    const { ctx } = makeContext();
    const wrapper = mountWith(TimeSeriesChart, ctx, {
      props: { title: "Requests", unit: "count", t, series: [{ label: "Active", values: [0, 1, 1, 0] }, { label: "Queued", values: [0, 0, null, 2] }] },
      attachTo: document.body,
    });
    await flush();
    await wrapper.setProps({ t: [...t, t[3]! + 5], series: [{ label: "Active", values: [0, 1, 1, 0, 3] }, { label: "Queued", values: [0, 0, null, 2, null] }] });
    ctx.setTheme("light");
    ctx.setTimeMode("local");
    ctx.state.timeZone = "America/Los_Angeles";
    await flush();
    expect(wrapper.findAll(".uplot").length).toBe(1);
    expect(wrapper.get("figure").attributes("aria-label")).toBe("Requests (count). Active: 3 count · Queued: 2 count");
    wrapper.unmount();
  });

  test("says so when the window has no samples instead of drawing a flat line", async () => {
    const { ctx } = makeContext();
    const wrapper = mountWith(TimeSeriesChart, ctx, {
      props: { title: "Decode throughput", unit: "tok/s", t, series: [{ label: "Committed tokens", values: [null, null, null, null] }] },
      attachTo: document.body,
    });
    await flush();
    expect(wrapper.text()).toContain("No samples in this window");
    expect(wrapper.get("figure").attributes("aria-label")).toContain("Committed tokens: N/A");
    wrapper.unmount();
  });

  test("renders with an empty time axis", async () => {
    const { ctx } = makeContext();
    const wrapper = mountWith(TimeSeriesChart, ctx, {
      props: { title: "Power draw", unit: "W", t: [], series: [{ label: "Power", values: [] }] },
      attachTo: document.body,
    });
    await flush();
    expect(wrapper.text()).toContain("No samples in this window");
    wrapper.unmount();
  });
});
