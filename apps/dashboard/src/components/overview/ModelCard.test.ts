import { makeContext, mountWith } from "../../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { statusRunningIdle, statusStopped } from "../../test/fixtures.ts";

const { default: ModelCard } = await import("./ModelCard.vue");
const stubs = { RouterLink: { template: "<a><slot /></a>" } };

describe("active model card", () => {
  test("a stopped GPU has no loaded model; desired and last-loaded are shown separately", () => {
    const { ctx } = makeContext();
    const wrapper = mountWith(ModelCard, ctx, { props: { status: statusStopped() }, global: { stubs } });
    expect(wrapper.get("[data-testid='loaded-model']").text()).toBe("None");
    expect(wrapper.get("[data-testid='desired-model']").text()).toContain("qwen-flash-primary");
    expect(wrapper.get("[data-testid='desired-model']").text()).toContain("b9ce18a6");
    expect(wrapper.get("[data-testid='last-loaded-model']").text()).toContain("nvidia/Qwen3.8-Flash-Next-FP4-Local");
    expect(wrapper.find("[data-testid='model-epoch']").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("GiB");
  });

  test("a loaded model shows identity, limits and honest capability states", () => {
    const { ctx } = makeContext();
    const wrapper = mountWith(ModelCard, ctx, { props: { status: statusRunningIdle() }, global: { stubs } });
    const loaded = wrapper.get("[data-testid='loaded-model']").text();
    expect(loaded).toContain("nvidia/Qwen3.8-Flash-Next-FP4-Local");
    expect(wrapper.get("[data-testid='model-epoch']").text()).toBe("3");
    const text = wrapper.text();
    expect(text).toContain("b9ce18a6");
    expect(text).toContain("32,768 tokens");
    expect(text).toContain("8,192 tokens");
    expect(text).toContain("88.0 GiB");
    expect(wrapper.get("[data-testid='cap-tools']").text()).toBe("Verified");
    expect(wrapper.get("[data-testid='cap-reasoning']").text()).toBe("Unverified");
    expect(wrapper.get("[data-testid='cap-images']").text()).toBe("Not supported");
    expect(wrapper.get("[data-testid='model-host-ram']").text()).toBe("N/A");
  });

  test("shows the last startup error when there is one", () => {
    const { ctx } = makeContext();
    const status = statusStopped({ last_model_error: { code: "oom", message: "CUDA out of memory during load", at: "2026-12-06T19:00:00Z" } });
    const wrapper = mountWith(ModelCard, ctx, { props: { status }, global: { stubs } });
    expect(wrapper.get("[data-testid='model-error']").text()).toContain("CUDA out of memory during load");
  });
});
