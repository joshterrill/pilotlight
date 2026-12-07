import { beforeEach, describe, expect, test } from "bun:test";
import { ToolError } from "../lib/errors.ts";
import { testEnv } from "../lib/test-env.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";
import { webSearch } from "./search.ts";

let env: WorkspaceEnv;
beforeEach(() => {
  env = testEnv();
});

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fn, calls };
}

async function errorOf(p: Promise<unknown>): Promise<ToolError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a ToolError");
}

const searxngBody = {
  results: [
    { title: "First result", url: "https://example.com/one", content: "Snippet one about idle timers.", engine: "duckduckgo", score: 2.1 },
    { title: "T".repeat(500), url: "https://example.com/two", content: "S".repeat(2000), engine: "brave" },
    { title: "Not web", url: "javascript:alert(1)", content: "bad", engine: "x" },
    { title: "Third", url: "http://example.org/three", content: "Leaked Bearer abcdefghijklmnop123456 in snippet", engines: ["bing", "mojeek"] },
    { title: "Fourth", url: "https://example.org/four", content: "", engine: "bing" },
  ],
  unresponsive_engines: [
    ["google", "CAPTCHA"],
    ["qwant", "timeout"],
  ],
};

describe("SearXNG provider (default)", () => {
  test("returns ranked, bounded results with retrieval date and surfaces unresponsive engines", async () => {
    const { fn, calls } = fakeFetch(() => Response.json(searxngBody));
    const res = await webSearch(env, { query: "gpu idle timer", max_results: 3 }, { fetch: fn, env: { LAB_SEARXNG_URL: "http://127.0.0.1:8888" } });

    expect(calls).toHaveLength(1);
    const requested = new URL(calls[0]?.url ?? "");
    expect(`${requested.origin}${requested.pathname}`).toBe("http://127.0.0.1:8888/search");
    expect(requested.searchParams.get("q")).toBe("gpu idle timer");
    expect(requested.searchParams.get("format")).toBe("json");

    expect(res.provider).toBe("searxng");
    expect(res.cached).toBe(false);
    expect(Number.isNaN(Date.parse(res.retrieved_at))).toBe(false);
    expect(res.results.map((r) => [r.rank, r.url])).toEqual([
      [1, "https://example.com/one"],
      [2, "https://example.com/two"],
      [3, "http://example.org/three"],
    ]);
    expect(res.results[0]).toMatchObject({ title: "First result", snippet: "Snippet one about idle timers.", engine: "duckduckgo" });
    expect(res.results[1]?.title.length).toBeLessThanOrEqual(200);
    expect(res.results[1]?.snippet.length).toBeLessThanOrEqual(300);
    expect(res.results[2]?.snippet).toContain("[REDACTED]");
    expect(res.results[2]?.engine).toBe("bing");
    expect(res.unresponsive_engines).toEqual(["google: CAPTCHA", "qwant: timeout"]);
    expect(JSON.stringify(res).length).toBeLessThan(12_000);
  });

  test("an empty upstream answer stays empty; nothing is invented", async () => {
    const { fn } = fakeFetch(() => Response.json({ results: [], unresponsive_engines: [["google", "CAPTCHA"]] }));
    const res = await webSearch(env, { query: "nothing here" }, { fetch: fn, env: {} });
    expect(res.results).toEqual([]);
    expect(res.unresponsive_engines).toEqual(["google: CAPTCHA"]);
  });

  test("caches by query for the TTL and then refetches", async () => {
    let clock = 1_000_000;
    const { fn, calls } = fakeFetch(() => Response.json(searxngBody));
    const deps = { fetch: fn, env: { LAB_SEARCH_CACHE_TTL_SECONDS: "60" }, now: () => clock };
    const first = await webSearch(env, { query: "cache me" }, deps);
    const second = await webSearch(env, { query: "cache me" }, deps);
    expect(calls).toHaveLength(1);
    expect(second).toEqual({ ...first, cached: true });
    await webSearch(env, { query: "different query" }, deps);
    expect(calls).toHaveLength(2);
    clock += 61_000;
    expect((await webSearch(env, { query: "cache me" }, deps)).cached).toBe(false);
    expect(calls).toHaveLength(3);
  });

  test("upstream failures are structured errors and are not cached", async () => {
    const limited = fakeFetch(() => new Response("slow down", { status: 429 }));
    expect(await errorOf(webSearch(env, { query: "q1" }, { fetch: limited.fn, env: {} }))).toMatchObject({ code: "search_rate_limited", retryable: true });

    const broken = fakeFetch(() => new Response("boom", { status: 502 }));
    expect(await errorOf(webSearch(env, { query: "q2" }, { fetch: broken.fn, env: {} }))).toMatchObject({ code: "search_upstream_error", retryable: true });

    const forbidden = fakeFetch(() => new Response("json format disabled", { status: 403 }));
    expect(await errorOf(webSearch(env, { query: "q3" }, { fetch: forbidden.fn, env: {} }))).toMatchObject({ code: "search_upstream_error", retryable: false });

    const down = fakeFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    expect(await errorOf(webSearch(env, { query: "q4" }, { fetch: down.fn, env: {} }))).toMatchObject({ code: "search_unavailable", retryable: true });

    const garbage = fakeFetch(() => new Response("<html>not json</html>", { status: 200 }));
    expect(await errorOf(webSearch(env, { query: "q5" }, { fetch: garbage.fn, env: {} }))).toMatchObject({ code: "search_bad_response" });

    const recovered = fakeFetch(() => Response.json(searxngBody));
    expect((await webSearch(env, { query: "q1" }, { fetch: recovered.fn, env: {} })).cached).toBe(false);
  });

  test("empty-string settings (unset {env:NAME} references) fall back to the defaults", async () => {
    const { fn, calls } = fakeFetch(() => Response.json(searxngBody));
    const res = await webSearch(env, { query: "defaults" }, { fetch: fn, env: { LAB_SEARCH_PROVIDER: "", LAB_SEARXNG_URL: "", TAVILY_API_KEY: "", LAB_SEARCH_CACHE_TTL_SECONDS: "" } });
    expect(res.provider).toBe("searxng");
    expect(new URL(calls[0]?.url ?? "").origin).toBe("http://127.0.0.1:8888");
    expect((await webSearch(env, { query: "defaults" }, { fetch: fn, env: { LAB_SEARCH_CACHE_TTL_SECONDS: "" } })).cached).toBe(true);
  });

  test("validates arguments", async () => {
    const { fn, calls } = fakeFetch(() => Response.json(searxngBody));
    for (const args of [{ query: "" }, { query: "x".repeat(401) }, { query: "ok", max_results: 0 }, { query: "ok", max_results: 11 }]) {
      expect((await errorOf(webSearch(env, args, { fetch: fn, env: {} }))).code).toBe("invalid_argument");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("optional hosted providers (off unless selected and keyed)", () => {
  test("selecting a provider without its key fails clearly and makes no request", async () => {
    const { fn, calls } = fakeFetch(() => Response.json({}));
    expect((await errorOf(webSearch(env, { query: "q" }, { fetch: fn, env: { LAB_SEARCH_PROVIDER: "tavily" } }))).code).toBe("search_provider_not_configured");
    expect((await errorOf(webSearch(env, { query: "q" }, { fetch: fn, env: { LAB_SEARCH_PROVIDER: "exa" } }))).code).toBe("search_provider_not_configured");
    expect((await errorOf(webSearch(env, { query: "q" }, { fetch: fn, env: { LAB_SEARCH_PROVIDER: "bing" } }))).code).toBe("search_provider_not_configured");
    expect(calls).toHaveLength(0);
  });

  test("Tavily request and response mapping", async () => {
    const { fn, calls } = fakeFetch(() => Response.json({ results: [{ title: "Tav", url: "https://t.example/a", content: "tav snippet", score: 0.9 }] }));
    const res = await webSearch(env, { query: "q", max_results: 2 }, { fetch: fn, env: { LAB_SEARCH_PROVIDER: "tavily", TAVILY_API_KEY: "tvly-secret-key-value" } });
    expect(calls[0]?.url).toBe("https://api.tavily.com/search");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer tvly-secret-key-value");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ query: "q", max_results: 2 });
    expect(res).toMatchObject({ provider: "tavily", results: [{ rank: 1, title: "Tav", url: "https://t.example/a", snippet: "tav snippet", engine: "tavily" }] });
    expect(JSON.stringify(res)).not.toContain("tvly-secret-key-value");
  });

  test("Exa request and response mapping", async () => {
    const { fn, calls } = fakeFetch(() => Response.json({ results: [{ title: "Exa", url: "https://e.example/a", text: "exa text" }] }));
    const res = await webSearch(env, { query: "q", max_results: 4 }, { fetch: fn, env: { LAB_SEARCH_PROVIDER: "exa", EXA_API_KEY: "exa-secret-key-value" } });
    expect(calls[0]?.url).toBe("https://api.exa.ai/search");
    expect(new Headers(calls[0]?.init?.headers).get("x-api-key")).toBe("exa-secret-key-value");
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({ query: "q", numResults: 4 });
    expect(res).toMatchObject({ provider: "exa", results: [{ rank: 1, title: "Exa", url: "https://e.example/a", snippet: "exa text", engine: "exa" }] });
  });
});
