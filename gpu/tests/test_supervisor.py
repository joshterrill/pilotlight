from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from adapters.base import Hardware
from supervisor import models as model_files
from supervisor.app import create_app
from supervisor.config import Settings
from supervisor.core import ApiError, Supervisor
from supervisor.jobs import JobManager, download_unit
from supervisor.metrics import Sampler
from supervisor.models import HubFile

from .conftest import FakeClock
from .fakes import FakeEngine, FakeEngineRunner, FakeUnits
from .test_adapters import profile as make_profile

REVISION = "b" * 40
CHAT = {"model": "test-vllm", "stream": True, "messages": [{"role": "user", "content": "hi"}]}


@dataclasses.dataclass
class Env:
    clock: FakeClock
    engine: FakeEngine
    runner: FakeEngineRunner
    units: FakeUnits
    settings: Settings
    registry: dict

    def supervisor(self) -> Supervisor:
        return Supervisor(self.settings, self.clock, self.registry, self.runner, self.units,
                          hardware=Hardware("MOCK GPU", 96 * 2**30, 256 * 2**30), engine_url=lambda _p: self.engine.url)


@pytest.fixture
def env(tmp_path: Path):
    models_root = tmp_path / "models"
    (models_root / "manifests").mkdir(parents=True)
    marker = tmp_path / "bootstrap-complete"
    marker.write_text("")
    settings = Settings(
        ledger_path=str(tmp_path / "ledger.sqlite"), models_root=str(models_root), run_dir=str(tmp_path / "run"),
        release_root=str(Path(__file__).resolve().parents[2]), bootstrap_marker=str(marker),
        cancel_verify_seconds=1.0, load_timeout_seconds=1.0, drain_wait_seconds=1.0, poll_seconds=0.02,
        heartbeat_seconds=0.05, download_stall_seconds=120.0)

    registry = {}
    for name in ("test-vllm", "test-alt"):
        p = dataclasses.replace(make_profile("vllm", {"launch_mode": "serve", "max_model_len": 32768}),
                                id=name, repo_id=f"org/{name}")
        registry[name] = p
        snapshot = model_files.snapshot_dir(models_root / "hf-cache", p.repo_id, REVISION)
        snapshot.mkdir(parents=True)
        (snapshot / "model.safetensors").write_bytes(b"w" * 8)
        verified = model_files.verify_snapshot(snapshot, models_root / "hf-cache", [HubFile("model.safetensors", 8, None, None)])
        model_files.write_manifest(models_root / "manifests", repo_id=p.repo_id, revision=REVISION,
                                   artifact_format="safetensors", snapshot_path=snapshot, verification=verified,
                                   verified_utc="2026-12-06T20:00:00Z")
    registry["test-blocked"] = dataclasses.replace(registry["test-vllm"], id="test-blocked", enabled=False,
                                                   blockers=("not smoke-tested",))

    engine = FakeEngine()
    engine.start()
    yield Env(FakeClock(), engine, FakeEngineRunner(engine), FakeUnits(models_root), settings, registry)
    engine.stop()


def run(coro):
    return asyncio.run(coro)


async def started(env: Env) -> tuple[Supervisor, JobManager]:
    sup = env.supervisor()
    await sup.start()
    jobs = JobManager(sup)
    await jobs.resume_after_restart()
    return sup, jobs


async def job_done(sup: Supervisor, job_id: str) -> dict:
    for _ in range(500):
        job = sup.store.get(job_id)
        if job.state in ("succeeded", "failed", "canceled", "interrupted"):
            return job.to_json()
        await asyncio.sleep(0.01)
    raise AssertionError(f"job {job_id} did not finish: {sup.store.get(job_id)}")


async def load(sup: Supervisor, jobs: JobManager, profile_id: str = "test-vllm", **overrides) -> dict:
    job_id = str(uuid.uuid4())
    await jobs.submit(job_id, "load", {"profile_id": profile_id, "overrides": overrides})
    return await job_done(sup, job_id)


async def drain_stream(opened) -> bytes:
    data = b""
    try:
        async for chunk in opened.chunks:
            data += chunk
    finally:
        await opened.finish()
    return data


def inference_leases(sup: Supervisor) -> int:
    return sum(lease.kind == "inference" for lease in sup.ledger.active())


def test_load_reaches_ready_only_after_warmup_and_tool_self_test(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        assert sup.status()["model_state"] == "verified"
        job = await load(sup, jobs)
        assert job["state"] == "succeeded", job
        status = sup.status()
        assert status["model_state"] == "ready"
        assert status["loaded_model"]["epoch"] == 1
        assert status["loaded_model"]["capabilities"]["tools"] is True
        assert any(r.get("tools") for r in env.engine.requests), "tool self-test must actually run"
        assert sup.ledger.active() == [], "load lease released once the model is ready"
        await sup.stop()

    run(scenario())


def test_text_that_only_looks_like_a_tool_call_does_not_enable_tools(env: Env):
    env.engine.tool_mode = "text"

    async def scenario():
        sup, jobs = await started(env)
        assert (await load(sup, jobs))["state"] == "succeeded"
        assert sup.loaded.capabilities["tools"] is False
        with pytest.raises(ApiError) as rejected:
            await sup.open_chat({**CHAT, "tools": [{"type": "function", "function": {"name": "x"}}]}, "req-tools-1")
        assert rejected.value.code == "tools_unsupported" and sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_blocked_or_unknown_profiles_are_refused_before_admission(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        for params in ({"profile_id": "test-blocked"}, {"profile_id": "nope"},
                       {"profile_id": "test-vllm", "overrides": {"context_tokens": 5}},
                       {"profile_id": "test-vllm", "overrides": {"image": "evil/image"}}):
            with pytest.raises(ApiError) as rejected:
                await jobs.submit(str(uuid.uuid4()), "load", params)
            assert rejected.value.status == 422
        assert sup.store.list() == [] and sup.ledger.active() == [] and env.runner.starts == []
        await sup.stop()

    run(scenario())


def test_failed_switch_rolls_back_once_and_reports_the_original_error(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs, "test-vllm")
        env.runner.fail_profiles.add("test-alt")

        job = await load(sup, jobs, "test-alt")
        assert job["state"] == "failed" and job["error"]["code"] == "load_timeout"
        assert sup.loaded is not None and sup.loaded.profile.id == "test-vllm", "previous model restored"
        assert [start[0] for start in env.runner.starts] == ["test-vllm", "test-alt", "test-vllm"], "exactly one rollback"
        assert sup.status()["last_model_error"]["code"] == "load_timeout"
        assert not sup.switching and sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_new_inference_is_refused_while_a_switch_is_in_progress(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        sup.switching = True
        with pytest.raises(ApiError) as rejected:
            await sup.open_chat(CHAT, "req-switching")
        assert (rejected.value.status, rejected.value.code) == (503, "model_switching")
        assert rejected.value.retryable and rejected.value.pre_admission
        sup.switching = False
        await sup.stop()

    run(scenario())


def test_stream_is_relayed_unmodified_and_the_lease_is_released_once(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        opened = await sup.open_chat(CHAT, "req-stream-1")
        assert inference_leases(sup) == 1
        assert opened.headers["x-lab-model-epoch"] == "1" and opened.headers["x-lab-model-id"].startswith("test-vllm@")
        data = await drain_stream(opened)
        assert data.count(b"data: ") == env.engine.stream_tokens + 2 and data.endswith(b"data: [DONE]\n\n")
        assert sup.ledger.active() == []
        assert sup.ledger.state().idle_since is not None
        await opened.finish()  # idempotent
        await sup.stop()

    run(scenario())


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [
        ({**CHAT, "model": "some-other-model"}, 409, "model_changed"),
        ({"model": "test-vllm"}, 400, "invalid_request"),
        ({**CHAT, "max_tokens": 10**9}, 400, "invalid_request"),
    ],
)
def test_invalid_requests_are_rejected_before_admission_and_never_count_as_work(env: Env, body, status, code):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        before = sup.ledger.state()
        requests_before = len(env.engine.requests)
        with pytest.raises(ApiError) as rejected:
            await sup.open_chat(body, "req-invalid-1")
        assert (rejected.value.status, rejected.value.code) == (status, code) and rejected.value.pre_admission
        after = sup.ledger.state()
        assert (after.sequence, after.idle_since) == (before.sequence, before.idle_since)
        assert len(env.engine.requests) == requests_before, "nothing reached the engine"
        await sup.stop()

    run(scenario())


def test_no_model_loaded_is_a_retryable_pre_admission_error(env: Env):
    async def scenario():
        sup, _jobs = await started(env)
        with pytest.raises(ApiError) as rejected:
            await sup.open_chat(CHAT, "req-nomodel")
        assert (rejected.value.status, rejected.value.code) == (503, "model_not_ready")
        assert sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_L05_request_after_drain_is_rejected_pre_admission_and_never_reaches_the_engine(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        sup.ledger.close_admission("idle_timeout")
        requests_before = len(env.engine.requests)
        with pytest.raises(ApiError) as rejected:
            await sup.open_chat(CHAT, "req-after-drain")
        error = rejected.value
        assert (error.status, error.code, error.retryable, error.pre_admission) == (503, "admission_closed", True, True)
        assert error.retry_after and len(env.engine.requests) == requests_before
        await sup.stop()

    run(scenario())


def test_L08_client_disconnect_keeps_the_lease_until_the_engine_confirms_it_stopped(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        env.engine.hold.clear()
        opened = await sup.open_chat(CHAT, "req-disconnect")
        await opened.chunks.__anext__()

        env.engine.sticky_inflight = 1
        finishing = asyncio.create_task(opened.finish())
        await asyncio.sleep(0.3)
        assert not finishing.done()
        assert inference_leases(sup) == 1, "lease must outlive the client while the engine is still working"
        assert sup.ledger.state().idle_since is None

        env.engine.sticky_inflight = 0
        await asyncio.wait_for(finishing, timeout=3)
        assert sup.ledger.active() == []
        assert sup.loaded is not None, "a confirmed cancel leaves the model loaded"
        await sup.stop()

    run(scenario())


def test_L08_unconfirmed_cancel_stops_the_engine_before_the_lease_is_released(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        env.engine.hold.clear()
        opened = await sup.open_chat(CHAT, "req-stuck")
        await opened.chunks.__anext__()
        env.engine.sticky_inflight = 1
        stops_before = env.runner.stops
        await asyncio.wait_for(opened.finish(), timeout=5)
        assert env.runner.stops == stops_before + 1, "engine is stopped when cancellation cannot be proven"
        assert sup.loaded is None and sup.ledger.active() == []
        assert sup.status()["last_model_error"]["code"] == "cancel_unconfirmed"
        await sup.stop()

    run(scenario())


def test_queued_requests_hold_leases_while_waiting_for_the_single_slot(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        env.engine.hold.clear()
        first = await sup.open_chat(CHAT, "req-first-1")
        await first.chunks.__anext__()
        second = asyncio.create_task(sup.open_chat(CHAT, "req-second-1"))
        await asyncio.sleep(0.2)
        assert not second.done() and inference_leases(sup) == 2, "the queued request already counts as work"
        env.engine.hold.set()
        await drain_stream(first)
        await drain_stream(await asyncio.wait_for(second, timeout=3))
        assert sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_reservations_and_keep_alive_are_finite_and_visible(env: Env):
    async def scenario():
        sup, _jobs = await started(env)
        reservation = sup.reserve("wake-0001", "reservation", 600, "wake for request")
        assert sup.reserve("wake-0001", "reservation", 600, "retry")["reservation_id"] == reservation["reservation_id"]
        keep = sup.reserve("keep-0001", "keep_alive", 1800, "debugging")
        assert sup.status()["keep_alive"] == {"remaining_seconds": 1800.0, "reason": "debugging"}
        assert sup.status()["idle"]["reason"] == "keep_alive"
        with pytest.raises(ApiError) as too_long:
            sup.reserve("keep-0002", "keep_alive", 7200, "forever")
        assert too_long.value.status == 422

        sup.release_reservation(keep["reservation_id"])
        sup.release_reservation(reservation["reservation_id"])
        with pytest.raises(ApiError):
            sup.reservation(reservation["reservation_id"])
        assert sup.status()["idle"]["reason"] == "idle"
        await sup.stop()

    run(scenario())


def test_L17_manual_drain_lets_the_active_stream_finish_and_refuses_new_work(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        env.engine.hold.clear()
        opened = await sup.open_chat(CHAT, "req-draining")
        await opened.chunks.__anext__()

        status = await sup.drain("manual_stop")
        assert status["draining"] and status["drain_reason"] == "manual_stop" and status["service_state"] == "draining"
        with pytest.raises(ApiError) as rejected:
            await sup.open_chat(CHAT, "req-new-work")
        assert rejected.value.code == "admission_closed"
        with pytest.raises(ApiError):
            sup.reserve("keep-0003", "keep_alive", 600, "no")

        env.engine.hold.set()
        data = await drain_stream(opened)
        assert data.endswith(b"data: [DONE]\n\n"), "in-flight work completes during a graceful drain"
        assert sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_force_stop_cancels_in_flight_streams(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        env.engine.hold.clear()
        opened = await sup.open_chat(CHAT, "req-forced")
        await opened.chunks.__anext__()
        await sup.drain("force_stop")
        with pytest.raises(Exception):  # noqa: B017 - the upstream stream is closed underneath the relay
            await drain_stream(opened)
        assert inference_leases(sup) == 0
        await sup.stop()

    run(scenario())


def test_jobs_are_idempotent_by_id_and_one_runs_at_a_time(env: Env):
    env.units.behaviour = "stall"

    async def scenario():
        sup, jobs = await started(env)
        job_id = str(uuid.uuid4())
        params = {"repo_id": "org/new-model", "revision": "c" * 40, "artifact_format": "safetensors"}
        first = await jobs.submit(job_id, "download", params)
        again = await jobs.submit(job_id, "download", params)
        assert [(lease.kind, lease.owner_unit) for lease in sup.ledger.active()] == [("download", download_unit(job_id))], \
            "the lease exists before the unit is started"
        await asyncio.sleep(0.05)
        assert first["job_id"] == again["job_id"] and env.units.started == [download_unit(job_id)]
        with pytest.raises(ApiError) as conflict:
            await jobs.submit(str(uuid.uuid4()), "load", {"profile_id": "test-vllm"})
        assert conflict.value.status == 409

        jobs.cancel(job_id)
        job = await job_done(sup, job_id)
        assert job["state"] == "canceled" and env.units.stopped == [download_unit(job_id)]
        assert sup.ledger.active() == []
        await sup.stop()

    run(scenario())


@pytest.mark.parametrize(("behaviour", "state", "code"), [("succeed", "succeeded", None), ("fail", "failed", "disk_full")])
def test_download_job_reports_the_downloaders_result(env: Env, behaviour, state, code):
    env.units.behaviour = behaviour

    async def scenario():
        sup, jobs = await started(env)
        job_id = str(uuid.uuid4())
        await jobs.submit(job_id, "download", {"repo_id": "org/new-model", "revision": "c" * 40, "artifact_format": "safetensors"})
        job = await job_done(sup, job_id)
        assert job["state"] == state
        assert (job["error"] or {}).get("code") == code
        spec = json.loads((Path(env.settings.models_root) / "jobs" / job_id / "spec.json").read_text())
        assert spec["action"] == "download" and spec["revision"] == "c" * 40
        assert sup.ledger.active() == []
        await sup.stop()

    run(scenario())


def test_L22_stalled_download_is_stopped_and_fails_without_looping(env: Env):
    env.units.behaviour = "stall"

    async def scenario():
        sup, jobs = await started(env)
        job_id = str(uuid.uuid4())
        await jobs.submit(job_id, "download", {"repo_id": "org/new-model", "revision": "c" * 40, "artifact_format": "safetensors"})
        await asyncio.sleep(0.1)
        assert sup.store.get(job_id).progress["bytes_done"] == 10
        env.clock.advance(121)
        job = await job_done(sup, job_id)
        assert job["state"] == "failed" and job["error"]["code"] == "download_stalled"
        assert env.units.started == [download_unit(job_id)], "a failed download is never retried automatically"
        assert env.units.stopped == [download_unit(job_id)] and sup.ledger.active() == []
        await sup.stop()

    run(scenario())


@pytest.mark.parametrize("params", [
    {"repo_id": "../../etc", "revision": "c" * 40, "artifact_format": "safetensors"},
    {"repo_id": "org/model", "revision": "main", "artifact_format": "safetensors"},
    {"repo_id": "org/model", "revision": "c" * 40, "artifact_format": "pickle"},
    {"repo_id": "org/model", "revision": "c" * 40, "artifact_format": "gguf", "files": ["../x.gguf"]},
])
def test_unsafe_download_requests_are_rejected_before_admission(env: Env, params):
    async def scenario():
        sup, jobs = await started(env)
        with pytest.raises(ApiError) as rejected:
            await jobs.submit(str(uuid.uuid4()), "download", params)
        assert rejected.value.status == 422 and sup.ledger.active() == [] and env.units.started == []
        await sup.stop()

    run(scenario())


def test_loaded_model_cannot_be_deleted(env: Env):
    async def scenario():
        sup, jobs = await started(env)
        await load(sup, jobs)
        loaded_item = next(item for item in sup.inventory()["items"] if item["loaded"])
        with pytest.raises(ApiError) as conflict:
            await jobs.submit(str(uuid.uuid4()), "delete", {"inventory_id": loaded_item["inventory_id"]})
        assert conflict.value.status == 409
        await sup.stop()

    run(scenario())


def test_L09_L10_restart_reattaches_to_the_engine_and_reconciles_its_predecessors_leases(env: Env):
    async def scenario():
        first, jobs = await started(env)
        await load(first, jobs)
        idle_since = first.ledger.state().idle_since
        await first.stop()

        # a lease the dead process still held (different PID) and a job it left running
        first.ledger.acquire("inference", "req-orphan", ttl=3600, owner_pid=os.getpid() + 1)
        first.store.create("11111111-1111-4111-8111-111111111111", "load", {"profile_id": "test-vllm"})
        first.store.update("11111111-1111-4111-8111-111111111111", state="running")

        second, _jobs2 = await started(env)
        assert second.loaded is not None and second.loaded.epoch == 1, "healthy engine is adopted, not reloaded"
        assert len(env.runner.starts) == 1
        assert second.ledger.active() == [], "orphaned lease released once the engine is confirmed idle"
        assert second.store.get("11111111-1111-4111-8111-111111111111").state == "interrupted"
        assert second.ledger.state().idle_since is not None and idle_since is not None
        await second.stop()

    run(scenario())


def test_restart_with_a_dead_engine_reports_no_model(env: Env):
    async def scenario():
        first, jobs = await started(env)
        await load(first, jobs)
        await first.stop()
        env.runner.active = False

        second, _ = await started(env)
        assert second.loaded is None and second.status()["model_state"] == "verified"
        await second.stop()

    run(scenario())


def client_for(env: Env) -> tuple[TestClient, Supervisor]:
    sup = env.supervisor()
    app = create_app(sup, JobManager(sup), Sampler(sup, gpu_reader=_NoGpu()), lambda request: request.headers.get("x-test-role"))
    return TestClient(app), sup


class _NoGpu:
    def read(self):
        return [], ["nvml unavailable: MOCK host has no GPU"]


CONTROL = {"x-test-role": "control"}
INFERENCE = {"x-test-role": "inference", "x-request-id": "req-http-0001"}


def test_L03_polling_every_read_route_never_takes_a_lease_or_moves_the_idle_timer(env: Env):
    client, sup = client_for(env)
    with client:
        sup.ledger.acquire("inference", "req-0", ttl=60)
        sup.ledger.release(sup.ledger.active()[0].id)
        before = sup.ledger.state()
        for _ in range(40):
            env.clock.advance(5)
            for path in ("/health", "/internal/status", "/internal/metrics", "/internal/inventory", "/internal/jobs"):
                assert client.get(path, headers=CONTROL).status_code == 200, path
        after = sup.ledger.state()
        assert (after.sequence, after.idle_since) == (before.sequence, before.idle_since)
        assert sup.ledger.active() == []
        status = client.get("/internal/status", headers=CONTROL).json()
        assert status["idle"]["remaining_seconds"] == 900 - 200


def test_roles_are_scoped_by_client_certificate(env: Env):
    client, sup = client_for(env)
    with client:
        assert client.get("/internal/status", headers=INFERENCE).status_code == 403
        assert client.get("/internal/status").status_code == 403
        assert client.post("/internal/drain", headers=INFERENCE, json={"request_id": "stop-0001", "reason": "manual_stop"}).status_code == 403
        chat = client.post("/internal/chat/completions", headers={**CONTROL, "x-request-id": "req-http-0002"}, json=CHAT)
        assert chat.status_code == 403 and chat.json()["code"] == "forbidden_role"
        assert not sup.ledger.state().draining and sup.ledger.active() == []


def test_chat_route_error_shapes_and_bounds(env: Env):
    client, sup = client_for(env)
    with client:
        no_model = client.post("/internal/chat/completions", headers=INFERENCE, json=CHAT)
        assert no_model.status_code == 503 and no_model.headers["retry-after"]
        assert no_model.json() == {"code": "model_not_ready", "message": "No model is loaded.", "retryable": True, "pre_admission": True}

        assert client.post("/internal/chat/completions", headers={"x-test-role": "inference"}, json=CHAT).status_code == 400
        bad_json = client.post("/internal/chat/completions", headers=INFERENCE, content=b"{nope")
        assert bad_json.status_code == 400
        huge = client.post("/internal/chat/completions", headers=INFERENCE, content=b"x" * (sup.settings.max_body_bytes + 1))
        assert huge.status_code == 413
        assert sup.ledger.active() == []


def test_chat_over_http_streams_and_releases(env: Env):
    client, sup = client_for(env)
    with client:
        job_id = str(uuid.uuid4())
        accepted = client.post("/internal/jobs", headers=CONTROL, json={"job_id": job_id, "type": "load", "params": {"profile_id": "test-vllm"}})
        assert accepted.status_code == 202
        for _ in range(300):
            if client.get(f"/internal/jobs/{job_id}", headers=CONTROL).json()["state"] == "succeeded":
                break
            import time
            time.sleep(0.01)
        response = client.post("/internal/chat/completions", headers=INFERENCE, json=CHAT)
        assert response.status_code == 200 and response.headers["x-lab-model-epoch"] == "1"
        assert response.text.endswith("data: [DONE]\n\n")
        assert sup.ledger.active() == []


def test_request_bodies_are_strictly_validated(env: Env):
    client, sup = client_for(env)
    with client:
        bad = client.post("/internal/reserve", headers=CONTROL,
                          json={"request_id": "wake-0001", "kind": "inference", "ttl_seconds": 60, "reason": ""})
        assert bad.status_code == 422 and bad.json()["code"] == "invalid_request"
        extra = client.post("/internal/drain", headers=CONTROL,
                            json={"request_id": "stop-0001", "reason": "manual_stop", "command": "reboot"})
        assert extra.status_code == 422
        assert client.get("/internal/logs?service=../../etc/passwd", headers=CONTROL).status_code == 422
        assert not sup.ledger.state().draining
