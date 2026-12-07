/**
 * GET routes read SQLite and cannot wake the GPU. Nothing here accepts an instance ID, a file path, an image name
 * or a command.
 */
import { existsSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { openapi } from "@elysiajs/openapi";
import {
  API,
  BenchmarkRequest,
  CONFIRM,
  type ErrorBody,
  GPU_LOG_SERVICES,
  GpuStartRequest,
  GpuStopRequest,
  HEADERS,
  type JobAccepted,
  JOB_STATES,
  JOB_TYPES,
  KeepAliveRequest,
  LIMITS,
  LOG_SERVICES,
  LoginRequest,
  type LogsResponse,
  ModelDeleteRequest,
  ModelDownloadRequest,
  ModelLoadRequest,
  type ModelPlan,
  ModelPlanRequest,
  type SettingsResponse,
  SettingsUpdate,
  WORKER_RESTART_COMMAND,
  WorkerStopRequest,
  WorkspaceCreateRequest,
  type WorkspacesResponse,
  apiPath,
  validationErrors,
} from "@lab/contracts";
import { Elysia } from "elysia";
import { ApiFault, type Identity, type Transport, tokenHash } from "./auth.ts";
import { buildPlan, downloadParams } from "./hub.ts";
import { JobError, type NewJob } from "./jobs.ts";
import type { Services } from "./services.ts";
import { GpuApiError, GpuUnreachable, iso } from "./types.ts";
import { WakeError } from "./wake.ts";

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
};
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,128}$/;
const RUNBOOKS = [
  { title: "Deploy", path: "docs/deploy.md" },
  { title: "Operations", path: "docs/operations.md" },
  { title: "Troubleshooting", path: "docs/troubleshooting.md" },
  { title: "Security", path: "docs/security.md" },
  { title: "Costs", path: "docs/costs.md" },
];

function fault(error: unknown): ApiFault {
  if (error instanceof ApiFault) return error;
  if (error instanceof JobError) return new ApiFault(error.status, error.code, error.message, error.retryable);
  if (error instanceof WakeError) return new ApiFault(error.status, error.code, error.message, error.retryable);
  if (error instanceof GpuApiError) return new ApiFault(error.status, error.code, error.message, error.retryable && error.preAdmission);
  if (error instanceof GpuUnreachable) return new ApiFault(503, "gpu_unreachable", "The GPU supervisor is not reachable.", true);
  return new ApiFault(500, "internal_error", "Internal error.");
}

function integer(raw: unknown, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new ApiFault(422, "invalid_request", `${name} must be an integer in ${min}..${max}.`);
  return value;
}

function oneOf<T extends string>(raw: unknown, allowed: readonly T[], name: string): T | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !allowed.includes(raw as T)) throw new ApiFault(422, "invalid_request", `${name} must be one of ${allowed.join(", ")}.`);
  return raw as T;
}

export function createApp(services: Services, transport: Transport) {
  const { config, store, clock, auth, jobs, status, costs, hub, catalog, gpu, log } = services;
  const now = () => iso(clock.now());

  async function body<T>(request: Request, schema: Parameters<typeof validationErrors>[0]): Promise<T> {
    let parsed: unknown;
    try {
      const text = await request.text();
      if (text.length > 64 * 1024) throw new ApiFault(413, "invalid_request", "Request body is too large.");
      parsed = text ? JSON.parse(text) : {};
    } catch (error) {
      if (error instanceof ApiFault) throw error;
      throw new ApiFault(400, "invalid_request", "Body is not valid JSON.");
    }
    const errors = validationErrors(schema, parsed);
    if (errors.length) throw new ApiFault(422, "invalid_request", `Invalid request: ${errors.slice(0, 4).join("; ")}`);
    return parsed as T;
  }

  function mutation(request: Request, needsKey = true): { who: Identity; key: string } {
    const who = auth.requireMutation(request, transport);
    const key = request.headers.get(HEADERS.idempotencyKey) ?? "";
    if (needsKey && !IDEMPOTENCY_KEY.test(key)) throw new ApiFault(400, "invalid_request", "An Idempotency-Key header (8-128 URL-safe characters) is required.");
    return { who, key };
  }

  function accept(who: Identity, action: string, input: Omit<NewJob, "actor">, requestId: string, set: { status?: number | string }): JobAccepted {
    const { job, created } = jobs.submit({ ...input, actor: who.identity });
    if (created) store.audit(now(), who.identity, action, "accepted", requestId, { job_id: job.job_id });
    set.status = 202;
    return { job_id: job.job_id, state: job.state, type: job.type, status_url: apiPath.job(job.job_id) };
  }

  const gpuRunning = () => store.get<{ ec2_state: string }>("SELECT ec2_state FROM instances WHERE role = 'gpu'")?.ec2_state === "running";
  const profileOr422 = (profileId: string) => {
    const profile = catalog.profiles.find((candidate) => candidate.id === profileId);
    if (!profile) throw new ApiFault(422, "invalid_request", "Unknown profile.");
    if (!profile.enabled || !profile.repo_id || !profile.revision) {
      throw new ApiFault(422, "profile_blocked", `Profile ${profile.id} cannot be loaded: ${profile.blockers.join(" ")}`, false, { blockers: profile.blockers });
    }
    return { ...profile, repo_id: profile.repo_id, revision: profile.revision };
  };
  const requireWakeConsent = (confirmed: boolean | undefined) => {
    if (!gpuRunning() && confirmed !== true) {
      throw new ApiFault(422, "confirmation_required", "The GPU is stopped. This action starts it, which incurs compute charges; resend with confirm_wake: true.");
    }
  };

  const app = new Elysia()
    .use(openapi({ path: "/api/v1/openapi", documentation: { info: { title: "AI research lab management API", version: config.version } } }))
    .derive(() => ({ requestId: crypto.randomUUID() }))
    .onAfterHandle(({ set, request, requestId }) => {
      Object.assign(set.headers, SECURITY_HEADERS, { [HEADERS.requestId]: requestId });
      if (new URL(request.url).pathname.startsWith("/api/")) set.headers["cache-control"] = "no-store";
      if (config.mode === "mock") set.headers["x-lab-mock"] = "1";
    })
    .onError(({ code, error, set, requestId }) => {
      const failure = code === "NOT_FOUND" ? new ApiFault(404, "not_found", "No such route.")
        : code === "VALIDATION" || code === "PARSE" ? new ApiFault(422, "invalid_request", "Invalid request.")
        : fault(error);
      if (failure.status >= 500 && failure.code === "internal_error") log.error("unhandled_error", { request_id: requestId, detail: String(error) });
      set.status = failure.status;
      Object.assign(set.headers, SECURITY_HEADERS, { "cache-control": "no-store", [HEADERS.requestId ?? "x-request-id"]: requestId ?? "" });
      const payload: ErrorBody = { code: failure.code, message: failure.message, request_id: requestId ?? "", retryable: failure.retryable };
      if (failure.jobId) payload.job_id = failure.jobId;
      if (failure.details) payload.details = failure.details;
      return payload;
    })

    .get(API.session, ({ request }) => {
      const who = auth.require(request, transport);
      return { identity: who.identity, auth: who.auth, csrf_token: auth.csrfToken(who.identity) };
    })
    .post(API.login, async ({ request, set }) => {
      const origin = request.headers.get("origin");
      if (transport === "serve" && origin && !auth.requireOrigin(origin)) throw new ApiFault(403, "origin_not_allowed", "Cross-origin sign-in is not allowed.");
      const { credential } = await body<{ credential: string }>(request, LoginRequest);
      set.headers["set-cookie"] = await auth.login(credential, request);
      store.audit(now(), "operator", "auth.login", "accepted", null);
      return { ok: true };
    })
    .post(API.logout, ({ request, set }) => {
      auth.requireMutation(request, transport);
      set.headers["set-cookie"] = auth.logout(request);
      return { ok: true };
    })

    .get(API.status, ({ request }) => (auth.require(request, transport), status.status()))
    .get(API.gpuMetrics, ({ request, query }) => {
      auth.require(request, transport);
      const window = integer(query.window, 900, 60, 7 * 86400, "window");
      return status.metrics(window, integer(query.step, Math.max(config.sampleSeconds, Math.ceil(window / 180)), 1, 86400, "step"));
    })
    .get(API.instances, ({ request }) => (auth.require(request, transport), status.instances()))
    .get(API.modelsCatalog, ({ request }) => (auth.require(request, transport), { catalog_version: catalog.catalog_version, profiles: catalog.profiles }))
    .get(API.modelsInventory, ({ request }) => (auth.require(request, transport), status.inventory()))
    .get(API.costs, ({ request }) => (auth.require(request, transport), costs.response()))
    .get(API.modelsSearch, async ({ request, query }) => {
      auth.require(request, transport);
      const q = typeof query.q === "string" ? query.q.trim() : "";
      if (q.length < 1 || q.length > 120) throw new ApiFault(422, "invalid_request", "q must be 1-120 characters.");
      const license = typeof query.license === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(query.license) ? query.license : undefined;
      return hub.search({ q, cursor: typeof query.cursor === "string" ? query.cursor : undefined, format: oneOf(query.format, ["safetensors", "gguf"], "format"), license });
    })
    .get(API.jobs, ({ request, query }) => {
      auth.require(request, transport);
      return jobs.list({
        state: oneOf(query.state, JOB_STATES, "state"), type: oneOf(query.type, JOB_TYPES, "type"),
        cursor: typeof query.cursor === "string" && query.cursor.length <= 64 ? query.cursor : undefined,
        limit: integer(query.limit, 50, 1, 200, "limit"),
      });
    })
    .get(`${API.jobs}/:id`, ({ request, params }) => {
      auth.require(request, transport);
      const job = jobs.get(params.id);
      if (!job) throw new ApiFault(404, "not_found", "No such job.");
      return job;
    })
    .get(`${API.jobs}/:id/events`, ({ request, params }) => {
      auth.require(request, transport);
      if (!jobs.get(params.id)) throw new ApiFault(404, "not_found", "No such job.");
      const url = new URL(request.url);
      let cursor = integer(request.headers.get("last-event-id") ?? url.searchParams.get("cursor") ?? undefined, 0, 0, 1e9, "cursor");
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const deadline = Date.now() + 30 * 60_000;
          try {
            while (!request.signal.aborted && Date.now() < deadline) {
              for (const event of jobs.events(params.id, cursor)) {
                cursor = event.seq;
                controller.enqueue(encoder.encode(`id: ${event.seq}\nevent: job\ndata: ${JSON.stringify(event)}\n\n`));
              }
              const state = jobs.get(params.id)?.state;
              if (!state || !["queued", "running", "cancel_requested"].includes(state)) break;
              controller.enqueue(encoder.encode(": keep-alive\n\n"));
              await new Promise((resolve) => setTimeout(resolve, 1000));
            }
          } finally {
            controller.close();
          }
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", ...SECURITY_HEADERS } });
    })
    .get(API.benchmarks, ({ request }) => {
      auth.require(request, transport);
      return {
        items: store.all<{ benchmark_id: string; job_id: string; completed_at: string; body: string }>("SELECT * FROM benchmarks ORDER BY completed_at DESC LIMIT 200").map((row) => {
          const result = JSON.parse(row.body) as Record<string, any>;
          return {
            benchmark_id: row.benchmark_id, job_id: row.job_id, completed_at: row.completed_at,
            profile_id: String(result.profile_id), repo_id: String(result.repo_id), revision: String(result.revision), engine: String(result.engine),
            engine_image: result.engine_image ?? null,
            instance_type: store.get<{ instance_type: string | null }>("SELECT instance_type FROM instances WHERE role = 'gpu'")?.instance_type ?? null,
            gpu_name: result.gpu_name ?? null, workload: String(result.workload), cache: String(result.cache), reasoning: result.reasoning ?? null,
            repetitions: Number(result.repetitions ?? 0), failures: Number(result.failures ?? 0),
            prompt_tokens_median: result.prompt_tokens_median ?? null, completion_tokens_median: result.completion_tokens_median ?? null,
            decode_tokens_per_second: result.decode_tokens_per_second ?? { median: null, p95: null, min: null, max: null },
            end_to_end_tokens_per_second_median: result.end_to_end_tokens_per_second_median ?? null,
            ttft_seconds: result.ttft_seconds ?? { p50: null, p95: null },
            cache_reuse_ratio: result.cache_reuse_ratio ?? null, speculative_acceptance_ratio: result.speculative_acceptance_ratio ?? null,
            tool_calls_correct: result.tool_calls_correct ?? null, tool_calls_total: result.tool_calls_total ?? null,
            target_tokens_per_second: Number(result.target_tokens_per_second ?? 100), target_met: result.target_met ?? null,
          };
        }),
      };
    })
    .get(API.logs, async ({ request, query }): Promise<LogsResponse> => {
      auth.require(request, transport);
      const service = oneOf(query.service, LOG_SERVICES, "service");
      if (!service) throw new ApiFault(422, "invalid_request", `service must be one of ${LOG_SERVICES.join(", ")}.`);
      const level = oneOf(query.level, ["debug", "info", "warning", "error"], "level");
      const limit = integer(query.limit, 200, 1, 500, "limit");
      const offset = integer(query.cursor, 0, 0, 100_000, "cursor");
      const rank = { debug: 0, info: 1, warning: 2, error: 3 };
      const filter = <L extends { level: keyof typeof rank }>(lines: L[]) => (level ? lines.filter((line) => rank[line.level] >= rank[level]) : lines);
      if (!(GPU_LOG_SERVICES as readonly string[]).includes(service)) {
        const lines = filter(services.workerLogs(service, 500));
        const page = lines.slice(Math.max(0, lines.length - offset - limit), lines.length - offset);
        return { service, source: "live", cached_at: null, lines: page, next_cursor: lines.length > offset + limit ? String(offset + limit) : null };
      }
      // GPU services are served from the worker's cache, so reading them never needs (or wakes) the GPU.
      const cached = store.all<{ at: string | null; level: "debug" | "info" | "warning" | "error"; message: string; cached_at: string }>(
        "SELECT at, level, message, cached_at FROM log_cache WHERE service = ? ORDER BY seq", service);
      const lines = filter(cached);
      const page = lines.slice(Math.max(0, lines.length - offset - limit), lines.length - offset);
      return {
        service, source: "cached", cached_at: cached[0]?.cached_at ?? null,
        lines: page.map(({ at, level: lineLevel, message }) => ({ at, level: lineLevel, message })),
        next_cursor: lines.length > offset + limit ? String(offset + limit) : null,
      };
    })
    .get(API.settings, ({ request }) => (auth.require(request, transport), settingsResponse()))
    .get(API.workspaces, ({ request }) => (auth.require(request, transport), workspaces()))

    .post(API.gpuStart, async ({ request, set, requestId }) => {
      const { who, key } = mutation(request);
      const input = await body<{ confirm_cost: boolean; preload_profile_id?: string }>(request, GpuStartRequest);
      if (input.confirm_cost !== true) throw new ApiFault(422, "confirmation_required", "Starting the GPU incurs compute charges; resend with confirm_cost: true.");
      const profile = input.preload_profile_id ? profileOr422(input.preload_profile_id) : null;
      return accept(who, "gpu.start", { type: "gpu_start", params: { ...input }, idempotencyKey: key, profileId: profile?.id, repoId: profile?.repo_id, revision: profile?.revision }, requestId, set);
    })
    .post(API.gpuStop, async ({ request, set, requestId }) => {
      const { who, key } = mutation(request);
      const input = await body<{ force?: boolean; confirm?: string }>(request, GpuStopRequest);
      if (input.force && input.confirm !== CONFIRM.forceStopGpu) {
        throw new ApiFault(422, "confirmation_required", `Force stop cancels in-flight work and may lose partial results. Confirm with "${CONFIRM.forceStopGpu}".`);
      }
      return accept(who, input.force ? "gpu.force_stop" : "gpu.stop", { type: "gpu_stop", params: { force: input.force === true }, idempotencyKey: key }, requestId, set);
    })
    .put(API.gpuKeepAlive, async ({ request, requestId }) => {
      const { who, key } = mutation(request);
      const input = await body<{ duration_seconds: number; reason: string }>(request, KeepAliveRequest);
      if (!gpuRunning()) throw new ApiFault(409, "conflict", "The GPU is not running. Start it first; keep-alive only delays its idle shutdown.");
      const allowed = costs.canStart();
      if (!allowed.ok) throw new ApiFault(503, "budget_exhausted", allowed.reason ?? "GPU budget reached.");
      const reservation = await gpu.reserve({ request_id: `keep-${key}`.slice(0, 64), kind: "keep_alive", ttl_seconds: input.duration_seconds, reason: input.reason });
      store.setSetting("keep_alive_reservation", reservation.reservation_id);
      store.audit(now(), who.identity, "gpu.keep_alive", "accepted", requestId, { duration_seconds: input.duration_seconds, reason: input.reason });
      return { active: true, remaining_seconds: reservation.remaining_seconds, reason: input.reason };
    })
    .delete(API.gpuKeepAlive, async ({ request, requestId }) => {
      const { who } = mutation(request, false);
      const id = store.setting<string | null>("keep_alive_reservation", null);
      if (id && gpuRunning()) await gpu.releaseReservation(id).catch((error) => { if (!(error instanceof GpuApiError)) throw error; });
      store.setSetting("keep_alive_reservation", null);
      store.audit(now(), who.identity, "gpu.keep_alive_cancel", "accepted", requestId);
      return { active: false, remaining_seconds: null, reason: null };
    })

    .post(API.workerStop, async ({ request, set, requestId }) => {
      const { who } = mutation(request);
      await body(request, WorkerStopRequest);
      const outcome = store.tx(() => {
        if (store.get("SELECT 1 FROM worker_shutdown WHERE id = 1")) return "already" as const;
        const activeJobs = jobs.activeCount();
        const demand = services.wake.activeCount();
        if (activeJobs > 0 || demand > 0) {
          throw new ApiFault(409, "conflict",
            `The worker cannot shut down safely: ${activeJobs} job(s) in progress and ${demand} inference request(s) queued or streaming. Finish or cancel them, then try again.`,
            false, { active_jobs: activeJobs, active_inference: demand });
        }
        // From this row on, new jobs and new inference demand are refused in their own transactions.
        store.run("INSERT INTO worker_shutdown (id, requested_at, actor) VALUES (1, ?, ?)", now(), who.identity);
        store.audit(now(), who.identity, "worker.stop", "accepted", requestId);
        return "accepted" as const;
      });
      if (outcome === "accepted") {
        // Power off only after this response has been written; if the helper cannot be reached, undo.
        setTimeout(() => {
          services.triggerWorkerShutdown().catch((error) => {
            store.run("DELETE FROM worker_shutdown WHERE id = 1");
            store.audit(now(), who.identity, "worker.stop", "failed", requestId, { detail: String(error) });
            log.error("worker_shutdown_failed", { request_id: requestId, detail: String(error) });
          });
        }, services.shutdownDelayMs);
      }
      set.status = 202;
      return {
        state: "shutting_down" as const,
        message: `Worker shutting down. Run ${WORKER_RESTART_COMMAND} from the repository root to restart it.`,
        restart_command: WORKER_RESTART_COMMAND,
        gpu_note: "The GPU instance is not touched. If it is running, its own idle guard still stops it after 15 idle minutes.",
      };
    })

    .post(API.modelsPlan, async ({ request }): Promise<ModelPlan> => {
      mutation(request, false);
      const input = await body<{ repo_id: string; revision?: string; profile_id?: string }>(request, ModelPlanRequest);
      const resolved = await hub.resolve(input.repo_id, input.revision ?? "main");
      const inventory = status.inventory();
      const plan = buildPlan(input, resolved, {
        catalog, gpuRunning: gpuRunning(), now: clock.now(),
        inventory: { stale: inventory.stale, volume: inventory.volume, verified: (repo, rev) => inventory.items.some((item) => item.repo_id === repo && item.revision === rev && item.state === "verified") },
      });
      store.run("INSERT INTO model_plans (plan_id, expires_at, body) VALUES (?, ?, ?)", plan.plan_id, plan.expires_at, JSON.stringify(plan));
      return plan;
    })
    .post(API.modelsDownload, async ({ request, set, requestId }) => {
      const { who, key } = mutation(request);
      const input = await body<{ plan_id: string; accept_license?: boolean; confirm_wake: boolean }>(request, ModelDownloadRequest);
      const row = store.get<{ body: string }>("SELECT body FROM model_plans WHERE plan_id = ? AND expires_at > ?", input.plan_id, now());
      if (!row) throw new ApiFault(422, "invalid_request", "Unknown or expired plan. Create a new plan and review it first.");
      const plan = JSON.parse(row.body) as ModelPlan;
      if (!plan.download_supported) throw new ApiFault(422, "profile_blocked", `This download is not allowed: ${plan.blockers.join(" ")}`);
      if (plan.requires_license_acceptance && input.accept_license !== true) throw new ApiFault(422, "confirmation_required", "This repository is gated; confirm you have accepted its license (accept_license: true).");
      requireWakeConsent(input.confirm_wake);
      return accept(who, "model.download", { type: "model_download", params: downloadParams(plan, catalog), idempotencyKey: key, profileId: plan.profile_id, repoId: plan.repo_id, revision: plan.resolved_revision }, requestId, set);
    })
    .post(API.modelsLoad, async ({ request, set, requestId }) => {
      const { who, key } = mutation(request);
      const input = await body<{ profile_id: string; settings?: Record<string, unknown>; confirm_wake?: boolean }>(request, ModelLoadRequest);
      const profile = profileOr422(input.profile_id);
      const inventory = status.inventory();
      if (inventory.observed_at && !inventory.items.some((item) => item.repo_id === profile.repo_id && item.revision === profile.revision && item.state === "verified")) {
        throw new ApiFault(422, "profile_blocked", "This model's pinned revision is not downloaded and verified on the GPU. Download it first.");
      }
      requireWakeConsent(input.confirm_wake);
      return accept(who, "model.load", { type: "model_load", params: { profile_id: profile.id, overrides: input.settings ?? {} }, idempotencyKey: key, profileId: profile.id, repoId: profile.repo_id, revision: profile.revision }, requestId, set);
    })
    .post(API.modelsUnload, ({ request, set, requestId }) => {
      const { who, key } = mutation(request);
      return accept(who, "model.unload", { type: "model_unload", params: {}, idempotencyKey: key }, requestId, set);
    })
    .delete(`${API.modelsInventory}/:id`, async ({ request, params, set, requestId }) => {
      const { who, key } = mutation(request);
      const input = await body<{ confirm: string; confirm_wake?: boolean }>(request, ModelDeleteRequest);
      const inventory = status.inventory();
      const item = inventory.items.find((candidate) => candidate.inventory_id === params.id);
      if (!item) throw new ApiFault(404, "not_found", "No such model in the last known inventory.");
      if (item.loaded || item.desired) throw new ApiFault(409, "conflict", "This model is loaded or selected. Unload it and select another model before deleting it.");
      requireWakeConsent(input.confirm_wake);
      return accept(who, "model.delete", { type: "model_delete", params: { inventory_id: item.inventory_id }, idempotencyKey: key, repoId: item.repo_id, revision: item.revision }, requestId, set);
    })

    .post(`${API.jobs}/:id/cancel`, ({ request, params, requestId }) => {
      const { who } = mutation(request, false);
      const job = jobs.cancel(params.id);
      store.audit(now(), who.identity, "job.cancel", "accepted", requestId, { job_id: params.id });
      return job;
    })
    .post(API.benchmarks, async ({ request, set, requestId }) => {
      const { who, key } = mutation(request);
      const input = await body<Record<string, unknown> & { profile_id: string; confirm_cost: boolean }>(request, BenchmarkRequest);
      if (input.confirm_cost !== true) throw new ApiFault(422, "confirmation_required", "Benchmarks use paid GPU time; resend with confirm_cost: true.");
      const profile = profileOr422(input.profile_id);
      const { confirm_cost: _confirmed, ...params } = input;
      return accept(who, "benchmark.start", { type: "benchmark", params, idempotencyKey: key, profileId: profile.id, repoId: profile.repo_id, revision: profile.revision }, requestId, set);
    })

    .put(API.settings, async ({ request, requestId }) => {
      const { who } = mutation(request, false);
      const input = await body<Record<string, unknown>>(request, SettingsUpdate);
      if (typeof input.gpu_budget_hard_limit_usd === "number" && costs.rates().rates === null) {
        throw new ApiFault(422, "invalid_request", `A budget needs a rate file to be enforced: ${costs.rates().reason}`);
      }
      if (typeof input.timezone === "string") {
        try {
          new Intl.DateTimeFormat("en", { timeZone: input.timezone });
        } catch {
          throw new ApiFault(422, "invalid_request", "Unknown timezone.");
        }
      }
      for (const [key, value] of Object.entries(input)) store.setSetting(key, value);
      store.audit(now(), who.identity, "settings.update", "accepted", requestId, { keys: Object.keys(input) });
      return settingsResponse();
    })
    .post(API.workspaces, async ({ request, set, requestId }) => {
      const { who } = mutation(request);
      const { name } = await body<{ name: string }>(request, WorkspaceCreateRequest);
      if (store.get("SELECT 1 FROM workspace_registry WHERE name = ?", name)) throw new ApiFault(409, "conflict", "A workspace with that name already exists.");
      const token = `lab_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
      store.run("INSERT INTO workspace_registry (name, created_at, token_hash, session_state) VALUES (?, ?, ?, 'none')", name, now(), tokenHash(token));
      store.audit(now(), who.identity, "workspace.create", "accepted", requestId, { name });
      set.status = 201;
      return { workspace: workspaces().items.find((item) => item.name === name)!, gateway_token: token };
    });

  if (transport === "admin_socket") {
    app
      .post(`${API.workspaces}/:name/token`, ({ params, request }) => {
        const who = auth.require(request, transport);
        const token = `lab_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
        if (!store.run("UPDATE workspace_registry SET token_hash = ? WHERE name = ?", tokenHash(token), params.name)) throw new ApiFault(404, "not_found", "No such workspace.");
        store.audit(now(), who.identity, "workspace.rotate_token", "accepted", null, { name: params.name });
        return { gateway_token: token };
      })
      .put(`${API.workspaces}/:name/session`, async ({ params, request }) => {
        auth.require(request, transport);
        const input = (await request.json()) as { state?: string; pinned_profile_id?: string | null; new_task?: boolean };
        const state = oneOf(input.state, ["active", "detached", "none"], "state") ?? "none";
        if (!store.run("UPDATE workspace_registry SET session_state = ?, pinned_profile_id = COALESCE(?, pinned_profile_id) WHERE name = ?", state, input.pinned_profile_id ?? null, params.name)) {
          throw new ApiFault(404, "not_found", "No such workspace.");
        }
        if (input.new_task) store.run("DELETE FROM operator_settings WHERE key = ?", `task:${params.name}`);
        return { ok: true };
      });
  }

  if (services.mock) {
    app.post("/__mock/scenario", async ({ request }) => {
      const { name } = (await request.json()) as { name: string };
      services.mock!.scenario(name);
      await services.reconciler.tick();
      await services.reconciler.sample();
      return { ok: true, scenario: name };
    });
  }

  app.get("/*", ({ request, set }) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    if (path.startsWith("/api/") || path.startsWith("/__mock/")) throw new ApiFault(404, "not_found", "No such route.");
    const root = normalize(config.dashboardDir);
    const candidate = normalize(join(root, path));
    const file = candidate.startsWith(root + sep) && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(root, "index.html");
    if (!existsSync(file)) throw new ApiFault(404, "not_found", "The dashboard bundle is not installed.");
    set.headers["cache-control"] = file.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable";
    return Bun.file(file);
  });

  function settingsResponse(): SettingsResponse {
    return {
      refresh_interval_seconds: store.setting("refresh_interval_seconds", LIMITS.defaultRefreshSeconds),
      timezone: store.setting("timezone", "UTC"),
      gpu_budget_hard_limit_usd: costs.hardLimit(),
      gpu_budget_soft_thresholds_percent: costs.softThresholds(),
      search_provider: store.setting("search_provider", "searxng"),
      keep_alive_default_seconds: store.setting("keep_alive_default_seconds", 1800),
      policy: {
        idle_timeout_seconds: config.idleSeconds, idle_timeout_source: "deployment", environment: config.environment,
        wake_queue_cap: config.queueCap, per_user_concurrency: config.perUserConcurrency,
      },
      secrets_present: services.secretsPresent(),
      version: { release: config.version, commit: config.commit, catalog_version: catalog.catalog_version },
      services: [
        { name: "control", healthy: true },
        { name: "gateway", healthy: existsSync(config.controlSocket) ? true : null },
        { name: "gpu-supervisor", healthy: gpuRunning() ? status.status().service_state === "ready" : null },
      ],
      runbooks: RUNBOOKS,
    };
  }

  function workspaces(): WorkspacesResponse {
    return {
      items: store.all<{ name: string; created_at: string; pinned_profile_id: string | null; session_state: "active" | "detached" | "none" | null; last_checkpoint_at: string | null }>(
        "SELECT name, created_at, pinned_profile_id, session_state, last_checkpoint_at FROM workspace_registry ORDER BY name",
      ).map((row) => ({
        name: row.name, path: `${config.dataDir}/workspaces/${row.name}`, created_at: row.created_at, storage_bytes: null,
        last_checkpoint_at: row.last_checkpoint_at, session_state: row.session_state, pinned_profile_id: row.pinned_profile_id,
        resume_command: `lab opencode --workspace ${row.name}`,
      })),
    };
  }

  return app;
}
