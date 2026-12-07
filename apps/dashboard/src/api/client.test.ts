import { describe, expect, test } from "bun:test";
import { API, HEADERS } from "@lab/contracts";
import { ApiError, createApiClient } from "./client.ts";

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

function fakeFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return handler(call);
  };
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const session = { identity: "op@example.com", auth: "tailscale", csrf_token: "csrf-abc" };

describe("api client", () => {
  test("mutations carry the session CSRF token and a fresh UUID idempotency key", async () => {
    const { fetchImpl, calls } = fakeFetch((call) =>
      call.url === API.session ? json(session) : json({ job_id: "j1", state: "queued", type: "gpu_start", status_url: "/x" }, 202),
    );
    const api = createApiClient({ fetch: fetchImpl });

    await api.post(API.gpuStart, { confirm_cost: true });
    await api.post(API.gpuStart, { confirm_cost: true });

    const mutations = calls.filter((c) => c.method === "POST");
    expect(calls.filter((c) => c.url === API.session).length).toBe(1);
    expect(mutations.length).toBe(2);
    for (const m of mutations) {
      expect(m.headers.get(HEADERS.csrf)).toBe("csrf-abc");
      expect(m.headers.get("content-type")).toBe("application/json");
      expect(m.headers.get(HEADERS.idempotencyKey)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
    expect(mutations[0]!.headers.get(HEADERS.idempotencyKey)).not.toBe(mutations[1]!.headers.get(HEADERS.idempotencyKey));
    expect(JSON.parse(mutations[0]!.body!)).toEqual({ confirm_cost: true });
  });

  test("reads never send CSRF or idempotency headers and encode the query", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json({ ok: true }));
    const api = createApiClient({ fetch: fetchImpl });
    await api.get(API.modelsSearch, { query: { q: "qwen flash", cursor: undefined, format: "gguf" } });
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe(`${API.modelsSearch}?q=qwen+flash&format=gguf`);
    expect(calls[0]!.headers.get(HEADERS.csrf)).toBeNull();
    expect(calls[0]!.headers.get(HEADERS.idempotencyKey)).toBeNull();
  });

  test("parses the structured error body", async () => {
    const body = { code: "worker_busy", message: "2 jobs are still running", request_id: "r1", retryable: false, details: { jobs: 2 } };
    const { fetchImpl } = fakeFetch((call) => (call.url === API.session ? json(session) : json(body, 409)));
    const api = createApiClient({ fetch: fetchImpl });
    const error = await api.post(API.workerStop, { confirm: "STOP-WORKER" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect(apiError.status).toBe(409);
    expect(apiError.code).toBe("worker_busy");
    expect(apiError.message).toBe("2 jobs are still running");
    expect(apiError.retryable).toBe(false);
    expect(apiError.requestId).toBe("r1");
  });

  test("falls back to a generic error when the body is not the documented shape", async () => {
    const { fetchImpl } = fakeFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
    const api = createApiClient({ fetch: fetchImpl });
    const error = (await api.get(API.status).catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(502);
    expect(error.code).toBe("http_502");
    expect(error.message).not.toContain("<html>");
  });

  test("reports a network failure as status 0", async () => {
    const api = createApiClient({
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const error = (await api.get(API.status).catch((e: unknown) => e)) as ApiError;
    expect(error.status).toBe(0);
    expect(error.code).toBe("network_error");
  });

  test("passes aborts through untouched so pollers can ignore them", async () => {
    const { fetchImpl } = fakeFetch(() => json({}));
    const api = createApiClient({ fetch: fetchImpl });
    const controller = new AbortController();
    controller.abort();
    const error = (await api.get(API.status, { signal: controller.signal }).catch((e: unknown) => e)) as Error;
    expect(error.name).toBe("AbortError");
  });

  test("a 401 reports unauthorized once and is never retried", async () => {
    const unauthorized = { code: "unauthorized", message: "sign in", request_id: "r", retryable: false };
    const { fetchImpl, calls } = fakeFetch(() => json(unauthorized, 401));
    let notified = 0;
    const api = createApiClient({ fetch: fetchImpl, onUnauthorized: () => notified++ });

    const error = (await api.loadSession().catch((e: unknown) => e)) as ApiError;
    expect(error.status).toBe(401);
    expect(calls.length).toBe(1);
    expect(notified).toBe(1);
  });

  test("a mutation without a session fails on the 401 without sending the mutation", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json({ code: "unauthorized", message: "sign in", request_id: "r", retryable: false }, 401));
    const api = createApiClient({ fetch: fetchImpl });
    const error = (await api.post(API.gpuStop, {}).catch((e: unknown) => e)) as ApiError;
    expect(error.status).toBe(401);
    expect(calls.map((c) => c.url)).toEqual([API.session]);
  });

  test("login posts the credential without CSRF, then loads the session", async () => {
    const { fetchImpl, calls } = fakeFetch((call) => (call.url === API.login ? json({}) : json(session)));
    const api = createApiClient({ fetch: fetchImpl });
    const result = await api.login("a-long-operator-credential");
    expect(result.identity).toBe("op@example.com");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${API.login}`, `GET ${API.session}`]);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ credential: "a-long-operator-credential" });
    expect(calls[0]!.headers.get(HEADERS.csrf)).toBeNull();
  });

  test("handles empty success bodies", async () => {
    const { fetchImpl } = fakeFetch((call) => (call.url === API.session ? json(session) : new Response(null, { status: 204 })));
    const api = createApiClient({ fetch: fetchImpl });
    expect(await api.delete(API.gpuKeepAlive)).toBeNull();
  });
});
