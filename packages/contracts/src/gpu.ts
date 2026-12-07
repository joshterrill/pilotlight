/** The Python supervisor (gpu/supervisor) is the server side of these shapes; tests/contract checks the two against each other. */
import { Type as T, type Static } from "@sinclair/typebox";
import {
  CLOSED,
  Capabilities,
  Engine,
  IdleReason,
  IsoTime,
  JobState,
  LeaseKind,
  ModelState,
  Nullable,
  ServiceState,
  StopReason,
  StringEnum,
} from "./common.ts";
import { InventoryItem } from "./models.ts";
import { JobProgress } from "./jobs.ts";

export const GPU_ROLES = ["control", "inference"] as const;

export const GpuLoadedModel = T.Object({
  profile_id: T.String(),
  repo_id: T.String(),
  revision: T.String(),
  engine: Engine,
  engine_version: Nullable(T.String()),
  quantization: Nullable(T.String()),
  epoch: T.Integer(),
  loaded_at: IsoTime,
  context_limit_tokens: T.Integer(),
  output_limit_tokens: T.Integer(),
  capabilities: Capabilities,
});
export type GpuLoadedModel = Static<typeof GpuLoadedModel>;

export const GPU_JOB_TYPES = ["download", "load", "unload", "delete", "benchmark"] as const;

export const GpuJob = T.Object({
  job_id: T.String(),
  type: StringEnum(GPU_JOB_TYPES),
  state: JobState,
  created_at: IsoTime,
  finished_at: Nullable(IsoTime),
  params: T.Record(T.String(), T.Unknown()),
  progress: Nullable(JobProgress),
  error: Nullable(T.Object({ code: T.String(), message: T.String() })),
  result: Nullable(T.Record(T.String(), T.Unknown())),
});
export type GpuJob = Static<typeof GpuJob>;

export const GpuStatus = T.Object({
  boot_id: T.String(),
  sequence: T.Integer(),
  service_state: ServiceState,
  model_state: ModelState,
  admission_closed: T.Boolean(),
  draining: T.Boolean(),
  drain_reason: Nullable(StopReason),
  loaded_model: Nullable(GpuLoadedModel),
  last_model_error: Nullable(T.Object({ code: T.String(), message: T.String(), at: IsoTime })),
  leases: T.Object({
    active: T.Integer(),
    by_kind: T.Record(T.String(), T.Integer()),
  }),
  idle: T.Object({
    timeout_seconds: T.Integer(),
    remaining_seconds: Nullable(T.Number()),
    idle_for_seconds: Nullable(T.Number()),
    reason: IdleReason,
    last_work_ended_at: Nullable(IsoTime),
  }),
  keep_alive: Nullable(T.Object({ remaining_seconds: T.Number(), reason: T.String() })),
  jobs: T.Array(GpuJob),
  uptime_seconds: T.Number(),
  guard_healthy: T.Boolean({ description: "Idle guard ticked recently" }),
  previous_shutdown: Nullable(
    T.Object({ reason: StopReason, at: Nullable(IsoTime), boot_id: T.String() }, { description: "Why the previous boot ended" }),
  ),
});
export type GpuStatus = Static<typeof GpuStatus>;

export const GpuReserveRequest = T.Object({
  request_id: T.String({ minLength: 8, maxLength: 64 }),
  kind: StringEnum(["reservation", "keep_alive"]),
  ttl_seconds: T.Integer({ minimum: 10, maximum: 3600 }),
  reason: T.String({ maxLength: 200 }),
}, CLOSED);
export type GpuReserveRequest = Static<typeof GpuReserveRequest>;

export const GpuReservation = T.Object({
  reservation_id: T.String(),
  kind: LeaseKind,
  remaining_seconds: T.Number(),
  boot_id: T.String(),
});
export type GpuReservation = Static<typeof GpuReservation>;

export const GpuJobRequest = T.Object({
  job_id: T.String({ pattern: "^[0-9a-f-]{36}$" }),
  type: StringEnum(GPU_JOB_TYPES),
  params: T.Record(T.String(), T.Unknown()),
}, CLOSED);
export type GpuJobRequest = Static<typeof GpuJobRequest>;

export const GpuDrainRequest = T.Object({
  request_id: T.String({ minLength: 8, maxLength: 64 }),
  reason: StringEnum(["manual_stop", "force_stop", "budget_stop"]),
}, CLOSED);
export type GpuDrainRequest = Static<typeof GpuDrainRequest>;

export const GpuInventory = T.Object({
  observed_at: IsoTime,
  boot_id: T.String(),
  volume: T.Object({ total_bytes: T.Number(), free_bytes: T.Number(), reserve_bytes: T.Number() }),
  items: T.Array(T.Omit(InventoryItem, ["desired", "compatible_profiles"])),
});
export type GpuInventory = Static<typeof GpuInventory>;

/** Pre-admission rejection: no lease was taken and nothing reached the engine, so retrying is safe. */
export const GpuError = T.Object({
  code: T.String(),
  message: T.String(),
  retryable: T.Boolean(),
  pre_admission: T.Boolean(),
});
export type GpuError = Static<typeof GpuError>;

export const GPU_ERROR_CODES = {
  admissionClosed: "admission_closed",
  modelNotReady: "model_not_ready",
  modelChanged: "model_changed",
  forbiddenRole: "forbidden_role",
  profileBlocked: "profile_blocked",
  conflict: "conflict",
  notFound: "not_found",
  invalid: "invalid_request",
} as const;
