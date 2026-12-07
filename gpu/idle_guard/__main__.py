from __future__ import annotations

import logging
import os

from supervisor.clock import SystemClock

from .guard import IdleGuard
from .system import SystemActions, SystemProbe, resolve_idle_timeout

DEFAULT_LEDGER = "/var/lib/lab/ledger/ledger.sqlite"


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    os.umask(0o007)  # ledger files stay group-writable for the unprivileged supervisor
    idle_timeout = resolve_idle_timeout(dict(os.environ))
    logging.getLogger("lab.idle_guard").info("idle guard started: timeout=%ss", idle_timeout)
    guard = IdleGuard(
        os.environ.get("LAB_LEDGER_PATH", DEFAULT_LEDGER), SystemClock(), SystemProbe(), SystemActions(), idle_timeout
    )
    guard.run_forever()


if __name__ == "__main__":
    main()
