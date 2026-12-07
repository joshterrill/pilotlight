"""Shared fakes. Everything here is a test double: no GPU, no systemd, no network."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

import pytest

from idle_guard.guard import IdleGuard
from supervisor.ledger import Ledger

IDLE = 900.0
TICK = 5.0


class FakeClock:
    def __init__(self) -> None:
        self.now = 100.0
        self.boot = "boot-1"
        self.wall = datetime(2026, 12, 6, 20, 0, 0, tzinfo=UTC)

    def monotonic(self) -> float:
        return self.now

    def boot_id(self) -> str:
        return self.boot

    def utc(self) -> datetime:
        return self.wall

    def advance(self, seconds: float) -> None:
        self.now += seconds
        self.wall += timedelta(seconds=seconds)

    def reboot(self, boot: str) -> None:
        self.boot = boot
        self.now = 5.0


@dataclass
class FakeProbe:
    alive_pids: set[int] = field(default_factory=set)
    active_units: set[str] = field(default_factory=set)

    def pid_alive(self, pid: int, start_ticks: int | None) -> bool:
        return pid in self.alive_pids

    def unit_active(self, unit: str) -> bool:
        return unit in self.active_units

    def managed_units_active(self) -> list[str]:
        return sorted(self.active_units)


@dataclass
class FakeActions:
    probe: FakeProbe
    calls: list[str] = field(default_factory=list)
    poweroff_fails: bool = False

    def stop_units(self, units: list[str]) -> None:
        for unit in units:
            self.calls.append(f"stop:{unit}")
            self.probe.active_units.discard(unit)

    def stop_engine(self) -> None:
        self.calls.append("stop_engine")

    def sync(self) -> None:
        self.calls.append("sync")

    def poweroff(self) -> None:
        self.calls.append("poweroff")
        if self.poweroff_fails:
            raise RuntimeError("poweroff failed")

    @property
    def powered_off(self) -> bool:
        return "poweroff" in self.calls


@dataclass
class Rig:
    clock: FakeClock
    ledger: Ledger
    probe: FakeProbe
    actions: FakeActions
    guard: IdleGuard
    path: str

    def run(self, seconds: float, tick: float = TICK) -> None:
        elapsed = 0.0
        while elapsed < seconds - 1e-9:
            step = min(tick, seconds - elapsed)
            self.clock.advance(step)
            elapsed += step
            self.guard.tick()


@pytest.fixture
def rig(tmp_path) -> Rig:
    clock = FakeClock()
    path = str(tmp_path / "ledger.sqlite")
    ledger = Ledger(path, clock, idle_timeout=IDLE)
    ledger.begin_boot()
    probe = FakeProbe()
    actions = FakeActions(probe)
    guard = IdleGuard(path, clock, probe, actions, idle_timeout=IDLE)
    return Rig(clock, ledger, probe, actions, guard, path)
