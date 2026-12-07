# ADR 0001 — Public subnet with outbound-only public IPs; no NAT gateway by default

**Status:** accepted · 2026-12-06

**Decision.** Both instances sit in one public subnet with a public IPv4 used only for outbound traffic.
Neither security group has any inbound rule from a CIDR. Worker↔GPU traffic uses fixed private IPs.
`network_mode = "private_nat"` is available for stricter egress.

**Why.** A NAT gateway bills hourly plus per GB and would dominate the fixed cost of a two-instance lab. The
security property we need — nothing reachable from the internet — comes from the absence of inbound rules,
not from private addressing.

**Consequences.** Each running instance pays for one public IPv4. The GPU's public address changes across
stop/start, which is why nothing refers to it. Egress filtering is by port only in the default mode.
