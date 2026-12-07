"""Standard library only: first boot runs this on system Python, before the virtualenv exists."""

from __future__ import annotations

import argparse
import json
import os
import sys

from idle_guard.system import resolve_idle_timeout

from .clock import SystemClock
from .ledger import AdmissionClosed, Ledger

DEFAULT_LEDGER = "/var/lib/lab/ledger/ledger.sqlite"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ledger_cli")
    sub = parser.add_subparsers(dest="command", required=True)
    acquire = sub.add_parser("acquire")
    acquire.add_argument("--kind", choices=["bootstrap"], required=True)
    acquire.add_argument("--request-id", required=True)
    acquire.add_argument("--ttl", type=float, required=True)
    release = sub.add_parser("release")
    release.add_argument("--request-id", required=True)
    sub.add_parser("status")
    args = parser.parse_args(argv)

    os.umask(0o007)
    ledger = Ledger(os.environ.get("LAB_LEDGER_PATH", DEFAULT_LEDGER), SystemClock(), resolve_idle_timeout(dict(os.environ)))
    ledger.begin_boot()

    if args.command == "acquire":
        try:
            lease = ledger.acquire(args.kind, args.request_id, args.ttl)
        except AdmissionClosed as closed:
            print(f"admission closed: {closed.reason}", file=sys.stderr)
            return 3
        print(lease.id)
    elif args.command == "release":
        for lease in ledger.active():
            if lease.request_id == args.request_id:
                ledger.release(lease.id)
    else:
        state = ledger.state()
        print(json.dumps({
            "boot_id": state.boot_id,
            "admission_closed": state.admission_closed,
            "draining": state.draining,
            "drain_reason": state.drain_reason,
            "idle_remaining_seconds": ledger.idle_remaining(),
            "guard_age_seconds": ledger.guard_age(),
            "active_leases": [{"kind": lease.kind, "request_id": lease.request_id} for lease in ledger.active()],
        }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
