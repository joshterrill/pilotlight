from __future__ import annotations

import dataclasses
import json
import shutil
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest

from adapters.base import SettingsError, parse_prometheus
from supervisor import benchmark, downloader, logs, metrics, runner
from supervisor import models as model_files
from supervisor.config import Settings
from supervisor.jobs import JobManager

from .test_models import git_blob_sha1, sha256
from .test_supervisor import Env, env, job_done, load, run, started  # noqa: F401 - `env` is a fixture

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_runner_refuses_everything_in_the_shipped_catalog_until_it_is_pinned_and_verified(tmp_path: Path):
    for profile_id in ("qwen-flash-primary", "qwen-flash-sglang", "gguf-baseline", "deepseek-offload-research"):
        with pytest.raises(SettingsError):
            runner.build_argv({"profile_id": profile_id}, str(REPO_ROOT), str(tmp_path))


@pytest.mark.parametrize("request_body", [
    {}, {"profile_id": "../../etc/passwd"}, {"profile_id": "unknown-profile"},
    {"profile_id": "qwen-flash-primary", "overrides": "--privileged"},
    {"profile_id": ["qwen-flash-primary"]},
])
def test_runner_rejects_malformed_or_unknown_requests(tmp_path: Path, request_body: dict):
    with pytest.raises(SettingsError):
        runner.build_argv(request_body, str(REPO_ROOT), str(tmp_path))


def test_runner_builds_argv_only_from_the_root_owned_release(tmp_path: Path):
    release, models_root = tmp_path / "release", tmp_path / "models"
    for part in ("models", "config", "gpu/profiles"):
        (release / part).mkdir(parents=True)
    revision, digest = "d" * 40, "sha256:" + "e" * 64
    (release / "models/catalog.yaml").write_text(json.dumps({"version": 1, "profiles": [{
        "id": "pinned", "repo_id": "org/pinned", "engine": "vllm", "image_ref": "vllm-test", "runtime_profile": "vllm-test",
        "artifact_format": "safetensors", "quantization": None, "enabled": True, "blockers": [],
        "limits": {"context_default": 32768, "context_verified_max": 65536, "output_default": 8192, "concurrent_requests": 1},
        "capabilities": {"tools": None, "reasoning": None, "images": None},
        "resources": {"min_gpu_vram_gib": None, "min_host_ram_gib": None, "model_disk_bytes": None}}]}))
    (release / "config/versions.lock.yaml").write_text(json.dumps({
        "images": {"vllm-test": {"ref": "registry.example/vllm:1.0", "digest": digest, "hardware_verified": True}},
        "models": {"org/pinned": {"revision": revision}}}))
    (release / "gpu/profiles/vllm-test.yaml").write_text(json.dumps(
        {"engine": "vllm", "schema_version": 1, "settings": {"launch_mode": "serve", "max_model_len": 32768}}))
    snapshot = model_files.snapshot_dir(models_root / "hf-cache", "org/pinned", revision)
    snapshot.mkdir(parents=True)
    (snapshot / "model.safetensors").write_bytes(b"w")
    verified = model_files.verify_snapshot(snapshot, models_root / "hf-cache", [model_files.HubFile("model.safetensors", 1, None, None)])
    model_files.write_manifest(models_root / "manifests", repo_id="org/pinned", revision=revision,
                               artifact_format="safetensors", snapshot_path=snapshot, verification=verified,
                               verified_utc="2026-12-06T20:00:00Z")

    argv = runner.build_argv({"profile_id": "pinned", "overrides": {"context_tokens": 65536}}, str(release), str(models_root))
    assert f"registry.example/vllm@{digest}" in argv
    assert argv[argv.index("--max-model-len") + 1] == "65536"
    assert f"/models/hub/models--org--pinned/snapshots/{revision}" in argv
    with pytest.raises(SettingsError):
        runner.build_argv({"profile_id": "pinned", "overrides": {"context_tokens": 131072}}, str(release), str(models_root))
    shutil.rmtree(models_root / "manifests")
    with pytest.raises(SettingsError):
        runner.build_argv({"profile_id": "pinned"}, str(release), str(models_root))


class FakeHub:
    """MOCK Hugging Face Hub."""

    def __init__(self, files: dict[str, bytes], sha: str, corrupt: str | None = None) -> None:
        self.files, self.sha, self.corrupt = files, sha, corrupt
        self.downloaded: list[str] = []

    def HfApi(self, token=None):
        hub = self

        class Api:
            def model_info(self, repo_id, revision, files_metadata):
                siblings = [SimpleNamespace(
                    rfilename=name, size=len(data),
                    lfs=SimpleNamespace(sha256=sha256(data)) if name.endswith(".safetensors") else None,
                    blob_id=git_blob_sha1(data)) for name, data in hub.files.items()]
                return SimpleNamespace(sha=hub.sha, siblings=siblings)

        return Api()

    def snapshot_download(self, repo_id, revision, allow_patterns, cache_dir, token):
        repo = Path(cache_dir) / ("models--" + repo_id.replace("/", "--"))
        (repo / "blobs").mkdir(parents=True, exist_ok=True)
        for name in allow_patterns:
            data = b"corrupted!" if name == self.corrupt else self.files[name]
            blob = repo / "blobs" / sha256(self.files[name])
            blob.write_bytes(data)
            link = repo / "snapshots" / revision / name
            link.parent.mkdir(parents=True, exist_ok=True)
            if not link.exists():
                link.symlink_to(blob)
            self.downloaded.append(name)


REPO_FILES = {"model.safetensors": b"w" * 2048, "config.json": b'{"x":1}', "pytorch_model.bin": b"pickle", "modeling.py": b"import os"}
SHA = "a" * 40


def dl_settings(tmp_path: Path, **changes) -> Settings:
    (tmp_path / "models").mkdir(exist_ok=True)
    return Settings(**{"models_root": str(tmp_path / "models"), "reserve_min_bytes": 1, "reserve_fraction": 0.0, **changes})


def job_dir(tmp_path: Path, spec: dict) -> Path:
    directory = tmp_path / "models" / "jobs" / str(uuid.uuid4())
    directory.mkdir(parents=True)
    (directory / "spec.json").write_text(json.dumps(spec))
    return directory


def test_download_fetches_only_safe_files_verifies_and_promotes_a_manifest(tmp_path: Path):
    settings, hub = dl_settings(tmp_path), FakeHub(REPO_FILES, SHA)
    directory = job_dir(tmp_path, {"action": "download", "repo_id": "org/model", "revision": SHA, "artifact_format": "safetensors"})
    result = downloader.run_job(directory, settings, token="hf_secret_token_value_123456", hub=hub)
    assert result["ok"], result
    assert sorted(hub.downloaded) == ["config.json", "model.safetensors"], "pickle and Python files are never fetched"
    assert result["verification"] == {"files_total": 2, "files_sha256": 1, "files_git_sha1": 1, "files_size_only": 0}
    manifest = model_files.find_manifest(tmp_path / "models" / "manifests", "org/model", SHA)
    assert manifest is not None and manifest.state == "verified"
    written = "".join(p.read_text() for p in (tmp_path / "models").rglob("*.json"))
    assert "hf_secret_token_value" not in written, "the token is never written to disk"


def test_corrupt_download_is_never_promoted(tmp_path: Path):
    settings, hub = dl_settings(tmp_path), FakeHub(REPO_FILES, SHA, corrupt="model.safetensors")
    directory = job_dir(tmp_path, {"action": "download", "repo_id": "org/model", "revision": SHA, "artifact_format": "safetensors"})
    result = downloader.run_job(directory, settings, None, hub=hub)
    assert not result["ok"] and result["code"] == "verification_failed"
    assert model_files.find_manifest(tmp_path / "models" / "manifests", "org/model", SHA) is None


def test_download_stops_safely_on_moved_revision_low_disk_and_unsafe_names(tmp_path: Path):
    spec = {"action": "download", "repo_id": "org/model", "revision": SHA, "artifact_format": "safetensors"}
    moved = downloader.run_job(job_dir(tmp_path, spec), dl_settings(tmp_path), None, hub=FakeHub(REPO_FILES, "f" * 40))
    assert moved["code"] == "revision_mismatch"

    hub = FakeHub(REPO_FILES, SHA)
    full = downloader.run_job(job_dir(tmp_path, spec), dl_settings(tmp_path, reserve_min_bytes=10**18), None, hub=hub)
    assert full["code"] == "insufficient_disk" and hub.downloaded == [], "nothing is transferred when headroom is short"

    evil = FakeHub({"../../escape.safetensors": b"x", "model.safetensors": b"y"}, SHA)
    unsafe = downloader.run_job(job_dir(tmp_path, spec), dl_settings(tmp_path), None, hub=evil)
    assert unsafe["code"] == "unsafe_model" and evil.downloaded == []

    floating = downloader.run_job(job_dir(tmp_path, {**spec, "revision": "main"}), dl_settings(tmp_path), None, hub=hub)
    assert floating["code"] == "unsafe_model"


def test_decode_rate_formula_and_its_undefined_cases():
    assert benchmark.decode_tokens_per_second(201, 1, 10.0, 12.0) == 100.0
    assert benchmark.decode_tokens_per_second(1, 1, 10.0, 12.0) is None, "one-token response"
    assert benchmark.decode_tokens_per_second(50, 1, 10.0, 10.0) is None, "zero duration"
    assert benchmark.decode_tokens_per_second(None, 1, 10.0, 12.0) is None, "engine reported no usage"
    assert benchmark.end_to_end_tokens_per_second(100, 0.0, 4.0) == 25.0
    assert benchmark.end_to_end_tokens_per_second(None, 0.0, 4.0) is None
    assert benchmark.cache_reuse_ratio(300, 1200) == 0.25
    assert benchmark.cache_reuse_ratio(None, 1200) is None and benchmark.cache_reuse_ratio(1, 0) is None
    assert benchmark.cost_per_million_tokens(2.5, 500_000) == 5.0
    assert benchmark.cost_per_million_tokens(2.5, 0) is None


def test_summary_reports_spread_and_failures_not_best_case():
    samples = [{"ok": True, "decode_tokens_per_second": rate, "ttft_seconds": 0.5, "prompt_tokens": 100,
                "completion_tokens": 200, "cached_tokens": 50, "end_to_end_tokens_per_second": rate / 2,
                "tool_ok": None, "answer_ok": True} for rate in (80.0, 90.0, 120.0)]
    samples.append({"ok": False, "error": "HTTP 500"})
    summary = benchmark.summarize(samples)
    assert summary["repetitions"] == 4 and summary["failures"] == 1
    assert summary["decode_tokens_per_second"] == {"median": 90.0, "p95": 120.0, "min": 80.0, "max": 120.0}
    assert summary["target_met"] is False, "median 90 < 100: reported honestly"
    assert summary["cache_reuse_ratio"] == 0.5 and summary["answers_correct"] == 3
    assert benchmark.summarize([{"ok": True, "decode_tokens_per_second": None}])["target_met"] is None


def test_benchmark_params_and_fixtures_are_validated():
    good = benchmark.validate_params({"profile_id": "p", "workload": "short_mixed", "repetitions": 5, "cache": "warm"}, REPO_ROOT)
    assert good["repetitions"] == 5 and good["reasoning"] is None
    for bad in ({"workload": "sql_injection", "repetitions": 5}, {"workload": "short_mixed", "repetitions": 0},
                {"workload": "short_mixed", "repetitions": 5, "cache": "lukewarm"},
                {"workload": "short_mixed", "repetitions": 5, "max_output_tokens": 10**6}):
        with pytest.raises(ValueError):
            benchmark.validate_params(bad, REPO_ROOT)
    for workload in benchmark.WORKLOADS:
        fixture = json.loads((REPO_ROOT / benchmark.FIXTURE_DIR / f"{workload}.json").read_text())
        assert fixture["id"] == workload and fixture["cases"]
        for case in fixture["cases"]:
            messages = benchmark.build_messages(case, fixture.get("default_context_tokens"), "nonce")
            assert messages[0]["content"] == "Benchmark run nonce." and messages[-1]["role"] == "user"


def test_benchmark_job_uses_engine_reported_tokens_against_the_mock_engine(env: Env):  # noqa: F811
    env.engine.stream_tokens = 40
    env.engine.token_delay = 0.002

    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        job_id = str(uuid.uuid4())
        await jobs.submit(job_id, "benchmark", {"profile_id": "test-vllm", "workload": "short_mixed", "repetitions": 3, "cache": "cold"})
        job = await job_done(sup, job_id)
        assert job["state"] == "succeeded", job
        result = job["result"]
        assert result["repetitions"] == 3 and result["failures"] == 0
        assert result["completion_tokens_median"] == 40, "from the engine's usage block, not counted chunks"
        assert result["decode_tokens_per_second"]["median"] > 0 and result["ttft_seconds"]["p50"] > 0
        assert result["speculative_acceptance_ratio"] is None, "metric the mock does not expose stays null"
        assert result["revision"] == "b" * 40 and "@sha256:" in result["engine_image"]
        assert sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_benchmark_requires_the_profile_to_be_the_loaded_model(env: Env):  # noqa: F811
    async def scenario():
        sup, _jobs = await started(env)
        from supervisor.core import ApiError
        with pytest.raises(ApiError) as conflict:
            await JobManager(sup).submit(str(uuid.uuid4()), "benchmark", {"profile_id": "test-vllm", "workload": "short_mixed", "repetitions": 1})
        assert conflict.value.status == 409 and sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_nvidia_smi_csv_parsing_keeps_unsupported_fields_null():
    output = ("0, NVIDIA RTX PRO 6000 Blackwell Server Edition, GPU-1234, 580.82, 97887, 1024, 96863, 3, 1, 41, 62.5, 600.00, [N/A]\n"
              "garbage line\n")
    devices = metrics.parse_nvidia_smi_csv(output)
    assert len(devices) == 1
    device = devices[0]
    assert device["memory_total_bytes"] == 97887 * 1024 * 1024 and device["power_watts"] == 62.5
    assert device["fan_percent"] is None, "no fan sensor is reported as null, not zero"
    assert device["clock_graphics_mhz"] is None and device["cuda_driver_version"] is None


def test_counter_rates_detect_resets_and_gaps():
    assert metrics.counter_rate(100, 400, 3.0) == 100.0
    assert metrics.counter_rate(400, 100, 3.0) is None, "counter reset after an engine restart"
    assert metrics.counter_rate(None, 100, 3.0) is None and metrics.counter_rate(100, 200, 0) is None


def test_prometheus_parser_sums_label_sets_and_ignores_noise():
    text = ('# HELP x y\nvllm:num_requests_running{model_name="a"} 1\nvllm:num_requests_running{model_name="b"} 2\n'
            "bad line here\nvllm:nan_metric NaN\nvllm:generation_tokens_total 10 1700000000000\n")
    parsed = parse_prometheus(text)
    assert parsed == {"vllm:num_requests_running": 3.0, "vllm:generation_tokens_total": 10.0}


def test_sample_shape_without_a_gpu_reports_errors_not_zeros(env: Env):  # noqa: F811
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        sampler = metrics.Sampler(sup, gpu_reader=SimpleNamespace(read=lambda: ([], ["nvml unavailable: MOCK"])))
        first = await sampler.sample()
        env.clock.advance(5)
        second = await sampler.sample()
        assert first["devices"] == [] and first["errors"] == ["nvml unavailable: MOCK"]
        assert second["sequence"] == first["sequence"] + 1 and second["boot_id"] == "boot-1"
        assert second["engine"]["decode_tokens_per_second"] is None, "no new tokens in the window is a gap"
        assert second["engine"]["running_requests"] == 0 and sup.ledger.active() == []
        await sup.stop()

    run(scenario())


@pytest.mark.parametrize("secret", [
    "Authorization: Bearer abcdef0123456789abcdef", "token=hf_abcdefghijklmnopqrstuvwx", "tskey-auth-kABCDEF123456-XYZ",
    "AKIAIOSFODNN7EXAMPLE", "password: hunter2hunter2", "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n-----END EC PRIVATE KEY-----",
])
def test_logs_are_redacted(secret: str):
    cleaned = logs.redact(f"starting up with {secret} ok")
    assert "REDACTED" in cleaned
    for fragment in ("abcdef0123456789abcdef", "hf_abcdefghijklmnop", "kABCDEF123456", "IOSFODNN7EXAMPLE", "hunter2", "MHcCAQEE"):
        assert fragment not in cleaned


def test_journal_parsing_is_bounded_and_skips_malformed_entries():
    lines = [json.dumps({"__REALTIME_TIMESTAMP": "1796587200000000", "PRIORITY": "3", "MESSAGE": f"line {i} token=hf_abcdefghijklmnopqrstuvwx"})
             for i in range(10)]
    lines += ["not json", json.dumps({"__REALTIME_TIMESTAMP": "1796587200000000", "MESSAGE": [1, 2, 3]})]
    parsed = logs.parse_journal("\n".join(lines), limit=4)
    assert len(parsed) == 4 and parsed[-1]["message"].startswith("line 9")
    assert all(entry["level"] == "error" and "hf_abc" not in entry["message"] for entry in parsed)
    with pytest.raises(KeyError):
        logs.read_service_log("sshd", 10)


def test_settings_come_from_deployment_env_with_the_idle_rule_applied():
    settings = Settings.from_env({"LAB_IDLE_SECONDS": "30", "LAB_MODELS_ROOT": "/srv/models", "LAB_PORT": "9443"})
    assert settings.idle_seconds == 900.0 and settings.port == 9443
    approved = Settings.from_env({"LAB_IDLE_SECONDS": "30", "LAB_IDLE_OVERRIDE_APPROVED": "1"})
    assert approved.idle_seconds == 30.0
    assert dataclasses.replace(settings).reserve_bytes(1024 * 2**30) == int(102.4 * 2**30)
