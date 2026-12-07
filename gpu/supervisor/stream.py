"""Written as a raw ASGI callable (not a framework StreamingResponse) so that cleanup does not depend on the
body iterator having been started."""

from __future__ import annotations

import json

import anyio
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from .core import OpenedChat


class LeasedStream(Response):
    def __init__(self, opened: OpenedChat) -> None:
        super().__init__(status_code=opened.status)
        self._opened = opened

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        opened = self._opened
        try:
            async with anyio.create_task_group() as group:

                async def watch_disconnect() -> None:
                    while True:
                        message = await receive()
                        if message["type"] == "http.disconnect":
                            group.cancel_scope.cancel()
                            return

                group.start_soon(watch_disconnect)
                headers = [(b"content-type", opened.media_type.encode()), (b"cache-control", b"no-store"),
                           *((key.encode(), value.encode()) for key, value in opened.headers.items())]
                await send({"type": "http.response.start", "status": opened.status, "headers": headers})
                try:
                    async for chunk in opened.chunks:
                        await send({"type": "http.response.body", "body": chunk, "more_body": True})
                except Exception as error:
                    # Upstream died mid-stream. Say so in-band for SSE; never fabricate a normal ending.
                    if "text/event-stream" not in opened.media_type:
                        raise
                    event = {"error": {"message": f"upstream stream interrupted: {type(error).__name__}",
                                       "type": "upstream_error", "param": None, "code": "stream_interrupted"}}
                    await send({"type": "http.response.body", "body": f"data: {json.dumps(event)}\n\n".encode(),
                                "more_body": True})
                await send({"type": "http.response.body", "body": b"", "more_body": False})
                group.cancel_scope.cancel()
        finally:
            with anyio.CancelScope(shield=True):
                await opened.finish()
