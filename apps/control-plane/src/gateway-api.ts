/** Control socket for the inference gateway (Unix socket, group `lab-gateway`). Agents cannot reach this socket. */
import { GPU_ERROR_CODES, type GpuStatus } from "@lab/contracts";
import { Elysia } from "elysia";
import { ApiFault, tokenHash } from "./auth.ts";
import { type Services, TASK_LIMITS } from "./services.ts";
import { iso } from "./types.ts";
import { WakeError } from "./wake.ts";

export const ACTIVE_ALIAS = "lab-active";

interface DemandEntry {
  state: "pending" | "ready" | "failed";
  demandId: string | null;
  bootId: string | null;
  wakeSeconds: number | null;
  error: { status: number; code: string; message: string; retryable: boolean } | null;
  abort: AbortController;
  settled: Promise<void>;
}

interface TaskCounters {
  started_at: string;
  generated_tokens: number;
  tool_calls: number;
}

export function createGatewayApi(services: Services) {
  const { store, clock, catalog, wake, status } = services;
  const demands = new Map<string, DemandEntry>();

  const taskKey = (workspace: string) => `task:${workspace}`;
  const counters = (workspace: string): TaskCounters =>
    store.setting<TaskCounters>(taskKey(workspace), { started_at: iso(clock.now()), generated_tokens: 0, tool_calls: 0 });

  function activeModel() {
    const { desired } = status.desired();
    if (!desired) return null;
    const profile = catalog.profiles.find((candidate) => candidate.id === desired.profile_id);
    const loaded = store.observation<GpuStatus>("gpu_status")?.body.loaded_model;
    const same = loaded?.profile_id === desired.profile_id && loaded.revision === desired.revision ? loaded : null;
    return {
      ...desired,
      // Capabilities verified by the last real load of this exact model win over the catalog's declaration.
      context_limit_tokens: same?.context_limit_tokens ?? profile?.limits.context_default ?? 32768,
      output_limit_tokens: same?.output_limit_tokens ?? profile?.limits.output_default ?? 8192,
      capabilities: same?.capabilities ?? profile?.capabilities ?? { tools: null, reasoning: null, images: null },
      epoch: same?.epoch ?? null,
    };
  }

  return new Elysia()
    .onError(({ error, set, code }) => {
      const failure = code === "NOT_FOUND" ? new ApiFault(404, "not_found", "No such route.")
        : error instanceof ApiFault ? error
        : error instanceof WakeError ? new ApiFault(error.status, error.code, error.message, error.retryable)
        : new ApiFault(500, "internal_error", "Internal error.");
      set.status = failure.status;
      return { code: failure.code, message: failure.message, retryable: failure.retryable };
    })

    .get("/gateway/models", () => {
      const model = activeModel();
      const entry = (id: string) => ({ id, object: "model", created: 0, owned_by: "lab", lab: model });
      return { object: "list", data: model ? [entry(model.profile_id), entry(ACTIVE_ALIAS)] : [] };
    })

    .post("/gateway/authorize", async ({ request }) => {
      const input = (await request.json()) as { token?: string; model?: string };
      const workspace = typeof input.token === "string"
        ? store.get<{ name: string }>("SELECT name FROM workspace_registry WHERE token_hash = ?", tokenHash(input.token))?.name
        : undefined;
      if (!workspace) throw new ApiFault(401, "invalid_api_key", "Invalid inference token.");
      if (store.get("SELECT 1 FROM worker_shutdown WHERE id = 1")) throw new ApiFault(503, "worker_shutting_down", "The worker is shutting down.");

      const model = activeModel();
      if (!model) throw new ApiFault(503, "no_model_selected", "No model has been loaded yet. Load one from the dashboard first.");
      if (input.model !== model.profile_id && input.model !== ACTIVE_ALIAS) {
        if (catalog.profiles.some((profile) => profile.id === input.model)) {
          throw new ApiFault(409, GPU_ERROR_CODES.modelChanged,
            `This session uses model '${input.model}', but the lab's active model is now '${model.profile_id}'. Start a new session (lab opencode) to use it.`);
        }
        throw new ApiFault(404, "model_not_found", `Unknown model '${String(input.model).slice(0, 80)}'.`);
      }

      const used = counters(workspace);
      const elapsed = (clock.now().getTime() - Date.parse(used.started_at)) / 1000;
      const over = used.generated_tokens >= TASK_LIMITS.generatedTokens ? `${TASK_LIMITS.generatedTokens} generated tokens`
        : used.tool_calls >= TASK_LIMITS.toolCalls ? `${TASK_LIMITS.toolCalls} tool calls`
        : elapsed >= TASK_LIMITS.activeSeconds ? `${TASK_LIMITS.activeSeconds / 60} minutes` : null;
      if (over) {
        throw new ApiFault(429, "task_budget_exceeded",
          `This task reached its budget (${over}). Checkpoint your progress; the operator can approve continuing with: lab task continue ${workspace}`);
      }
      return { workspace, model };
    })

    .post("/gateway/demand", async ({ request }) => {
      const input = (await request.json()) as { request_id: string; workspace: string };
      if (typeof input.request_id !== "string" || !/^[A-Za-z0-9._-]{8,64}$/.test(input.request_id)) throw new ApiFault(400, "invalid_request", "request_id is required.");
      let entry = demands.get(input.request_id);
      if (!entry) {
        const abort = new AbortController();
        const created: DemandEntry = { state: "pending", demandId: null, bootId: null, wakeSeconds: null, error: null, abort, settled: Promise.resolve() };
        created.settled = wake.ensureReady({ kind: "inference", requestId: input.request_id, workspace: input.workspace, needModel: true, signal: abort.signal }).then(
          (ready) => Object.assign(created, { state: "ready", demandId: ready.demandId, bootId: ready.bootId, wakeSeconds: ready.wakeSeconds }),
          (error: WakeError) => Object.assign(created, { state: "failed", error: { status: error.status, code: error.code, message: error.message, retryable: error.retryable } }),
        ).then(() => undefined);
        demands.set(input.request_id, (entry = created));
        setTimeout(() => demands.delete(input.request_id), 3600_000).unref?.();
      }
      // Give the common case (GPU already ready) a moment to resolve so the gateway rarely has to poll.
      await Promise.race([entry.settled, new Promise((resolve) => setTimeout(resolve, 1000))]);
      return view(entry);
    })
    .get("/gateway/demand/:id", ({ params }) => {
      const entry = demands.get(params.id);
      if (!entry) throw new ApiFault(404, "not_found", "No such demand (the control plane may have restarted).");
      return view(entry);
    })
    .delete("/gateway/demand/:id", async ({ params }) => {
      const entry = demands.get(params.id);
      if (entry) {
        entry.abort.abort(new Error("client disconnected"));
        await entry.settled;
        if (entry.demandId) await wake.release(entry.demandId);
        demands.delete(params.id);
      }
      return { ok: true };
    })

    /** Counts and timings only — never prompt or completion text. */
    .post("/gateway/complete", async ({ request }) => {
      const m = (await request.json()) as Record<string, any>;
      const number = (key: string): number | null => (typeof m[key] === "number" && Number.isFinite(m[key]) ? m[key] : null);
      store.run(
        `INSERT OR REPLACE INTO inference_requests (request_id, workspace, profile_id, revision, engine, boot_id, model_epoch, ingress_at, status,
           http_status, admitted, error_code, prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens, wake_seconds, queue_seconds,
           ttft_seconds, backend_ttft_seconds, decode_seconds, total_seconds, decode_tokens_per_second)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        String(m.request_id), String(m.workspace ?? ""), m.profile_id ?? null, m.revision ?? null, m.engine ?? null, m.boot_id ?? null, number("model_epoch"),
        typeof m.ingress_at === "string" ? m.ingress_at : iso(clock.now()), String(m.status ?? "unknown"), number("http_status"), m.admitted ? 1 : 0,
        m.error_code ?? null, number("prompt_tokens"), number("cached_tokens"), number("completion_tokens"), number("reasoning_tokens"),
        number("wake_seconds"), number("queue_seconds"), number("ttft_seconds"), number("backend_ttft_seconds"), number("decode_seconds"),
        number("total_seconds"), number("decode_tokens_per_second"),
      );
      if (typeof m.workspace === "string" && m.workspace) {
        const used = counters(m.workspace);
        store.setSetting(taskKey(m.workspace), {
          ...used, generated_tokens: used.generated_tokens + (number("completion_tokens") ?? 0), tool_calls: used.tool_calls + (number("tool_calls") ?? 0),
        });
      }
      const entry = demands.get(String(m.request_id));
      if (entry?.demandId) await wake.release(entry.demandId);
      demands.delete(String(m.request_id));
      return { ok: true };
    });

  function view(entry: DemandEntry) {
    return { state: entry.state, boot_id: entry.bootId, wake_seconds: entry.wakeSeconds, error: entry.error };
  }
}
