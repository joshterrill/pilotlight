from __future__ import annotations

from typing import Literal

from pydantic import Field

from adapters.base import MODELS_ROOT, EngineAdapter, LaunchSpec, Settings, SettingsError
from supervisor.registry import Manifest, Profile

_GGUF_FILE = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.gguf$"


class LlamaCppSettings(Settings):
    model_file: str = Field(pattern=_GGUF_FILE)
    mmproj_file: str | None = Field(None, pattern=_GGUF_FILE)
    context_size: int = Field(ge=2048, le=1_048_576)
    gpu_layers: int = Field(ge=0, le=999)
    parallel: int = Field(1, ge=1, le=8)
    jinja: bool = True
    cache_type_k: Literal["f16", "q8_0"] | None = None
    cache_type_v: Literal["f16", "q8_0"] | None = None
    shm_size_gib: int = Field(4, ge=1, le=64)


class LlamaCppAdapter(EngineAdapter):
    engine = "llamacpp"
    port = 8080
    settings_model = LlamaCppSettings
    artifact_formats = ("gguf",)
    quantizations = (None, "Q4_K_M", "Q5_K_M", "Q6_K", "Q8_0", "F16")
    metric_names = {
        "running_requests": ("llamacpp:requests_processing",),
        "queued_requests": ("llamacpp:requests_deferred",),
        "prompt_tokens_total": ("llamacpp:prompt_tokens_total",),
        "generation_tokens_total": ("llamacpp:tokens_predicted_total",),
        "ttft_seconds_sum": (),
        "ttft_seconds_count": (),
        "cache_hits_total": (),
        "cache_queries_total": (),
        "spec_accepted_total": (),
        "spec_draft_total": (),
    }

    def check_files(self, settings: LlamaCppSettings, manifest: Manifest) -> list[str]:  # type: ignore[override]
        wanted = [settings.model_file, *([settings.mmproj_file] if settings.mmproj_file else [])]
        return [f"File {name} is not in the verified snapshot." for name in wanted if name not in manifest.files]

    def build_launch_spec(self, profile: Profile, manifest: Manifest, overrides: dict,
                          models_root: str = MODELS_ROOT) -> LaunchSpec:
        settings: LlamaCppSettings = self.parse_settings(profile.settings)  # type: ignore[assignment]
        self.check_overrides(overrides, allowed=("context_tokens", "concurrent_requests", "gpu_layers"))
        missing = self.check_files(settings, manifest)
        if missing:
            raise SettingsError(" ".join(missing))
        context = overrides.get("context_tokens", settings.context_size)
        verified_max = profile.limits.get("context_verified_max")
        if verified_max is not None and context > verified_max:
            raise SettingsError(f"Context {context} exceeds the verified maximum {verified_max} for this profile.")

        snapshot = self.container_snapshot_path(manifest, models_root)
        args = [
            "--model", f"{snapshot}/{settings.model_file}",
            "--host", "0.0.0.0", "--port", str(self.port),
            "--alias", profile.id,
            "--ctx-size", str(context),
            "--n-gpu-layers", str(overrides.get("gpu_layers", settings.gpu_layers)),
            "--parallel", str(overrides.get("concurrent_requests", settings.parallel)),
            "--metrics",
        ]
        if settings.jinja:
            args += ["--jinja"]
        if settings.mmproj_file:
            args += ["--mmproj", f"{snapshot}/{settings.mmproj_file}"]
        if settings.cache_type_k:
            args += ["--cache-type-k", settings.cache_type_k]
        if settings.cache_type_v:
            args += ["--cache-type-v", settings.cache_type_v]

        argv = self.docker_argv(profile, models_root=models_root, env={}, args=args, shm_size_gib=settings.shm_size_gib)
        return LaunchSpec(profile.image or "", argv, self.port, profile.id)
