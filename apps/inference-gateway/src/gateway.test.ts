import { describe, expect, test } from "bun:test";
import { API, HEADERS, OpenAiError, validationErrors } from "@lab/contracts";
import { createGatewayApi } from "@lab/control-plane/src/gateway-api.ts";
import { TEST_PROFILE, rig } from "@lab/control-plane/src/testing.ts";
import { type Control, type Upstream, createGateway } from "./app.ts";

const encoder = new TextEncoder();
const sse = (events: unknown[]) => events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`);
const TOKENS = sse([
  { choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }] },
  { choices: [{ index: 0, delta: { content: "lo" } }] },
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "{}" } }] } }] },
  { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 4 } } },
  "[DONE]",
]);

type Script = (body: any, signal: AbortSignal) => Response | Promise<Response>;

async function setup(options: { queueCap?: number; perUserConcurrency?: number; select?: boolean } = {}) {
  const context = rig();
  const controlApi = createGatewayApi(context.services);
  const { lab } = context;
  if (options.select !== false) {
    context.store.run("UPDATE desired_state SET profile_id = ?, repo_id = ?, revision = ? WHERE id = 1", TEST_PROFILE.profile_id, TEST_PROFILE.repo_id, TEST_PROFILE.revision);
  }
  const tokens: Record<string, string> = {};
  for (const name of ["ws-one", "ws-two"]) {
    await context.call("POST", API.workspaces, { body: { name }, key: `create-${name}` });
    tokens[name] = (await context.call("POST", `${API.workspaces}/${name}/token`, { transport: "admin_socket" })).body.gateway_token;
  }

  const control: Control = {
    async request(method, path, body) {
      const response = await controlApi.handle(new Request(`http://control${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } }));
      return { status: response.status, body: await response.json() };
    },
  };

  // MOCK GPU inference endpoint.
  const upstream = { calls: [] as any[], aborted: 0, script: null as Script | null, gate: null as Promise<void> | null };
  const forward: Upstream = async (body, requestId, signal) => {
    upstream.calls.push({ ...body, requestId });
    if (upstream.script) return upstream.script(body, signal);
    const status = await lab.gpu.status().catch(() => null);
    if (!status || status.draining) return Response.json({ code: "admission_closed", message: "draining", retryable: true, pre_admission: true }, { status: 503 });
    lab.inferenceLeases++;
    const gate = upstream.gate;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        signal.addEventListener("abort", () => {
          upstream.aborted++;
          controller.error(signal.reason);
        });
        try {
          for (const [index, chunk] of TOKENS.entries()) {
            if (index === 1 && gate) await gate;
            if (signal.aborted) return;
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        } finally {
          lab.inferenceLeases--;
        }
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", [HEADERS.modelEpoch]: "1", [HEADERS.modelId]: `${TEST_PROFILE.profile_id}@bbbbbbbbbbbb` } });
  };

  const gateway = createGateway({
    control, upstream: forward,
    options: { queueCap: options.queueCap ?? 8, perUserConcurrency: options.perUserConcurrency ?? 1, maxBodyBytes: 256 * 1024, pollSeconds: 0, wakeDeadlineSeconds: 1200 },
    sleep: async () => undefined, now: () => context.clock.now().getTime() / 1000,
  });

  async function chat(workspace: string | null, body: unknown, init: { signal?: AbortSignal; raw?: string } = {}) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (workspace) headers.authorization = `Bearer ${tokens[workspace] ?? workspace}`;
    return gateway.handle(new Request("http://127.0.0.1:8787/v1/chat/completions", { method: "POST", headers, body: init.raw ?? JSON.stringify(body), signal: init.signal }));
  }
  const request = (extra: object = {}) => ({ model: TEST_PROFILE.profile_id, stream: true, messages: [{ role: "user", content: "hi" }], ...extra });
  return { ...context, gateway, chat, request, upstream, tokens };
}

async function openAiError(response: Response) {
  const body = (await response.json()) as { error: { message: string; type: string; code: string | null } };
  expect(validationErrors(OpenAiError, body)).toEqual([]);
  return body.error;
}

describe("inference gateway", () => {
  test("L15: a valid completion wakes the stopped GPU, loads the pinned model and streams it unmodified", async () => {
    const { chat, request, lab, upstream, store } = await setup();
    expect(lab.ec2State).toBe("stopped");
    const response = await chat("ws-one", request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get(HEADERS.modelId)).toStartWith(TEST_PROFILE.profile_id);
    expect(await response.text()).toBe(TOKENS.join(""));

    expect(lab.startCalls).toBe(1);
    expect(lab.submitted.filter((job) => job.type === "load").map((job) => job.params)).toEqual([{ profile_id: TEST_PROFILE.profile_id }]);
    expect(upstream.calls).toHaveLength(1);
    expect(upstream.calls[0].model).toBe(TEST_PROFILE.profile_id);

    await Bun.sleep(5);
    const recorded = store.get<Record<string, unknown>>("SELECT workspace, status, admitted, prompt_tokens, cached_tokens, completion_tokens, profile_id FROM inference_requests");
    expect(recorded).toEqual({ workspace: "ws-one", status: "completed", admitted: 1, prompt_tokens: 12, cached_tokens: 4, completion_tokens: 7, profile_id: TEST_PROFILE.profile_id });
    expect(store.all("SELECT 1 FROM demands WHERE state IN ('pending', 'ready')")).toEqual([]);
    expect(JSON.stringify(store.all("SELECT * FROM inference_requests"))).not.toContain("hi"); // no prompt text in metrics
  });

  test("L12: simultaneous requests from two workspaces cause one StartInstances and one load", async () => {
    const { chat, request, lab } = await setup();
    const responses = await Promise.all([chat("ws-one", request()), chat("ws-two", request())]);
    for (const response of responses) expect(await response.text()).toBe(TOKENS.join(""));
    expect(lab.startCalls).toBe(1);
    expect(lab.submitted.filter((job) => job.type === "load")).toHaveLength(1);
  });

  test("L14: model discovery and health never wake the GPU", async () => {
    const { gateway, lab } = await setup();
    for (let i = 0; i < 20; i++) {
      const models = (await (await gateway.handle(new Request("http://127.0.0.1:8787/v1/models"))).json()) as { data: Array<{ id: string }> };
      expect(models.data.map((model: { id: string }) => model.id)).toEqual([TEST_PROFILE.profile_id, "lab-active"]);
      expect((await gateway.handle(new Request("http://127.0.0.1:8787/health"))).status).toBe(200);
    }
    expect([lab.startCalls, lab.statusCalls, lab.describeCalls]).toEqual([0, 0, 0]);
  });

  test.each([
    ["no token", null, {}, 401, "invalid_api_key"],
    ["wrong token", "lab_not_a_real_token", {}, 401, "invalid_api_key"],
    ["a model that is not the active one", "ws-one", { model: "qwen-flash-primary" }, 409, "model_changed"],
    ["an unknown model", "ws-one", { model: "gpt-4o" }, 404, "model_not_found"],
    ["no messages", "ws-one", { messages: [] }, 400, "invalid_request"],
    ["a prompt larger than the context window", "ws-one", { messages: [{ role: "user", content: "x".repeat(120_000) }] }, 400, "context_length_exceeded"],
    ["an output request beyond the limit", "ws-one", { max_tokens: 10 ** 7 }, 400, "invalid_request"],
  ] as const)("rejects %s before admission, without waking the GPU", async (_name, workspace, extra, status, code) => {
    const { chat, request, lab, upstream, store } = await setup();
    const response = await chat(workspace, request(extra));
    expect(response.status).toBe(status);
    expect((await openAiError(response)).code).toBe(code);
    expect([lab.startCalls, upstream.calls.length]).toEqual([0, 0]);
    expect(store.all("SELECT 1 FROM demands")).toEqual([]);
  });

  test("malformed and oversized bodies are refused", async () => {
    const { chat, lab } = await setup();
    expect((await chat("ws-one", null, { raw: "{not json" })).status).toBe(400);
    expect((await chat("ws-one", null, { raw: JSON.stringify({ model: TEST_PROFILE.profile_id, messages: [{ role: "user", content: "y".repeat(300_000) }] }) })).status).toBe(413);
    expect((await chat("ws-one", null, { raw: "[1,2,3]" })).status).toBe(400);
    expect(lab.startCalls).toBe(0);
  });

  test("with no model selected the request fails clearly and nothing is started", async () => {
    const { chat, request, lab } = await setup({ select: false });
    const response = await chat("ws-one", request());
    expect(response.status).toBe(503);
    expect((await openAiError(response)).code).toBe("no_model_selected");
    expect(lab.startCalls).toBe(0);
  });

  test("L13: a capacity failure is surfaced as an error, with no fabricated output and no retry loop", async () => {
    const { chat, request, lab, upstream } = await setup();
    const { Ec2Error } = await import("@lab/control-plane/src/types.ts");
    lab.startError = new Ec2Error("capacity_unavailable", "InsufficientInstanceCapacity");
    const response = await chat("ws-one", request());
    expect(response.status).toBe(503);
    const error = await openAiError(response);
    expect(error.code).toBe("capacity_unavailable");
    expect(response.headers.get("retry-after")).toBeNull();
    expect([lab.startCalls, upstream.calls.length]).toEqual([1, 0]);
  });

  test("L05: a pre-admission refusal (drain won the race) is retried exactly once through a fresh wake", async () => {
    const { chat, request, upstream, lab } = await setup();
    let refusals = 0;
    upstream.script = () => {
      if (refusals++ === 0) return Response.json({ code: "admission_closed", message: "draining", retryable: true, pre_admission: true }, { status: 503, headers: { "retry-after": "30" } });
      upstream.script = null;
      return new Response(TOKENS.join(""), { headers: { "content-type": "text/event-stream" } });
    };
    const response = await chat("ws-one", request());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(TOKENS.join(""));
    expect(upstream.calls).toHaveLength(2);
    expect(new Set(upstream.calls.map((call) => call.requestId)).size).toBe(1);
    expect(lab.startCalls).toBe(1);

    upstream.script = () => Response.json({ code: "admission_closed", message: "draining", retryable: true, pre_admission: true }, { status: 503 });
    const refused = await chat("ws-one", request());
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).not.toBeNull();
    expect((await openAiError(refused)).code).toBe("admission_closed");
    expect(upstream.calls).toHaveLength(4);
  });

  test("nothing is replayed after admission: upstream errors and broken streams are reported once", async () => {
    const { chat, request, upstream, store } = await setup();
    upstream.script = () => Response.json({ code: "engine_unreachable", message: "engine died", retryable: false, pre_admission: false }, { status: 502 });
    const failed = await chat("ws-one", request());
    expect(failed.status).toBe(502);
    expect((await openAiError(failed)).code).toBe("engine_unreachable");
    expect(upstream.calls).toHaveLength(1);

    upstream.script = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(TOKENS[0]!));
        controller.error(new Error("connection reset"));
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const broken = await chat("ws-one", request());
    expect(broken.status).toBe(200);
    const text = await broken.text().catch(() => "stream error");
    expect(text).not.toContain("[DONE]");
    expect(upstream.calls).toHaveLength(2);
    await Bun.sleep(5);
    expect(store.all<{ status: string }>("SELECT status FROM inference_requests ORDER BY ingress_at, rowid").map((row) => row.status)).toEqual(["upstream_error", "interrupted"]);
  });

  test("a client that leaves mid-stream cancels the upstream request", async () => {
    const { chat, request, upstream, lab, store } = await setup();
    let release!: () => void;
    upstream.gate = new Promise<void>((resolve) => (release = resolve));
    const abort = new AbortController();
    const response = await chat("ws-one", request(), { signal: abort.signal });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(TOKENS[0]!);
    expect(lab.inferenceLeases).toBe(1);

    abort.abort();
    await reader.cancel().catch(() => undefined);
    release();
    await Bun.sleep(10);
    expect(upstream.aborted).toBe(1);
    expect(lab.inferenceLeases).toBe(0);
    expect(store.get<{ status: string }>("SELECT status FROM inference_requests")!.status).toBe("client_closed");
    expect(store.all("SELECT 1 FROM demands WHERE state IN ('pending', 'ready')")).toEqual([]);
  });

  test("one active request per workspace: a second waits its turn; the queue is capped with a 429", async () => {
    const { chat, request, upstream, lab } = await setup({ queueCap: 2 });
    let release!: () => void;
    upstream.gate = new Promise<void>((resolve) => (release = resolve));
    const first = await chat("ws-one", request());
    const second = chat("ws-one", request());
    const third = chat("ws-one", request());
    await Bun.sleep(5);
    expect(upstream.calls).toHaveLength(1);

    const overflow = await chat("ws-one", request());
    expect(overflow.status).toBe(429);
    expect((await openAiError(overflow)).code).toBe("queue_full");
    expect(overflow.headers.get("retry-after")).not.toBeNull();

    release();
    upstream.gate = null;
    expect(await first.text()).toBe(TOKENS.join(""));
    expect(await (await second).text()).toBe(TOKENS.join(""));
    expect(await (await third).text()).toBe(TOKENS.join(""));
    expect(upstream.calls).toHaveLength(3);
    expect(lab.startCalls).toBe(1);
  });

  test("non-streaming responses pass through and are measured from the usage block", async () => {
    const { chat, request, upstream, store } = await setup();
    const completion = { id: "cmpl-1", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 9, completion_tokens: 1 } };
    upstream.script = () => Response.json(completion);
    const response = await chat("ws-one", request({ stream: false }));
    expect(await response.json()).toEqual(completion);
    await Bun.sleep(5);
    expect(store.get("SELECT prompt_tokens, completion_tokens, decode_tokens_per_second FROM inference_requests")).toEqual({ prompt_tokens: 9, completion_tokens: 1, decode_tokens_per_second: null });
  });

  test("streaming requests ask the engine for usage so tokens are counted, never estimated from chunks", async () => {
    const { chat, request, upstream } = await setup();
    await (await chat("ws-one", request())).text();
    expect(upstream.calls[0].stream_options).toEqual({ include_usage: true });
    await (await chat("ws-one", request({ stream_options: { include_usage: false } }))).text();
    expect(upstream.calls[1].stream_options).toEqual({ include_usage: false });
  });

  test("the gateway exposes nothing but the OpenAI-compatible surface", async () => {
    const { gateway } = await setup();
    for (const path of ["/api/v1/status", "/api/v1/gpu/start", "/internal/drain", "/gateway/demand", "/v1/embeddings", "/metrics"]) {
      const response = await gateway.handle(new Request(`http://127.0.0.1:8787${path}`, { method: path.includes("start") || path.includes("drain") ? "POST" : "GET" }));
      expect([path, response.status]).toEqual([path, 404]);
    }
  });
});
