from __future__ import annotations

import json
import os
import uuid
from pathlib import Path

from supervisor import metrics
from supervisor.core import ApiError

from .test_supervisor import CHAT, Env, env, job_done, load, run, started  # noqa: F401 - `env` is a fixture

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "contract" / "fixtures" / "gpu"


class _MockGpu:
    def read(self):
        device = metrics.empty_device(0)
        device.update({"name": "MOCK GPU (test fixture)", "uuid": "GPU-mock", "driver_version": "0.0",
                       "memory_total_bytes": 96 * 2**30, "memory_used_bytes": 2**30, "memory_free_bytes": 95 * 2**30,
                       "gpu_utilization_percent": 3.0, "temperature_celsius": 40.0, "power_watts": 60.5})
        return [device], []


def shape(value):
    if isinstance(value, dict):
        return {key: shape(item) for key, item in sorted(value.items())}
    if isinstance(value, list):
        return [shape(value[0])] if value else []
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        return "number"
    return "string"


async def collect(env: Env) -> dict[str, dict]:  # noqa: F811
    captured: dict[str, dict] = {}
    sup, jobs = await started(env)
    captured["status_no_model"] = sup.status()

    download_id = str(uuid.uuid4())
    await jobs.submit(download_id, "download", {"repo_id": "org/new-model", "revision": "c" * 40, "artifact_format": "safetensors"})
    captured["job_download"] = await job_done(sup, download_id)

    await load(sup, jobs)
    captured["reservation"] = sup.reserve("keep-0001", "keep_alive", 1800, "fixture")
    captured["status_ready_keep_alive"] = sup.status()
    sampler = metrics.Sampler(sup, gpu_reader=_MockGpu())
    await sampler.sample()
    env.clock.advance(5)
    captured["metrics"] = await sampler.sample()
    captured["inventory"] = sup.inventory()

    env.runner.fail_profiles.add("test-alt")
    failed = await load(sup, jobs, "test-alt")
    captured["job_load_failed"] = failed
    captured["status_after_failed_switch"] = sup.status()

    captured["status_draining"] = await sup.drain("manual_stop")
    try:
        await sup.open_chat(CHAT, "req-fixture-1")
    except ApiError as error:
        captured["error_admission_closed"] = error.body()
    await sup.stop()

    env.clock.reboot("boot-2")
    env.runner.active = False  # a real boot starts with no engine container and an empty /run
    rebooted, _ = await started(env)
    captured["status_after_reboot"] = rebooted.status()
    await rebooted.stop()
    return captured


def test_gpu_api_fixtures_match_what_the_supervisor_returns(env: Env):  # noqa: F811
    captured = run(collect(env))
    if os.environ.get("UPDATE_CONTRACT_FIXTURES") == "1":
        FIXTURES.mkdir(parents=True, exist_ok=True)
        for name, body in captured.items():
            (FIXTURES / f"{name}.json").write_text(json.dumps(body, indent=2, sort_keys=True) + "\n")
    for name, body in captured.items():
        path = FIXTURES / f"{name}.json"
        assert path.exists(), f"missing fixture {path.name}; regenerate with UPDATE_CONTRACT_FIXTURES=1"
        assert shape(json.loads(path.read_text())) == shape(body), f"{name}: response shape drifted from the fixture"
    assert captured["status_after_reboot"]["previous_shutdown"]["reason"] == "manual_stop"
    assert captured["status_after_reboot"]["loaded_model"] is None, "a new boot never reports a model in VRAM"


def test_catalog_fixture_matches_the_python_registry():
    from supervisor.registry import load_registry, profile_json, registry_version

    root = Path(__file__).resolve().parents[2]
    current = {"catalog_version": registry_version(root), "profiles": [profile_json(p) for p in load_registry(root).values()]}
    path = root / "tests" / "contract" / "fixtures" / "catalog.json"
    if os.environ.get("UPDATE_CONTRACT_FIXTURES") == "1":
        path.write_text(json.dumps(current, indent=2) + "\n")
    assert json.loads(path.read_text()) == current, "catalog fixture is stale; regenerate with UPDATE_CONTRACT_FIXTURES=1"
