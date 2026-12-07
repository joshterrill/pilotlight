# ADR 0005 — Desired, downloaded, loaded and ready are four different facts

**Status:** accepted · 2026-12-06

**Decision.** The worker stores the desired model; the GPU reports what is on disk (manifests) and what is
loaded and verified ready. The desired model changes only after a load succeeds. A stopped GPU always
reports no loaded model. Sessions are pinned to a concrete profile ID; a request for a model that is no
longer active gets `model_changed`, never a silent substitute. `lab-active` is an explicit floating alias.

**Why.** Collapsing these states is how a dashboard ends up claiming a model is loaded on a stopped machine,
or an agent continues a tool-calling conversation against a different model family.

**Consequences.** Switching models interrupts pinned sessions on purpose. A failed switch rolls back once to
the previous model and keeps the original error visible.
