"""Standard library only: the idle guard must run before any virtualenv exists."""

from __future__ import annotations

import json
import math
import sqlite3
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Protocol

from .clock import Clock, iso

MAX_TTL_SECONDS: dict[str, float] = {
    "inference": 4 * 3600,
    "download": 24 * 3600,
    "verify": 6 * 3600,
    "load": 2 * 3600,
    "unload": 900,
    "delete": 900,
    "benchmark": 4 * 3600,
    "bootstrap": 3600,
    "reservation": 3600,
    "keep_alive": 3600,
    "recovery": 3600,
}
SCHEMA_VERSION = 1
DRAIN_REASONS = ("idle_timeout", "manual_stop", "force_stop", "budget_stop", "failure")
HEARTBEAT_GRACE_SECONDS = 30.0

_SCHEMA = """
CREATE TABLE IF NOT EXISTS admission_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  boot_id TEXT NOT NULL,
  sequence INTEGER NOT NULL DEFAULT 0,
  admission_closed INTEGER NOT NULL DEFAULT 0,
  draining INTEGER NOT NULL DEFAULT 0,
  drain_reason TEXT,
  drain_sequence INTEGER,
  drain_started_utc TEXT,
  idle_since REAL,
  last_work_ended_utc TEXT,
  guard_heartbeat REAL,
  prev_reason TEXT,
  prev_at TEXT,
  prev_boot_id TEXT
);
CREATE TABLE IF NOT EXISTS leases (
  id TEXT PRIMARY KEY,
  boot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  created REAL NOT NULL,
  heartbeat REAL NOT NULL,
  deadline REAL NOT NULL,
  ended REAL,
  owner_pid INTEGER,
  owner_start INTEGER,
  owner_unit TEXT,
  meta TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS leases_active_request
  ON leases (boot_id, kind, request_id) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS leases_state ON leases (boot_id, state);
"""


class AdmissionClosed(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(f"admission closed: {reason}")
        self.reason = reason


class Probe(Protocol):
    def pid_alive(self, pid: int, start_ticks: int | None) -> bool: ...
    def unit_active(self, unit: str) -> bool: ...
    def managed_units_active(self) -> list[str]: ...


@dataclass(frozen=True)
class Lease:
    id: str
    kind: str
    request_id: str
    sequence: int
    created: float
    heartbeat: float
    deadline: float
    owner_pid: int | None
    owner_start: int | None
    owner_unit: str | None
    meta: dict


@dataclass(frozen=True)
class AdmissionState:
    boot_id: str
    sequence: int
    admission_closed: bool
    draining: bool
    drain_reason: str | None
    drain_sequence: int | None
    idle_since: float | None
    last_work_ended_utc: str | None
    previous_shutdown: tuple[str, str | None, str] | None


@dataclass(frozen=True)
class Decision:
    shutdown: bool
    reason: str | None = None
    stop_units: tuple[str, ...] = ()


def is_busy_error(error: sqlite3.Error) -> bool:
    message = str(error).lower()
    return isinstance(error, sqlite3.OperationalError) and ("locked" in message or "busy" in message)


class Ledger:
    def __init__(self, path: str, clock: Clock, idle_timeout: float, busy_timeout_ms: int = 5000) -> None:
        if not (math.isfinite(idle_timeout) and idle_timeout > 0):
            raise ValueError("idle_timeout must be a positive number of seconds; the idle guard cannot be disabled")
        self.path = path
        self.clock = clock
        self.idle_timeout = idle_timeout
        self._busy_timeout_ms = busy_timeout_ms
        with self._connect() as conn:
            if conn.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.executescript(_SCHEMA)
                conn.execute(f"PRAGMA user_version={SCHEMA_VERSION}")

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=self._busy_timeout_ms / 1000, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA synchronous=NORMAL")
            yield conn
        finally:
            conn.close()

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        """The write lock is taken up front, which is the atomic gate."""
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            conn.execute("COMMIT")

    def begin_boot(self) -> None:
        """Idempotent within a boot, so a process restart never resets the idle timer."""
        boot_id = self.clock.boot_id()
        with self._tx() as conn:
            row = conn.execute("SELECT * FROM admission_state WHERE id = 1").fetchone()
            if row is None:
                conn.execute("INSERT INTO admission_state (id, boot_id) VALUES (1, ?)", (boot_id,))
                return
            if row["boot_id"] == boot_id:
                return
            conn.execute("UPDATE leases SET state = 'interrupted' WHERE state = 'active'")
            conn.execute(
                """UPDATE admission_state SET boot_id = ?, sequence = sequence + 1, admission_closed = 0,
                     draining = 0, drain_reason = NULL, drain_sequence = NULL, drain_started_utc = NULL,
                     idle_since = NULL, guard_heartbeat = NULL,
                     prev_reason = ?, prev_at = ?, prev_boot_id = ? WHERE id = 1""",
                (boot_id, row["drain_reason"] or "external", row["drain_started_utc"], row["boot_id"]),
            )

    def acquire(
        self,
        kind: str,
        request_id: str,
        ttl: float,
        *,
        owner_pid: int | None = None,
        owner_start: int | None = None,
        owner_unit: str | None = None,
        meta: dict | None = None,
    ) -> Lease:
        limit = MAX_TTL_SECONDS.get(kind)
        if limit is None:
            raise ValueError(f"unknown lease kind: {kind}")
        if not (math.isfinite(ttl) and 0 < ttl <= limit):
            raise ValueError(f"{kind} lease ttl must be within (0, {limit:.0f}] seconds")
        now = self.clock.monotonic()
        try:
            with self._tx() as conn:
                state = self._state_row(conn)
                if state["admission_closed"]:
                    raise AdmissionClosed(state["drain_reason"] or "draining")
                existing = conn.execute(
                    "SELECT * FROM leases WHERE boot_id = ? AND kind = ? AND request_id = ? AND state = 'active'",
                    (state["boot_id"], kind, request_id),
                ).fetchone()
                if existing is not None:
                    return _lease(existing)
                sequence = state["sequence"] + 1
                lease_id = uuid.uuid4().hex
                conn.execute(
                    """INSERT INTO leases (id, boot_id, kind, request_id, state, sequence, created, heartbeat,
                         deadline, owner_pid, owner_start, owner_unit, meta)
                       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (lease_id, state["boot_id"], kind, request_id, sequence, now, now, now + ttl,
                     owner_pid, owner_start, owner_unit, json.dumps(meta or {})),
                )
                conn.execute("UPDATE admission_state SET sequence = ?, idle_since = NULL WHERE id = 1", (sequence,))
                return Lease(lease_id, kind, request_id, sequence, now, now, now + ttl,
                             owner_pid, owner_start, owner_unit, meta or {})
        except sqlite3.DatabaseError as error:
            if is_busy_error(error):
                raise AdmissionClosed("state_store_busy") from error
            raise AdmissionClosed("state_store_unavailable") from error

    def heartbeat(self, lease_ids: list[str]) -> None:
        if not lease_ids:
            return
        now = self.clock.monotonic()
        marks = ",".join("?" for _ in lease_ids)
        with self._tx() as conn:
            conn.execute(f"UPDATE leases SET heartbeat = ? WHERE state = 'active' AND id IN ({marks})", (now, *lease_ids))

    def release(self, lease_id: str) -> bool:
        now = self.clock.monotonic()
        with self._tx() as conn:
            changed = conn.execute(
                "UPDATE leases SET state = 'released', ended = ? WHERE id = ? AND state = 'active'", (now, lease_id)
            ).rowcount
            if changed:
                self._after_end(conn)
            return bool(changed)

    def close_admission(self, reason: str) -> bool:
        if reason not in DRAIN_REASONS:
            raise ValueError(f"unknown drain reason: {reason}")
        with self._tx() as conn:
            state = self._state_row(conn)
            if state["draining"]:
                if reason == "force_stop" and state["drain_reason"] != "force_stop":
                    conn.execute("UPDATE admission_state SET drain_reason = 'force_stop' WHERE id = 1")
                    return True
                return False
            self._close(conn, state, reason)
            return True

    def guard_tick(self, probe: Probe, heartbeat_grace: float = HEARTBEAT_GRACE_SECONDS) -> Decision:
        now = self.clock.monotonic()
        stop_units: list[str] = []
        with self._tx() as conn:
            state = self._state_row(conn)
            conn.execute("UPDATE admission_state SET guard_heartbeat = ? WHERE id = 1", (now,))
            force = state["draining"] and state["drain_reason"] == "force_stop"
            ended = False

            for row in conn.execute("SELECT * FROM leases WHERE boot_id = ? AND state = 'active'", (state["boot_id"],)).fetchall():
                unit, pid = row["owner_unit"], row["owner_pid"]
                if force:
                    outcome, at = "canceled", now
                elif now >= row["deadline"]:
                    outcome, at = "expired", row["deadline"]
                elif now - row["heartbeat"] > heartbeat_grace and (
                    (unit is not None and not probe.unit_active(unit))
                    or (unit is None and pid is not None and not probe.pid_alive(pid, row["owner_start"]))
                ):
                    outcome, at = "orphaned", now
                else:
                    continue
                conn.execute("UPDATE leases SET state = ?, ended = ? WHERE id = ?", (outcome, at, row["id"]))
                ended = True
                if unit is not None and outcome != "orphaned":
                    stop_units.append(unit)

            if ended:
                self._after_end(conn)
                state = self._state_row(conn)
            active = self._active_count(conn, state["boot_id"])

            if state["draining"]:
                return Decision(active == 0, state["drain_reason"], tuple(stop_units))
            if active:
                return Decision(False, None, tuple(stop_units))
            if state["idle_since"] is None:
                conn.execute("UPDATE admission_state SET idle_since = ? WHERE id = 1", (now,))
                return Decision(False, None, tuple(stop_units))
            if now - state["idle_since"] >= self.idle_timeout:
                self._close(conn, state, "idle_timeout")
                return Decision(True, "idle_timeout", tuple(stop_units))
            return Decision(False, None, tuple(stop_units))

    def state(self) -> AdmissionState:
        with self._connect() as conn:
            row = self._state_row(conn)
        previous = (row["prev_reason"], row["prev_at"], row["prev_boot_id"]) if row["prev_boot_id"] else None
        return AdmissionState(
            boot_id=row["boot_id"],
            sequence=row["sequence"],
            admission_closed=bool(row["admission_closed"]),
            draining=bool(row["draining"]),
            drain_reason=row["drain_reason"],
            drain_sequence=row["drain_sequence"],
            idle_since=row["idle_since"],
            last_work_ended_utc=row["last_work_ended_utc"],
            previous_shutdown=previous,
        )

    def active(self) -> list[Lease]:
        with self._connect() as conn:
            boot_id = self._state_row(conn)["boot_id"]
            rows = conn.execute(
                "SELECT * FROM leases WHERE boot_id = ? AND state = 'active' ORDER BY sequence", (boot_id,)
            ).fetchall()
        return [_lease(row) for row in rows]

    def get(self, lease_id: str) -> tuple[Lease, str] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM leases WHERE id = ?", (lease_id,)).fetchone()
        return (_lease(row), row["state"]) if row else None

    def idle_remaining(self) -> float | None:
        state = self.state()
        if state.idle_since is None or state.draining:
            return None
        return max(0.0, self.idle_timeout - (self.clock.monotonic() - state.idle_since))

    def guard_age(self) -> float | None:
        with self._connect() as conn:
            beat = self._state_row(conn)["guard_heartbeat"]
        return None if beat is None else self.clock.monotonic() - beat

    def count_in_states(self, *states: str) -> int:
        marks = ",".join("?" for _ in states)
        with self._connect() as conn:
            return conn.execute(f"SELECT COUNT(*) FROM leases WHERE state IN ({marks})", states).fetchone()[0]

    @staticmethod
    def _state_row(conn: sqlite3.Connection) -> sqlite3.Row:
        row = conn.execute("SELECT * FROM admission_state WHERE id = 1").fetchone()
        if row is None:
            raise sqlite3.DatabaseError("admission_state is not initialised; begin_boot() has not run")
        return row

    @staticmethod
    def _active_count(conn: sqlite3.Connection, boot_id: str) -> int:
        return conn.execute("SELECT COUNT(*) FROM leases WHERE boot_id = ? AND state = 'active'", (boot_id,)).fetchone()[0]

    def _after_end(self, conn: sqlite3.Connection) -> None:
        boot_id = self._state_row(conn)["boot_id"]
        if self._active_count(conn, boot_id) > 0:
            conn.execute("UPDATE admission_state SET sequence = sequence + 1, idle_since = NULL WHERE id = 1")
            return
        # A lease expired late must never backdate the timer
        last_end = conn.execute(
            "SELECT MAX(ended) FROM leases WHERE boot_id = ? AND state != 'active'", (boot_id,)
        ).fetchone()[0]
        conn.execute(
            "UPDATE admission_state SET sequence = sequence + 1, idle_since = ?, last_work_ended_utc = ? WHERE id = 1",
            (last_end, iso(self.clock.utc())),
        )

    def _close(self, conn: sqlite3.Connection, state: sqlite3.Row, reason: str) -> None:
        sequence = state["sequence"] + 1
        conn.execute(
            """UPDATE admission_state SET admission_closed = 1, draining = 1, drain_reason = ?, sequence = ?,
                 drain_sequence = ?, drain_started_utc = ? WHERE id = 1""",
            (reason, sequence, sequence, iso(self.clock.utc())),
        )


def _lease(row: sqlite3.Row) -> Lease:
    return Lease(
        id=row["id"],
        kind=row["kind"],
        request_id=row["request_id"],
        sequence=row["sequence"],
        created=row["created"],
        heartbeat=row["heartbeat"],
        deadline=row["deadline"],
        owner_pid=row["owner_pid"],
        owner_start=row["owner_start"],
        owner_unit=row["owner_unit"],
        meta=json.loads(row["meta"] or "{}"),
    )


def create_closed(path: str, clock: Clock, idle_timeout: float, live_units: list[str], reason: str = "failure") -> Ledger:
    """Units that are still running may be doing real work the lost ledger knew about. Each gets one bounded
    recovery lease: the drain waits for the unit to exit or for the bound, whichever comes first."""
    ledger = Ledger(path, clock, idle_timeout)
    ledger.begin_boot()
    for unit in live_units:
        ledger.acquire("recovery", unit, ttl=min(idle_timeout, MAX_TTL_SECONDS["recovery"]), owner_unit=unit)
    ledger.close_admission(reason)
    return ledger
