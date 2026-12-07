from __future__ import annotations

import errno
import json
import os
import shutil
import sys
import threading
import time
from pathlib import Path

from . import models as model_files
from .clock import SystemClock, iso
from .config import Settings
from .models import HubFile, UnsafeModelFile
from .registry import inventory_id


def _write_json(path: Path, body: dict) -> None:
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(body))
    os.replace(temp, path)


class _Progress(threading.Thread):
    def __init__(self, path: Path, blobs: Path, baseline: int, total: int) -> None:
        super().__init__(daemon=True)
        self._path, self._blobs, self._baseline, self._total = path, blobs, baseline, total
        self._stop = threading.Event()
        self.phase = "downloading"

    def run(self) -> None:
        previous, previous_at = None, time.monotonic()
        while not self._stop.wait(2.0):
            done = model_files.dir_bytes(self._blobs) if self._blobs.is_dir() else 0
            now = time.monotonic()
            rate = None if previous is None else max(0.0, (done - previous) / (now - previous_at))
            previous, previous_at = done, now
            _write_json(self._path, {"phase": self.phase, "bytes_done": done, "bytes_total": self._baseline + self._total,
                                     "bytes_per_second": rate})

    def finish(self) -> None:
        self._stop.set()


def download(spec: dict, job_dir: Path, settings: Settings, token: str | None, hub=None) -> dict:
    if hub is None:
        import huggingface_hub as hub

    repo_id, revision, artifact_format = spec["repo_id"], spec["revision"], spec["artifact_format"]
    model_files.validate_target(repo_id, revision)
    models_root = Path(settings.models_root)
    cache_root = models_root / "hf-cache"

    info = hub.HfApi(token=token).model_info(repo_id, revision=revision, files_metadata=True)
    if info.sha != revision:
        return {"ok": False, "code": "revision_mismatch", "message": f"Hub resolved {revision} to {info.sha}."}
    siblings = [HubFile(s.rfilename, s.size, s.lfs.sha256 if s.lfs else None, s.blob_id) for s in info.siblings]
    files = model_files.select_files(siblings, artifact_format, spec.get("files"))
    required = sum(file.size or 0 for file in files)

    repo_dir = model_files.cache_repo_dir(cache_root, repo_id)
    present = model_files.dir_bytes(repo_dir) if repo_dir.is_dir() else 0
    usage = shutil.disk_usage(models_root)
    check = model_files.disk_check(required_bytes=required, already_present_bytes=present, total_bytes=usage.total,
                                   free_bytes=usage.free, reserve_min_bytes=settings.reserve_min_bytes,
                                   reserve_fraction=settings.reserve_fraction)
    if not check.fits:
        return {"ok": False, "code": "insufficient_disk",
                "message": f"Need {check.required_bytes} more bytes but only {check.free_bytes} are free and "
                           f"{check.reserve_bytes} must stay in reserve."}

    progress = _Progress(job_dir / "progress.json", repo_dir / "blobs", 0, required)
    progress.start()
    try:
        hub.snapshot_download(repo_id, revision=revision, allow_patterns=[file.path for file in files],
                              cache_dir=str(cache_root / "hub"), token=token)
        progress.phase = "verifying"
        snapshot = model_files.snapshot_dir(cache_root, repo_id, revision)
        verification = model_files.verify_snapshot(snapshot, cache_root, files)
    finally:
        progress.finish()

    if not verification.ok:
        failed = [f"{f.path}: {f.error}" for f in verification.files if f.error][:5]
        return {"ok": False, "code": "verification_failed", "message": "; ".join(failed)}
    model_files.write_manifest(models_root / "manifests", repo_id=repo_id, revision=revision,
                               artifact_format=artifact_format, snapshot_path=snapshot, verification=verification,
                               verified_utc=iso(SystemClock().utc()))
    _write_json(job_dir / "progress.json", {"phase": "verified", "bytes_done": required, "bytes_total": required})
    return {"ok": True, "inventory_id": inventory_id(repo_id, revision), "logical_bytes": required,
            "verification": verification.counts()}


def delete(spec: dict, settings: Settings, hub=None) -> dict:
    if hub is None:
        import huggingface_hub as hub

    repo_id, revision = spec["repo_id"], spec["revision"]
    model_files.validate_target(repo_id, revision)
    models_root = Path(settings.models_root)
    hub_cache = models_root / "hf-cache" / "hub"
    freed = 0
    if hub_cache.is_dir():
        cache = hub.scan_cache_dir(str(hub_cache))
        repo = next((r for r in cache.repos if r.repo_id == repo_id and r.repo_type == "model"), None)
        if repo is not None and any(r.commit_hash == revision for r in repo.revisions):
            strategy = cache.delete_revisions(revision)
            freed = strategy.expected_freed_size
            strategy.execute()
        # Partial downloads leave blobs with no complete revision; the directory name is derived from the
        # validated repository ID and must sit directly inside the cache.
        repo_dir = model_files.cache_repo_dir(models_root / "hf-cache", repo_id)
        if repo_dir.is_dir() and repo_dir.parent == hub_cache and not any((repo_dir / "snapshots").glob("*")):
            freed += model_files.dir_bytes(repo_dir)
            shutil.rmtree(repo_dir)
    (models_root / "manifests" / f"{inventory_id(repo_id, revision)}.json").unlink(missing_ok=True)
    return {"ok": True, "freed_bytes": freed}


def run_job(job_dir: Path, settings: Settings, token: str | None, hub=None) -> dict:
    try:
        spec = json.loads((job_dir / "spec.json").read_text())
        if spec.get("action") == "download":
            return download(spec, job_dir, settings, token, hub)
        if spec.get("action") == "delete":
            return delete(spec, settings, hub)
        return {"ok": False, "code": "invalid_request", "message": "Unknown action."}
    except UnsafeModelFile as error:
        return {"ok": False, "code": "unsafe_model", "message": str(error)}
    except OSError as error:
        code = "disk_full" if error.errno == errno.ENOSPC else "io_error"
        return {"ok": False, "code": code, "message": f"{error}. Partial files were kept and can be resumed."}
    except Exception as error:  # Hub/network errors: report, never retry in a loop
        return {"ok": False, "code": "download_failed", "message": f"{type(error).__name__}: {error}"}


def main(argv: list[str]) -> int:
    settings = Settings.from_env(dict(os.environ))
    job_dir = Path(settings.models_root) / "jobs" / argv[1]
    token = None
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    if credentials and (Path(credentials) / "hf-token").is_file():
        token = (Path(credentials) / "hf-token").read_text().strip() or None
    result = run_job(job_dir, settings, token)
    _write_json(job_dir / "result.json", result)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
