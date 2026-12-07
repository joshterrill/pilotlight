"""`--quantization` is never passed (the Qwen3.8-Flash-Next cookbook says NVIDIA NVFP4 exports resolve their own format)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from adapters.base import MODELS_ROOT, EngineAdapter, LaunchSpec, Settings, SettingsError
from supervisor.registry import Manifest, Profile


class SglangSettings(Settings):
    context_length: int | None = Field(None, ge=4096, le=1_048_576)
    max_running_requests: int = Field(1, ge=1, le=16)
    mem_fraction_static: float | None = Field(None, ge=0.5, le=0.98)
    moe_runner_backend: Literal["flashinfer_cutlass"] | None = None
    ple_offload_embedding: bool = False
    reasoning_parser: Literal["auto", "qwen3"] | None = None
    tool_call_parser: Literal["auto", "qwen3_coder"] | None = None
    disable_radix_cache: bool = False
    ipc_host: bool = False
    shm_size_gib: int = Field(16, ge=1, le=64)


class SglangAdapter(EngineAdapter):
    engine = "sglang"
    port = 30000
    settings_model = SglangSettings
    artifact_formats = ("safetensors",)
    quantizations = (None, "fp8", "modelopt_nvfp4", "modelopt_mixed")
    metric_names = {
        "running_requests": ("sglang:num_running_reqs",),
        "queued_requests": ("sglang:num_queue_reqs",),
        "prompt_tokens_total": ("sglang:prompt_tokens_total",),
        "generation_tokens_total": ("sglang:generation_tokens_total",),
        "ttft_seconds_sum": ("sglang:time_to_first_token_seconds_sum",),
        "ttft_seconds_count": ("sglang:time_to_first_token_seconds_count",),
        "cache_hits_total": ("sglang:cached_tokens_total",),
        "cache_queries_total": ("sglang:prompt_tokens_total",),
        "spec_accepted_total": (),
        "spec_draft_total": (),
    }

    def build_launch_spec(self, profile: Profile, manifest: Manifest, overrides: dict,
                          models_root: str = MODELS_ROOT) -> LaunchSpec:
        settings: SglangSettings = self.parse_settings(profile.settings)  # type: ignore[assignment]
        self.check_overrides(overrides, allowed=("context_tokens", "concurrent_requests"))
        context = overrides.get("context_tokens", settings.context_length or profile.limits["context_default"])
        verified_max = profile.limits.get("context_verified_max")
        if verified_max is not None and context > verified_max:
            raise SettingsError(f"Context {context} exceeds the verified maximum {verified_max} for this profile.")

        args = [
            "-m", "sglang.launch_server",
            "--model-path", self.container_snapshot_path(manifest, models_root),
            "--host", "0.0.0.0", "--port", str(self.port),
            "--served-model-name", profile.id,
            "--context-length", str(context),
            "--max-running-requests", str(overrides.get("concurrent_requests", settings.max_running_requests)),
            "--enable-metrics",
        ]
        if settings.mem_fraction_static is not None:
            args += ["--mem-fraction-static", str(settings.mem_fraction_static)]
        if settings.moe_runner_backend is not None:
            args += ["--moe-runner-backend", settings.moe_runner_backend]
        if settings.ple_offload_embedding:
            args += ["--ple-offload-embedding"]
        if settings.reasoning_parser is not None:
            args += ["--reasoning-parser", settings.reasoning_parser]
        if settings.tool_call_parser is not None:
            args += ["--tool-call-parser", settings.tool_call_parser]
        if settings.disable_radix_cache:
            args += ["--disable-radix-cache"]

        argv = self.docker_argv(profile, models_root=models_root, env={"SGLANG_CACHE_DIR": "/cache/sglang"}, args=args, entrypoint="python3",
                                shm_size_gib=settings.shm_size_gib, ipc_host=settings.ipc_host)
        return LaunchSpec(profile.image or "", argv, self.port, profile.id)
