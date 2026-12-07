# ADR 0008 — Supervisor authorisation by client-certificate Common Name

**Status:** accepted · 2026-12-06

**Decision.** The supervisor requires a client certificate from the lab's private CA at the TLS layer and
maps its Common Name to a role: `lab-control` or `lab-gateway`. A thin uvicorn protocol subclass records each
connection's verified CN, because uvicorn does not pass the peer certificate to the application.

**Alternatives rejected.** Bearer tokens over one-way TLS (two more secrets, weaker binding); a TLS
terminator in front of the supervisor (another privileged component on the GPU).

**Consequences.** The subclass depends on uvicorn's h11 protocol class; `gpu/tests/test_tls.py` and
`tests/integration/gpu-wire.test.ts` exercise it over real TLS and will fail if an upgrade breaks it.
Certificates are issued for the GPU's fixed private IP, so changing that address means reissuing them.
