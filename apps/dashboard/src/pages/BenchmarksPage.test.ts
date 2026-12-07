import { flush, flushPromises, jsonResponse, makeContext, mountWith, type Handler } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API } from "@lab/contracts";
import { benchmarkResult, catalog, catalogProfile, costs, statusStopped } from "../test/fixtures.ts";
import { benchmarksToCsv, benchmarksToMarkdown } from "../lib/export.ts";

const { default: BenchmarksPage } = await import("./BenchmarksPage.vue");
const stubs = { RouterLink: { template: "<a><slot /></a>" } };

const enabled = catalogProfile({ id: "gguf-baseline", enabled: true, blockers: [], engine: "llamacpp" });
const results = [
  benchmarkResult(),
  benchmarkResult({
    benchmark_id: "b2",
    workload: "tool_calling",
    decode_tokens_per_second: { median: null, p95: null, min: null, max: null },
    ttft_seconds: { p50: null, p95: null },
    target_met: null,
    tool_calls_correct: 9,
    tool_calls_total: 10,
  }),
];

async function mountBench(options: { profiles?: ReturnType<typeof catalogProfile>[]; items?: typeof results; extra?: Handler; props?: Record<string, unknown> } = {}) {
  const saved: { name: string; type: string; text: string }[] = [];
  const env = makeContext((call) => {
    const custom = options.extra?.(call);
    if (custom) return custom;
    if (call.method !== "GET") return undefined;
    if (call.path === API.modelsCatalog) return jsonResponse(catalog(options.profiles ?? [catalogProfile(), enabled]));
    if (call.path === API.benchmarks) return jsonResponse({ items: options.items ?? results });
    if (call.path === API.costs) return jsonResponse(costs());
    if (call.path === API.status) return jsonResponse(statusStopped());
    return undefined;
  });
  const wrapper = mountWith(BenchmarksPage, env.ctx, {
    props: { save: (name: string, type: string, text: string) => saved.push({ name, type, text }), ...options.props },
    global: { stubs },
  });
  await flushPromises();
  await flush();
  return { ...env, wrapper, saved };
}

describe("benchmarks page", () => {
  test("only enabled, verified profiles can be benchmarked", async () => {
    const { wrapper } = await mountBench();
    const options = wrapper.findAll("[data-testid='bench-profile'] option").map((o) => o.attributes("value"));
    expect(options).toEqual(["gguf-baseline"]);
    expect(wrapper.text()).toContain("Concurrency 1");
  });

  test("with no enabled profile the form is unavailable and says why", async () => {
    const { wrapper } = await mountBench({ profiles: [catalogProfile()] });
    expect(wrapper.get("[data-testid='bench-start']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='bench-unavailable']").text()).toContain("No enabled profile");
  });

  test("starting needs the cost acknowledgement and sends exactly the chosen plan", async () => {
    const { wrapper, calls } = await mountBench({
      extra: (call) =>
        call.method === "POST" && call.path === API.benchmarks
          ? jsonResponse({ job_id: "j-b", state: "queued", type: "benchmark", status_url: "/api/v1/jobs/j-b" }, 202)
          : undefined,
    });
    const start = wrapper.get("[data-testid='bench-start']");
    expect(start.attributes("disabled")).toBeDefined();
    const warning = wrapper.get("[data-testid='bench-cost-warning']").text();
    expect(warning).toContain("starts the paid GPU");
    expect(warning).toContain("cannot be estimated");
    expect(warning).not.toContain("$");

    await wrapper.get("[data-testid='bench-workload']").setValue("long_coding");
    await wrapper.get("[data-testid='bench-repetitions']").setValue("10");
    await wrapper.get("[data-testid='bench-cache']").setValue("cold");
    await wrapper.get("[data-testid='bench-confirm-cost']").setValue(true);
    await start.trigger("click");
    await flush();

    const post = calls.find((c) => c.method === "POST" && c.path === API.benchmarks)!;
    expect(post.body).toEqual({ profile_id: "gguf-baseline", workload: "long_coding", repetitions: 10, cache: "cold", confirm_cost: true });
    expect(wrapper.get("[data-testid='bench-queued']").text()).toContain("j-b");
  });

  test("optional context, output and reasoning are sent only when set, and bounds are enforced", async () => {
    const { wrapper, calls } = await mountBench({
      extra: (call) =>
        call.method === "POST" ? jsonResponse({ job_id: "j-c", state: "queued", type: "benchmark", status_url: "/x" }, 202) : undefined,
    });
    await wrapper.get("[data-testid='bench-confirm-cost']").setValue(true);
    await wrapper.get("[data-testid='bench-repetitions']").setValue("50");
    expect(wrapper.get("[data-testid='bench-start']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='bench-error']").text()).toContain("1 to 20");

    await wrapper.get("[data-testid='bench-repetitions']").setValue("5");
    await wrapper.get("[data-testid='bench-context']").setValue("65536");
    await wrapper.get("[data-testid='bench-max-output']").setValue("2048");
    await wrapper.get("[data-testid='bench-reasoning']").setValue("medium");
    await wrapper.get("[data-testid='bench-start']").trigger("click");
    await flush();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({
      profile_id: "gguf-baseline",
      workload: "short_mixed",
      repetitions: 5,
      cache: "warm",
      confirm_cost: true,
      context_tokens: 65536,
      max_output_tokens: 2048,
      reasoning: "medium",
    });
  });

  test("the profile passed from another page is preselected when it is enabled", async () => {
    const second = catalogProfile({ id: "qwen-small-fast", enabled: true, blockers: [] });
    const { wrapper } = await mountBench({ profiles: [enabled, second], props: { initialProfile: "qwen-small-fast" } });
    expect((wrapper.get("[data-testid='bench-profile']").element as HTMLSelectElement).value).toBe("qwen-small-fast");
  });

  test("history shows measured values with units and N/A for anything not measured", async () => {
    const { wrapper } = await mountBench();
    const measured = wrapper.get("[data-testid='bench-row-b1']").text();
    expect(measured).toContain("104.2 tok/s");
    expect(measured).toContain("0.42s");
    expect(measured).toContain("80%");
    expect(measured).toContain("Yes");
    expect(measured).toContain("b9ce18a6");
    expect(measured).toContain("g7e.8xlarge");

    const unmeasured = wrapper.get("[data-testid='bench-row-b2']");
    expect(unmeasured.get("[data-testid='bench-decode']").text()).toContain("N/A");
    expect(unmeasured.get("[data-testid='bench-target']").text()).toContain("Not measured");
    expect(unmeasured.text()).toContain("9 / 10");
    expect(wrapper.text()).toContain("single-stream");
  });

  test("exports the fetched results as JSON, CSV and Markdown", async () => {
    const { wrapper, saved } = await mountBench();
    await wrapper.get("[data-testid='export-json']").trigger("click");
    await wrapper.get("[data-testid='export-csv']").trigger("click");
    await wrapper.get("[data-testid='export-md']").trigger("click");
    expect(saved.map((s) => s.type)).toEqual(["application/json", "text/csv", "text/markdown"]);
    expect(saved.map((s) => s.name.split(".").pop())).toEqual(["json", "csv", "md"]);
    expect(JSON.parse(saved[0]!.text)).toEqual(results);
    expect(saved[1]!.text).toBe(benchmarksToCsv(results));
    expect(saved[2]!.text).toBe(benchmarksToMarkdown(results));
  });

  test("export is unavailable with no results", async () => {
    const { wrapper } = await mountBench({ items: [] });
    for (const id of ["export-json", "export-csv", "export-md"]) {
      expect(wrapper.get(`[data-testid='${id}']`).attributes("disabled")).toBeDefined();
    }
    expect(wrapper.text()).toContain("No benchmark results yet");
  });
});
