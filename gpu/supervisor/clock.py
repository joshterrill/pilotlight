"""Standard library only: the idle guard imports this before any virtualenv exists."""

from __future__ import annotations

import time
from datetime import UTC, datetime
from typing import Protocol

_BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id"


class Clock(Protocol):
    def monotonic(self) -> float: ...
    def boot_id(self) -> str: ...
    def utc(self) -> datetime: ...


class SystemClock:
    def monotonic(self) -> float:
        # CLOCK_BOOTTIME keeps counting across suspend; plain monotonic is the non-Linux fallback (dev only).
        boottime = getattr(time, "CLOCK_BOOTTIME", None)
        return time.clock_gettime(boottime) if boottime is not None else time.monotonic()

    def boot_id(self) -> str:
        with open(_BOOT_ID_PATH, encoding="ascii") as handle:
            return handle.read().strip()

    def utc(self) -> datetime:
        return datetime.now(UTC)


def iso(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
