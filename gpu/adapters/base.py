from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import ClassVar

import httpx
from pydantic import BaseModel, ConfigDict, ValidationError

from supervisor.registry import IMAGE_PIN, REVISION_PIN, Manifest, Profile

ENGINE_NETWORK = "lab-engine"
CONTAINER_NAME = "lab-engine"
MODELS_ROOT = "/srv/models"
WEIGHTS_CONTAINER_DIR = "/models"

# Mirrors ModelSettingsOverride in packages/contracts.
OVERRIDE_BOUNDS: dict[str, tuple[int, int] | tuple[str, ...]] = {
    "context_tokens": (4096, 1_048_576),
    "concurrent_requests": (1, 8),
    "speculative_tokens": (0, 4),
    "kv_cache_dtype": ("auto", "fp8"),
    "gpu_layers": (0, 999),
}


class SettingsError(ValueError):
    """Settings or overrides rejected before anything is launched."""


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


@dataclass(frozen=True)
class Hardware:
    gpu_name: str | None
    vram_bytes: int | None
    host_ram_bytes: int | None


@dataclass(frozen=True)
class Compatibility:
    ok: bool
    reasons: tuple[str, ...] = ()


@dataclass(frozen=True)
class LaunchSpec:
    image: str
    docker_argv: tuple[str, ...]
    port: int
    served_model: str


@dataclass(frozen=True)
class EngineMetrics:
    """None = this engine/version does not expose it (never substituted with 0)."""

    running_requests: int | None = None
    queued_requests: int | None = None
    prompt_tokens_total: float | None = None
    generation_tokens_total: float | None = None
    ttft_seconds_sum: float | None = None
    ttft_seconds_count: float | None = None
    cache_hits_total: float | None = None
    cache_queries_total: float | None = None
    spec_accepted_total: float | None = None
    spec_draft_total: float | None = None


class EngineAdapter:
    engine: ClassVar[str]
    port: ClassVar[int]
    settings_model: ClassVar[type[Settings]]
    schema_version: ClassVar[int] = 1
    artifact_formats: ClassVar[tuple[str, ...]]
    quantizations: ClassVar[tuple[str | None, ...]]
    health_path: ClassVar[str] = "/health"
    metrics_path: ClassVar[str] = "/metrics"
    # common field -> candidate Prometheus metric names (first present wins; names vary across versions)
    metric_names: ClassVar[dict[str, tuple[str, ...]]]

    def validate(self, profile: Profile, hardware: Hardware, manifest: Manifest | None) -> Compatibility:
        reasons: list[str] = list(profile.blockers)
        if not profile.enabled:
            reasons.append("Profile is not enabled.")
        if profile.engine != self.engine:
            reasons.append(f"Profile targets engine {profile.engine}, not {self.engine}.")
        if not (profile.image and IMAGE_PIN.match(profile.image)):
            reasons.append("Engine image is not pinned by digest.")
        if not (profile.revision and REVISION_PIN.match(profile.revision)):
            reasons.append("Model revision is not an immutable commit SHA.")
        if profile.requires_remote_code:
            reasons.append("Profile requires remote model code, which this lab does not execute.")
        if profile.artifact_format not in self.artifact_formats:
            reasons.append(f"{self.engine} does not load {profile.artifact_format} artifacts.")
        if profile.quantization not in self.quantizations:
            reasons.append(f"Quantization {profile.quantization!r} is not supported by the {self.engine} adapter.")
        if profile.settings_schema_version != self.schema_version:
            reasons.append(f"Settings schema v{profile.settings_schema_version} != adapter v{self.schema_version}.")

        if manifest is None or manifest.state != "verified":
            reasons.append("Model snapshot is not downloaded and verified.")
        elif manifest.revision != profile.revision or manifest.repo_id != profile.repo_id:
            reasons.append("Verified snapshot does not match the profile's pinned repository and revision.")

        try:
            settings = self.parse_settings(profile.settings)
        except SettingsError as error:
            reasons.append(str(error))
        else:
            if manifest is not None:
                reasons.extend(self.check_files(settings, manifest))

        vram_need = profile.resources.get("min_gpu_vram_gib")
        if vram_need is not None and hardware.vram_bytes is not None and hardware.vram_bytes < vram_need * 2**30:
            reasons.append(f"Needs {vram_need} GiB GPU VRAM (measured); this GPU has {hardware.vram_bytes / 2**30:.0f} GiB.")
        ram_need = profile.resources.get("min_host_ram_gib")
        if ram_need is not None and hardware.host_ram_bytes is not None and hardware.host_ram_bytes < ram_need * 2**30:
            reasons.append(f"Needs {ram_need} GiB host RAM; this host has {hardware.host_ram_bytes / 2**30:.0f} GiB.")
        return Compatibility(not reasons, tuple(reasons))

    def parse_settings(self, raw: dict) -> Settings:
        for key, value in raw.items():
            if isinstance(value, str) and ("<" in value or ">" in value):
                raise SettingsError(f"Setting {key} is still a placeholder.")
        try:
            return self.settings_model.model_validate(raw)
        except ValidationError as error:
            detail = "; ".join(f"{'.'.join(map(str, e['loc']))}: {e['msg']}" for e in error.errors())
            raise SettingsError(f"Invalid {self.engine} settings: {detail}") from error

    def check_files(self, settings: Settings, manifest: Manifest) -> list[str]:
        return []

    @staticmethod
    def check_overrides(overrides: dict, allowed: tuple[str, ...]) -> None:
        for key, value in overrides.items():
            bounds = OVERRIDE_BOUNDS.get(key)
            if bounds is None or key not in allowed:
                raise SettingsError(f"Override '{key}' is not supported for this engine/profile.")
            if isinstance(bounds[0], int):
                if not isinstance(value, int) or isinstance(value, bool) or not bounds[0] <= value <= bounds[1]:
                    raise SettingsError(f"Override {key}={value!r} is outside {bounds[0]}..{bounds[1]}.")
            elif value not in bounds:
                raise SettingsError(f"Override {key}={value!r} is not one of {', '.join(bounds)}.")

    def build_launch_spec(self, profile: Profile, manifest: Manifest, overrides: dict,
                          models_root: str = MODELS_ROOT) -> LaunchSpec:
        raise NotImplementedError

    def docker_argv(
        self,
        profile: Profile,
        *,
        models_root: str,
        env: dict[str, str],
        args: list[str],
        entrypoint: str | None = None,
        shm_size_gib: int = 16,
        ipc_host: bool = False,
    ) -> tuple[str, ...]:
        if not (profile.image and IMAGE_PIN.match(profile.image)):
            raise SettingsError("Engine image is not pinned by digest.")
        base_env = {
            "HF_HUB_OFFLINE": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "HF_HUB_CACHE": f"{WEIGHTS_CONTAINER_DIR}/hub",
            "HF_HOME": "/cache/hf",
        }
        argv = [
            "docker", "run", "--rm", "--name", CONTAINER_NAME, "--init",
            "--gpus", "device=0",
            "--network", ENGINE_NETWORK,
            "--publish", f"127.0.0.1:{self.port}:{self.port}",
            "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "--shm-size", f"{shm_size_gib}g",
            "--ulimit", "memlock=-1",
            "--ulimit", "stack=67108864:67108864",
        ]
        if ipc_host:
            argv += ["--ipc", "host"]
        for key, value in {**base_env, **env}.items():
            argv += ["--env", f"{key}={value}"]
        argv += [
            "--volume", f"{models_root}/hf-cache:{WEIGHTS_CONTAINER_DIR}:ro",
            "--volume", f"{models_root}/runtime-cache/{profile.id}:/cache",
        ]
        if entrypoint:
            argv += ["--entrypoint", entrypoint]
        argv += [profile.image, *args]
        return tuple(argv)

    @staticmethod
    def container_snapshot_path(manifest: Manifest, models_root: str) -> str:
        host_dir = f"{models_root}/hf-cache"
        if not manifest.snapshot_path.startswith(host_dir + "/") or ".." in manifest.snapshot_path.split("/"):
            raise SettingsError("Snapshot is outside the model cache.")
        return WEIGHTS_CONTAINER_DIR + manifest.snapshot_path[len(host_dir) :]

    async def health(self, client: httpx.AsyncClient) -> bool:
        try:
            return (await client.get(self.health_path, timeout=5)).status_code == 200
        except httpx.HTTPError:
            return False

    async def served_models(self, client: httpx.AsyncClient) -> list[str]:
        response = await client.get("/v1/models", timeout=10)
        response.raise_for_status()
        return [str(item.get("id")) for item in response.json().get("data", [])]

    async def open_chat(self, client: httpx.AsyncClient, body: dict, timeout: float) -> httpx.Response:
        """The caller must `aclose()` the response; closing is how an in-flight generation is cancelled."""
        request = client.build_request("POST", "/v1/chat/completions", json=body,
                                       timeout=httpx.Timeout(timeout, connect=10))
        return await client.send(request, stream=True)

    async def metrics(self, client: httpx.AsyncClient) -> EngineMetrics:
        try:
            response = await client.get(self.metrics_path, timeout=5)
            response.raise_for_status()
        except httpx.HTTPError:
            return EngineMetrics()
        samples = parse_prometheus(response.text)
        values: dict[str, float | int | None] = {}
        for field, candidates in self.metric_names.items():
            found = next((samples[name] for name in candidates if name in samples), None)
            values[field] = int(found) if found is not None and field.endswith("_requests") else found
        return EngineMetrics(**values)


_PROM_LINE = re.compile(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+0-9.eE]+|NaN|[-+]Inf)\s*(\d+)?$")


def parse_prometheus(text: str) -> dict[str, float]:
    """Sum each metric across label sets."""
    totals: dict[str, float] = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        match = _PROM_LINE.match(line.strip())
        if not match:
            continue
        try:
            value = float(match.group(3))
        except ValueError:
            continue
        if not math.isfinite(value):
            continue
        totals[match.group(1)] = totals.get(match.group(1), 0.0) + value
    return totals
