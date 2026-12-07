from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from adapters import ADAPTERS
from adapters.base import EngineAdapter, Hardware
from idle_guard.system import process_start_ticks

from . import models as model_files
from .clock import Clock, iso
from .config import Settings
from .jobstore import JobStore
from .ledger import AdmissionClosed, Lease, Ledger
from .registry import Manifest, Profile

log = logging.getLogger("lab.supervisor")

RESERVATION_KINDS = ("reservation", "keep_alive")
_KIND_TO_IDLE_REASON = {"inference": "active_inference", "download": "download", "verify": "download", "load": "load",
                        "unload": "load", "benchmark": "benchmark", "keep_alive": "keep_alive", "bootstrap": "bootstrap"}


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, *, retryable: bool = False, pre_admission: bool = True,
                 retry_after: int | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
        self.pre_admission = pre_admission
        self.retry_after = retry_after

    def body(self) -> dict:
        return {"code": self.code, "message": self.message, "retryable": self.retryable, "pre_admission": self.pre_admission}


@dataclass
class LoadedModel:
    profile: Profile
    served_model: str
    epoch: int
    loaded_utc: str
    capabilities: dict
    overrides: dict
    engine_version: str | None = None

    @property
    def context_limit(self) -> int:
        return int(self.overrides.get("context_tokens", self.profile.limits["context_default"]))

    @property
    def model_id(self) -> str:
        return f"{self.profile.id}@{(self.profile.revision or '')[:12]}"

    def to_json(self) -> dict:
        return {
            "profile_id": self.profile.id, "repo_id": self.profile.repo_id, "revision": self.profile.revision,
            "engine": self.profile.engine, "engine_version": self.engine_version,
            "quantization": self.profile.quantization, "epoch": self.epoch, "loaded_at": self.loaded_utc,
            "context_limit_tokens": self.context_limit, "output_limit_tokens": int(self.profile.limits["output_default"]),
            "capabilities": self.capabilities,
        }


@dataclass
class OpenedChat:
    status: int
    media_type: str
    headers: dict[str, str]
    chunks: AsyncIterator[bytes]
    finish: Callable[[], Awaitable[None]]


@dataclass
class _Stream:
    upstream: httpx.Response | None = None
    slot_held: bool = False
    finished: bool = False
    extra: dict = field(default_factory=dict)


class Supervisor:
    def __init__(self, settings: Settings, clock: Clock, registry: dict[str, Profile], engine_runner, unit_runner, *,
                 hardware: Hardware | None = None, engine_url: Callable[[Profile], str] | None = None) -> None:
        self.settings = settings
        self.clock = clock
        self.registry = registry
        self.runner = engine_runner
        self.units = unit_runner
        self.hardware = hardware or Hardware(None, None, None)
        self._engine_url = engine_url or (lambda profile: f"http://127.0.0.1:{ADAPTERS[profile.engine].port}")
        self.ledger = Ledger(settings.ledger_path, clock, settings.idle_seconds)
        self.store = JobStore(settings.ledger_path, clock)

        self.loaded: LoadedModel | None = None
        self.model_phase: str | None = None  # loading | unloading
        self.switching = False
        self._client: httpx.AsyncClient | None = None
        self._slots = asyncio.Semaphore(1)
        self._owned: set[str] = set()
        self._streams: dict[str, _Stream] = {}
        self._tasks: set[asyncio.Task] = set()
        self._started = clock.monotonic()
        self._pid = os.getpid()
        self._pid_start = process_start_ticks(self._pid)

    async def start(self) -> None:
        self.ledger.begin_boot()
        await self._adopt_engine()
        await self._release_leases_of_previous_process()
        self.spawn(self._heartbeat_loop())

    async def stop(self) -> None:
        for task in list(self._tasks):
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        if self._client is not None:
            await self._client.aclose()

    def spawn(self, coro: Awaitable) -> asyncio.Task:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def _heartbeat_loop(self) -> None:
        while True:
            try:
                self.ledger.heartbeat(sorted(self._owned))
            except Exception:
                log.exception("lease heartbeat failed")
            await asyncio.sleep(self.settings.heartbeat_seconds)

    def own(self, lease: Lease) -> None:
        self._owned.add(lease.id)

    def disown_and_release(self, lease_id: str) -> None:
        self._owned.discard(lease_id)
        self.ledger.release(lease_id)

    async def _release_leases_of_previous_process(self) -> None:
        """The predecessor's client sockets died with it; make sure the engine really stopped working on its
        leases before letting the idle timer start (L10)."""
        mine = (self._pid, self._pid_start)
        stale = [lease for lease in self.ledger.active()
                 if lease.owner_pid is not None and (lease.owner_pid, lease.owner_start) != mine]
        if not stale:
            return
        if self.loaded is not None and not await self._wait_engine_idle(others=0):
            await self.fail_engine("orphaned_requests_unconfirmed", "engine kept working after a supervisor restart")
        for lease in stale:
            self.ledger.release(lease.id)

    def adapter(self, profile: Profile) -> EngineAdapter:
        return ADAPTERS[profile.engine]

    def client_for(self, profile: Profile) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url=self._engine_url(profile), timeout=30)

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            raise ApiError(503, "model_not_ready", "No model is loaded.", retryable=True)
        return self._client

    def _state_file(self) -> Path:
        return Path(self.settings.run_dir) / "engine" / "state.json"

    async def set_loaded(self, loaded: LoadedModel | None, client: httpx.AsyncClient | None) -> None:
        if self._client is not None and self._client is not client:
            await self._client.aclose()
        self.loaded, self._client = loaded, client
        path = self._state_file()
        if loaded is None:
            path.unlink(missing_ok=True)
            return
        self._slots = asyncio.Semaphore(int(loaded.overrides.get("concurrent_requests", loaded.profile.limits["concurrent_requests"])))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"profile_id": loaded.profile.id, "served_model": loaded.served_model,
                                    "epoch": loaded.epoch, "loaded_utc": loaded.loaded_utc,
                                    "capabilities": loaded.capabilities, "overrides": loaded.overrides,
                                    "engine_version": loaded.engine_version}))

    async def _adopt_engine(self) -> None:
        """The engine is its own unit and survives a supervisor restart."""
        path = self._state_file()
        if not self.runner.is_active():
            path.unlink(missing_ok=True)
            return
        try:
            state = json.loads(path.read_text())
            profile = self.registry[state["profile_id"]]
        except (OSError, ValueError, KeyError):
            await self.runner.stop()
            return
        client = self.client_for(profile)
        if not await self.adapter(profile).health(client):
            await client.aclose()
            await self.runner.stop()
            path.unlink(missing_ok=True)
            return
        await self.set_loaded(LoadedModel(profile, state["served_model"], state["epoch"], state["loaded_utc"],
                                          state["capabilities"], state["overrides"], state.get("engine_version")), client)

    async def fail_engine(self, code: str, message: str) -> None:
        log.error("engine failed: %s: %s", code, message)
        await self.runner.stop()
        await self.set_loaded(None, None)
        self.store.set_model_error({"code": code, "message": message, "at": iso(self.clock.utc())})

    async def _wait_engine_idle(self, others: int) -> bool:
        """A metric the engine does not expose cannot be checked, so closing the upstream connection is then
        the best available proof."""
        if self.loaded is None or self._client is None:
            return True
        adapter = self.adapter(self.loaded.profile)
        deadline = time.monotonic() + self.settings.cancel_verify_seconds
        while True:
            running = (await adapter.metrics(self._client)).running_requests
            if running is None or running <= others:
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(self.settings.poll_seconds)

    def manifest_for(self, profile: Profile) -> Manifest | None:
        if not (profile.repo_id and profile.revision):
            return None
        return model_files.find_manifest(Path(self.settings.models_root) / "manifests", profile.repo_id, profile.revision)

    def _check_chat(self, body: dict) -> LoadedModel:
        if not isinstance(body.get("messages"), list) or not body["messages"]:
            raise ApiError(400, "invalid_request", "messages must be a non-empty array.")
        if self.switching:
            raise ApiError(503, "model_switching", "A model switch is in progress.", retryable=True, retry_after=15)
        loaded = self.loaded
        if loaded is None:
            raise ApiError(503, "model_not_ready", "No model is loaded.", retryable=True, retry_after=15)
        if body.get("model") != loaded.profile.id:
            raise ApiError(409, "model_changed",
                           f"Requested model {body.get('model')!r} is not the loaded model {loaded.profile.id!r}. "
                           "Start a new session for the current model.")
        limit = int(loaded.profile.limits["output_default"])
        wanted = body.get("max_completion_tokens", body.get("max_tokens"))
        if wanted is not None and (not isinstance(wanted, int) or isinstance(wanted, bool) or wanted < 1 or wanted > limit * 2):
            raise ApiError(400, "invalid_request", f"max_tokens must be between 1 and {limit * 2} for this profile.")
        if body.get("tools") and loaded.capabilities.get("tools") is not True:
            raise ApiError(400, "tools_unsupported", "Tool calling is not verified for the loaded profile.")
        return loaded

    async def open_chat(self, body: dict, request_id: str) -> OpenedChat:
        loaded = self._check_chat(body)
        try:
            lease = self.ledger.acquire("inference", request_id, ttl=self.settings.max_request_seconds,
                                        owner_pid=self._pid, owner_start=self._pid_start)
        except AdmissionClosed as closed:
            raise ApiError(503, "admission_closed", f"GPU is not accepting work ({closed.reason}).",
                           retryable=True, retry_after=30) from closed
        if lease.id in self._streams:
            raise ApiError(409, "conflict", "A request with this ID is already in progress.")
        self.own(lease)
        stream = self._streams[lease.id] = _Stream()

        async def finish() -> None:
            if not stream.finished:
                stream.finished = True
                await self._finish_inference(lease.id, stream)

        try:
            # A request waiting for a slot is queued work: it already holds its lease.
            async with asyncio.timeout(self.settings.max_request_seconds):
                await self._slots.acquire()
                stream.slot_held = True
                payload = {**body, "model": loaded.served_model}
                stream.upstream = await self.adapter(loaded.profile).open_chat(
                    self.client, payload, self.settings.max_request_seconds)
        except BaseException as error:
            await asyncio.shield(finish())
            if isinstance(error, httpx.HTTPError | TimeoutError):
                raise ApiError(502, "engine_unreachable", f"Engine did not accept the request: {error}",
                               pre_admission=False) from error
            raise

        headers = {"x-lab-model-id": loaded.model_id, "x-lab-model-epoch": str(loaded.epoch)}
        media_type = stream.upstream.headers.get("content-type", "application/json")
        return OpenedChat(stream.upstream.status_code, media_type, headers, self._relay(stream.upstream), finish)

    async def _relay(self, upstream: httpx.Response) -> AsyncIterator[bytes]:
        async with asyncio.timeout(self.settings.max_request_seconds):
            async for chunk in upstream.aiter_raw():
                yield chunk

    async def _finish_inference(self, lease_id: str, stream: _Stream) -> None:
        """The lease outlives the client: it is released only after the upstream connection is closed and the
        engine has confirmed it stopped (or the engine itself was stopped)."""
        try:
            if stream.upstream is not None:
                await stream.upstream.aclose()
            self._streams.pop(lease_id, None)
            if stream.upstream is not None and not await self._wait_engine_idle(others=len(self._streams)):
                await self.fail_engine("cancel_unconfirmed", "engine kept generating after the request was cancelled")
        finally:
            self._streams.pop(lease_id, None)
            if stream.slot_held:
                self._slots.release()
            self.disown_and_release(lease_id)

    async def wait_inference_drained(self, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        while self._streams:
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(self.settings.poll_seconds)
        return True

    async def cancel_streams(self) -> None:
        for stream in list(self._streams.values()):
            if stream.upstream is not None:
                await stream.upstream.aclose()

    def reserve(self, request_id: str, kind: str, ttl: float, reason: str) -> dict:
        if kind not in RESERVATION_KINDS:
            raise ApiError(422, "invalid_request", "kind must be reservation or keep_alive.")
        try:
            lease = self.ledger.acquire(kind, request_id, ttl, meta={"reason": reason})
        except AdmissionClosed as closed:
            raise ApiError(503, "admission_closed", f"GPU is not accepting work ({closed.reason}).",
                           retryable=True, retry_after=30) from closed
        except ValueError as error:
            raise ApiError(422, "invalid_request", str(error)) from error
        return self._reservation_json(lease)

    def reservation(self, lease_id: str) -> dict:
        found = self.ledger.get(lease_id)
        if found is None or found[1] != "active" or found[0].kind not in RESERVATION_KINDS:
            raise ApiError(404, "not_found", "No such active reservation.")
        return self._reservation_json(found[0])

    def release_reservation(self, lease_id: str) -> None:
        self.reservation(lease_id)
        self.ledger.release(lease_id)

    def _reservation_json(self, lease: Lease) -> dict:
        return {"reservation_id": lease.id, "kind": lease.kind, "boot_id": self.clock.boot_id(),
                "remaining_seconds": max(0.0, lease.deadline - self.clock.monotonic())}

    async def drain(self, reason: str) -> dict:
        self.ledger.close_admission(reason)
        if reason == "force_stop":
            await self.cancel_streams()
        return self.status()

    def status(self) -> dict:
        state = self.ledger.state()
        leases = self.ledger.active()
        now = self.clock.monotonic()
        keep_alive = next((lease for lease in leases if lease.kind == "keep_alive"), None)
        guard_age = self.ledger.guard_age()
        jobs = self.store.list(active_only=True)
        previous = state.previous_shutdown
        return {
            "boot_id": state.boot_id,
            "sequence": state.sequence,
            "service_state": self._service_state(state.draining),
            "model_state": self._model_state(jobs),
            "admission_closed": state.admission_closed,
            "draining": state.draining,
            "drain_reason": state.drain_reason,
            "loaded_model": self.loaded.to_json() if self.loaded else None,
            "last_model_error": self.store.model_error(),
            "leases": {"active": len(leases), "by_kind": dict(Counter(lease.kind for lease in leases))},
            "idle": {
                "timeout_seconds": int(self.settings.idle_seconds),
                "remaining_seconds": self.ledger.idle_remaining(),
                "idle_for_seconds": None if state.idle_since is None else max(0.0, now - state.idle_since),
                "reason": self.idle_reason(),
                "last_work_ended_at": state.last_work_ended_utc,
            },
            "keep_alive": None if keep_alive is None else {
                "remaining_seconds": max(0.0, keep_alive.deadline - now), "reason": str(keep_alive.meta.get("reason", ""))},
            "jobs": [job.to_json() for job in jobs],
            "uptime_seconds": max(0.0, now - self._started),
            "guard_healthy": guard_age is not None and guard_age <= 20,
            "previous_shutdown": None if previous is None else {"reason": previous[0], "at": previous[1], "boot_id": previous[2]},
        }

    def _service_state(self, draining: bool) -> str:
        if draining:
            return "draining"
        return "ready" if os.path.exists(self.settings.bootstrap_marker) else "bootstrapping"

    def _model_state(self, jobs: list) -> str:
        if self.model_phase:
            return self.model_phase
        if self.loaded is not None:
            return "ready"
        if any(job.type == "download" for job in jobs):
            return "downloading"
        if self.store.model_error() is not None:
            return "failed"
        manifests = model_files.load_manifests(Path(self.settings.models_root) / "manifests")
        return "verified" if any(m.state == "verified" for m in manifests) else "none"

    def idle_reason(self) -> str:
        state = self.ledger.state()
        if state.draining:
            return "draining"
        kinds = [lease.kind for lease in self.ledger.active()]
        if not kinds:
            return "idle"
        for kind in ("inference", "download", "verify", "load", "unload", "benchmark", "bootstrap", "keep_alive"):
            if kind in kinds:
                return _KIND_TO_IDLE_REASON[kind]
        return "other_work"

    def inventory(self) -> dict:
        loaded = (self.loaded.profile.repo_id, self.loaded.profile.revision) if self.loaded else None
        return model_files.inventory(Path(self.settings.models_root), self.settings.reserve_bytes, loaded,
                                     iso(self.clock.utc()), self.clock.boot_id())
