from __future__ import annotations

import asyncio
import json
import logging
import subprocess
import time
from pathlib import Path

import httpx

from .clock import iso
from .core import LoadedModel, Supervisor
from .registry import Profile

log = logging.getLogger("lab.supervisor.engine")

ENGINE_UNIT = "lab-engine.service"
SELF_TEST_VALUE = "lab-self-test-7"
SELF_TEST_TOOL = {
    "type": "function",
    "function": {
        "name": "lab_echo",
        "description": "Echo a value back.",
        "parameters": {"type": "object", "properties": {"value": {"type": "string"}}, "required": ["value"]},
    },
}


class JobFailed(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class JobCanceled(Exception):
    pass


class SystemdEngineRunner:
    def __init__(self, run_dir: str) -> None:
        self._request = Path(run_dir) / "engine" / "request.json"

    async def start(self, profile_id: str, overrides: dict) -> None:
        self._request.parent.mkdir(parents=True, exist_ok=True)
        self._request.write_text(json.dumps({"profile_id": profile_id, "overrides": overrides}))
        await _systemctl("restart", "--no-block", ENGINE_UNIT)

    async def stop(self) -> None:
        await _systemctl("stop", ENGINE_UNIT)

    def is_active(self) -> bool:
        result = subprocess.run(["systemctl", "show", "--property=ActiveState", "--value", ENGINE_UNIT],
                                capture_output=True, text=True, timeout=10, check=False)
        return result.stdout.strip() in ("active", "activating")


class SystemdUnitRunner:
    async def start(self, unit: str) -> None:
        await _systemctl("start", "--no-block", unit)

    async def stop(self, unit: str) -> None:
        await _systemctl("stop", unit)

    def is_active(self, unit: str) -> bool:
        result = subprocess.run(["systemctl", "show", "--property=ActiveState", "--value", unit],
                                capture_output=True, text=True, timeout=10, check=False)
        return result.stdout.strip() in ("active", "activating")


async def _systemctl(*args: str) -> None:
    process = await asyncio.create_subprocess_exec("systemctl", *args, stdout=asyncio.subprocess.DEVNULL,
                                                   stderr=asyncio.subprocess.PIPE)
    _, stderr = await asyncio.wait_for(process.communicate(), timeout=240)
    if process.returncode != 0:
        raise JobFailed("systemd_error", f"systemctl {' '.join(args)} failed: {stderr.decode(errors='replace').strip()}")


async def load_model(sup: Supervisor, profile: Profile, overrides: dict) -> LoadedModel:
    previous = sup.loaded
    sup.switching = True
    try:
        if not await sup.wait_inference_drained(sup.settings.drain_wait_seconds):
            raise JobFailed("drain_timeout", "In-flight requests did not finish in time; the loaded model is unchanged.")
        if previous is not None:
            sup.model_phase = "unloading"
            await sup.runner.stop()
            await sup.set_loaded(None, None)
        sup.model_phase = "loading"
        try:
            loaded, client = await _start_and_verify(sup, profile, overrides)
        except BaseException as original:
            await asyncio.shield(_restore(sup, previous))
            if isinstance(original, asyncio.CancelledError):
                raise
            failure = original if isinstance(original, JobFailed) else JobFailed("load_failed", str(original))
            sup.store.set_model_error({"code": failure.code, "message": failure.message, "at": iso(sup.clock.utc())})
            raise failure from original
        await sup.set_loaded(loaded, client)
        return loaded
    finally:
        sup.switching = False
        sup.model_phase = None


async def unload_model(sup: Supervisor) -> None:
    if sup.loaded is None:
        return
    sup.switching = True
    sup.model_phase = "unloading"
    try:
        if not await sup.wait_inference_drained(sup.settings.drain_wait_seconds):
            raise JobFailed("drain_timeout", "In-flight requests did not finish in time; the model is still loaded.")
        await sup.runner.stop()
        await sup.set_loaded(None, None)
    finally:
        sup.switching = False
        sup.model_phase = None


async def _restore(sup: Supervisor, previous: LoadedModel | None) -> None:
    await sup.runner.stop()
    await sup.set_loaded(None, None)
    if previous is None:
        return
    try:
        loaded, client = await _start_and_verify(sup, previous.profile, previous.overrides)
    except Exception:
        log.exception("rollback to %s failed; no model is loaded", previous.profile.id)
        return
    await sup.set_loaded(loaded, client)


async def _start_and_verify(sup: Supervisor, profile: Profile, overrides: dict) -> tuple[LoadedModel, httpx.AsyncClient]:
    adapter = sup.adapter(profile)
    await sup.runner.start(profile.id, overrides)
    client = sup.client_for(profile)
    try:
        deadline = time.monotonic() + sup.settings.load_timeout_seconds
        while not await adapter.health(client):
            if not sup.runner.is_active():
                raise JobFailed("engine_exited", "Engine exited during startup; see the engine log (possible OOM or bad profile).")
            if time.monotonic() >= deadline:
                raise JobFailed("load_timeout", f"Engine was not healthy after {sup.settings.load_timeout_seconds:.0f}s.")
            await asyncio.sleep(sup.settings.poll_seconds)

        served = await adapter.served_models(client)
        served_model = profile.id if profile.id in served else (served[0] if len(served) == 1 else None)
        if served_model is None:
            raise JobFailed("wrong_model", f"Engine reports models {served}; expected {profile.id}.")

        await _warm_up(client, served_model)
        capabilities = dict(profile.capabilities)
        if capabilities.get("tools") is not False:
            capabilities["tools"] = await tool_self_test(client, served_model)
        epoch = sup.store.next_epoch()
        return LoadedModel(profile, served_model, epoch, iso(sup.clock.utc()), capabilities, dict(overrides)), client
    except BaseException:
        await client.aclose()
        raise


async def _warm_up(client: httpx.AsyncClient, served_model: str) -> None:
    """Runs inside the load job's lease, so it is leased, finite work."""
    try:
        response = await client.post("/v1/chat/completions", timeout=300, json={
            "model": served_model, "max_tokens": 8, "temperature": 0,
            "messages": [{"role": "user", "content": "Reply with the single word OK."}]})
        ok = response.status_code == 200 and bool(response.json().get("choices"))
    except (httpx.HTTPError, ValueError) as error:
        raise JobFailed("warmup_failed", f"Warm-up inference failed: {error}") from error
    if not ok:
        raise JobFailed("warmup_failed", f"Warm-up inference returned HTTP {response.status_code}.")


async def tool_self_test(client: httpx.AsyncClient, served_model: str) -> bool:
    """Text that merely looks like a tool call is a failure: tool calling is never emulated by scraping output."""
    try:
        response = await client.post("/v1/chat/completions", timeout=300, json={
            "model": served_model, "max_tokens": 128, "temperature": 0, "tools": [SELF_TEST_TOOL], "tool_choice": "auto",
            "messages": [{"role": "user", "content": f"Call the lab_echo tool with value '{SELF_TEST_VALUE}'."}]})
        calls = response.json()["choices"][0]["message"].get("tool_calls") or []
        function = calls[0]["function"]
        return (response.status_code == 200 and function["name"] == "lab_echo"
                and json.loads(function["arguments"]).get("value") == SELF_TEST_VALUE)
    except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        return False
