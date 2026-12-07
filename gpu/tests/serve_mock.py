"""Real supervisor app with a MOCK engine: `uv run python -m tests.serve_mock <certs-dir> <state-dir>`."""

from __future__ import annotations

import dataclasses
import socket
import sys
from pathlib import Path

import uvicorn

from adapters.base import Hardware
from supervisor import models as model_files
from supervisor.app import create_app
from supervisor.clock import SystemClock
from supervisor.config import Settings
from supervisor.core import Supervisor
from supervisor.jobs import JobManager
from supervisor.metrics import Sampler
from supervisor.models import HubFile
from supervisor.tls import role_of, server_config

from .fakes import FakeEngine, FakeEngineRunner, FakeUnits
from .test_adapters import profile as make_profile


class _Clock(SystemClock):
    def boot_id(self) -> str:  # /proc is Linux-only; the mock runs anywhere
        return "mock-boot-1"


class _MockGpu:
    def read(self):
        return [], ["nvml unavailable: MOCK host has no GPU"]


def main() -> None:
    certs, state = Path(sys.argv[1]), Path(sys.argv[2])
    models_root = state / "models"
    (models_root / "manifests").mkdir(parents=True, exist_ok=True)
    marker = state / "bootstrap-complete"
    marker.write_text("")
    settings = Settings(
        ledger_path=str(state / "ledger.sqlite"), models_root=str(models_root), run_dir=str(state / "run"),
        release_root=str(Path(__file__).resolve().parents[2]), bootstrap_marker=str(marker), host="127.0.0.1",
        tls_cert=str(certs / "gpu-server.crt"), tls_key=str(certs / "gpu-server.key"), tls_client_ca=str(certs / "ca.crt"),
        load_timeout_seconds=5.0, poll_seconds=0.05, heartbeat_seconds=1.0, cancel_verify_seconds=2.0)

    profile = dataclasses.replace(make_profile("vllm", {"launch_mode": "serve", "max_model_len": 32768}), id="test-model", repo_id="test-org/test-model")
    snapshot = model_files.snapshot_dir(models_root / "hf-cache", profile.repo_id, profile.revision)
    snapshot.mkdir(parents=True, exist_ok=True)
    (snapshot / "model.safetensors").write_bytes(b"w" * 8)
    verified = model_files.verify_snapshot(snapshot, models_root / "hf-cache", [HubFile("model.safetensors", 8, None, None)])
    model_files.write_manifest(models_root / "manifests", repo_id=profile.repo_id, revision=profile.revision, artifact_format="safetensors",
                               snapshot_path=snapshot, verification=verified, verified_utc="2026-12-06T20:00:00Z")

    engine = FakeEngine(served=["test-model"])
    engine.start()
    sup = Supervisor(settings, _Clock(), {"test-model": profile}, FakeEngineRunner(engine), FakeUnits(models_root),
                     hardware=Hardware("MOCK GPU", 96 * 2**30, 256 * 2**30), engine_url=lambda _p: engine.url)
    app = create_app(sup, JobManager(sup), Sampler(sup, gpu_reader=_MockGpu()), role_of)
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    print(f"READY {sock.getsockname()[1]}", flush=True)
    uvicorn.Server(server_config(app, settings, log_level="error")).run(sockets=[sock])


if __name__ == "__main__":
    main()
