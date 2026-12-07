"""Standard library only: the guard runs on system Python, before (and without) the virtualenv."""

from __future__ import annotations

import logging
import math
import os
import sqlite3
import time
from typing import Protocol

from supervisor.clock import Clock
from supervisor.ledger import Decision, Ledger, Probe, create_closed, is_busy_error

log = logging.getLogger("lab.idle_guard")

TICK_SECONDS = 5.0


class Actions(Protocol):
    def stop_units(self, units: list[str]) -> None: ...
    def stop_engine(self) -> None: ...
    def sync(self) -> None: ...
    def poweroff(self) -> None: ...


class IdleGuard:
    def __init__(
        self,
        ledger_path: str,
        clock: Clock,
        probe: Probe,
        actions: Actions,
        idle_timeout: float,
        busy_timeout_ms: int = 5000,
    ) -> None:
        if not (math.isfinite(idle_timeout) and idle_timeout > 0):
            raise ValueError("idle_timeout must be a positive number of seconds; the idle guard cannot be disabled")
        self._path = ledger_path
        self._clock = clock
        self._probe = probe
        self._actions = actions
        self._idle_timeout = idle_timeout
        self._busy_timeout_ms = busy_timeout_ms
        self._store_failed_since: float | None = None

    def tick(self) -> Decision:
        """Never raises: a broken guard must not be able to keep the GPU running."""
        try:
            ledger = Ledger(self._path, self._clock, self._idle_timeout, self._busy_timeout_ms)
            ledger.begin_boot()
            decision = ledger.guard_tick(self._probe)
        except sqlite3.DatabaseError as error:
            if is_busy_error(error):
                log.warning("ledger busy; retrying next tick")
                return Decision(False)
            decision = self._tick_without_store(error)
        except Exception:
            log.exception("guard tick failed; retrying next tick")
            return Decision(False)

        self._act(decision)
        return decision

    def _tick_without_store(self, error: sqlite3.DatabaseError) -> Decision:
        """Nothing new can be admitted (the supervisor fails closed on ledger errors), so give anything
        possibly still running one bounded window, then stop it and shut down."""
        now = self._clock.monotonic()
        if self._store_failed_since is None:
            self._store_failed_since = now
            log.error("ledger unusable (%s); closing admission and entering recovery", error)
            self._quarantine(self._probe.managed_units_active())
        live = self._probe.managed_units_active()
        if live and now - self._store_failed_since < self._idle_timeout:
            return Decision(False)
        return Decision(True, "failure", tuple(live))

    def _quarantine(self, live_units: list[str]) -> None:
        try:
            os.replace(self._path, f"{self._path}.corrupt-{int(time.time())}")
            for suffix in ("-wal", "-shm"):
                if os.path.exists(self._path + suffix):
                    os.remove(self._path + suffix)
            create_closed(self._path, self._clock, self._idle_timeout, live_units)
        except Exception:
            log.exception("could not recreate ledger; continuing in memory")

    def _act(self, decision: Decision) -> None:
        try:
            if decision.stop_units:
                log.warning("stopping units past their bound: %s", ", ".join(decision.stop_units))
                self._actions.stop_units(list(decision.stop_units))
            if not decision.shutdown:
                return
            log.warning("shutting down: reason=%s", decision.reason)
            self._actions.stop_engine()
            self._actions.sync()
            self._actions.poweroff()
        except Exception:
            # Draining is persisted, so the next tick resumes the shutdown.
            log.exception("shutdown step failed; will retry on next tick")

    def run_forever(self, sleep=time.sleep) -> None:
        while True:
            self.tick()
            sleep(TICK_SECONDS)
