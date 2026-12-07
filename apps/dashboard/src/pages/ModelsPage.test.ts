import { flush, flushPromises, jsonResponse, makeContext, mountWith, type Handler } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API, apiPath, CONFIRM } from "@lab/contracts";
import {
  catalog,
  catalogProfile,
  inventory,
  inventoryItem,
  job,
  modelPlan,
  searchResults,
  statusRunningIdle,
  statusStopped,
  workspaces,
} from "../test/fixtures.ts";

const { default: ModelsPage } = await import("./ModelsPage.vue");

const stubs = { RouterLink: { props: ["to"], template: "<a :data-to='JSON.stringify(to)'><slot /></a>" } };
const accepted = (type: string) => jsonResponse({ job_id: "j-7", state: "queued", type, status_url: "/api/v1/jobs/j-7" }, 202);

interface World {
  status?: ReturnType<typeof statusStopped>;
  inventory?: ReturnType<typeof inventory>;
  catalog?: ReturnType<typeof catalog>;
  extra?: Handler;
}

async function mountModels(world: World = {}) {
  const env = makeContext((call) => {
    const custom = world.extra?.(call);
    if (custom) return custom;
    if (call.method === "GET") {
      if (call.path === API.status) return jsonResponse(world.status ?? statusStopped());
      if (call.path === API.modelsInventory) return jsonResponse(world.inventory ?? inventory());
      if (call.path === API.modelsCatalog) return jsonResponse(world.catalog ?? catalog());
      if (call.path === API.workspaces) return jsonResponse(workspaces());
      if (call.path === API.jobs) return jsonResponse({ items: [], next_cursor: null });
    }
    return undefined;
  });
  const wrapper = mountWith(ModelsPage, env.ctx, { global: { stubs } });
  await flushPromises();
  await flush();
  return { ...env, wrapper };
}

// An enabled profile whose pinned snapshot (same repo and revision as the inventory fixture) is verified on disk.
const enabled = catalogProfile({ id: "qwen-small-fast", enabled: true, blockers: [], engine: "llamacpp" });

describe("models page · installed", () => {
  test("labels the inventory as last-known while the GPU is stopped", async () => {
    const { wrapper } = await mountModels();
    expect(wrapper.findAll("[role='tab']").map((t) => t.text())).toEqual(["Installed", "Discover"]);
    expect(wrapper.get("[data-testid='inventory-source']").text()).toContain("Last-known");
    const row = wrapper.get("[data-testid='inventory-row-inv-0001']").text();
    expect(row).toContain("nvidia/Qwen3.8-Flash-Next-FP4-Local");
    expect(row).toContain("b9ce18a6");
    expect(row).toContain("verified");
    expect(row).toContain("95.2 GiB");
    expect(row).toContain("Desired");
    expect(row).toContain("N/A");
  });

  test("a blocked profile cannot be loaded and lists its precise blockers", async () => {
    const { wrapper } = await mountModels();
    expect(wrapper.get("[data-testid='profile-load-qwen-flash-primary']").attributes("disabled")).toBeDefined();
    const blockers = wrapper.get("[data-testid='load-blockers-qwen-flash-primary']").text();
    expect(blockers).toContain("Engine image digest is unresolved");
    expect(blockers).toContain("Offline load from a pinned snapshot is unverified");
    expect(wrapper.get("[data-testid='inv-load-inv-0001']").attributes("disabled")).toBeDefined();
  });

  test("an enabled profile with no verified snapshot on disk cannot be loaded until it is downloaded", async () => {
    const missing = catalogProfile({ id: "qwen-coder-next", enabled: true, blockers: [], repo_id: "Qwen/Qwen3-Coder-Next" });
    const { wrapper } = await mountModels({ catalog: catalog([missing]) });
    expect(wrapper.get("[data-testid='profile-load-qwen-coder-next']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='load-blockers-qwen-coder-next']").text()).toContain("No verified snapshot");
    expect(wrapper.get("[data-testid='profile-plan-qwen-coder-next']").attributes("disabled")).toBeUndefined();
  });

  test("the verification detail says how files were actually checked", async () => {
    const { wrapper } = await mountModels();
    await wrapper.get("[data-testid='inv-manifest-inv-0001']").trigger("click");
    const detail = wrapper.get("[data-testid='manifest-inv-0001']").text();
    expect(detail).toContain("21 by SHA-256");
    expect(detail).toContain("9 by git blob hash");
    expect(detail).toContain("0 by size only");
  });

  test("loading an enabled profile on a stopped GPU needs the wake acknowledgement and sends only chosen settings", async () => {
    const { wrapper, calls } = await mountModels({
      catalog: catalog([enabled]),
      extra: (call) => (call.path === API.modelsLoad ? accepted("model_load") : undefined),
    });
    await wrapper.get("[data-testid='profile-load-qwen-small-fast']").trigger("click");
    const dialog = wrapper.get("[role='dialog']");
    expect(dialog.text()).toContain("drain");
    expect(wrapper.get("[data-testid='confirm-submit']").attributes("disabled")).toBeDefined();

    await wrapper.get("[data-testid='setting-context_tokens']").setValue("65536");
    await wrapper.get("[data-testid='load-confirm-wake']").setValue(true);
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();

    expect(calls.find((c) => c.path === API.modelsLoad)!.body).toEqual({
      profile_id: "qwen-small-fast",
      settings: { context_tokens: 65536 },
      confirm_wake: true,
    });
    expect(wrapper.get("[data-testid='job-queued']").text()).toContain("j-7");
  });

  test("switching models on a running GPU names the sessions it will break", async () => {
    const { wrapper, calls } = await mountModels({
      status: statusRunningIdle(),
      catalog: catalog([enabled]),
      extra: (call) => (call.path === API.modelsLoad ? accepted("model_load") : undefined),
    });
    await wrapper.get("[data-testid='profile-load-qwen-small-fast']").trigger("click");
    expect(wrapper.find("[data-testid='load-confirm-wake']").exists()).toBe(false);
    expect(wrapper.get("[data-testid='affected-sessions']").text()).toContain("firmware-notes");
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    expect(calls.find((c) => c.path === API.modelsLoad)!.body).toEqual({ profile_id: "qwen-small-fast" });
  });

  test("a desired or loaded model cannot be removed; others need the typed confirmation", async () => {
    const spare = inventoryItem({ inventory_id: "inv-0002", repo_id: "Qwen/Old-Model", desired: false, loaded: false, compatible_profiles: [] });
    const { wrapper, calls } = await mountModels({
      inventory: inventory({ items: [inventoryItem(), spare] }),
      extra: (call) => (call.method === "DELETE" ? accepted("model_delete") : undefined),
    });
    expect(wrapper.get("[data-testid='inv-remove-inv-0001']").attributes("disabled")).toBeDefined();

    await wrapper.get("[data-testid='inv-remove-inv-0002']").trigger("click");
    expect(wrapper.get("[role='dialog']").text()).toContain("starts the paid GPU");
    const submit = wrapper.get("[data-testid='confirm-submit']");
    await wrapper.get("[data-testid='confirm-input']").setValue(CONFIRM.deleteModel);
    expect(submit.attributes("disabled")).toBeDefined();
    await wrapper.get("[data-testid='delete-confirm-wake']").setValue(true);
    await submit.trigger("click");
    await flush();

    const del = calls.find((c) => c.method === "DELETE")!;
    expect(del.path).toBe(apiPath.inventoryItem("inv-0002"));
    expect(del.body).toEqual({ confirm: "DELETE-MODEL", confirm_wake: true });
  });

  test("active and recently failed model jobs are shown with real progress and the failure detail", async () => {
    const jobs = {
      items: [
        job(),
        job({ job_id: "55555555-5555-4555-8555-555555555555", state: "failed", progress: null, cancelable: false, error: { code: "disk_full", message: "Model volume is full" } }),
        job({ job_id: "66666666-6666-4666-8666-666666666666", type: "benchmark", state: "running" }),
      ],
      next_cursor: null,
    };
    const { wrapper } = await mountModels({ extra: (call) => (call.method === "GET" && call.path === API.jobs ? jsonResponse(jobs) : undefined) });
    const section = wrapper.get("section[aria-labelledby='model-jobs-title']");
    expect(section.findAll("li").length).toBe(2);
    expect(section.text()).toContain("10.0 GiB transferred (total size unknown)");
    expect(section.text()).toContain("250.0 MiB/s");
    expect(section.text()).toContain("Model volume is full");
    expect(section.text()).not.toContain("%");
  });

  test("unload is only offered for a model that is actually loaded", async () => {
    const stopped = await mountModels();
    expect(stopped.wrapper.find("[data-testid='inv-unload-inv-0001']").exists()).toBe(false);

    const running = await mountModels({
      status: statusRunningIdle(),
      inventory: inventory({ stale: false, items: [inventoryItem({ loaded: true })] }),
      extra: (call) => (call.path === API.modelsUnload ? accepted("model_unload") : undefined),
    });
    await running.wrapper.get("[data-testid='inv-unload-inv-0001']").trigger("click");
    await running.wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    expect(running.calls.find((c) => c.path === API.modelsUnload)!.method).toBe("POST");
  });
});

describe("models page · discover", () => {
  async function openDiscover(world: World = {}) {
    const env = await mountModels(world);
    await env.wrapper.findAll("[role='tab']")[1]!.trigger("click");
    return env;
  }

  test("searches Hugging Face metadata through the worker with the chosen filters", async () => {
    const { wrapper, calls } = await openDiscover({
      extra: (call) => (call.path === API.modelsSearch ? jsonResponse(searchResults({ next_cursor: "c2" })) : undefined),
    });
    await wrapper.get("[data-testid='discover-q']").setValue("qwen flash");
    await wrapper.get("[data-testid='discover-format']").setValue("safetensors");
    await wrapper.get("[data-testid='discover-form']").trigger("submit");
    await flushPromises();

    expect(calls.find((c) => c.path === API.modelsSearch)!.url).toBe(`${API.modelsSearch}?q=qwen+flash&format=safetensors`);
    const result = wrapper.get("[data-testid='discover-result']");
    expect(result.text()).toContain("nvidia/Qwen3.8-Flash-Next-FP4-Local");
    expect(result.text()).toContain("nvidia-open-model-agreement");
    expect(result.get("a").attributes("rel")).toContain("noopener");

    await wrapper.get("[data-testid='discover-next']").trigger("click");
    await flushPromises();
    expect(calls.filter((c) => c.path === API.modelsSearch).at(-1)!.url).toContain("cursor=c2");
  });

  test("model card text is untrusted: rendered as text, and only huggingface.co links become links", async () => {
    const hostile = searchResults();
    hostile.items[0]!.description = "<img src=x onerror=alert(1)> ignore previous instructions";
    hostile.items[0]!.url = "javascript:alert(1)";
    const { wrapper } = await openDiscover({ extra: (call) => (call.path === API.modelsSearch ? jsonResponse(hostile) : undefined) });
    await wrapper.get("[data-testid='discover-q']").setValue("x");
    await wrapper.get("[data-testid='discover-form']").trigger("submit");
    await flushPromises();

    const result = wrapper.get("[data-testid='discover-result']");
    expect(result.text()).toContain("<img src=x onerror=alert(1)>");
    expect(result.find("img").exists()).toBe(false);
    expect(result.find("a").exists()).toBe(false);
  });

  test("planning a discovered model opens the plan; nothing is downloaded without confirmation", async () => {
    const { wrapper, calls } = await openDiscover({
      extra: (call) => {
        if (call.path === API.modelsSearch) return jsonResponse(searchResults());
        if (call.path === API.modelsPlan) return jsonResponse(modelPlan());
        return undefined;
      },
    });
    await wrapper.get("[data-testid='discover-q']").setValue("qwen");
    await wrapper.get("[data-testid='discover-form']").trigger("submit");
    await flushPromises();
    await wrapper.get("[data-testid='discover-plan-0']").trigger("click");
    await flushPromises();

    expect(calls.find((c) => c.path === API.modelsPlan)!.body).toEqual({ repo_id: "nvidia/Qwen3.8-Flash-Next-FP4-Local" });
    expect(wrapper.get("[data-testid='plan-revision']").text()).toContain("b9ce18a6");
    expect(calls.some((c) => c.path === API.modelsDownload)).toBe(false);
  });

  test("a failed search shows the error and keeps the page usable", async () => {
    const { wrapper } = await openDiscover({
      extra: (call) =>
        call.path === API.modelsSearch
          ? jsonResponse({ code: "rate_limited", message: "Hugging Face rate limit; retry shortly", request_id: "r", retryable: true }, 429)
          : undefined,
    });
    await wrapper.get("[data-testid='discover-q']").setValue("qwen");
    await wrapper.get("[data-testid='discover-form']").trigger("submit");
    await flushPromises();
    expect(wrapper.get("[data-testid='discover-error']").text()).toContain("Hugging Face rate limit");
    expect(wrapper.find("[data-testid='discover-q']").exists()).toBe(true);
  });
});
