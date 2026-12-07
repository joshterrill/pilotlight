# ADR 0009 — Three dashboard access modes; private is the default

**Status:** accepted · 2026-12-06 · changes a requirement of the specification

**Context.** The specification allowed one way in: Tailscale Serve, with "no public application ports". That
made a Tailscale account and client a hard prerequisite, and the setup wizard could not be completed without
them.

**Decision.** `access_mode` selects how the operator reaches the dashboard:

| Mode | Path | Sign-in |
|---|---|---|
| `private` (default) | nothing published; SSM port-forward to the loopback listener, or a VPN/proxy the operator runs | generated password |
| `public` | `https://<dashboard_domain>`: Elastic IP on the worker, Caddy with a Let's Encrypt certificate, ports 80/443 open | generated password |
| `vpn` | Tailscale Serve, tailnet only (the specification's design) | tailnet identity on the allowlist; password as fallback |

The admin listener stays on loopback in every mode. The `Tailscale-User-Login` header is trusted only in
`vpn`; in the other modes the control plane ignores it and the public proxy strips it. Failed sign-ins are
limited per client address (taken from the proxy's `X-Forwarded-For` in `public` only) and capped overall.

**Alternatives rejected.** A load balancer with an ACM certificate (about $20–25 a month, a second subnet, and
Route 53 required) — it keeps the worker without inbound ports, but costs more than the worker's disks.
Keeping Tailscale mandatory. Making `public` the default.

**Consequences.**
- `public` deliberately breaks "no public inbound ports": the worker's security group accepts 80 and 443 from
  anywhere, and the control plane's sign-in form is on the internet. What protects it is a 240-bit random
  password, Argon2id, the sign-in limits, TLS and HSTS. The GPU is never exposed in any mode.
- In `public` the agent can reach the dashboard like any internet host; it still has no password.
- The Elastic IP is billed while the worker is stopped, unlike its launch-time address.
- Let's Encrypt must reach port 80 or 443 from arbitrary addresses, so `public` cannot be limited to a source
  range without switching to DNS validation.
- `scripts/host/configure-access.sh` runs on every boot and converges the host to the configured mode, so the
  mode can be changed with `make apply` followed by `make deploy`.
- None of the three paths has been run on a real host (see `implementation-status.md`).
