# ADR 0004 — Separate identities on the worker; the agent is untrusted

**Status:** accepted · 2026-12-06

**Decision.** Three service identities: `lab-control` (AWS calls, admin API, control database),
`lab-gateway` (inference routing, its own mTLS certificate, no AWS access), `lab-agent` (agent code, in a
locked-down container by default). The gateway reaches the control plane only through a Unix socket with a
six-route API. Host firewall rules by user ID keep everyone but root and `lab-control` away from instance
metadata, the admin listener and the GPU port.

**Why.** IMDSv2 does not stop a local process from reading role credentials, and the agent runs code
influenced by web pages and documents.

**Consequences.** More moving parts than one process. Container isolation is not VM isolation: genuinely
hostile binaries need a separate disposable VM, which is outside this two-instance design.
