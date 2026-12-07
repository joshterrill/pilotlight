import { flush, flushPromises, jsonResponse, makeContext, mountWith, type Handler } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API, apiPath } from "@lab/contracts";
import { job, jobDetail } from "../test/fixtures.ts";

const { default: JobsPage } = await import("./JobsPage.vue");
const stubs = { RouterLink: { props: ["to"], template: "<a :data-to='JSON.stringify(to)'><slot /></a>" } };

const running = job();
const done = job({
  job_id: "33333333-3333-4333-8333-333333333333",
  type: "benchmark",
  state: "failed",
  created_at: "2026-12-05T10:00:00Z",
  started_at: "2026-12-05T10:00:05Z",
  finished_at: "2026-12-05T10:05:05Z",
  duration_seconds: 300,
  progress: null,
  error: { code: "engine_oom", message: "CUDA out of memory" },
  cancelable: false,
});

async function mountJobs(extra: Handler = () => undefined, items = [running, done], nextCursor: string | null = null) {
  const env = makeContext((call) => {
    const custom = extra(call);
    if (custom) return custom;
    if (call.method === "GET" && call.path === API.jobs) return jsonResponse({ items, next_cursor: nextCursor });
    return undefined;
  });
  const wrapper = mountWith(JobsPage, env.ctx, { global: { stubs } });
  await flushPromises();
  await flush();
  return { ...env, wrapper };
}

const rowIds = (wrapper: Awaited<ReturnType<typeof mountJobs>>["wrapper"]) =>
  wrapper.findAll("tr[data-testid^='job-row-']").map((r) => r.attributes("data-testid")!.replace("job-row-", ""));

describe("jobs page", () => {
  test("lists jobs with type, owner, state, model and real progress", async () => {
    const { wrapper } = await mountJobs();
    const row = wrapper.get(`[data-testid='job-row-${running.job_id}']`).text();
    expect(row).toContain("model download");
    expect(row).toContain("op@example.com");
    expect(row).toContain("running");
    expect(row).toContain("nvidia/Qwen3.8-Flash-Next-FP4-Local");
    expect(row).toContain("10.0 GiB");
    expect(row).toContain("250.0 MiB/s");
    expect(row).toContain("total size unknown");
    expect(row).not.toContain("%");
    expect(wrapper.get(`[data-testid='job-row-${running.job_id}']`).find("progress").exists()).toBe(false);

    const failed = wrapper.get(`[data-testid='job-row-${done.job_id}']`).text();
    expect(failed).toContain("5m 00s");
    expect(failed).toContain("CUDA out of memory");
  });

  test("a percentage appears only when the server reports both done and total bytes", async () => {
    const half = job({ progress: { phase: "downloading", bytes_done: 50 * 1024 ** 3, bytes_total: 100 * 1024 ** 3, bytes_per_second: 1024 ** 2, eta_seconds: 51200 } });
    const { wrapper } = await mountJobs(undefined, [half]);
    const row = wrapper.get(`[data-testid='job-row-${half.job_id}']`);
    expect(row.text()).toContain("50.0 GiB of 100.0 GiB (50%)");
    expect(row.text()).toContain("14h 13m 20s left");
    expect(row.find("progress").attributes("value")).toBe("0.5");
  });

  test("sorts by creation time, newest first by default, and toggles", async () => {
    const { wrapper } = await mountJobs();
    expect(rowIds(wrapper)).toEqual([running.job_id, done.job_id]);
    await wrapper.get("[data-testid='sort-created_at']").trigger("click");
    expect(rowIds(wrapper)).toEqual([done.job_id, running.job_id]);
    expect(wrapper.get("[data-testid='sort-created_at']").element.closest("th")!.getAttribute("aria-sort")).toBe("ascending");
  });

  test("filters are sent to the server", async () => {
    const { wrapper, calls } = await mountJobs();
    await wrapper.get("[data-testid='jobs-filter-state']").setValue("failed");
    await flush();
    expect(calls.filter((c) => c.path === API.jobs).at(-1)!.url).toBe(`${API.jobs}?state=failed&limit=50`);
    await wrapper.get("[data-testid='jobs-filter-type']").setValue("benchmark");
    await flush();
    expect(calls.filter((c) => c.path === API.jobs).at(-1)!.url).toBe(`${API.jobs}?state=failed&type=benchmark&limit=50`);
  });

  test("cancel asks first, then posts a cooperative cancel; finished jobs cannot be cancelled", async () => {
    const { wrapper, calls } = await mountJobs((call) =>
      call.path === apiPath.jobCancel(running.job_id) ? jsonResponse({ ...running, state: "cancel_requested" }) : undefined,
    );
    expect(wrapper.find(`[data-testid='job-cancel-${done.job_id}']`).exists()).toBe(false);

    await wrapper.get(`[data-testid='job-cancel-${running.job_id}']`).trigger("click");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(wrapper.get("[role='dialog']").text()).toContain("partial files are kept");
    await wrapper.get("[data-testid='confirm-submit']").trigger("click");
    await flush();
    const cancel = calls.find((c) => c.method === "POST")!;
    expect(cancel.path).toBe(apiPath.jobCancel(running.job_id));
  });

  test("retry is a link to start a new approved job, never an automatic re-run", async () => {
    const { wrapper, calls } = await mountJobs();
    const retry = wrapper.get(`[data-testid='job-retry-${done.job_id}']`);
    expect(retry.attributes("data-to")).toContain("/benchmarks");
    expect(wrapper.find(`[data-testid='job-retry-${running.job_id}']`).exists()).toBe(false);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  test("details show the event timeline as plain text and keep polling the job", async () => {
    const { wrapper, calls, clock } = await mountJobs((call) =>
      call.path === apiPath.job(running.job_id) ? jsonResponse(jobDetail()) : undefined,
    );
    await wrapper.get(`[data-testid='job-open-${running.job_id}']`).trigger("click");
    await flushPromises();
    await flush();

    const events = wrapper.get("[data-testid='job-events']");
    expect(events.findAll("li").length).toBe(2);
    expect(events.text()).toContain("Job accepted");
    expect(events.text()).toContain("Retrying shard 3 <b>after</b> timeout");
    expect(events.find("b").exists()).toBe(false);

    const before = calls.filter((c) => c.path === apiPath.job(running.job_id)).length;
    await clock.advance(15_000);
    expect(calls.filter((c) => c.path === apiPath.job(running.job_id)).length).toBe(before + 1);

    await wrapper.get("[data-testid='job-detail-close']").trigger("click");
    await clock.advance(60_000);
    expect(calls.filter((c) => c.path === apiPath.job(running.job_id)).length).toBe(before + 1);
  });

  test("older pages are loaded with the cursor and appended", async () => {
    const older = job({ job_id: "44444444-4444-4444-8444-444444444444", created_at: "2026-11-01T00:00:00Z", state: "succeeded", cancelable: false, progress: null });
    const { wrapper, calls } = await mountJobs(
      (call) => (call.path === API.jobs && call.url.includes("cursor=c2") ? jsonResponse({ items: [older], next_cursor: null }) : undefined),
      [running, done],
      "c2",
    );
    await wrapper.get("[data-testid='jobs-more']").trigger("click");
    await flushPromises();
    expect(calls.at(-1)!.url).toBe(`${API.jobs}?cursor=c2&limit=50`);
    expect(rowIds(wrapper)).toEqual([running.job_id, done.job_id, older.job_id]);
    expect(wrapper.find("[data-testid='jobs-more']").exists()).toBe(false);
  });

  test("an empty history has an explicit empty state", async () => {
    const { wrapper } = await mountJobs(undefined, []);
    expect(wrapper.text()).toContain("No jobs");
    expect(wrapper.find("table").exists()).toBe(false);
  });
});
