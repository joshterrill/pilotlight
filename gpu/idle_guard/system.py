"""Standard library only: the guard runs on system Python, before (and without) the virtualenv."""

from __future__ import annotations

import logging
import math
import os
import re
import subprocess

log = logging.getLogger("lab.idle_guard")

ENGINE_UNIT = "lab-engine.service"
MANAGED_UNIT_PATTERN = re.compile(r"^lab-(engine|download@[0-9a-f-]{36})\.service$")
_LIVE_STATES = {"active", "activating", "reloading", "deactivating"}

REQUIRED_IDLE_SECONDS = 900.0


def resolve_idle_timeout(env: dict[str, str]) -> float:
    raw = env.get("LAB_IDLE_SECONDS", "")
    try:
        value = float(raw)
    except ValueError:
        value = math.nan
    if not (math.isfinite(value) and value > 0):
        if raw:
            log.error("LAB_IDLE_SECONDS=%r is invalid; enforcing %s", raw, REQUIRED_IDLE_SECONDS)
        return REQUIRED_IDLE_SECONDS
    if value != REQUIRED_IDLE_SECONDS and env.get("LAB_IDLE_OVERRIDE_APPROVED") != "1":
        log.error("LAB_IDLE_SECONDS=%s is not approved for this environment; enforcing %s", raw, REQUIRED_IDLE_SECONDS)
        return REQUIRED_IDLE_SECONDS
    return value


class SystemProbe:
    def pid_alive(self, pid: int, start_ticks: int | None) -> bool:
        ticks = process_start_ticks(pid)
        return ticks is not None and (start_ticks is None or ticks == start_ticks)

    def unit_active(self, unit: str) -> bool:
        if not MANAGED_UNIT_PATTERN.match(unit):
            return False
        result = subprocess.run(
            ["systemctl", "show", "--property=ActiveState", "--value", unit],
            capture_output=True, text=True, timeout=10, check=False,
        )
        return result.stdout.strip() in _LIVE_STATES

    def managed_units_active(self) -> list[str]:
        result = subprocess.run(
            ["systemctl", "list-units", "--plain", "--no-legend", "--state=active,activating",
             ENGINE_UNIT, "lab-download@*.service"],
            capture_output=True, text=True, timeout=10, check=False,
        )
        units = (line.split()[0] for line in result.stdout.splitlines() if line.strip())
        return sorted(unit for unit in units if MANAGED_UNIT_PATTERN.match(unit))


class SystemActions:
    def stop_units(self, units: list[str]) -> None:
        for unit in units:
            if MANAGED_UNIT_PATTERN.match(unit):
                subprocess.run(["systemctl", "stop", unit], timeout=180, check=False)

    def stop_engine(self) -> None:
        subprocess.run(["systemctl", "stop", ENGINE_UNIT], timeout=180, check=False)

    def sync(self) -> None:
        os.sync()

    def poweroff(self) -> None:
        subprocess.run(["systemctl", "poweroff"], timeout=60, check=True)


def process_start_ticks(pid: int) -> int | None:
    try:
        with open(f"/proc/{pid}/stat", encoding="ascii", errors="replace") as handle:
            stat = handle.read()
    except OSError:
        return None
    # Field 22, counted after the parenthesised command name (which may itself contain spaces).
    fields = stat[stat.rfind(")") + 2 :].split()
    return int(fields[19]) if len(fields) > 19 else None
