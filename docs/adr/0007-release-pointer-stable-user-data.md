# ADR 0007 — Content-addressed releases behind a pointer; user data never changes

**Status:** accepted · 2026-12-06

**Decision.** Hosts run a bundle named by its SHA-256. Terraform manages only a parameter pointing at it, plus
topology and settings parameters. cloud-init contains a small bootstrap script and the parameter prefix —
nothing that varies by release or setting.

**Why.** Changing `user_data` makes Terraform stop and start an instance. With releases or settings in user
data, every rollout would restart the worker and wake the GPU.

**Consequences.** Hosts need SSM read access before they can do anything, and first boot must tolerate the
parameters not existing yet (bounded retries). The digest pinned in Terraform is the integrity anchor; there
is no separate signature.
