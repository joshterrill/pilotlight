"""MOCK inference engine and runners for tests. Not a model: it emits canned OpenAI-style responses."""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse, StreamingResponse
from starlette.routing import Route


@dataclass
class FakeEngine:
    served: list[str] = field(default_factory=lambda: ["test-vllm"])
    healthy: bool = True
    tool_mode: str = "call"  # call | text
    stream_tokens: int = 5
    token_delay: float = 0.0
    hold: threading.Event = field(default_factory=threading.Event)  # when clear, streams block mid-way
    sticky_inflight: int = 0  # phantom in-flight count: "engine has not finished cancelling yet"
    inflight: int = 0
    requests: list[dict] = field(default_factory=list)
    url: str = ""
    _server: uvicorn.Server | None = None
    _thread: threading.Thread | None = None

    def __post_init__(self) -> None:
        self.hold.set()

    async def _health(self, _request: Request):
        return PlainTextResponse("ok" if self.healthy else "starting", status_code=200 if self.healthy else 503)

    async def _models(self, _request: Request):
        return JSONResponse({"object": "list", "data": [{"id": name, "object": "model"} for name in self.served]})

    async def _metrics(self, _request: Request):
        return PlainTextResponse(
            "# HELP vllm:num_requests_running running\n"
            f'vllm:num_requests_running{{model_name="x"}} {self.inflight + self.sticky_inflight}\n'
            'vllm:num_requests_waiting{model_name="x"} 0\n'
            'vllm:generation_tokens_total{model_name="x"} 1234\n'
        )

    async def _chat(self, request: Request):
        body = await request.json()
        self.requests.append(body)
        if body.get("tools"):
            if self.tool_mode == "call":
                value = "lab-self-test-7" if "lab-self-test-7" in json.dumps(body["messages"]) else "x"
                message = {"role": "assistant", "content": None, "tool_calls": [{
                    "id": "call_1", "type": "function",
                    "function": {"name": body["tools"][0]["function"]["name"], "arguments": json.dumps({"value": value})}}]}
            else:
                message = {"role": "assistant", "content": "I would call the tool if I could."}
            return JSONResponse({"id": "cmpl-tool", "model": body["model"],
                                 "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls"}],
                                 "usage": {"prompt_tokens": 20, "completion_tokens": 9, "total_tokens": 29}})
        if not body.get("stream"):
            return JSONResponse({"id": "cmpl-1", "model": body["model"],
                                 "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"},
                                              "finish_reason": "stop"}],
                                 "usage": {"prompt_tokens": 7, "completion_tokens": 1, "total_tokens": 8}})
        return StreamingResponse(self._stream(body), media_type="text/event-stream")

    async def _stream(self, body: dict):
        self.inflight += 1
        try:
            for index in range(self.stream_tokens):
                if index == 1:
                    while not self.hold.is_set():
                        await asyncio.sleep(0.01)
                if self.token_delay:
                    await asyncio.sleep(self.token_delay)
                chunk = {"id": "cmpl-s", "model": body["model"],
                         "choices": [{"index": 0, "delta": {"content": f"tok{index} "}, "finish_reason": None}]}
                yield f"data: {json.dumps(chunk)}\n\n".encode()
            final = {"id": "cmpl-s", "model": body["model"], "choices": [],
                     "usage": {"prompt_tokens": 11, "completion_tokens": self.stream_tokens,
                               "total_tokens": 11 + self.stream_tokens}}
            yield f"data: {json.dumps(final)}\n\n".encode()
            yield b"data: [DONE]\n\n"
        finally:
            self.inflight -= 1

    def start(self) -> None:
        app = Starlette(routes=[
            Route("/health", self._health), Route("/v1/models", self._models), Route("/metrics", self._metrics),
            Route("/v1/chat/completions", self._chat, methods=["POST"]),
        ])
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        self.url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        self._server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
        self._thread = threading.Thread(target=self._server.run, kwargs={"sockets": [sock]}, daemon=True)
        self._thread.start()
        deadline = time.time() + 5
        while not self._server.started and time.time() < deadline:
            time.sleep(0.01)

    def stop(self) -> None:
        if self._server:
            self._server.should_exit = True
        if self._thread:
            self._thread.join(timeout=5)


@dataclass
class FakeEngineRunner:
    engine: FakeEngine
    active: bool = False
    fail_profiles: set[str] = field(default_factory=set)
    starts: list[tuple[str, dict]] = field(default_factory=list)
    stops: int = 0

    async def start(self, profile_id: str, overrides: dict) -> None:
        self.starts.append((profile_id, dict(overrides)))
        self.active = True
        self.engine.healthy = profile_id not in self.fail_profiles
        self.engine.served = [profile_id]

    async def stop(self) -> None:
        self.stops += 1
        self.active = False
        self.engine.healthy = False

    def is_active(self) -> bool:
        return self.active


@dataclass
class FakeUnits:
    models_root: Path
    behaviour: str = "succeed"  # succeed | stall | fail
    active: set[str] = field(default_factory=set)
    started: list[str] = field(default_factory=list)
    stopped: list[str] = field(default_factory=list)

    async def start(self, unit: str) -> None:
        self.started.append(unit)
        self.active.add(unit)
        job_id = unit[len("lab-download@"):-len(".service")]
        job_dir = self.models_root / "jobs" / job_id
        spec = json.loads((job_dir / "spec.json").read_text())
        if self.behaviour == "stall":
            (job_dir / "progress.json").write_text(json.dumps({"phase": "downloading", "bytes_done": 10, "bytes_total": 100}))
            return
        if self.behaviour == "fail":
            (job_dir / "result.json").write_text(json.dumps({"ok": False, "code": "disk_full", "message": "no space left"}))
        else:
            (job_dir / "progress.json").write_text(json.dumps({"phase": "verifying", "bytes_done": 100, "bytes_total": 100}))
            (job_dir / "result.json").write_text(json.dumps({"ok": True, "inventory_id": "inv-" + spec["revision"][:6]}))
        self.active.discard(unit)

    async def stop(self, unit: str) -> None:
        self.stopped.append(unit)
        self.active.discard(unit)

    def is_active(self, unit: str) -> bool:
        return unit in self.active
