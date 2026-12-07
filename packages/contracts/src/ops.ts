import { Type as T, type Static } from "@sinclair/typebox";
import { CLOSED, IsoTime, Nullable, StringEnum } from "./common.ts";

export const SessionResponse = T.Object({
  identity: T.String(),
  auth: StringEnum(["tailscale", "password", "local_socket", "mock"]),
  csrf_token: T.String({ description: "Send as X-CSRF-Token on every mutation" }),
});
export type SessionResponse = Static<typeof SessionResponse>;

export const LoginRequest = T.Object({ credential: T.String({ minLength: 16, maxLength: 256 }) }, CLOSED);

export const GpuStartRequest = T.Object({
  confirm_cost: T.Boolean({ description: "Operator acknowledged that starting the GPU incurs compute charges" }),
  preload_profile_id: T.Optional(T.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" })),
}, CLOSED);
export type GpuStartRequest = Static<typeof GpuStartRequest>;

export const GpuStopRequest = T.Object({
  force: T.Optional(T.Boolean()),
  confirm: T.Optional(T.Literal("FORCE-STOP-GPU", { description: "Required when force is true" })),
}, CLOSED);
export type GpuStopRequest = Static<typeof GpuStopRequest>;

export const KeepAliveRequest = T.Object({
  duration_seconds: T.Integer({ minimum: 60, maximum: 3600 }),
  reason: T.String({ minLength: 1, maxLength: 200 }),
}, CLOSED);
export type KeepAliveRequest = Static<typeof KeepAliveRequest>;

export const KeepAliveResponse = T.Object({
  active: T.Boolean(),
  remaining_seconds: Nullable(T.Number()),
  reason: Nullable(T.String()),
}, CLOSED);
export type KeepAliveResponse = Static<typeof KeepAliveResponse>;

export const WorkerStopRequest = T.Object({ confirm: T.Literal("STOP-WORKER") }, CLOSED);
export type WorkerStopRequest = Static<typeof WorkerStopRequest>;

export const WorkerStopAccepted = T.Object({
  state: T.Literal("shutting_down"),
  message: T.String(),
  restart_command: T.String(),
  gpu_note: T.String({ description: "The GPU is not touched; its own idle guard keeps running" }),
});
export type WorkerStopAccepted = Static<typeof WorkerStopAccepted>;

export const BENCHMARK_WORKLOADS = [
  "short_mixed",
  "long_coding",
  "research_reasoning",
  "tool_calling",
  "long_retrieval",
  "repeated_prefix",
  "context_efficiency",
] as const;

export const BenchmarkRequest = T.Object({
  profile_id: T.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" }),
  workload: StringEnum(BENCHMARK_WORKLOADS),
  repetitions: T.Integer({ minimum: 1, maximum: 20 }),
  context_tokens: T.Optional(T.Integer({ minimum: 1024, maximum: 1048576 })),
  max_output_tokens: T.Optional(T.Integer({ minimum: 16, maximum: 16384 })),
  reasoning: T.Optional(StringEnum(["off", "low", "medium", "high"])),
  cache: StringEnum(["cold", "warm"]),
  confirm_cost: T.Boolean(),
}, CLOSED);
export type BenchmarkRequest = Static<typeof BenchmarkRequest>;

/** Stats are over repetitions at concurrency 1. Null means the engine did not expose the value. */
export const BenchmarkResult = T.Object({
  benchmark_id: T.String(),
  job_id: T.String(),
  completed_at: IsoTime,
  profile_id: T.String(),
  repo_id: T.String(),
  revision: T.String(),
  engine: T.String(),
  engine_image: Nullable(T.String()),
  instance_type: Nullable(T.String()),
  gpu_name: Nullable(T.String()),
  workload: T.String(),
  cache: T.String(),
  reasoning: Nullable(T.String()),
  repetitions: T.Integer(),
  failures: T.Integer(),
  prompt_tokens_median: Nullable(T.Number()),
  completion_tokens_median: Nullable(T.Number()),
  decode_tokens_per_second: T.Object({
    median: Nullable(T.Number()),
    p95: Nullable(T.Number()),
    min: Nullable(T.Number()),
    max: Nullable(T.Number()),
  }),
  end_to_end_tokens_per_second_median: Nullable(T.Number()),
  ttft_seconds: T.Object({ p50: Nullable(T.Number()), p95: Nullable(T.Number()) }),
  cache_reuse_ratio: Nullable(T.Number()),
  speculative_acceptance_ratio: Nullable(T.Number()),
  tool_calls_correct: Nullable(T.Integer()),
  tool_calls_total: Nullable(T.Integer()),
  target_tokens_per_second: T.Number(),
  target_met: Nullable(T.Boolean({ description: "Null when not measurable; never assumed" })),
});
export type BenchmarkResult = Static<typeof BenchmarkResult>;

export const BenchmarkListResponse = T.Object({ items: T.Array(BenchmarkResult) });
export type BenchmarkListResponse = Static<typeof BenchmarkListResponse>;

export const LOG_SERVICES = [
  "control",
  "gateway",
  "search",
  "backup",
  "supervisor",
  "idle-guard",
  "engine",
  "firstboot",
] as const;
export const GPU_LOG_SERVICES = ["supervisor", "idle-guard", "engine", "firstboot"] as const;

export const LogsQuery = T.Object({
  service: StringEnum(LOG_SERVICES),
  cursor: T.Optional(T.String({ maxLength: 256 })),
  level: T.Optional(StringEnum(["debug", "info", "warning", "error"])),
  limit: T.Optional(T.Integer({ minimum: 1, maximum: 500 })),
});

export const LogLine = T.Object({
  at: Nullable(IsoTime),
  level: StringEnum(["debug", "info", "warning", "error"]),
  message: T.String({ description: "Redacted; render as text, never as HTML" }),
});
export type LogLine = Static<typeof LogLine>;

export const LogsResponse = T.Object({
  service: T.String(),
  source: StringEnum(["live", "cached"]),
  cached_at: Nullable(IsoTime),
  lines: T.Array(LogLine),
  next_cursor: Nullable(T.String()),
});
export type LogsResponse = Static<typeof LogsResponse>;

export const CostsResponse = T.Object({
  generated_at: IsoTime,
  rates: Nullable(
    T.Object({
      source: T.String(),
      as_of: T.String(),
      region: T.String(),
      gpu_hourly_usd: T.Number(),
      worker_hourly_usd: T.Number(),
      ebs_gp3_gb_month_usd: T.Number(),
      public_ipv4_hourly_usd: T.Number(),
    }),
  ),
  rates_missing_reason: Nullable(T.String()),
  gpu: T.Object({
    session_elapsed_seconds: Nullable(T.Number()),
    session_estimate_usd: Nullable(T.Number()),
    today_seconds: T.Number(),
    today_estimate_usd: Nullable(T.Number()),
    month_seconds: T.Number(),
    month_estimate_usd: Nullable(T.Number()),
    intervals_estimated: T.Boolean({ description: "True when any interval boundary was inferred, not observed" }),
  }),
  fixed_monthly: T.Object({
    worker_compute_usd: Nullable(T.Number()),
    storage_usd: Nullable(T.Number()),
    public_ipv4_usd: Nullable(T.Number()),
  }),
  cost_per_million_tokens_usd: Nullable(T.Number({ description: "Allocated GPU time / committed tokens, this month" })),
  budget: T.Object({
    hard_limit_usd: Nullable(T.Number()),
    soft_thresholds_percent: T.Array(T.Number()),
    percent_used: Nullable(T.Number()),
    state: StringEnum(["unset", "ok", "soft_alert", "hard_limit"]),
  }),
  actual_billing: Nullable(T.Object({ month_to_date_usd: T.Number(), synced_at: IsoTime, lagged: T.Literal(true) })),
});
export type CostsResponse = Static<typeof CostsResponse>;

export const SettingsUpdate = T.Object({
  refresh_interval_seconds: T.Optional(T.Union([T.Literal(5), T.Literal(15), T.Literal(30), T.Literal(60)])),
  timezone: T.Optional(T.String({ pattern: "^[A-Za-z0-9_+/-]{1,64}$" })),
  gpu_budget_hard_limit_usd: T.Optional(Nullable(T.Number({ minimum: 1, maximum: 1000000 }))),
  gpu_budget_soft_thresholds_percent: T.Optional(T.Array(T.Integer({ minimum: 1, maximum: 100 }), { maxItems: 5 })),
  search_provider: T.Optional(StringEnum(["searxng", "tavily", "exa"])),
  keep_alive_default_seconds: T.Optional(T.Integer({ minimum: 60, maximum: 3600 })),
}, CLOSED);
export type SettingsUpdate = Static<typeof SettingsUpdate>;

export const SettingsResponse = T.Object({
  refresh_interval_seconds: T.Integer(),
  timezone: T.String(),
  gpu_budget_hard_limit_usd: Nullable(T.Number()),
  gpu_budget_soft_thresholds_percent: T.Array(T.Number()),
  search_provider: T.String(),
  keep_alive_default_seconds: T.Integer(),
  policy: T.Object({
    idle_timeout_seconds: T.Integer(),
    idle_timeout_source: T.Literal("deployment"),
    environment: T.String(),
    wake_queue_cap: T.Integer(),
    per_user_concurrency: T.Integer(),
  }),
  secrets_present: T.Record(T.String(), T.Boolean(), { description: "Presence only, never values" }),
  version: T.Object({
    release: T.String(),
    commit: Nullable(T.String()),
    catalog_version: T.String(),
  }),
  services: T.Array(T.Object({ name: T.String(), healthy: Nullable(T.Boolean()) })),
  runbooks: T.Array(T.Object({ title: T.String(), path: T.String() })),
});
export type SettingsResponse = Static<typeof SettingsResponse>;

export const WorkspaceName = T.String({ pattern: "^[a-z0-9][a-z0-9-]{1,39}$" });

export const Workspace = T.Object({
  name: T.String(),
  path: T.String(),
  created_at: IsoTime,
  storage_bytes: Nullable(T.Number()),
  last_checkpoint_at: Nullable(IsoTime),
  session_state: Nullable(StringEnum(["active", "detached", "none"])),
  pinned_profile_id: Nullable(T.String()),
  resume_command: T.String(),
});
export type Workspace = Static<typeof Workspace>;

export const WorkspacesResponse = T.Object({ items: T.Array(Workspace) });
export type WorkspacesResponse = Static<typeof WorkspacesResponse>;

export const WorkspaceCreateRequest = T.Object({ name: WorkspaceName }, CLOSED);
export type WorkspaceCreateRequest = Static<typeof WorkspaceCreateRequest>;

export const WorkspaceCreateResponse = T.Object({ workspace: Workspace, gateway_token: T.String() });
export type WorkspaceCreateResponse = Static<typeof WorkspaceCreateResponse>;

export const GpuMetricsQuery = T.Object({
  window: T.Optional(T.Integer({ minimum: 60, maximum: 604800 })),
  step: T.Optional(T.Integer({ minimum: 1, maximum: 86400 })),
}, CLOSED);
export type GpuMetricsQuery = Static<typeof GpuMetricsQuery>;
