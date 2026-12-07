import { flush, flushPromises, jsonResponse, makeContext, mountWith, type Handler } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API, LOG_SERVICES } from "@lab/contracts";
import { logs } from "../test/fixtures.ts";

const { default: LogsPage } = await import("./LogsPage.vue");

async function mountLogs(handler: Handler = (call) => (call.path === API.logs ? jsonResponse(logs()) : undefined)) {
  const env = makeContext(handler);
  const wrapper = mountWith(LogsPage, env.ctx);
  await flushPromises();
  await flush();
  return { ...env, wrapper };
}

const logCalls = (calls: { path: string; url: string }[]) => calls.filter((c) => c.path === API.logs).map((c) => c.url);

describe("logs page", () => {
  test("offers only the allowlisted services and loads the first one on open", async () => {
    const { wrapper, calls } = await mountLogs();
    expect(wrapper.findAll("[data-testid='logs-service'] option").map((o) => o.attributes("value"))).toEqual([...LOG_SERVICES]);
    expect(logCalls(calls)).toEqual([`${API.logs}?service=control&limit=200`]);
    expect(wrapper.findAll("input[type='text'], textarea").length).toBe(0);
  });

  test("log lines are rendered as text, never as markup", async () => {
    const { wrapper } = await mountLogs();
    const lines = wrapper.get("[data-testid='logs-lines']");
    expect(lines.findAll("li").length).toBe(2);
    expect(lines.text()).toContain("idle decision reason=idle_timeout");
    expect(lines.text()).toContain("<script>alert('x')</script> token=[REDACTED]");
    expect(lines.find("script").exists()).toBe(false);
    expect(lines.text()).toContain("2026-12-06 19:56:00 UTC");
  });

  test("cached logs are labelled as cached with their capture time; live logs as live", async () => {
    const cached = await mountLogs();
    const label = cached.wrapper.get("[data-testid='logs-source']").text();
    expect(label).toContain("Cached");
    expect(label).toContain("2026-12-06 19:57:00 UTC");
    expect(label).not.toContain("Live");

    const live = await mountLogs((call) => (call.path === API.logs ? jsonResponse(logs({ source: "live", cached_at: null })) : undefined));
    expect(live.wrapper.get("[data-testid='logs-source']").text()).toBe("Live");
  });

  test("changing service or level reloads from the start with those filters", async () => {
    const { wrapper, calls } = await mountLogs();
    await wrapper.get("[data-testid='logs-service']").setValue("supervisor");
    await flushPromises();
    await wrapper.get("[data-testid='logs-level']").setValue("error");
    await flushPromises();
    expect(logCalls(calls).slice(1)).toEqual([`${API.logs}?service=supervisor&limit=200`, `${API.logs}?service=supervisor&level=error&limit=200`]);
  });

  test("older lines are fetched with the cursor and appended, bounded per request", async () => {
    const { wrapper, calls } = await mountLogs((call) => {
      if (call.path !== API.logs) return undefined;
      return call.url.includes("cursor=cursor-2")
        ? jsonResponse(logs({ lines: [{ at: null, level: "debug", message: "older line" }], next_cursor: null }))
        : jsonResponse(logs());
    });
    await wrapper.get("[data-testid='logs-more']").trigger("click");
    await flushPromises();
    expect(logCalls(calls).at(-1)).toBe(`${API.logs}?service=control&cursor=cursor-2&limit=200`);
    expect(wrapper.get("[data-testid='logs-lines']").findAll("li").length).toBe(3);
    expect(wrapper.find("[data-testid='logs-more']").exists()).toBe(false);
  });

  test("viewing logs is on demand: nothing is requested until the operator acts again", async () => {
    const { calls, clock } = await mountLogs();
    await clock.advance(600_000);
    expect(logCalls(calls).length).toBe(1);
  });

  test("failures and empty logs have explicit states", async () => {
    const failed = await mountLogs((call) =>
      call.path === API.logs ? jsonResponse({ code: "unavailable", message: "journal not readable", request_id: "r", retryable: true }, 503) : undefined,
    );
    expect(failed.wrapper.get("[role='alert']").text()).toContain("journal not readable");

    const empty = await mountLogs((call) => (call.path === API.logs ? jsonResponse(logs({ lines: [], next_cursor: null })) : undefined));
    expect(empty.wrapper.text()).toContain("No log lines");
  });
});
