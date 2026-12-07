import { HEADERS, type OpenAiError } from "@lab/contracts";
import { decodeTokensPerSecond, estimatePromptTokens } from "@lab/observability";
import { Elysia } from "elysia";
import { SseMeter, type Usage, readUsage } from "./sse.ts";

export interface Control {
  request(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
}

export type Upstream = (body: Record<string, unknown>, requestId: string, signal: AbortSignal) => Promise<Response>;

export interface GatewayOptions {
  queueCap: number;
  perUserConcurrency: number;
  maxBodyBytes: number;
  pollSeconds: number;
  wakeDeadlineSeconds: number;
}

interface Deps {
  control: Control;
  upstream: Upstream;
  options: GatewayOptions;
  sleep: (seconds: number) => Promise<void>;
  /** Seconds; any monotonic-enough clock. */
  now: () => number;
}

interface ActiveModel {
  profile_id: string;
  revision: string;
  context_limit_tokens: number;
  output_limit_tokens: number;
  capabilities: { tools: boolean | null; reasoning: boolean | null; images: boolean | null };
  epoch: number | null;
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfter: string | null = null,
  ) {
    super(message);
  }
}

const TYPES: Record<number, string> = { 401: "authentication_error", 403: "permission_error", 429: "rate_limit_error" };

function errorResponse(status: number, code: string, message: string, retryAfter: string | null = null, requestId?: string): Response {
  const body: OpenAiError = { error: { message, type: TYPES[status] ?? (status >= 500 ? "server_error" : "invalid_request_error"), param: null, code } };
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
  if (retryAfter) headers["retry-after"] = retryAfter;
  if (requestId) headers[HEADERS.requestId] = requestId;
  return new Response(JSON.stringify(body), { status, headers });
}

export function createGateway(deps: Deps) {
  const { control, upstream, options, sleep, now } = deps;
  let waiting = 0;
  const slots = new Map<string, { active: number; queue: Array<() => void> }>();

  async function acquire(workspace: string, signal: AbortSignal): Promise<() => void> {
    const slot = slots.get(workspace) ?? { active: 0, queue: [] };
    slots.set(workspace, slot);
    const release = () => {
      const next = slot.queue.shift();
      if (next) next();
      else slot.active--;
    };
    if (slot.active < options.perUserConcurrency) {
      slot.active++;
      return release;
    }
    if (waiting >= options.queueCap) throw new Refusal(429, "queue_full", `Too many requests are waiting (limit ${options.queueCap}). Retry shortly.`, "5");
    waiting++;
    try {
      await new Promise<void>((resolve, reject) => {
        const entry = () => resolve();
        slot.queue.push(entry);
        signal.addEventListener("abort", () => {
          const index = slot.queue.indexOf(entry);
          if (index >= 0) slot.queue.splice(index, 1);
          reject(new Refusal(499, "client_closed", "Client disconnected while queued."));
        }, { once: true });
      });
    } finally {
      waiting--;
    }
    return release;
  }

  async function awaitGpu(demandKey: string, workspace: string, signal: AbortSignal): Promise<{ bootId: string | null; wakeSeconds: number | null }> {
    const deadline = now() + options.wakeDeadlineSeconds + 1200; // wake + model load, with slack
    let view = await control.request("POST", "/gateway/demand", { request_id: demandKey, workspace });
    for (;;) {
      if (view.status !== 200) throw new Refusal(view.status, view.body?.code ?? "control_error", view.body?.message ?? "Control plane error.", view.body?.retryable ? "30" : null);
      if (view.body.state === "ready") return { bootId: view.body.boot_id, wakeSeconds: view.body.wake_seconds };
      if (view.body.state === "failed") {
        const failure = view.body.error;
        throw new Refusal(failure.status, failure.code, failure.message, failure.retryable ? "30" : null);
      }
      if (signal.aborted) throw new Refusal(499, "client_closed", "Client disconnected before the GPU was ready.");
      if (now() >= deadline) throw new Refusal(504, "boot_timeout", "Timed out waiting for the GPU.");
      await sleep(options.pollSeconds);
      view = await control.request("GET", `/gateway/demand/${demandKey}`);
    }
  }

  async function chat(request: Request): Promise<Response> {
    const requestId = crypto.randomUUID();
    const ingress = now();
    const ingressAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const fail = (refusal: Refusal) => errorResponse(refusal.status, refusal.code, refusal.message, refusal.retryAfter, requestId);

    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return fail(new Refusal(401, "invalid_api_key", "Missing bearer token."));
    const raw = await request.arrayBuffer();
    if (raw.byteLength > options.maxBodyBytes) return fail(new Refusal(413, "request_too_large", `Request body exceeds ${options.maxBodyBytes} bytes.`));
    let body: Record<string, any>;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return fail(new Refusal(400, "invalid_request", "Body is not valid JSON."));
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(new Refusal(400, "invalid_request", "Body must be a JSON object."));

    const authorized = await control.request("POST", "/gateway/authorize", { token, model: body.model });
    if (authorized.status !== 200) {
      return fail(new Refusal(authorized.status, authorized.body?.code ?? "control_error", authorized.body?.message ?? "Not authorized.", authorized.status === 429 || authorized.body?.retryable ? "30" : null));
    }
    const workspace: string = authorized.body.workspace;
    const model: ActiveModel = authorized.body.model;

    if (!Array.isArray(body.messages) || body.messages.length === 0) return fail(new Refusal(400, "invalid_request", "messages must be a non-empty array."));
    const wanted = body.max_completion_tokens ?? body.max_tokens;
    if (wanted !== undefined && (!Number.isInteger(wanted) || wanted < 1 || wanted > model.output_limit_tokens * 2)) {
      return fail(new Refusal(400, "invalid_request", `max_tokens must be between 1 and ${model.output_limit_tokens * 2} for this model.`));
    }
    if (body.tools !== undefined && model.capabilities.tools !== true) {
      return fail(new Refusal(400, "tools_unsupported", "Tool calling has not been verified for the active model profile."));
    }
    const estimate = estimatePromptTokens(body);
    const reserve = wanted ?? model.output_limit_tokens;
    if (estimate + reserve > model.context_limit_tokens) {
      return fail(new Refusal(400, "context_length_exceeded",
        `This request needs about ${estimate} prompt tokens (estimated) plus ${reserve} reserved for output, over the ${model.context_limit_tokens}-token context of ${model.profile_id}. ` +
        "Compact the conversation or move large content into artifacts and retrieve excerpts; nothing was truncated."));
    }

    const abort = new AbortController();
    const onClientGone = () => abort.abort(new Error("client disconnected"));
    request.signal.addEventListener("abort", onClientGone, { once: true });
    if (request.signal.aborted) onClientGone();

    let release: (() => void) | null = null;
    let demandKey: string | null = null;
    let finished = false;
    const record = { admitted: false, httpStatus: 0, bootId: null as string | null, wakeSeconds: null as number | null, queueSeconds: null as number | null,
      usage: null as Usage | null, toolCalls: 0, ttft: null as number | null, decodeSeconds: null as number | null, decodeRate: null as number | null, epoch: model.epoch };

    const finish = (status: string, errorCode: string | null = null) => {
      if (finished) return;
      finished = true;
      request.signal.removeEventListener("abort", onClientGone);
      release?.();
      void control.request("POST", "/gateway/complete", {
        request_id: demandKey ?? requestId, workspace, profile_id: model.profile_id, revision: model.revision, boot_id: record.bootId,
        model_epoch: record.epoch, ingress_at: ingressAt, status, http_status: record.httpStatus, admitted: record.admitted, error_code: errorCode,
        ...(record.usage ?? {}), tool_calls: record.toolCalls, wake_seconds: record.wakeSeconds, queue_seconds: record.queueSeconds,
        ttft_seconds: record.ttft, decode_seconds: record.decodeSeconds, total_seconds: now() - ingress, decode_tokens_per_second: record.decodeRate,
      }).catch(() => undefined);
    };

    try {
      release = await acquire(workspace, abort.signal);
      record.queueSeconds = now() - ingress;

      const payload: Record<string, unknown> = { ...body, model: model.profile_id };
      if (body.stream === true && body.stream_options === undefined) payload.stream_options = { include_usage: true };

      let response: Response | null = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        demandKey = attempt === 1 ? requestId : `${requestId}.r${attempt}`;
        const gpu = await awaitGpu(demandKey, workspace, abort.signal);
        record.bootId = gpu.bootId;
        record.wakeSeconds = (record.wakeSeconds ?? 0) + (gpu.wakeSeconds ?? 0);
        try {
          response = await upstream(payload, requestId, abort.signal);
        } catch (error) {
          if (abort.signal.aborted) throw new Refusal(499, "client_closed", "Client disconnected.");
          // The request may or may not have been admitted: report it, never resend it.
          throw new Refusal(502, "upstream_outcome_unknown", `Lost the connection to the GPU; the outcome of this request is unknown and it was not retried (${(error as Error).message}).`);
        }
        if (response.status !== 503 || attempt === 2) break;
        const refusal = (await response.clone().json().catch(() => null)) as { pre_admission?: boolean; retryable?: boolean } | null;
        if (!(refusal?.pre_admission === true && refusal?.retryable === true)) break;
        // The GPU refused before admitting anything (it is draining). Wait for it to stop and wake it once.
        await control.request("DELETE", `/gateway/demand/${demandKey}`);
      }
      const answer = response!;
      record.httpStatus = answer.status;

      if (answer.status !== 200) {
        const failure = (await answer.json().catch(() => null)) as { pre_admission?: boolean; retryable?: boolean; code?: string; message?: string } | null;
        const preAdmission = failure?.pre_admission === true;
        finish(preAdmission ? "rejected" : "upstream_error", failure?.code ?? "upstream_error");
        return errorResponse(answer.status, failure?.code ?? "upstream_error", failure?.message ?? `GPU returned HTTP ${answer.status}.`,
          preAdmission && failure?.retryable ? (answer.headers.get("retry-after") ?? "30") : null, requestId);
      }
      record.admitted = true;
      record.epoch = Number(answer.headers.get(HEADERS.modelEpoch)) || model.epoch;
      const headers: Record<string, string> = {
        "content-type": answer.headers.get("content-type") ?? "application/json", "cache-control": "no-store", [HEADERS.requestId]: requestId,
        [HEADERS.modelId]: answer.headers.get(HEADERS.modelId) ?? `${model.profile_id}@${model.revision.slice(0, 12)}`,
        [HEADERS.promptTokensEstimated]: String(estimate),
      };
      if (record.epoch !== null) headers[HEADERS.modelEpoch] = String(record.epoch);

      if (!headers["content-type"]!.includes("text/event-stream")) {
        const bytes = new Uint8Array(await answer.arrayBuffer());
        try {
          const parsed = JSON.parse(new TextDecoder().decode(bytes));
          record.usage = readUsage(parsed.usage);
          record.toolCalls = Array.isArray(parsed.choices?.[0]?.message?.tool_calls) ? parsed.choices[0].message.tool_calls.length : 0;
        } catch {
          // passed through as-is; just not measured
        }
        finish("completed");
        return new Response(bytes, { status: 200, headers });
      }

      const meter = new SseMeter();
      const reader = answer.body!.getReader();
      const settle = (status: string) => {
        record.usage = meter.usage;
        record.toolCalls = meter.toolCalls;
        record.ttft = meter.firstTokenAt === null ? null : meter.firstTokenAt - ingress;
        record.decodeSeconds = meter.firstTokenAt !== null && meter.lastTokenAt !== null ? meter.lastTokenAt - meter.firstTokenAt : null;
        record.decodeRate = decodeTokensPerSecond(meter.usage?.completion_tokens ?? null, meter.firstDeliveryTokens, meter.firstTokenAt, meter.lastTokenAt);
        finish(status);
      };
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              settle("completed");
              return;
            }
            meter.feed(value, now());
            controller.enqueue(value);
          } catch (error) {
            // Mid-stream failure after admission: end the stream as failed. Never restart the generation.
            settle(abort.signal.aborted ? "client_closed" : "interrupted");
            controller.error(error);
          }
        },
        cancel() {
          abort.abort(new Error("client disconnected"));
          void reader.cancel().catch(() => undefined);
          settle("client_closed");
        },
      });
      return new Response(stream, { status: 200, headers });
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal(500, "internal_error", "Internal gateway error.");
      if (demandKey) await control.request("DELETE", `/gateway/demand/${demandKey}`).catch(() => undefined);
      if (demandKey && refusal.code !== "client_closed") finish("wake_failed", refusal.code);
      else {
        finished = true;
        request.signal.removeEventListener("abort", onClientGone);
        release?.();
      }
      return fail(refusal);
    }
  }

  return new Elysia()
    .onError(({ code }) => errorResponse(code === "NOT_FOUND" ? 404 : 500, code === "NOT_FOUND" ? "not_found" : "internal_error",
      code === "NOT_FOUND" ? "Unknown route. This endpoint serves /v1/models and /v1/chat/completions only." : "Internal gateway error."))
    .get("/health", () => ({ status: "ok" }))
    .get("/v1/models", async () => (await control.request("GET", "/gateway/models")).body)
    .post("/v1/chat/completions", ({ request }) => chat(request), { parse: "none" });
}
