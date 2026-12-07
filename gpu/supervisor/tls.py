"""uvicorn does not pass the peer certificate to the application, so a thin protocol subclass records each
connection's verified certificate Common Name keyed by the peer address, and the app looks it up from the
ASGI `client` tuple."""

from __future__ import annotations

import ssl

import uvicorn
from starlette.requests import Request
from uvicorn.protocols.http.h11_impl import H11Protocol

from .config import ROLE_BY_COMMON_NAME, Settings

_PEER_COMMON_NAMES: dict[tuple[str, int], str] = {}


class PeerCertProtocol(H11Protocol):
    _peer_key: tuple[str, int] | None = None

    def connection_made(self, transport) -> None:  # type: ignore[override]
        super().connection_made(transport)
        certificate = transport.get_extra_info("peercert") or {}
        common_name = next((value for rdn in certificate.get("subject", ()) for key, value in rdn if key == "commonName"), None)
        if self.client and common_name:
            self._peer_key = (self.client[0], self.client[1])
            _PEER_COMMON_NAMES[self._peer_key] = common_name

    def connection_lost(self, exc: Exception | None) -> None:
        if self._peer_key is not None:
            _PEER_COMMON_NAMES.pop(self._peer_key, None)
        super().connection_lost(exc)


def role_of(request: Request) -> str | None:
    client = request.scope.get("client")
    common_name = _PEER_COMMON_NAMES.get((client[0], client[1])) if client else None
    return ROLE_BY_COMMON_NAME.get(common_name or "")


def server_config(app, settings: Settings, **overrides) -> uvicorn.Config:
    return uvicorn.Config(
        app,
        host=settings.host,
        port=settings.port,
        http=PeerCertProtocol,
        ssl_certfile=settings.tls_cert,
        ssl_keyfile=settings.tls_key,
        ssl_ca_certs=settings.tls_client_ca,
        ssl_cert_reqs=ssl.CERT_REQUIRED,
        access_log=False,
        timeout_keep_alive=30,
        **overrides,
    )
