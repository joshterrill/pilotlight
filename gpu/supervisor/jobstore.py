from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import dataclass

from .clock import Clock, iso

TERMINAL = ("succeeded", "failed", "canceled", "interrupted")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS local_jobs (
  job_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  state TEXT NOT NULL,
  params TEXT NOT NULL,
  progress TEXT,
  error TEXT,
  result TEXT,
  lease_id TEXT,
  boot_id TEXT NOT NULL,
  created_utc TEXT NOT NULL,
  finished_utc TEXT
);
CREATE TABLE IF NOT EXISTS model_epoch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
INSERT OR IGNORE INTO model_epoch (id, epoch) VALUES (1, 0);
"""


@dataclass(frozen=True)
class JobRow:
    job_id: str
    type: str
    state: str
    params: dict
    progress: dict | None
    error: dict | None
    result: dict | None
    lease_id: str | None
    created_utc: str
    finished_utc: str | None

    def to_json(self) -> dict:
        return {
            "job_id": self.job_id, "type": self.type, "state": self.state, "created_at": self.created_utc,
            "finished_at": self.finished_utc, "params": self.params, "progress": self.progress,
            "error": self.error, "result": self.result,
        }


class JobStore:
    def __init__(self, path: str, clock: Clock) -> None:
        self._path = path
        self._clock = clock
        with closing(self._connect()) as conn:
            conn.executescript(_SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=5, isolation_level=None)
        conn.row_factory = sqlite3.Row
        return conn

    def create(self, job_id: str, job_type: str, params: dict) -> tuple[JobRow, bool]:
        with closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute("SELECT * FROM local_jobs WHERE job_id = ?", (job_id,)).fetchone()
            if existing is None:
                conn.execute(
                    "INSERT INTO local_jobs (job_id, type, state, params, boot_id, created_utc) VALUES (?, ?, 'queued', ?, ?, ?)",
                    (job_id, job_type, json.dumps(params), self._clock.boot_id(), iso(self._clock.utc())),
                )
            row = conn.execute("SELECT * FROM local_jobs WHERE job_id = ?", (job_id,)).fetchone()
            conn.execute("COMMIT")
        return _row(row), existing is None

    def update(self, job_id: str, *, state: str | None = None, progress: dict | None = None, error: dict | None = None,
               result: dict | None = None, lease_id: str | None = None) -> None:
        sets, values = [], []
        for column, value in (("progress", progress), ("error", error), ("result", result)):
            if value is not None:
                sets.append(f"{column} = ?")
                values.append(json.dumps(value))
        if lease_id is not None:
            sets.append("lease_id = ?")
            values.append(lease_id)
        if state is not None:
            sets.append("state = ?")
            values.append(state)
            if state in TERMINAL:
                sets.append("finished_utc = ?")
                values.append(iso(self._clock.utc()))
        if not sets:
            return
        with closing(self._connect()) as conn:
            # A terminal job never changes state again (a late progress write must not resurrect it).
            guard = " AND state NOT IN ('succeeded','failed','canceled','interrupted')" if state is not None else ""
            conn.execute(f"UPDATE local_jobs SET {', '.join(sets)} WHERE job_id = ?{guard}", (*values, job_id))

    def get(self, job_id: str) -> JobRow | None:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT * FROM local_jobs WHERE job_id = ?", (job_id,)).fetchone()
        return _row(row) if row else None

    def list(self, *, active_only: bool = False, limit: int = 100) -> list[JobRow]:
        where = "WHERE state NOT IN ('succeeded','failed','canceled','interrupted')" if active_only else ""
        with closing(self._connect()) as conn:
            rows = conn.execute(f"SELECT * FROM local_jobs {where} ORDER BY created_utc DESC LIMIT ?", (limit,)).fetchall()
        return [_row(row) for row in rows]

    def next_epoch(self) -> int:
        with closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("UPDATE model_epoch SET epoch = epoch + 1, last_error = NULL WHERE id = 1")
            epoch = conn.execute("SELECT epoch FROM model_epoch WHERE id = 1").fetchone()[0]
            conn.execute("COMMIT")
        return epoch

    def set_model_error(self, error: dict | None) -> None:
        with closing(self._connect()) as conn:
            conn.execute("UPDATE model_epoch SET last_error = ? WHERE id = 1", (json.dumps(error) if error else None,))

    def model_error(self) -> dict | None:
        with closing(self._connect()) as conn:
            raw = conn.execute("SELECT last_error FROM model_epoch WHERE id = 1").fetchone()[0]
        return json.loads(raw) if raw else None


def _row(row: sqlite3.Row) -> JobRow:
    def load(column: str) -> dict | None:
        return json.loads(row[column]) if row[column] else None

    return JobRow(row["job_id"], row["type"], row["state"], json.loads(row["params"]), load("progress"),
                  load("error"), load("result"), row["lease_id"], row["created_utc"], row["finished_utc"])
