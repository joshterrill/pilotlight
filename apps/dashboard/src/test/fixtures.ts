/** TEST FIXTURES ONLY — synthetic data, never shipped in the production bundle. */
import type {
  BenchmarkResult,
  CatalogProfile,
  CatalogResponse,
  CostsResponse,
  GpuMetricsResponse,
  GpuSample,
  InstancesResponse,
  InventoryItem,
  InventoryResponse,
  Job,
  JobDetail,
  LoadedModel,
  LogsResponse,
  ModelPlan,
  ModelRef,
  ModelSearchResponse,
  SettingsResponse,
  StatusResponse,
  WorkspacesResponse,
} from "@lab/contracts";

const REV = "b9ce18a6887e18c089fdea8509a33e63429a3300";
export const modelRef: ModelRef = { profile_id: "qwen-flash-primary", repo_id: "nvidia/Qwen3.8-Flash-Next-FP4-Local", revision: REV };

export const loadedModel: LoadedModel = {
  ...modelRef,
  engine: "vllm",
  engine_version: "test-build",
  quantization: "modelopt_mixed",
  epoch: 3,
  loaded_at: "2026-12-06T19:40:00Z",
  context_limit_tokens: 32768,
  output_limit_tokens: 8192,
  capabilities: { tools: true, reasoning: null, images: false },
  vram_used_bytes: 88 * 1024 ** 3,
  host_ram_used_bytes: null,
};

export function statusStopped(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return {
    observed_at: "2026-12-06T20:00:00Z",
    mock: false,
    ec2_state: "stopped",
    ec2_observed_at: "2026-12-06T19:59:50Z",
    service_state: "offline",
    model_state: "none",
    boot_id: null,
    desired_model: modelRef,
    loaded_model: null,
    last_loaded_model: modelRef,
    last_model_error: null,
    active_requests: 0,
    queued_requests: 0,
    active_jobs: [],
    idle: {
      timeout_seconds: 900,
      remaining_seconds: null,
      reason: "instance_stopped",
      last_work_ended_at: "2026-12-06T19:41:00Z",
      next_eligible_stop_at: null,
    },
    keep_alive: null,
    last_stop: { reason: "idle_timeout", at: "2026-12-06T19:57:00Z" },
    wake: null,
    metrics: { available: false, stale: true, last_sample_at: "2026-12-06T19:57:00Z" },
    budget: { can_start: true, reason: null, hard_limit_usd: null, month_to_date_usd: null },
    worker: { state: "running", version: "0.1.0", started_at: "2026-12-01T00:00:00Z" },
    alerts: [],
    ...overrides,
  };
}

export function statusRunningIdle(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return statusStopped({
    ec2_state: "running",
    service_state: "ready",
    model_state: "ready",
    boot_id: "boot-1",
    loaded_model: loadedModel,
    idle: {
      timeout_seconds: 900,
      remaining_seconds: 600,
      reason: "idle",
      last_work_ended_at: "2026-12-06T19:55:00Z",
      next_eligible_stop_at: "2026-12-06T20:10:00Z",
    },
    last_stop: null,
    metrics: { available: true, stale: false, last_sample_at: "2026-12-06T19:59:58Z" },
    ...overrides,
  });
}

export function gpuSample(overrides: Partial<GpuSample> = {}): GpuSample {
  return {
    sampled_at: "2026-12-06T19:59:58Z",
    boot_id: "boot-1",
    sequence: 42,
    devices: [
      {
        index: 0,
        name: "NVIDIA RTX PRO 6000 Blackwell Server Edition",
        uuid: "GPU-00000000-test",
        driver_version: "test-driver",
        cuda_driver_version: null,
        compute_capability: null,
        memory_total_bytes: 96 * 1024 ** 3,
        memory_used_bytes: 88 * 1024 ** 3,
        memory_free_bytes: 8 * 1024 ** 3,
        gpu_utilization_percent: 0,
        memory_utilization_percent: null,
        temperature_celsius: 41,
        power_watts: 92.5,
        power_limit_watts: 600,
        fan_percent: null,
        clock_graphics_mhz: null,
        clock_memory_mhz: null,
        ecc_errors_uncorrected: null,
        pcie_tx_bytes_per_second: null,
        pcie_rx_bytes_per_second: null,
      },
    ],
    host: {
      cpu_percent: 3.5,
      memory_total_bytes: 256 * 1024 ** 3,
      memory_used_bytes: 70 * 1024 ** 3,
      swap_used_bytes: 0,
      disks: [{ mount: "/srv/models", total_bytes: 1024 * 1024 ** 3, used_bytes: 120 * 1024 ** 3 }],
    },
    engine: {
      profile_id: "qwen-flash-primary",
      decode_tokens_per_second: null,
      ttft_seconds: null,
      running_requests: 0,
      queued_requests: 0,
      cache_reuse_ratio: null,
      speculative_acceptance_ratio: null,
      host_ram_used_bytes: null,
    },
    idle: { remaining_seconds: 600 },
    errors: [],
    ...overrides,
  };
}

export function gpuMetrics(overrides: Partial<GpuMetricsResponse> = {}): GpuMetricsResponse {
  const t = [1000, 1005, 1010, 1015];
  const gap = [1, null, null, 4];
  return {
    window_seconds: 900,
    step_seconds: 5,
    live: true,
    stale: false,
    last_sample_at: "2026-12-06T19:59:58Z",
    current: gpuSample(),
    gpu: {
      t,
      gpu_utilization_percent: gap,
      memory_used_bytes: gap,
      power_watts: gap,
      temperature_celsius: gap,
      decode_tokens_per_second: [null, null, null, null],
      ttft_seconds: [null, null, null, null],
      active_requests: [0, 0, 0, 0],
      queued_requests: [0, 0, 0, 0],
    },
    worker: { t, cpu_percent: gap, memory_used_bytes: gap, swap_used_bytes: [0, 0, 0, 0], data_disk_used_bytes: gap },
    ...overrides,
  };
}

export function benchmarkResult(overrides: Partial<BenchmarkResult> = {}): BenchmarkResult {
  return {
    benchmark_id: "b1",
    job_id: "11111111-1111-4111-8111-111111111111",
    completed_at: "2026-12-06T18:00:00Z",
    profile_id: "qwen-flash-primary",
    repo_id: modelRef.repo_id,
    revision: REV,
    engine: "vllm",
    engine_image: "ghcr.io/example/vllm@sha256:0000",
    instance_type: "g7e.8xlarge",
    gpu_name: "NVIDIA RTX PRO 6000 Blackwell Server Edition",
    workload: "long_coding",
    cache: "warm",
    reasoning: "off",
    repetitions: 5,
    failures: 0,
    prompt_tokens_median: 6000,
    completion_tokens_median: 2000,
    decode_tokens_per_second: { median: 104.2, p95: 99.1, min: 97, max: 110.4 },
    end_to_end_tokens_per_second_median: 96.3,
    ttft_seconds: { p50: 0.42, p95: 0.61 },
    cache_reuse_ratio: 0.8,
    speculative_acceptance_ratio: null,
    tool_calls_correct: null,
    tool_calls_total: null,
    target_tokens_per_second: 100,
    target_met: true,
    ...overrides,
  };
}

export function catalogProfile(overrides: Partial<CatalogProfile> = {}): CatalogProfile {
  return {
    id: "qwen-flash-primary",
    repo_id: modelRef.repo_id,
    revision: REV,
    engine: "vllm",
    image: null,
    artifact_format: "safetensors",
    quantization: "modelopt_mixed",
    architecture: "Qwen4ExpForConditionalGeneration",
    purpose: "default reasoning/coding",
    license: "nvidia-open-model-agreement",
    enabled: false,
    blockers: ["Engine image digest is unresolved", "Offline load from a pinned snapshot is unverified"],
    limits: { context_default: 32768, context_verified_max: null, output_default: 8192, concurrent_requests: 1 },
    capabilities: { tools: null, reasoning: null, images: null },
    settings: { profile_name: "qwen38-flash-next", host_ple_offload: true },
    settings_schema_version: 1,
    resources: { min_gpu_vram_gib: null, min_host_ram_gib: null, model_disk_bytes: null },
    docs_url: "https://huggingface.co/nvidia/Qwen3.8-Flash-Next-FP4-Local",
    ...overrides,
  };
}

export function inventoryItem(overrides: Partial<InventoryItem> = {}): InventoryItem {
  return {
    inventory_id: "inv-0001",
    repo_id: modelRef.repo_id,
    revision: REV,
    state: "verified",
    artifact_format: "safetensors",
    quantization: "modelopt_mixed",
    logical_bytes: 102_252_102_010,
    reclaimable_bytes: null,
    verified_at: "2026-12-05T10:00:00Z",
    verification: { files_total: 30, files_sha256: 21, files_git_sha1: 9, files_size_only: 0 },
    compatible_profiles: ["qwen-flash-primary"],
    loaded: false,
    desired: true,
    ...overrides,
  };
}

export function job(overrides: Partial<Job> = {}): Job {
  return {
    job_id: "22222222-2222-4222-8222-222222222222",
    type: "model_download",
    state: "running",
    owner: "op@example.com",
    created_at: "2026-12-06T19:00:00Z",
    started_at: "2026-12-06T19:01:00Z",
    finished_at: null,
    duration_seconds: null,
    profile_id: "qwen-flash-primary",
    repo_id: modelRef.repo_id,
    revision: REV,
    progress: { phase: "downloading", bytes_done: 10 * 1024 ** 3, bytes_total: null, bytes_per_second: 250 * 1024 ** 2, eta_seconds: null },
    error: null,
    cancelable: true,
    ...overrides,
  };
}

export function modelPlan(overrides: Partial<ModelPlan> = {}): ModelPlan {
  return {
    plan_id: "plan-12345678",
    created_at: "2026-12-06T20:00:00Z",
    expires_at: "2026-12-06T20:15:00Z",
    repo_id: modelRef.repo_id,
    requested_revision: "main",
    resolved_revision: REV,
    license: "nvidia-open-model-agreement",
    gated: false,
    formats: ["safetensors"],
    files: { count: 30, total_bytes: 102_252_102_010 },
    disk: { required_bytes: 110 * 1024 ** 3, free_bytes: null, reserve_bytes: null, fits: null, inventory_stale: true },
    download_supported: true,
    load_supported: false,
    profile_id: "qwen-flash-primary",
    blockers: ["Offline load from a pinned snapshot is unverified"],
    warnings: ["Disk headroom is unknown until the GPU reports its inventory"],
    requires_license_acceptance: true,
    will_wake_gpu: true,
    estimated_gpu_cost_usd: null,
    ...overrides,
  };
}

export function costs(overrides: Partial<CostsResponse> = {}): CostsResponse {
  return {
    generated_at: "2026-12-06T20:00:00Z",
    rates: null,
    rates_missing_reason: "No rate file configured (config/pricing.json)",
    gpu: {
      session_elapsed_seconds: null,
      session_estimate_usd: null,
      today_seconds: 3600,
      today_estimate_usd: null,
      month_seconds: 36000,
      month_estimate_usd: null,
      intervals_estimated: false,
    },
    fixed_monthly: { worker_compute_usd: null, storage_usd: null, public_ipv4_usd: null },
    cost_per_million_tokens_usd: null,
    budget: { hard_limit_usd: null, soft_thresholds_percent: [50, 80, 100], percent_used: null, state: "unset" },
    actual_billing: null,
    ...overrides,
  };
}

export function instances(): InstancesResponse {
  return {
    instances: [
      {
        role: "worker",
        instance_id: "i-0worker000000000",
        instance_type: "r8i-flex.large",
        region: "us-west-2",
        availability_zone: "us-west-2b",
        ec2_state: "running",
        private_ip: "10.42.10.10",
        launch_time: "2026-12-01T00:00:00Z",
        system: {
          cpu_percent: 12.5,
          memory_total_bytes: 16 * 1024 ** 3,
          memory_used_bytes: 6 * 1024 ** 3,
          swap_used_bytes: 0,
          disks: [{ mount: "/srv/lab", total_bytes: 250 * 1024 ** 3, used_bytes: 20 * 1024 ** 3 }],
        },
        system_observed_at: "2026-12-06T19:59:55Z",
        stale: false,
      },
      {
        role: "gpu",
        instance_id: "i-0gpu00000000000",
        instance_type: "g7e.8xlarge",
        region: "us-west-2",
        availability_zone: "us-west-2b",
        ec2_state: "stopped",
        private_ip: "10.42.10.20",
        launch_time: null,
        system: null,
        system_observed_at: null,
        stale: true,
      },
    ],
  };
}

export function inventory(overrides: Partial<InventoryResponse> = {}): InventoryResponse {
  return {
    observed_at: "2026-12-06T19:57:00Z",
    stale: true,
    volume: { total_bytes: 1024 * 1024 ** 3, free_bytes: 900 * 1024 ** 3, reserve_bytes: 102.4 * 1024 ** 3 },
    desired_model: modelRef,
    items: [inventoryItem()],
    ...overrides,
  };
}

export function catalog(profiles: CatalogProfile[] = [catalogProfile()]): CatalogResponse {
  return { catalog_version: "cat-1234", profiles };
}

export function searchResults(overrides: Partial<ModelSearchResponse> = {}): ModelSearchResponse {
  return {
    items: [
      {
        repo_id: "nvidia/Qwen3.8-Flash-Next-FP4-Local",
        organization: "nvidia",
        description: "Compact FP4 export.",
        last_modified: "2026-10-15T00:00:00Z",
        license: "nvidia-open-model-agreement",
        gated: false,
        formats: ["safetensors"],
        downloads: 1234,
        url: "https://huggingface.co/nvidia/Qwen3.8-Flash-Next-FP4-Local",
      },
    ],
    next_cursor: null,
    cached: false,
    fetched_at: "2026-12-06T20:00:00Z",
    ...overrides,
  };
}

export function jobDetail(overrides: Partial<JobDetail> = {}): JobDetail {
  return {
    ...job(),
    events: [
      { seq: 1, at: "2026-12-06T19:00:00Z", level: "info", message: "Job accepted" },
      { seq: 2, at: "2026-12-06T19:01:00Z", level: "warning", message: "Retrying shard 3 <b>after</b> timeout" },
    ],
    ...overrides,
  };
}

export function logs(overrides: Partial<LogsResponse> = {}): LogsResponse {
  return {
    service: "supervisor",
    source: "cached",
    cached_at: "2026-12-06T19:57:00Z",
    lines: [
      { at: "2026-12-06T19:56:00Z", level: "info", message: "idle decision reason=idle_timeout" },
      { at: null, level: "error", message: "<script>alert('x')</script> token=[REDACTED]" },
    ],
    next_cursor: "cursor-2",
    ...overrides,
  };
}

export function workspaces(): WorkspacesResponse {
  return {
    items: [
      {
        name: "firmware-notes",
        path: "/srv/lab/workspaces/firmware-notes",
        created_at: "2026-12-02T00:00:00Z",
        storage_bytes: 5 * 1024 ** 2,
        last_checkpoint_at: null,
        session_state: "detached",
        pinned_profile_id: "qwen-flash-primary",
        resume_command: "lab opencode --workspace firmware-notes",
      },
    ],
  };
}

export function settings(overrides: Partial<SettingsResponse> = {}): SettingsResponse {
  return {
    refresh_interval_seconds: 15,
    timezone: "America/Los_Angeles",
    gpu_budget_hard_limit_usd: null,
    gpu_budget_soft_thresholds_percent: [50, 80, 100],
    search_provider: "searxng",
    keep_alive_default_seconds: 900,
    policy: { idle_timeout_seconds: 900, idle_timeout_source: "deployment", environment: "lab", wake_queue_cap: 8, per_user_concurrency: 1 },
    secrets_present: { hf_token: true, tavily_api_key: false },
    version: { release: "0.1.0", commit: "abc1234", catalog_version: "cat-1234" },
    services: [
      { name: "lab-control", healthy: true },
      { name: "lab-search", healthy: null },
    ],
    runbooks: [{ title: "Operations", path: "docs/operations.md" }],
    ...overrides,
  };
}
