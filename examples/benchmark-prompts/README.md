# Benchmark fixtures

Benign, synthetic, version-controlled prompts for `make benchmark` / the dashboard Benchmarks page (SPEC §18).
One file per workload. Bump `version` whenever a prompt changes: results are only comparable within a version.

Fields: `max_tokens`, optional `default_context_tokens` (pads the prompt with deterministic filler),
optional `tools`, and `cases[]` with `messages`, optional `synthetic_context` (`kind`: `records` or `code`,
plus a `needle` and a `question`), optional `expect_tool` and `expect_contains` for correctness checks.

Token counts in results always come from the engine's `usage` block, never from these files.
