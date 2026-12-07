from __future__ import annotations

import dataclasses
from pathlib import Path

import pytest

from adapters import ADAPTERS
from adapters.base import Hardware, SettingsError
from supervisor.registry import Manifest, Profile, load_registry

REPO_ROOT = Path(__file__).resolve().parents[2]
DIGEST = "sha256:" + "a" * 64
REVISION = "b" * 40
HARDWARE = Hardware(gpu_name="NVIDIA RTX PRO 6000 Blackwell Server Edition", vram_bytes=96 * 2**30, host_ram_bytes=256 * 2**30)


def profile(engine: str, settings: dict, **changes) -> Profile:
    base = Profile(
        id=f"test-{engine}",
        repo_id="example-org/example-model",
        revision=REVISION,
        engine=engine,
        image=f"registry.example/{engine}@{DIGEST}",
        artifact_format="gguf" if engine == "llamacpp" else "safetensors",
        quantization=None,
        architecture=None,
        license="apache-2.0",
        purpose="test",
        requires_remote_code=False,
        download_allowed=True,
        enabled=True,
        blockers=(),
        limits={"context_default": 32768, "context_verified_max": None, "output_default": 8192, "concurrent_requests": 1},
        capabilities={"tools": None, "reasoning": None, "images": None},
        resources={"min_gpu_vram_gib": None, "min_host_ram_gib": None, "model_disk_bytes": None},
        settings=settings,
        settings_schema_version=1,
        docs_url=None,
    )
    return dataclasses.replace(base, **changes)


def manifest(p: Profile, files: tuple[str, ...] = ("model.safetensors", "config.json")) -> Manifest:
    return Manifest(
        inventory_id="inv-1", repo_id=p.repo_id, revision=p.revision, state="verified",
        snapshot_path=f"/srv/models/hf-cache/hub/models--example-org--example-model/snapshots/{p.revision}",
        files=files, artifact_format=p.artifact_format,
    )


GOOD_SETTINGS = {
    "vllm": {"launch_mode": "serve", "max_model_len": 32768, "max_num_seqs": 1},
    "sglang": {"context_length": 32768, "max_running_requests": 1},
    "llamacpp": {"model_file": "model-Q4_K_M.gguf", "context_size": 32768, "gpu_layers": 999},
}


def good(engine: str) -> tuple[Profile, Manifest]:
    p = profile(engine, GOOD_SETTINGS[engine])
    files = ("model-Q4_K_M.gguf",) if engine == "llamacpp" else ("model.safetensors", "config.json")
    return p, manifest(p, files)


@pytest.mark.parametrize("engine", ["vllm", "sglang", "llamacpp"])
def test_launch_spec_is_a_locked_down_argument_array(engine: str):
    p, m = good(engine)
    adapter = ADAPTERS[engine]
    assert adapter.validate(p, HARDWARE, m).ok
    spec = adapter.build_launch_spec(p, m, {})

    argv = list(spec.docker_argv)
    assert argv[:2] == ["docker", "run"]
    assert all(isinstance(arg, str) for arg in argv)
    assert not any(arg in ("sh", "bash", "-c") for arg in argv), "no shell interpolation"
    assert p.image in argv and "@sha256:" in spec.image
    assert argv[argv.index("--network") + 1] == "lab-engine"
    assert argv[argv.index("--publish") + 1] == f"127.0.0.1:{spec.port}:{spec.port}", "engine port is loopback-only"
    assert "--restart" not in argv, "the supervisor owns the engine lifecycle"
    assert "--privileged" not in argv
    assert argv[argv.index("--cap-drop") + 1] == "ALL"

    env = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--env"]
    assert "HF_HUB_OFFLINE=1" in env
    assert not any(e.split("=")[0] in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "AWS_ACCESS_KEY_ID") for e in env)

    volumes = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--volume"]
    weights = [v for v in volumes if v.startswith("/srv/models/hf-cache")]
    assert weights and all(v.endswith(":ro") for v in weights), "weights are mounted read-only"
    assert spec.served_model == p.id


@pytest.mark.parametrize(
    ("engine", "bad"),
    [
        ("vllm", {"launch_mode": "serve", "max_model_len": 99_999_999}),
        ("vllm", {"launch_mode": "serve", "extra_args": "--trust-remote-code"}),
        ("vllm", {"launch_mode": "entrypoint_profile", "profile_name": "x; rm -rf /"}),
        ("vllm", {"launch_mode": "entrypoint_profile"}),
        ("vllm", {"launch_mode": "entrypoint_profile", "profile_name": "ok", "max_model_len": 32768}),
        ("vllm", {"launch_mode": "serve", "kv_cache_dtype": "<supported-value>"}),
        ("sglang", {"mem_fraction_static": 1.5}),
        ("sglang", {"moe_runner_backend": "$(curl evil)"}),
        ("llamacpp", {"model_file": "../../etc/passwd", "context_size": 4096, "gpu_layers": 1}),
        ("llamacpp", {"model_file": None, "context_size": 4096, "gpu_layers": 1}),
        ("llamacpp", {"model_file": "m.gguf", "context_size": 4096, "gpu_layers": -1}),
    ],
)
def test_settings_outside_the_typed_allowlist_fail_closed(engine: str, bad: dict):
    p = profile(engine, bad)
    result = ADAPTERS[engine].validate(p, HARDWARE, manifest(p, ("m.gguf", "model.safetensors")))
    assert not result.ok and result.reasons
    with pytest.raises(SettingsError):
        ADAPTERS[engine].build_launch_spec(p, manifest(p), {})


@pytest.mark.parametrize("engine", ["vllm", "sglang", "llamacpp"])
def test_blocked_unpinned_or_unverified_profiles_are_never_launchable(engine: str):
    p, m = good(engine)
    adapter = ADAPTERS[engine]
    assert not adapter.validate(dataclasses.replace(p, enabled=False, blockers=("not smoke-tested",)), HARDWARE, m).ok
    assert not adapter.validate(dataclasses.replace(p, image=None), HARDWARE, m).ok
    assert not adapter.validate(dataclasses.replace(p, image="registry.example/x:latest"), HARDWARE, m).ok
    assert not adapter.validate(dataclasses.replace(p, revision=None), HARDWARE, m).ok
    assert not adapter.validate(dataclasses.replace(p, requires_remote_code=True), HARDWARE, m).ok
    assert not adapter.validate(p, HARDWARE, None).ok, "weights must be downloaded and verified first"
    assert not adapter.validate(p, HARDWARE, dataclasses.replace(m, state="partial")).ok
    assert not adapter.validate(p, HARDWARE, dataclasses.replace(m, revision="c" * 40)).ok


def test_artifact_format_and_quantization_must_match_the_engine():
    vllm_profile, m = good("vllm")
    assert not ADAPTERS["vllm"].validate(dataclasses.replace(vllm_profile, artifact_format="gguf"), HARDWARE, m).ok
    assert not ADAPTERS["vllm"].validate(dataclasses.replace(vllm_profile, quantization="made_up_q3"), HARDWARE, m).ok
    llama_profile, lm = good("llamacpp")
    assert not ADAPTERS["llamacpp"].validate(dataclasses.replace(llama_profile, artifact_format="safetensors"), HARDWARE, lm).ok
    missing_file = dataclasses.replace(lm, files=("other.gguf",))
    assert not ADAPTERS["llamacpp"].validate(llama_profile, HARDWARE, missing_file).ok


def test_insufficient_hardware_is_rejected_only_when_requirements_are_measured():
    p, m = good("vllm")
    small = Hardware(gpu_name="small", vram_bytes=24 * 2**30, host_ram_bytes=32 * 2**30)
    assert ADAPTERS["vllm"].validate(p, small, m).ok, "unknown requirements are not guessed from parameter counts"
    measured = dataclasses.replace(p, resources={"min_gpu_vram_gib": 90, "min_host_ram_gib": 64, "model_disk_bytes": None})
    result = ADAPTERS["vllm"].validate(measured, small, m)
    assert not result.ok and any("VRAM" in reason for reason in result.reasons)


def test_operator_overrides_are_allowlisted_bounded_and_engine_specific():
    p, m = good("vllm")
    spec = ADAPTERS["vllm"].build_launch_spec(p, m, {"context_tokens": 65536, "concurrent_requests": 2})
    argv = list(spec.docker_argv)
    assert argv[argv.index("--max-model-len") + 1] == "65536"
    assert argv[argv.index("--max-num-seqs") + 1] == "2"
    with pytest.raises(SettingsError):
        ADAPTERS["vllm"].build_launch_spec(p, m, {"gpu_layers": 10})
    with pytest.raises(SettingsError):
        ADAPTERS["vllm"].build_launch_spec(p, m, {"context_tokens": 16})
    with pytest.raises(SettingsError):
        ADAPTERS["vllm"].build_launch_spec(p, m, {"image": "evil/image"})


def test_entrypoint_profile_mode_passes_only_profile_and_port():
    p = profile("vllm", {"launch_mode": "entrypoint_profile", "profile_name": "qwen38-flash-next", "ipc_host": True, "shm_size_gib": 32})
    spec = ADAPTERS["vllm"].build_launch_spec(p, manifest(p), {})
    argv = list(spec.docker_argv)
    env = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--env"]
    assert "PROFILE=qwen38-flash-next" in env and "PORT=8000" in env
    assert argv[-1] == p.image, "no extra arguments are passed to an unaudited entrypoint"
    with pytest.raises(SettingsError):
        ADAPTERS["vllm"].build_launch_spec(p, manifest(p), {"context_tokens": 65536})


def test_repository_catalog_loads_and_nothing_unverified_is_launchable():
    registry = load_registry(REPO_ROOT)
    assert {"qwen-flash-primary", "qwen-flash-sglang", "qwen-small-fast", "qwen-coder-next", "gguf-baseline",
            "deepseek-offload-research"} <= set(registry)
    assert not registry["deepseek-offload-research"].download_allowed
    for p in registry.values():
        if p.revision is None or p.image is None or "@sha256:" not in (p.image or ""):
            assert not p.enabled, f"{p.id} is enabled without pins"
            assert p.blockers, f"{p.id} must explain why it is blocked"
        assert all("<" not in str(value) for value in p.settings.values()), "placeholder settings must never ship"
