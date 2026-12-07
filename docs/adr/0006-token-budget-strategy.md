# ADR 0006 — The harness compacts; the gateway enforces limits and measures

**Status:** accepted · 2026-12-06

**Decision.** OpenCode's own compaction manages conversation history. The gateway does not summarise or
truncate: it refuses a request that cannot fit (with an explicit, labelled estimate), enforces per-workspace
task budgets (tool calls, generated tokens, time), and records token counts from the engine's `usage` block.
Agent tools return bounded results and put anything large in an artifact with a retrieval handle. Durable
knowledge lives in a per-workspace SQLite FTS database.

**Why.** Two layers rewriting history corrupt tool-call pairing and hide what was dropped. Deterministic tools
and artifacts cut prompt tokens without an extra model call.

**Consequences.** The pre-flight size check is a conservative byte-based estimate, not the model's tokenizer.
Savings are unmeasured until the context-efficiency benchmark runs on real hardware.
