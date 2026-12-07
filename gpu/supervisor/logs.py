from __future__ import annotations

import json
import re
import subprocess
from datetime import UTC, datetime

LOG_UNITS = {
    "supervisor": "lab-gpu-supervisor.service",
    "idle-guard": "lab-idle-guard.service",
    "engine": "lab-engine.service",
    "firstboot": "lab-firstboot.service",
}
_LEVELS = {0: "error", 1: "error", 2: "error", 3: "error", 4: "warning", 5: "info", 6: "info", 7: "debug"}
_SECRETS = [
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{8,}"), r"\1[REDACTED]"),
    (re.compile(r"\bhf_[A-Za-z0-9]{16,}\b"), "[REDACTED_HF_TOKEN]"),
    (re.compile(r"\btskey-[A-Za-z0-9-]{8,}\b"), "[REDACTED_TS_KEY]"),
    (re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.DOTALL), "[REDACTED_PRIVATE_KEY]"),
    (re.compile(r"(?i)\b(api[_-]?key|token|secret|password|authorization)(\"?\s*[:=]\s*\"?)[^\s\",;]{6,}"), r"\1\2[REDACTED]"),
]


def redact(text: str) -> str:
    for pattern, replacement in _SECRETS:
        text = pattern.sub(replacement, text)
    return text


def parse_journal(output: str, limit: int) -> list[dict]:
    lines = []
    for raw in output.splitlines():
        try:
            entry = json.loads(raw)
            stamp = datetime.fromtimestamp(int(entry["__REALTIME_TIMESTAMP"]) / 1_000_000, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            message = entry.get("MESSAGE")
            priority = int(entry.get("PRIORITY", 6))
        except (ValueError, KeyError, TypeError):
            continue
        if not isinstance(message, str):
            continue  # binary journal payloads are not returned
        lines.append({"at": stamp, "level": _LEVELS.get(priority, "info"), "message": redact(message)[:4000]})
    return lines[-limit:]


def read_service_log(service: str, limit: int) -> list[dict]:
    unit = LOG_UNITS.get(service)
    if unit is None:
        raise KeyError(service)
    limit = max(1, min(limit, 500))
    result = subprocess.run(["journalctl", "--unit", unit, "--lines", str(limit), "--output", "json", "--no-pager"],
                            capture_output=True, text=True, timeout=15, check=False)
    return parse_journal(result.stdout, limit)
