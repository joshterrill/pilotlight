from __future__ import annotations

from dataclasses import dataclass, fields

from idle_guard.system import resolve_idle_timeout


@dataclass(frozen=True)
class Settings:
    ledger_path: str = "/var/lib/lab/ledger/ledger.sqlite"
    models_root: str = "/srv/models"
    release_root: str = "/opt/lab/current"
    run_dir: str = "/run/lab"
    bootstrap_marker: str = "/var/lib/lab/bootstrap-complete"
    idle_seconds: float = 900.0

    max_request_seconds: float = 3600.0
    load_timeout_seconds: float = 1200.0
    download_overall_seconds: float = 12 * 3600.0
    download_stall_seconds: float = 900.0
    benchmark_seconds: float = 2 * 3600.0
    cancel_verify_seconds: float = 30.0
    drain_wait_seconds: float = 600.0
    poll_seconds: float = 1.0
    heartbeat_seconds: float = 5.0
    max_body_bytes: int = 8 * 2**20

    reserve_min_bytes: int = 30 * 2**30
    reserve_fraction: float = 0.10

    host: str = "0.0.0.0"
    port: int = 9443
    tls_cert: str = "/etc/lab/tls/server.crt"
    tls_key: str = "/etc/lab/tls/server.key"
    tls_client_ca: str = "/etc/lab/tls/ca.crt"

    @classmethod
    def from_env(cls, env: dict[str, str]) -> Settings:
        values: dict = {"idle_seconds": resolve_idle_timeout(env)}
        for field in fields(cls):
            raw = env.get(f"LAB_{field.name.upper()}")
            if raw is None or field.name == "idle_seconds":
                continue
            values[field.name] = type(field.default)(raw)
        return cls(**values)

    def reserve_bytes(self, volume_total_bytes: int) -> int:
        return max(self.reserve_min_bytes, int(volume_total_bytes * self.reserve_fraction))


ROLE_BY_COMMON_NAME = {"lab-control": "control", "lab-gateway": "inference"}
