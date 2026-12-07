# ADR 0002 — vLLM, SGLang and llama.cpp adapters; Ollama is not the serving layer

**Status:** accepted · 2026-12-06

**Decision.** One `EngineAdapter` base with three implementations, each launching a digest-pinned container
from typed, bounded settings. Hugging Face Hub is the source of weights. No Ollama adapter.

**Why.** The primary checkpoint needs a specific vLLM build with FP4/MoE kernels and MTP speculative decoding;
the lab also needs per-request telemetry and a controlled offline launch. Ollama hides those.

**Consequences.** Three sets of flags to keep correct, none yet verified on hardware. Every profile ships
blocked until someone smoke-tests it. Adding a fourth adapter is a class plus a settings model.
