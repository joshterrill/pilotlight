from __future__ import annotations

import asyncio
import json
import logging
import re
from pathlib import Path

from adapters.base import SettingsError

from . import benchmark
from . import models as model_files
from .core import ApiError, Supervisor
from .engine import JobCanceled, JobFailed, load_model, unload_model
from .ledger import AdmissionClosed, Lease

log = logging.getLogger("lab.supervisor.jobs")

JOB_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
UNIT_JOBS = ("download", "delete")


def download_unit(job_id: str) -> str:
    return f"lab-download@{job_id}.service"


class JobManager:
    def __init__(self, sup: Supervisor) -> None:
        self.sup = sup
        self._cancel: set[str] = set()
        self._tasks: dict[str, asyncio.Task] = {}

    async def submit(self, job_id: str, job_type: str, params: dict) -> dict:
        if not JOB_ID.match(job_id):
            raise ApiError(422, "invalid_request", "job_id must be a UUID.")
        existing = self.sup.store.get(job_id)
        if existing is not None:
            return existing.to_json()

        params = self._validate(job_type, params)
        if self.sup.store.list(active_only=True):
            raise ApiError(409, "conflict", "Another job is still running on the GPU.")

        sup = self.sup
        ttl = {"download": sup.settings.download_overall_seconds, "delete": 900.0,
               "load": sup.settings.load_timeout_seconds * 3 + sup.settings.drain_wait_seconds,
               "unload": 900.0, "benchmark": sup.settings.benchmark_seconds}[job_type]
        owner = {"owner_unit": download_unit(job_id)} if job_type in UNIT_JOBS else \
            {"owner_pid": sup._pid, "owner_start": sup._pid_start}
        try:
            lease = sup.ledger.acquire(job_type, job_id, ttl, **owner)
        except AdmissionClosed as closed:
            raise ApiError(503, "admission_closed", f"GPU is not accepting work ({closed.reason}).",
                           retryable=True, retry_after=30) from closed

        sup.own(lease)
        sup.store.create(job_id, job_type, params)
        sup.store.update(job_id, state="running", lease_id=lease.id)
        self._tasks[job_id] = sup.spawn(self._run(job_id, job_type, params, lease))
        return sup.store.get(job_id).to_json()

    def cancel(self, job_id: str) -> dict:
        job = self.sup.store.get(job_id)
        if job is None:
            raise ApiError(404, "not_found", "No such job.")
        if job.state in ("queued", "running"):
            self.sup.store.update(job_id, state="cancel_requested")
            self._cancel.add(job_id)
            task = self._tasks.get(job_id)
            if task is not None and job.type not in UNIT_JOBS:
                task.cancel()  # unit jobs notice the flag and stop their unit first
        return self.sup.store.get(job_id).to_json()

    async def resume_after_restart(self) -> None:
        sup = self.sup
        for job in sup.store.list(active_only=True):
            unit = download_unit(job.job_id)
            lease = sup.ledger.get(job.lease_id) if job.lease_id else None
            if job.type in UNIT_JOBS and lease is not None and lease[1] == "active" and sup.units.is_active(unit):
                sup.own(lease[0])
                self._tasks[job.job_id] = sup.spawn(self._run(job.job_id, job.type, job.params, lease[0], attach=True))
                continue
            sup.store.update(job.job_id, state="interrupted",
                             error={"code": "supervisor_restarted", "message": "Supervisor restarted while the job ran."})
            if job.lease_id:
                sup.ledger.release(job.lease_id)

    def _validate(self, job_type: str, params: dict) -> dict:
        sup = self.sup
        if job_type == "download":
            try:
                model_files.validate_target(str(params.get("repo_id")), str(params.get("revision")))
            except model_files.UnsafeModelFile as error:
                raise ApiError(422, "invalid_request", str(error)) from error
            artifact_format = params.get("artifact_format")
            if artifact_format not in model_files.WEIGHT_PATTERNS:
                raise ApiError(422, "invalid_request", "artifact_format must be safetensors or gguf.")
            files = params.get("files")
            if files is not None and not (isinstance(files, list) and files and all(
                    isinstance(name, str) and model_files.safe_relative_path(name) for name in files)):
                raise ApiError(422, "invalid_request", "files must be a list of safe relative file names.")
            for profile in sup.registry.values():
                if profile.repo_id == params["repo_id"] and not profile.download_allowed:
                    raise ApiError(422, "profile_blocked", f"Downloading {profile.repo_id} is disabled: {'; '.join(profile.blockers)}")
            return {"repo_id": params["repo_id"], "revision": params["revision"], "artifact_format": artifact_format, "files": files}

        if job_type == "delete":
            inventory_id = str(params.get("inventory_id"))
            item = next((i for i in sup.inventory()["items"] if i["inventory_id"] == inventory_id), None)
            if item is None:
                raise ApiError(404, "not_found", "No such model on disk.")
            if item["loaded"]:
                raise ApiError(409, "conflict", "This model is loaded; unload it before deleting.")
            return {"inventory_id": inventory_id, "repo_id": item["repo_id"], "revision": item["revision"]}

        if job_type == "load":
            profile = sup.registry.get(str(params.get("profile_id")))
            if profile is None:
                raise ApiError(422, "invalid_request", "Unknown profile.")
            overrides = params.get("overrides") or {}
            if not isinstance(overrides, dict):
                raise ApiError(422, "invalid_request", "overrides must be an object.")
            manifest = sup.manifest_for(profile)
            compatibility = sup.adapter(profile).validate(profile, sup.hardware, manifest)
            if not compatibility.ok:
                raise ApiError(422, "profile_blocked", " ".join(compatibility.reasons))
            try:
                sup.adapter(profile).build_launch_spec(profile, manifest, overrides, sup.settings.models_root)
            except SettingsError as error:
                raise ApiError(422, "invalid_request", str(error)) from error
            return {"profile_id": profile.id, "overrides": overrides}

        if job_type == "unload":
            return {}

        if job_type == "benchmark":
            if sup.loaded is None or sup.loaded.profile.id != params.get("profile_id"):
                raise ApiError(409, "conflict", "Benchmarks run against the loaded model; load this profile first.")
            try:
                return benchmark.validate_params(params, Path(sup.settings.release_root))
            except ValueError as error:
                raise ApiError(422, "invalid_request", str(error)) from error

        raise ApiError(422, "invalid_request", f"Unknown job type {job_type!r}.")

    async def _run(self, job_id: str, job_type: str, params: dict, lease: Lease, attach: bool = False) -> None:
        sup = self.sup
        try:
            if job_type in UNIT_JOBS:
                result = await self._run_unit(job_id, job_type, params, lease, attach)
            elif job_type == "load":
                loaded = await load_model(sup, sup.registry[params["profile_id"]], params["overrides"])
                result = {"epoch": loaded.epoch, "capabilities": loaded.capabilities}
            elif job_type == "unload":
                await unload_model(sup)
                result = {}
            else:
                result = await benchmark.run(sup, params)
            sup.store.update(job_id, state="succeeded", result=result)
        except (JobCanceled, asyncio.CancelledError):
            sup.store.update(job_id, state="canceled")
        except JobFailed as failure:
            sup.store.update(job_id, state="failed", error={"code": failure.code, "message": failure.message})
        except Exception as error:
            log.exception("job %s failed", job_id)
            sup.store.update(job_id, state="failed", error={"code": "internal_error", "message": str(error)})
        finally:
            self._cancel.discard(job_id)
            self._tasks.pop(job_id, None)
            sup.disown_and_release(lease.id)

    async def _run_unit(self, job_id: str, action: str, params: dict, lease: Lease, attach: bool) -> dict:
        sup = self.sup
        unit = download_unit(job_id)
        job_dir = Path(sup.settings.models_root) / "jobs" / job_id
        try:
            if not attach:
                job_dir.mkdir(parents=True, exist_ok=True)
                (job_dir / "spec.json").write_text(json.dumps({"action": action, **params}))
                await sup.units.start(unit)

            last_bytes, last_change = None, sup.clock.monotonic()
            while True:
                progress = _read_json(job_dir / "progress.json")
                if progress is not None:
                    sup.store.update(job_id, progress=_progress(progress))
                    if progress.get("bytes_done") != last_bytes:
                        last_bytes, last_change = progress.get("bytes_done"), sup.clock.monotonic()
                result = _read_json(job_dir / "result.json")
                if result is not None:
                    break
                if job_id in self._cancel:
                    raise JobCanceled()
                if not sup.units.is_active(unit):
                    result = _read_json(job_dir / "result.json")
                    if result is None:
                        raise JobFailed("unit_failed", "Downloader exited without a result; see its log.")
                    break
                now = sup.clock.monotonic()
                if now - last_change > sup.settings.download_stall_seconds:
                    raise JobFailed("download_stalled", f"No progress for {sup.settings.download_stall_seconds:.0f}s; "
                                    "partial files were kept and the download can be resumed.")
                if now >= lease.deadline:
                    raise JobFailed("timeout", "Operation exceeded its time bound; partial files were kept.")
                await asyncio.sleep(sup.settings.poll_seconds)

            if not result.get("ok"):
                raise JobFailed(str(result.get("code", "failed")), str(result.get("message", "")))
            return {key: value for key, value in result.items() if key != "ok"}
        finally:
            if sup.units.is_active(unit):
                await asyncio.shield(sup.units.stop(unit))


def _read_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _progress(raw: dict) -> dict:
    def number(key: str) -> float | None:
        value = raw.get(key)
        return float(value) if isinstance(value, int | float) and not isinstance(value, bool) else None

    done, total, rate = number("bytes_done"), number("bytes_total"), number("bytes_per_second")
    eta = (total - done) / rate if done is not None and total is not None and rate else None
    return {"phase": raw.get("phase") if isinstance(raw.get("phase"), str) else None, "bytes_done": done,
            "bytes_total": total, "bytes_per_second": rate, "eta_seconds": eta}
