# Benchmarks

**No benchmark has been run.** There are no throughput numbers for this lab. The 100 tokens/second figure in
the specification is a target to measure against on a warmed GPU, not a result.

Benchmarks run from the dashboard (Benchmarks page) against the loaded profile, single-stream, using the
versioned prompts in `examples/benchmark-prompts/`. Token counts come from the engine's `usage` block only.
Results are stored with the model revision, engine image digest, workload and cache mode, and can be
exported as JSON, CSV or Markdown.

## Method

1. Enable and load one profile. Change one variable at a time.
2. For each workload run at least 5 repetitions, cold then warm. Report median and p95, min/max and
   failures — not the best run.
3. Measure the cold path separately: stopped instance → ready, load → ready, first token.
4. Record below. If the target is missed, say so and name the bottleneck.

## Report template

```
Date:                      Operator:
Instance type:             GPU:                 Driver / CUDA (driver-supported):
Host RAM:                  Model volume IOPS / throughput:
Profile ID:                Repo @ revision:
Engine image @ digest:     Launch settings (all):
Context / max output:      Reasoning mode:      Concurrency: 1

| Workload | Cache | Reps | Failures | Prompt tok (med) | Output tok (med) | Decode tok/s med | p95 | min–max | TTFT p50 | TTFT p95 | Cache reuse | Spec. accept |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| short_mixed | warm | | | | | | | | | | | |
| long_coding | warm | | | | | | | | | | | |
| research_reasoning | warm | | | | | | | | | | | |
| tool_calling (correct / total) | warm | | | | | | | | | | | |
| long_retrieval 32K (correct / total) | cold | | | | | | | | | | | |
| repeated_prefix | cold → warm | | | | | | | | | | | |
| context_efficiency: full vs excerpt | warm | | | | | | | | | | | |

Cold start: EC2 stopped → running ___ s; → supervisor ready ___ s; model load ___ s; first token ___ s
Peak VRAM ___ GiB; engine host RAM ___ GiB
Estimated GPU cost for this run (rate source/date): ___      Cost per million output tokens: ___

Target (≥ 100 committed tok/s median, warm, long_coding and short_mixed): met / not met
If not met — bottleneck and what was tried:
Raw result JSON attached: yes / no
```

Definitions: decode tok/s = (output tokens − tokens in the first delivery) ÷ (last token time − first token
time); undefined for one-token responses. End-to-end tok/s divides by the whole request time. Aggregate
throughput at concurrency above 1 is a different quantity and must not be reported as single-agent speed.
