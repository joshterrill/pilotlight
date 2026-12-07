import { flush, jsonResponse, makeContext, mountWith } from "../../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API } from "@lab/contracts";
import { modelPlan } from "../../test/fixtures.ts";

const { default: PlanModal } = await import("./PlanModal.vue");

const queued = { job_id: "j-9", state: "queued", type: "model_download", status_url: "/api/v1/jobs/j-9" };

function mountPlan(plan = modelPlan()) {
  const env = makeContext((call) => (call.path === API.modelsDownload ? jsonResponse(queued, 202) : undefined));
  const wrapper = mountWith(PlanModal, env.ctx, { props: { plan } });
  return { ...env, wrapper };
}

describe("model plan modal", () => {
  test("shows the immutable revision, license, storage and readiness without overpromising", () => {
    const { wrapper } = mountPlan();
    expect(wrapper.get("[data-testid='plan-revision']").text()).toBe("b9ce18a6887e18c089fdea8509a33e63429a3300");
    const text = wrapper.text();
    expect(text).toContain("nvidia-open-model-agreement");
    expect(text).toContain("30 files");
    expect(text).toContain("95.2 GiB");
    expect(text).toContain("110.0 GiB");
    expect(wrapper.get("[data-testid='plan-fits']").text()).toContain("Unknown");
    expect(text).toContain("No cost estimate");
    expect(text).not.toContain("$");
  });

  test("download support and load support are reported separately, with the blockers", () => {
    const { wrapper } = mountPlan();
    expect(wrapper.get("[data-testid='plan-download-supported']").text()).toBe("Yes");
    expect(wrapper.get("[data-testid='plan-load-supported']").text()).toBe("No");
    expect(wrapper.get("[data-testid='plan-blockers']").text()).toContain("Offline load from a pinned snapshot is unverified");
    expect(wrapper.get("[data-testid='plan-warnings']").text()).toContain("Disk headroom is unknown");
  });

  test("download needs the license acceptance and the paid-GPU acknowledgement", async () => {
    const { wrapper, calls } = mountPlan();
    const submit = wrapper.get("[data-testid='confirm-submit']");
    expect(submit.attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='plan-wake-label']").text()).toContain("starts the paid GPU");

    await wrapper.get("[data-testid='plan-accept-license']").setValue(true);
    expect(submit.attributes("disabled")).toBeDefined();
    await wrapper.get("[data-testid='plan-confirm-wake']").setValue(true);
    expect(submit.attributes("disabled")).toBeUndefined();

    await submit.trigger("click");
    await flush();
    const download = calls.find((c) => c.path === API.modelsDownload)!;
    expect(download.body).toEqual({ plan_id: "plan-12345678", accept_license: true, confirm_wake: true });
    expect(wrapper.emitted("queued")![0]).toEqual([queued]);
  });

  test("no license checkbox when the plan does not require acceptance", async () => {
    const { wrapper, calls } = mountPlan(modelPlan({ requires_license_acceptance: false, will_wake_gpu: false }));
    expect(wrapper.find("[data-testid='plan-accept-license']").exists()).toBe(false);
    expect(wrapper.get("[data-testid='plan-wake-label']").text()).not.toContain("starts the paid GPU");
    await wrapper.get("[data-testid='plan-confirm-wake']").setValue(true);
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    expect(calls.find((c) => c.path === API.modelsDownload)!.body).toEqual({ plan_id: "plan-12345678", confirm_wake: true });
  });

  test("a plan that cannot be downloaded cannot be submitted", async () => {
    const { wrapper } = mountPlan(modelPlan({ download_supported: false, requires_license_acceptance: false, blockers: ["Unsafe pickle weights"] }));
    await wrapper.get("[data-testid='plan-confirm-wake']").setValue(true);
    expect(wrapper.get("[data-testid='confirm-submit']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='plan-download-supported']").text()).toBe("No");
  });

  test("shows a server cost estimate and a known fit when provided", () => {
    const plan = modelPlan({ estimated_gpu_cost_usd: 4.2 });
    plan.disk = { required_bytes: 110 * 1024 ** 3, free_bytes: 900 * 1024 ** 3, reserve_bytes: 102 * 1024 ** 3, fits: true, inventory_stale: false };
    const { wrapper } = mountPlan(plan);
    expect(wrapper.get("[data-testid='plan-fits']").text()).toContain("Yes");
    expect(wrapper.text()).toContain("$4.20");
  });

  test("cancel emits close and sends nothing", async () => {
    const { wrapper, calls } = mountPlan();
    await wrapper.get("[data-testid='confirm-cancel']").trigger("click");
    expect(wrapper.emitted("close")).toBeTruthy();
    expect(calls.length).toBe(0);
  });
});
