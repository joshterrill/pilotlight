import { flush, flushPromises, jsonResponse, makeContext, mountWith, type Handler } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API } from "@lab/contracts";
import { settings } from "../test/fixtures.ts";

const { default: SettingsPage } = await import("./SettingsPage.vue");

async function mountSettings(extra: Handler = () => undefined, initial = settings()) {
  const env = makeContext((call) => {
    const custom = extra(call);
    if (custom) return custom;
    if (call.method === "GET" && call.path === API.settings) return jsonResponse(initial);
    return undefined;
  });
  const wrapper = mountWith(SettingsPage, env.ctx);
  await flushPromises();
  await flush();
  return { ...env, wrapper };
}

describe("settings page", () => {
  test("refresh interval offers exactly the four options and applies immediately", async () => {
    const { wrapper, ctx, storage } = await mountSettings();
    const select = wrapper.get("[data-testid='settings-refresh']");
    expect(wrapper.findAll("[data-testid='settings-refresh'] option").map((o) => o.attributes("value"))).toEqual(["5", "15", "30", "60"]);
    await select.setValue("30");
    expect(ctx.state.refreshSeconds).toBe(30);
    expect(ctx.pollers.intervalSeconds).toBe(30);
    expect(storage["lab.refreshSeconds"]).toBe("30");
  });

  test("the idle policy is displayed read-only and points at deployment configuration", async () => {
    const { wrapper } = await mountSettings();
    const policy = wrapper.get("[data-testid='idle-policy']");
    expect(policy.text()).toContain("900 seconds");
    expect(policy.text()).toContain("deployment configuration");
    expect(policy.findAll("input, select, button").length).toBe(0);
  });

  test("secrets show presence only", async () => {
    const { wrapper } = await mountSettings();
    const secrets = wrapper.get("[data-testid='secrets']").text();
    expect(secrets).toContain("hf_token");
    expect(secrets).toContain("Present");
    expect(secrets).toContain("tavily_api_key");
    expect(secrets).toContain("Not set");
    expect(wrapper.findAll("input[type='password']").length).toBe(0);
  });

  test("an unset hard budget is called out prominently", async () => {
    const { wrapper } = await mountSettings();
    expect(wrapper.get("[data-testid='budget-unset']").text()).toContain("No hard GPU budget is set");
    const configured = await mountSettings(undefined, settings({ gpu_budget_hard_limit_usd: 250 }));
    expect(configured.wrapper.find("[data-testid='budget-unset']").exists()).toBe(false);
    expect((configured.wrapper.get("[data-testid='settings-budget-hard']").element as HTMLInputElement).value).toBe("250");
  });

  test("shows version, service health and runbooks without inventing health", async () => {
    const { wrapper } = await mountSettings();
    const text = wrapper.text();
    expect(text).toContain("0.1.0");
    expect(text).toContain("abc1234");
    expect(text).toContain("cat-1234");
    expect(text).toContain("docs/operations.md");
    expect(wrapper.get("[data-testid='service-lab-control']").text()).toContain("Healthy");
    expect(wrapper.get("[data-testid='service-lab-search']").text()).toContain("Unknown");
  });

  test("saving sends the editable preferences and adopts the saved timezone", async () => {
    const { wrapper, calls, ctx } = await mountSettings((call) =>
      call.method === "PUT" ? jsonResponse(settings({ timezone: "Europe/Berlin", gpu_budget_hard_limit_usd: 300, search_provider: "exa" })) : undefined,
    );
    expect(ctx.state.timeZone).toBe("America/Los_Angeles");
    await wrapper.get("[data-testid='settings-timezone']").setValue("Europe/Berlin");
    await wrapper.get("[data-testid='settings-budget-hard']").setValue("300");
    await wrapper.get("[data-testid='settings-budget-soft']").setValue("50, 90");
    await wrapper.get("[data-testid='settings-search-provider']").setValue("exa");
    await wrapper.get("[data-testid='settings-keepalive']").setValue("1800");
    await wrapper.get("[data-testid='settings-form']").trigger("submit");
    await flushPromises();

    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.path).toBe(API.settings);
    expect(put.body).toEqual({
      refresh_interval_seconds: 15,
      timezone: "Europe/Berlin",
      gpu_budget_hard_limit_usd: 300,
      gpu_budget_soft_thresholds_percent: [50, 90],
      search_provider: "exa",
      keep_alive_default_seconds: 1800,
    });
    expect(ctx.state.timeZone).toBe("Europe/Berlin");
    expect(wrapper.get("[data-testid='settings-saved']").text()).toContain("Saved");
  });

  test("an empty hard budget saves as null (disabled), never as zero", async () => {
    const { wrapper, calls } = await mountSettings((call) => (call.method === "PUT" ? jsonResponse(settings()) : undefined), settings({ gpu_budget_hard_limit_usd: 250 }));
    await wrapper.get("[data-testid='settings-budget-hard']").setValue("");
    await wrapper.get("[data-testid='settings-form']").trigger("submit");
    await flushPromises();
    expect((calls.find((c) => c.method === "PUT")!.body as { gpu_budget_hard_limit_usd: unknown }).gpu_budget_hard_limit_usd).toBeNull();
  });

  test("invalid values are reported and not sent", async () => {
    const { wrapper, calls } = await mountSettings();
    await wrapper.get("[data-testid='settings-budget-soft']").setValue("50, 180");
    await wrapper.get("[data-testid='settings-form']").trigger("submit");
    await flush();
    expect(wrapper.get("[data-testid='settings-error']").text()).toContain("1 to 100");

    await wrapper.get("[data-testid='settings-budget-soft']").setValue("50, 80");
    await wrapper.get("[data-testid='settings-timezone']").setValue("Not A Zone!");
    await wrapper.get("[data-testid='settings-form']").trigger("submit");
    await flush();
    expect(wrapper.get("[data-testid='settings-error']").text()).toContain("timezone");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  test("a load failure shows an error with retry", async () => {
    const { wrapper } = await mountSettings((call) =>
      call.path === API.settings ? jsonResponse({ code: "internal", message: "settings unavailable", request_id: "r", retryable: true }, 500) : undefined,
    );
    expect(wrapper.get("[role='alert']").text()).toContain("settings unavailable");
  });
});
