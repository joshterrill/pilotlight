import { Type as T, type Static, type TLiteral, type TSchema, type TUnion } from "@sinclair/typebox";

export function StringEnum<const V extends readonly [string, ...string[]]>(values: V) {
  return T.Union(values.map((v) => T.Literal(v))) as unknown as TUnion<{
    -readonly [K in keyof V]: TLiteral<V[K]>;
  }>;
}

export const Nullable = <S extends TSchema>(schema: S) => T.Union([schema, T.Null()]);

export const CLOSED = { additionalProperties: false } as const;

/** Display only. Durations and countdowns are always separate numeric fields. */
export const IsoTime = T.String({ description: "UTC ISO-8601 timestamp" });

export const EC2_STATES = ["pending", "running", "stopping", "stopped", "shutting-down", "terminated", "unknown"] as const;
export const SERVICE_STATES = ["bootstrapping", "starting", "ready", "draining", "failed", "offline"] as const;
export const MODEL_STATES = ["none", "downloading", "verified", "loading", "ready", "unloading", "failed"] as const;
export const JOB_STATES = ["queued", "running", "cancel_requested", "succeeded", "failed", "canceled", "interrupted"] as const;
export const TERMINAL_JOB_STATES = ["succeeded", "failed", "canceled", "interrupted"] as const;

export const JOB_TYPES = [
  "gpu_start",
  "gpu_stop",
  "model_download",
  "model_load",
  "model_unload",
  "model_delete",
  "benchmark",
] as const;

export const LEASE_KINDS = [
  "inference",
  "download",
  "verify",
  "load",
  "unload",
  "delete",
  "benchmark",
  "bootstrap",
  "reservation",
  "keep_alive",
  "recovery",
] as const;

export const IDLE_REASONS = [
  "active_inference",
  "download",
  "load",
  "benchmark",
  "keep_alive",
  "bootstrap",
  "other_work",
  "idle",
  "draining",
  "offline",
  "instance_stopped",
] as const;

export const STOP_REASONS = ["idle_timeout", "manual_stop", "force_stop", "budget_stop", "failure", "external", "unknown"] as const;

export const WAKE_PHASES = [
  "starting_instance",
  "waiting_for_ec2",
  "waiting_for_supervisor",
  "reserving",
  "loading_model",
  "ready",
  "failed",
] as const;

export const ENGINES = ["vllm", "sglang", "llamacpp"] as const;

export const Ec2State = StringEnum(EC2_STATES);
export const ServiceState = StringEnum(SERVICE_STATES);
export const ModelState = StringEnum(MODEL_STATES);
export const JobState = StringEnum(JOB_STATES);
export const JobType = StringEnum(JOB_TYPES);
export const LeaseKind = StringEnum(LEASE_KINDS);
export const IdleReason = StringEnum(IDLE_REASONS);
export const StopReason = StringEnum(STOP_REASONS);
export const WakePhase = StringEnum(WAKE_PHASES);
export const Engine = StringEnum(ENGINES);

export type Ec2State = Static<typeof Ec2State>;
export type ServiceState = Static<typeof ServiceState>;
export type ModelState = Static<typeof ModelState>;
export type JobState = Static<typeof JobState>;
export type JobType = Static<typeof JobType>;
export type LeaseKind = Static<typeof LeaseKind>;
export type IdleReason = Static<typeof IdleReason>;
export type StopReason = Static<typeof StopReason>;
export type WakePhase = Static<typeof WakePhase>;
export type Engine = Static<typeof Engine>;

/** `retryable` is true only for pre-admission failures. */
export const ErrorBody = T.Object({
  code: T.String(),
  message: T.String(),
  request_id: T.String(),
  retryable: T.Boolean(),
  job_id: T.Optional(T.String()),
  details: T.Optional(T.Record(T.String(), T.Unknown())),
});
export type ErrorBody = Static<typeof ErrorBody>;

export const OpenAiError = T.Object({
  error: T.Object({
    message: T.String(),
    type: T.String(),
    param: Nullable(T.String()),
    code: Nullable(T.String()),
  }),
});
export type OpenAiError = Static<typeof OpenAiError>;

export const ModelRef = T.Object({
  profile_id: T.String(),
  repo_id: T.String(),
  revision: T.String({ description: "Immutable commit SHA" }),
});
export type ModelRef = Static<typeof ModelRef>;

/** true = verified by self-test, false = verified unsupported, null = not verified (never shown as available). */
export const Capabilities = T.Object({
  tools: Nullable(T.Boolean()),
  reasoning: Nullable(T.Boolean()),
  images: Nullable(T.Boolean()),
});
export type Capabilities = Static<typeof Capabilities>;

export const ErrorInfo = T.Object({ code: T.String(), message: T.String(), at: IsoTime });
export type ErrorInfo = Static<typeof ErrorInfo>;

export const LIMITS = {
  refreshIntervalsSeconds: [5, 15, 30, 60],
  defaultRefreshSeconds: 15,
  keepAliveMinSeconds: 60,
  keepAliveMaxSeconds: 3600,
  idleTimeoutSeconds: 900,
  metricsWindowsSeconds: [900, 3600, 21600, 86400, 604800],
} as const;

export const CONFIRM = {
  forceStopGpu: "FORCE-STOP-GPU",
  stopWorker: "STOP-WORKER",
  deleteModel: "DELETE-MODEL",
} as const;

export const WORKER_RESTART_COMMAND = "./start-worker.sh";
