"""Runs as root from lab-engine.service. The unprivileged supervisor can ask for a profile ID and a few bounded
overrides — nothing else."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from adapters import ADAPTERS
from adapters.base import CONTAINER_NAME, Hardware, SettingsError

from . import models as model_files
from .registry import PROFILE_ID, load_registry


def build_argv(request: dict, release_root: str, models_root: str) -> list[str]:
    profile_id = request.get("profile_id")
    overrides = request.get("overrides") or {}
    if not isinstance(profile_id, str) or not PROFILE_ID.match(profile_id) or not isinstance(overrides, dict):
        raise SettingsError("Malformed launch request.")
    profile = load_registry(release_root).get(profile_id)
    if profile is None:
        raise SettingsError(f"Unknown profile {profile_id!r}.")
    adapter = ADAPTERS[profile.engine]
    manifest = None
    if profile.repo_id and profile.revision:
        manifest = model_files.find_manifest(Path(models_root) / "manifests", profile.repo_id, profile.revision)
    compatibility = adapter.validate(profile, Hardware(None, None, None), manifest)
    if not compatibility.ok:
        raise SettingsError(" ".join(compatibility.reasons))
    return list(adapter.build_launch_spec(profile, manifest, overrides, models_root).docker_argv)


def main() -> int:
    run_dir = os.environ.get("LAB_RUN_DIR", "/run/lab")
    release_root = os.environ.get("LAB_RELEASE_ROOT", "/opt/lab/current")
    models_root = os.environ.get("LAB_MODELS_ROOT", "/srv/models")
    try:
        request = json.loads((Path(run_dir) / "engine" / "request.json").read_text())
        argv = build_argv(request, release_root, models_root)
    except (OSError, ValueError) as error:
        print(f"engine launch refused: {error}", file=sys.stderr)
        return 78  # EX_CONFIG: systemd records a clear failure instead of restarting
    (Path(models_root) / "runtime-cache" / request["profile_id"]).mkdir(parents=True, exist_ok=True)
    subprocess.run(["docker", "rm", "--force", CONTAINER_NAME], capture_output=True, check=False)
    os.execvp(argv[0], argv)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
