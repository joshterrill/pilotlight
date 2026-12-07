import { Type as T, type Static } from "@sinclair/typebox";
import {
  Capabilities,
  Ec2State,
  Engine,
  ErrorInfo,
  IdleReason,
  IsoTime,
  JobState,
  JobType,
  ModelRef,
  ModelState,
  Nullable,
  ServiceState,
  StopReason,
  StringEnum,
  WakePhase,
} from "./common.ts";

export const LoadedModel = T.Composite([
  ModelRef,
  T.Object({
    engine: Engine,
    engine_version: Nullable(T.String()),
    quantization: Nullable(T.String()),
    epoch: T.Integer({ description: "Increments on every successful model load" }),
    loaded_at: IsoTime,
    context_limit_tokens: T.Integer(),
    output_limit_tokens: T.Integer(),
    capabilities: Capabilities,
    vram_used_bytes: Nullable(T.Number()),
    host_ram_used_bytes: Nullable(T.Number()),
  }),
]);
export type LoadedModel = Static<typeof LoadedModel>;

export const JobSummary = T.Object({
  job_id: T.String(),
  type: JobType,
  state: JobState,
  created_at: IsoTime,
  profile_id: Nullable(T.String()),
});
export type JobSummary = Static<typeof JobSummary>;

export const ALERT_CODES = [
  "bootstrap_failed",
  "gpu_start_failed",
  "model_load_failed",
  "unexpected_stop",
  "idle_guard_unhealthy",
  "disk_high",
  "memory_pressure",
  "swap_in_use",
  "budget_threshold",
  "budget_hard_limit",
  "stale_observations",
  "gpu_session_long",
] as const;

export const Alert = T.Object({
  id: T.String(),
  code: StringEnum(ALERT_CODES),
  severity: StringEnum(["info", "warning", "critical"]),
  message: T.String(),
  raised_at: IsoTime,
});
export type Alert = Static<typeof Alert>;

export const StatusResponse = T.Object({
  observed_at: IsoTime,
  mock: T.Boolean({ description: "True only when served by the labeled local mock control plane" }),
  ec2_state: Ec2State,
  ec2_observed_at: Nullable(IsoTime),
  service_state: ServiceState,
  model_state: ModelState,
  boot_id: Nullable(T.String()),
  desired_model: Nullable(ModelRef),
  loaded_model: Nullable(LoadedModel),
  last_loaded_model: Nullable(ModelRef),
  last_model_error: Nullable(ErrorInfo),
  active_requests: T.Integer(),
  queued_requests: T.Integer(),
  active_jobs: T.Array(JobSummary),
  idle: T.Object({
    timeout_seconds: T.Integer(),
    remaining_seconds: Nullable(T.Number({ description: "GPU monotonic remaining at observed_at; null unless idle and running" })),
    reason: IdleReason,
    last_work_ended_at: Nullable(IsoTime),
    next_eligible_stop_at: Nullable(IsoTime),
  }),
  keep_alive: Nullable(T.Object({ remaining_seconds: T.Number(), reason: T.String() })),
  last_stop: Nullable(T.Object({ reason: StopReason, at: IsoTime })),
  wake: Nullable(
    T.Object({
      phase: WakePhase,
      started_at: IsoTime,
      elapsed_seconds: T.Number(),
      error: Nullable(T.Object({ code: T.String(), message: T.String() })),
    }),
  ),
  metrics: T.Object({ available: T.Boolean(), stale: T.Boolean(), last_sample_at: Nullable(IsoTime) }),
  budget: T.Object({
    can_start: T.Boolean(),
    reason: Nullable(T.String()),
    hard_limit_usd: Nullable(T.Number()),
    month_to_date_usd: Nullable(T.Number()),
  }),
  worker: T.Object({
    state: StringEnum(["running", "shutting_down"]),
    version: T.String(),
    started_at: IsoTime,
  }),
  alerts: T.Array(Alert),
});
export type StatusResponse = Static<typeof StatusResponse>;

// Telemetry (§13): unsupported or missing values are null, never zero.

export const GpuDeviceSample = T.Object({
  index: T.Integer(),
  name: Nullable(T.String()),
  uuid: Nullable(T.String()),
  driver_version: Nullable(T.String()),
  cuda_driver_version: Nullable(T.String({ description: "CUDA version supported by the driver, not an installed toolkit" })),
  compute_capability: Nullable(T.String()),
  memory_total_bytes: Nullable(T.Number()),
  memory_used_bytes: Nullable(T.Number()),
  memory_free_bytes: Nullable(T.Number()),
  gpu_utilization_percent: Nullable(T.Number()),
  memory_utilization_percent: Nullable(T.Number()),
  temperature_celsius: Nullable(T.Number()),
  power_watts: Nullable(T.Number()),
  power_limit_watts: Nullable(T.Number()),
  fan_percent: Nullable(T.Number()),
  clock_graphics_mhz: Nullable(T.Number()),
  clock_memory_mhz: Nullable(T.Number()),
  ecc_errors_uncorrected: Nullable(T.Number()),
  pcie_tx_bytes_per_second: Nullable(T.Number()),
  pcie_rx_bytes_per_second: Nullable(T.Number()),
});
export type GpuDeviceSample = Static<typeof GpuDeviceSample>;

export const HostSample = T.Object({
  cpu_percent: Nullable(T.Number()),
  memory_total_bytes: Nullable(T.Number()),
  memory_used_bytes: Nullable(T.Number()),
  swap_used_bytes: Nullable(T.Number()),
  disks: T.Array(T.Object({ mount: T.String(), total_bytes: T.Number(), used_bytes: T.Number() })),
});
export type HostSample = Static<typeof HostSample>;

export const EngineSample = T.Object({
  profile_id: Nullable(T.String()),
  decode_tokens_per_second: Nullable(T.Number()),
  ttft_seconds: Nullable(T.Number()),
  running_requests: T.Integer({ description: "From the admission ledger, authoritative" }),
  queued_requests: T.Integer(),
  cache_reuse_ratio: Nullable(T.Number()),
  speculative_acceptance_ratio: Nullable(T.Number()),
  host_ram_used_bytes: Nullable(T.Number()),
});
export type EngineSample = Static<typeof EngineSample>;

export const GpuSample = T.Object({
  sampled_at: IsoTime,
  boot_id: T.String(),
  sequence: T.Integer(),
  devices: T.Array(GpuDeviceSample),
  host: HostSample,
  engine: EngineSample,
  idle: T.Object({ remaining_seconds: Nullable(T.Number()) }),
  errors: T.Array(T.String()),
});
export type GpuSample = Static<typeof GpuSample>;

const Series = T.Array(Nullable(T.Number()), { description: "Aligned with `t`; null is a gap" });

export const GpuMetricsResponse = T.Object({
  window_seconds: T.Integer(),
  step_seconds: T.Integer(),
  live: T.Boolean({ description: "False when the GPU is not running; history is cached" }),
  stale: T.Boolean(),
  last_sample_at: Nullable(IsoTime),
  current: Nullable(GpuSample),
  gpu: T.Object({
    t: T.Array(T.Number({ description: "Unix seconds" })),
    gpu_utilization_percent: Series,
    memory_used_bytes: Series,
    power_watts: Series,
    temperature_celsius: Series,
    decode_tokens_per_second: Series,
    ttft_seconds: Series,
    active_requests: Series,
    queued_requests: Series,
  }),
  worker: T.Object({
    t: T.Array(T.Number()),
    cpu_percent: Series,
    memory_used_bytes: Series,
    swap_used_bytes: Series,
    data_disk_used_bytes: Series,
  }),
});
export type GpuMetricsResponse = Static<typeof GpuMetricsResponse>;

export const InstanceInfo = T.Object({
  role: StringEnum(["worker", "gpu"]),
  instance_id: Nullable(T.String()),
  instance_type: Nullable(T.String()),
  region: T.String(),
  availability_zone: Nullable(T.String()),
  ec2_state: Ec2State,
  private_ip: Nullable(T.String()),
  launch_time: Nullable(IsoTime),
  system: Nullable(HostSample),
  system_observed_at: Nullable(IsoTime),
  stale: T.Boolean(),
});
export type InstanceInfo = Static<typeof InstanceInfo>;

export const InstancesResponse = T.Object({ instances: T.Array(InstanceInfo) });
export type InstancesResponse = Static<typeof InstancesResponse>;
