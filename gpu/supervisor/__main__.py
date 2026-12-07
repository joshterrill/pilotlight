from __future__ import annotations

import logging
import os

import psutil
import uvicorn

from adapters.base import Hardware

from .app import create_app
from .clock import SystemClock
from .config import Settings
from .core import Supervisor
from .engine import SystemdEngineRunner, SystemdUnitRunner
from .jobs import JobManager
from .metrics import NvmlReader, Sampler
from .registry import load_registry
from .tls import role_of, server_config


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    os.umask(0o007)
    settings = Settings.from_env(dict(os.environ))
    gpu = NvmlReader()
    devices, _ = gpu.read()
    hardware = Hardware(
        gpu_name=devices[0]["name"] if devices else None,
        vram_bytes=devices[0]["memory_total_bytes"] if devices else None,
        host_ram_bytes=psutil.virtual_memory().total,
    )
    sup = Supervisor(settings, SystemClock(), load_registry(settings.release_root), SystemdEngineRunner(settings.run_dir),
                     SystemdUnitRunner(), hardware=hardware)
    app = create_app(sup, JobManager(sup), Sampler(sup, gpu_reader=gpu), role_of)
    uvicorn.Server(server_config(app, settings, log_level="info")).run()


if __name__ == "__main__":
    main()
