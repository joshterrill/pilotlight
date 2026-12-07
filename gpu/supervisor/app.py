from __future__ import annotations

import json
import re
from collections.abc import Callable
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .core import ApiError, Supervisor
from .jobs import JobManager
from .logs import LOG_UNITS, read_service_log
from .stream import LeasedStream

REQUEST_ID = re.compile(r"^[A-Za-z0-9._-]{8,64}$")


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ReserveRequest(_Body):
    request_id: str = Field(pattern=REQUEST_ID.pattern)
    kind: Literal["reservation", "keep_alive"]
    ttl_seconds: int = Field(ge=10, le=3600)
    reason: str = Field(max_length=200)


class JobRequest(_Body):
    job_id: str
    type: Literal["download", "load", "unload", "delete", "benchmark"]
    params: dict


class DrainRequest(_Body):
    request_id: str = Field(pattern=REQUEST_ID.pattern)
    reason: Literal["manual_stop", "force_stop", "budget_stop"]


def create_app(sup: Supervisor, jobs: JobManager, sampler, role_of: Callable[[Request], str | None]) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await sup.start()
        await jobs.resume_after_restart()
        yield
        await sup.stop()

    app = FastAPI(title="lab-gpu-supervisor", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.exception_handler(ApiError)
    async def _api_error(_request: Request, error: ApiError) -> JSONResponse:
        headers = {"retry-after": str(error.retry_after)} if error.retry_after else None
        return JSONResponse(error.body(), status_code=error.status, headers=headers)

    @app.exception_handler(RequestValidationError)
    async def _invalid(_request: Request, error: RequestValidationError) -> JSONResponse:
        detail = "; ".join(f"{'.'.join(map(str, e['loc'][1:]))}: {e['msg']}" for e in error.errors())
        return JSONResponse(ApiError(422, "invalid_request", detail).body(), status_code=422)

    def require(role: str):
        def check(request: Request) -> None:
            if role_of(request) != role:
                raise ApiError(403, "forbidden_role", f"This route requires the {role} client certificate.")

        return Depends(check)

    control, inference = require("control"), require("inference")

    @app.get("/health")
    async def health() -> dict:
        return {"status": "ok", "boot_id": sup.clock.boot_id()}

    @app.get("/internal/status", dependencies=[control])
    async def status() -> dict:
        return sup.status()

    @app.get("/internal/metrics", dependencies=[control])
    async def metrics() -> dict:
        return await sampler.sample()

    @app.get("/internal/inventory", dependencies=[control])
    async def inventory() -> dict:
        return sup.inventory()

    @app.get("/internal/jobs", dependencies=[control])
    async def list_jobs() -> dict:
        return {"items": [job.to_json() for job in sup.store.list(limit=100)]}

    @app.get("/internal/jobs/{job_id}", dependencies=[control])
    async def get_job(job_id: str) -> dict:
        job = sup.store.get(job_id)
        if job is None:
            raise ApiError(404, "not_found", "No such job.")
        return job.to_json()

    @app.get("/internal/logs", dependencies=[control])
    async def logs(service: str, limit: int = 200) -> dict:
        if service not in LOG_UNITS:
            raise ApiError(422, "invalid_request", f"service must be one of {', '.join(LOG_UNITS)}.")
        return {"service": service, "lines": read_service_log(service, limit)}

    @app.get("/internal/reservations/{reservation_id}", dependencies=[control])
    async def get_reservation(reservation_id: str) -> dict:
        return sup.reservation(reservation_id)

    @app.post("/internal/reserve", dependencies=[control])
    async def reserve(body: ReserveRequest) -> dict:
        return sup.reserve(body.request_id, body.kind, body.ttl_seconds, body.reason)

    @app.delete("/internal/reservations/{reservation_id}", dependencies=[control])
    async def release_reservation(reservation_id: str) -> dict:
        sup.release_reservation(reservation_id)
        return {"released": True}

    @app.post("/internal/jobs", dependencies=[control], status_code=202)
    async def submit_job(body: JobRequest) -> dict:
        return await jobs.submit(body.job_id, body.type, body.params)

    @app.post("/internal/jobs/{job_id}/cancel", dependencies=[control])
    async def cancel_job(job_id: str) -> dict:
        return jobs.cancel(job_id)

    @app.post("/internal/drain", dependencies=[control], status_code=202)
    async def drain(body: DrainRequest) -> dict:
        return await sup.drain(body.reason)

    @app.post("/internal/chat/completions", dependencies=[inference])
    async def chat(request: Request):
        request_id = request.headers.get("x-request-id", "")
        if not REQUEST_ID.match(request_id):
            raise ApiError(400, "invalid_request", "x-request-id header is required (8-64 URL-safe characters).")
        body = await _read_json(request, sup.settings.max_body_bytes)
        return LeasedStream(await sup.open_chat(body, request_id))

    return app


async def _read_json(request: Request, limit: int) -> dict:
    declared = request.headers.get("content-length")
    if declared is not None and (not declared.isdigit() or int(declared) > limit):
        raise ApiError(413, "invalid_request", f"Request body exceeds {limit} bytes.")
    received = bytearray()
    async for chunk in request.stream():
        received += chunk
        if len(received) > limit:
            raise ApiError(413, "invalid_request", f"Request body exceeds {limit} bytes.")
    try:
        body = json.loads(received)
    except ValueError as error:
        raise ApiError(400, "invalid_request", "Body is not valid JSON.") from error
    if not isinstance(body, dict):
        raise ApiError(400, "invalid_request", "Body must be a JSON object.")
    return body
