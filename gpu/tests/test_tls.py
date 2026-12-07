from __future__ import annotations

import dataclasses
import socket
import ssl
import subprocess
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn

from supervisor.app import create_app
from supervisor.jobs import JobManager
from supervisor.metrics import Sampler
from supervisor.tls import role_of, server_config

from .test_supervisor import CHAT, Env, _NoGpu, env  # noqa: F401 - `env` is a fixture

REPO_ROOT = Path(__file__).resolve().parents[2]


def gen_certs(directory: Path) -> Path:
    subprocess.run([str(REPO_ROOT / "scripts" / "gen-certs.sh"), str(directory), "127.0.0.1", "2"],
                   check=True, capture_output=True)
    return directory


@pytest.fixture
def served(env: Env, tmp_path: Path):  # noqa: F811
    certs = gen_certs(tmp_path / "pki")
    rogue = gen_certs(tmp_path / "rogue-pki")
    settings = dataclasses.replace(env.settings, host="127.0.0.1", tls_cert=str(certs / "gpu-server.crt"),
                                   tls_key=str(certs / "gpu-server.key"), tls_client_ca=str(certs / "ca.crt"))
    env.settings = settings
    sup = env.supervisor()
    app = create_app(sup, JobManager(sup), Sampler(sup, gpu_reader=_NoGpu()), role_of)
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(server_config(app, settings, log_level="error"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.time() + 5
    while not server.started and time.time() < deadline:
        time.sleep(0.01)
    yield f"https://127.0.0.1:{port}", certs, rogue, sup
    server.should_exit = True
    thread.join(timeout=5)


def client(base: str, certs: Path, identity: str | None, ca: Path | None = None, identity_from: Path | None = None) -> httpx.Client:
    context = ssl.create_default_context(cafile=str((ca or certs) / "ca.crt"))
    if identity:
        source = identity_from or certs
        context.load_cert_chain(str(source / f"{identity}.crt"), str(source / f"{identity}.key"))
    return httpx.Client(base_url=base, verify=context, timeout=5)


def test_control_and_gateway_certificates_get_different_roles(served):
    base, certs, _rogue, sup = served
    with client(base, certs, "control-client") as control, client(base, certs, "gateway-client") as gateway:
        assert control.get("/internal/status").status_code == 200
        assert control.get("/health").json()["status"] == "ok"
        denied = control.post("/internal/chat/completions", headers={"x-request-id": "req-tls-0001"}, json=CHAT)
        assert denied.status_code == 403 and denied.json()["code"] == "forbidden_role"

        assert gateway.get("/internal/status").status_code == 403
        assert gateway.post("/internal/drain", json={"request_id": "stop-0001", "reason": "manual_stop"}).status_code == 403
        reached = gateway.post("/internal/chat/completions", headers={"x-request-id": "req-tls-0002"}, json=CHAT)
        assert reached.status_code == 503 and reached.json()["code"] == "model_not_ready", "gateway role reaches inference"
    assert not sup.ledger.state().draining


def test_connections_without_a_project_ca_certificate_are_refused_at_the_tls_layer(served):
    base, certs, rogue, _sup = served
    with client(base, certs, None) as anonymous, pytest.raises(httpx.HTTPError):
        anonymous.get("/health")
    with client(base, certs, "control-client", identity_from=rogue) as impostor, pytest.raises(httpx.HTTPError):
        impostor.get("/internal/status")


def test_clients_verify_the_server_certificate_and_its_address(served):
    base, certs, rogue, _sup = served
    with client(base, certs, "control-client", ca=rogue) as wrong_ca, pytest.raises(httpx.ConnectError):
        wrong_ca.get("/health")
    wrong_address = base.replace("127.0.0.1", "localhost")  # SAN covers the pinned private IP only
    with client(wrong_address, certs, "control-client") as wrong_name, pytest.raises(httpx.ConnectError):
        wrong_name.get("/health")
