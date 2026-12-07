from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from adapters.base import MODELS_ROOT, EngineAdapter, LaunchSpec, Settings, SettingsError
from supervisor.registry import Manifest, Profile

_SERVE_ONLY = ("max_model_len", "gpu_memory_utilization", "kv_cache_dtype", "quantization", "dtype",
               "reasoning_parser", "tool_call_parser")


class VllmSettings(Settings):
    launch_mode: Literal["entrypoint_profile", "serve"]
    profile_name: str | None = Field(None, pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")
    max_model_len: int | None = Field(None, ge=4096, le=1_048_576)
    max_num_seqs: int = Field(1, ge=1, le=16)
    gpu_memory_utilization: float | None = Field(None, ge=0.5, le=0.99)
    kv_cache_dtype: Literal["auto", "fp8"] | None = None
    quantization: Literal["modelopt", "modelopt_mixed"] | None = None
    dtype: Literal["bfloat16"] | None = None
    enable_prefix_caching: bool = True
    enable_chunked_prefill: bool = False
    speculative_tokens: int = Field(0, ge=0, le=4)
    reasoning_parser: Literal["qwen3"] | None = None
    tool_call_parser: Literal["qwen3_xml", "hermes"] | None = None
    host_ple_offload: bool = False
    ipc_host: bool = False
    shm_size_gib: int = Field(16, ge=1, le=64)

    @model_validator(mode="after")
    def _mode_consistency(self) -> VllmSettings:
        if self.launch_mode == "entrypoint_profile":
            if not self.profile_name:
                raise ValueError("profile_name is required for launch_mode entrypoint_profile")
            ignored = [name for name in _SERVE_ONLY if getattr(self, name) is not None]
            if ignored or self.speculative_tokens or self.host_ple_offload:
                raise ValueError(f"settings {ignored or ['speculative_tokens/host_ple_offload']} are chosen by the image "
                                 "in entrypoint_profile mode and cannot be set")
        elif self.profile_name:
            raise ValueError("profile_name is only valid for launch_mode entrypoint_profile")
        return self


class VllmAdapter(EngineAdapter):
    engine = "vllm"
    port = 8000
    settings_model = VllmSettings
    artifact_formats = ("safetensors",)
    quantizations = (None, "fp8", "awq", "modelopt_fp4_local", "modelopt_mixed", "modelopt")
    metric_names = {
        "running_requests": ("vllm:num_requests_running",),
        "queued_requests": ("vllm:num_requests_waiting",),
        "prompt_tokens_total": ("vllm:prompt_tokens_total",),
        "generation_tokens_total": ("vllm:generation_tokens_total",),
        "ttft_seconds_sum": ("vllm:time_to_first_token_seconds_sum",),
        "ttft_seconds_count": ("vllm:time_to_first_token_seconds_count",),
        "cache_hits_total": ("vllm:prefix_cache_hits_total", "vllm:gpu_prefix_cache_hits_total"),
        "cache_queries_total": ("vllm:prefix_cache_queries_total", "vllm:gpu_prefix_cache_queries_total"),
        "spec_accepted_total": ("vllm:spec_decode_num_accepted_tokens_total",),
        "spec_draft_total": ("vllm:spec_decode_num_draft_tokens_total",),
    }

    def build_launch_spec(self, profile: Profile, manifest: Manifest, overrides: dict,
                          models_root: str = MODELS_ROOT) -> LaunchSpec:
        settings: VllmSettings = self.parse_settings(profile.settings)  # type: ignore[assignment]
        if settings.launch_mode == "entrypoint_profile":
            self.check_overrides(overrides, allowed=())
            argv = self.docker_argv(
                profile,
                models_root=models_root,
                env={"PROFILE": settings.profile_name or "", "PORT": str(self.port)},
                args=[],
                shm_size_gib=settings.shm_size_gib,
                ipc_host=settings.ipc_host,
            )
            return LaunchSpec(profile.image or "", argv, self.port, profile.id)

        self.check_overrides(overrides, allowed=("context_tokens", "concurrent_requests", "speculative_tokens", "kv_cache_dtype"))
        max_model_len = overrides.get("context_tokens", settings.max_model_len or profile.limits["context_default"])
        verified_max = profile.limits.get("context_verified_max")
        if verified_max is not None and max_model_len > verified_max:
            raise SettingsError(f"Context {max_model_len} exceeds the verified maximum {verified_max} for this profile.")
        speculative = overrides.get("speculative_tokens", settings.speculative_tokens)
        kv_dtype = overrides.get("kv_cache_dtype", settings.kv_cache_dtype)

        args = [
            "serve", self.container_snapshot_path(manifest, models_root),
            "--host", "0.0.0.0", "--port", str(self.port),
            "--served-model-name", profile.id,
            "--max-model-len", str(max_model_len),
            "--max-num-seqs", str(overrides.get("concurrent_requests", settings.max_num_seqs)),
        ]
        if settings.gpu_memory_utilization is not None:
            args += ["--gpu-memory-utilization", str(settings.gpu_memory_utilization)]
        if kv_dtype is not None:
            args += ["--kv-cache-dtype", kv_dtype]
        if settings.quantization is not None:
            args += ["--quantization", settings.quantization]
        if settings.dtype is not None:
            args += ["--dtype", settings.dtype]
        if settings.enable_prefix_caching:
            args += ["--enable-prefix-caching"]
        if settings.enable_chunked_prefill:
            args += ["--enable-chunked-prefill"]
        if speculative:
            args += ["--speculative-config", f'{{"method":"mtp","num_speculative_tokens":{int(speculative)}}}']
        if settings.reasoning_parser is not None:
            args += ["--reasoning-parser", settings.reasoning_parser]
        if settings.tool_call_parser is not None:
            args += ["--enable-auto-tool-choice", "--tool-call-parser", settings.tool_call_parser]

        env = {"VLLM_PLE_CPU_OFFLOAD": "1"} if settings.host_ple_offload else {}
        argv = self.docker_argv(profile, models_root=models_root, env=env, args=args, entrypoint="vllm",
                                shm_size_gib=settings.shm_size_gib, ipc_host=settings.ipc_host)
        return LaunchSpec(profile.image or "", argv, self.port, profile.id)
