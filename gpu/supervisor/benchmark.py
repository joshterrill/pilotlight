"""Token counts come only from the engine's `usage` block. If the engine does not report usage the rate is null:
SSE chunks and words are never counted as tokens."""

from __future__ import annotations

import json
import statistics
import time
import uuid
from pathlib import Path

import httpx

WORKLOADS = ("short_mixed", "long_coding", "research_reasoning", "tool_calling", "long_retrieval",
             "repeated_prefix", "context_efficiency")
REASONING_MODES = ("off", "low", "medium", "high")
TARGET_TOKENS_PER_SECOND = 100.0
FIXTURE_DIR = Path("examples") / "benchmark-prompts"

# Formulas are mirrored in packages/observability/src/metrics.ts; both are tested on the same vectors.


def decode_tokens_per_second(committed: int | None, first_delivery: int, first_token_at: float | None,
                             last_token_at: float | None) -> float | None:
    if committed is None or first_token_at is None or last_token_at is None:
        return None
    tokens, duration = committed - first_delivery, last_token_at - first_token_at
    return tokens / duration if tokens > 0 and duration > 0 else None


def end_to_end_tokens_per_second(committed: int | None, ingress_at: float, completed_at: float) -> float | None:
    duration = completed_at - ingress_at
    return committed / duration if committed and duration > 0 else None


def cache_reuse_ratio(cached_tokens: int | None, prompt_tokens: int | None) -> float | None:
    if cached_tokens is None or not prompt_tokens:
        return None
    return cached_tokens / prompt_tokens


def cost_per_million_tokens(allocated_gpu_cost: float | None, committed_tokens: int | None) -> float | None:
    if allocated_gpu_cost is None or not committed_tokens:
        return None
    return allocated_gpu_cost / committed_tokens * 1_000_000


def percentile(values: list[float], q: float) -> float | None:
    """Nearest-rank percentile."""
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, round(q / 100 * len(ordered) + 0.5) - 1))]


def summarize(samples: list[dict]) -> dict:
    good = [s for s in samples if s["ok"]]

    def series(key: str) -> list[float]:
        return [s[key] for s in good if s.get(key) is not None]

    decode, ttft = series("decode_tokens_per_second"), series("ttft_seconds")
    prompt, cached = sum(series("prompt_tokens")), series("cached_tokens")
    tool_results = [s["tool_ok"] for s in good if s.get("tool_ok") is not None]
    answers = [s["answer_ok"] for s in good if s.get("answer_ok") is not None]
    decode_median = statistics.median(decode) if decode else None
    return {
        "repetitions": len(samples),
        "failures": len(samples) - len(good),
        "prompt_tokens_median": statistics.median(series("prompt_tokens")) if series("prompt_tokens") else None,
        "completion_tokens_median": statistics.median(series("completion_tokens")) if series("completion_tokens") else None,
        "decode_tokens_per_second": {"median": decode_median, "p95": percentile(decode, 95),
                                     "min": min(decode) if decode else None, "max": max(decode) if decode else None},
        "end_to_end_tokens_per_second_median": statistics.median(series("end_to_end_tokens_per_second"))
        if series("end_to_end_tokens_per_second") else None,
        "ttft_seconds": {"p50": percentile(ttft, 50), "p95": percentile(ttft, 95)},
        "cache_reuse_ratio": cache_reuse_ratio(int(sum(cached)), int(prompt)) if cached else None,
        "tool_calls_correct": sum(tool_results) if tool_results else None,
        "tool_calls_total": len(tool_results) if tool_results else None,
        "answers_correct": sum(answers) if answers else None,
        "answers_total": len(answers) if answers else None,
        "target_tokens_per_second": TARGET_TOKENS_PER_SECOND,
        "target_met": None if decode_median is None else decode_median >= TARGET_TOKENS_PER_SECOND,
    }


def validate_params(params: dict, release_root: Path) -> dict:
    workload = params.get("workload")
    if workload not in WORKLOADS:
        raise ValueError(f"workload must be one of {', '.join(WORKLOADS)}")
    if not (release_root / FIXTURE_DIR / f"{workload}.json").is_file():
        raise ValueError(f"benchmark fixture for {workload} is not installed")
    repetitions = params.get("repetitions")
    if not isinstance(repetitions, int) or isinstance(repetitions, bool) or not 1 <= repetitions <= 20:
        raise ValueError("repetitions must be 1..20")
    cache = params.get("cache", "warm")
    if cache not in ("cold", "warm"):
        raise ValueError("cache must be cold or warm")
    reasoning = params.get("reasoning")
    if reasoning is not None and reasoning not in REASONING_MODES:
        raise ValueError(f"reasoning must be one of {', '.join(REASONING_MODES)}")
    clean = {"profile_id": params.get("profile_id"), "workload": workload, "repetitions": repetitions,
             "cache": cache, "reasoning": reasoning}
    for key, low, high in (("max_output_tokens", 16, 16384), ("context_tokens", 1024, 1_048_576)):
        value = params.get(key)
        if value is not None and (not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high):
            raise ValueError(f"{key} must be {low}..{high}")
        clean[key] = value
    return clean


def _filler(kind: str, count: int) -> list[str]:
    if kind == "code":
        return [f"def helper_{index}(value):\n    return value * {index % 17 + 2} + {index % 5}\n" for index in range(count // 3)]
    return [f"Record {index}: status nominal, checksum {index * 7919 % 100003}." for index in range(count)]


def build_messages(case: dict, context_tokens: int | None, nonce: str | None) -> list[dict]:
    messages = [dict(message) for message in case["messages"]]
    synthetic = case.get("synthetic_context")
    if synthetic:
        # ~8 tokens per filler line is only a sizing estimate; reported token counts are always the engine's.
        lines = _filler(synthetic.get("kind", "records"), (context_tokens or 0) // 8)
        lines.insert(len(lines) // 2, synthetic["needle"])
        messages.append({"role": "user", "content": "\n".join(lines) + "\n\n" + synthetic["question"]})
    if nonce:
        messages.insert(0, {"role": "system", "content": f"Benchmark run {nonce}."})
    return messages


async def run(sup, params: dict) -> dict:
    loaded = sup.loaded
    fixture = json.loads((Path(sup.settings.release_root) / FIXTURE_DIR / f"{params['workload']}.json").read_text())
    adapter, client = sup.adapter(loaded.profile), sup.client
    before = await adapter.metrics(client)

    context_tokens = params["context_tokens"] or fixture.get("default_context_tokens")
    if params["cache"] == "warm":  # one unmeasured priming request so the measured runs see a warm prefix cache
        await measure(client, loaded.served_model, build_messages(fixture["cases"][0], context_tokens, None), fixture, params)
    samples = []
    for repetition in range(params["repetitions"]):
        case = fixture["cases"][repetition % len(fixture["cases"])]
        nonce = uuid.uuid4().hex if params["cache"] == "cold" else None
        sample = await measure(client, loaded.served_model, build_messages(case, context_tokens, nonce), fixture, params, case)
        samples.append({"case_index": repetition % len(fixture["cases"]), **sample})

    after = await adapter.metrics(client)
    accepted = _delta(before.spec_accepted_total, after.spec_accepted_total)
    drafted = _delta(before.spec_draft_total, after.spec_draft_total)
    return {
        "profile_id": loaded.profile.id, "repo_id": loaded.profile.repo_id, "revision": loaded.profile.revision,
        "engine": loaded.profile.engine, "engine_image": loaded.profile.image, "gpu_name": sup.hardware.gpu_name,
        "workload": params["workload"], "fixture_version": fixture.get("version"), "cache": params["cache"],
        "reasoning": params["reasoning"], "context_tokens": context_tokens,
        **summarize(samples),
        "speculative_acceptance_ratio": accepted / drafted if accepted is not None and drafted else None,
        "samples": samples,
    }


def _delta(before: float | None, after: float | None) -> float | None:
    if before is None or after is None or after < before:  # missing metric or counter reset
        return None
    return after - before


async def measure(client: httpx.AsyncClient, served_model: str, messages: list[dict], fixture: dict, params: dict,
                  case: dict | None = None) -> dict:
    body: dict = {"model": served_model, "messages": messages, "stream": True,
                  "stream_options": {"include_usage": True},
                  "max_tokens": params.get("max_output_tokens") or (case or {}).get("max_tokens") or fixture.get("max_tokens", 256),
                  "temperature": 0}
    if fixture.get("tools"):
        body["tools"] = fixture["tools"]
    if params.get("reasoning") == "off":
        body["chat_template_kwargs"] = {"enable_thinking": False}
    elif params.get("reasoning"):
        body["reasoning_effort"] = params["reasoning"]

    ingress = time.perf_counter()
    first_at = last_at = None
    first_delivery = 1
    usage: dict = {}
    tool_name, tool_arguments, text = None, "", ""
    try:
        async with client.stream("POST", "/v1/chat/completions", json=body, timeout=httpx.Timeout(3600, connect=10)) as response:
            if response.status_code != 200:
                return {"ok": False, "error": f"HTTP {response.status_code}: {(await response.aread())[:300].decode(errors='replace')}"}
            async for line in response.aiter_lines():
                if not line.startswith("data:") or line.strip() == "data: [DONE]":
                    continue
                event = json.loads(line[5:])
                if event.get("usage"):
                    usage = event["usage"]
                delta = (event.get("choices") or [{}])[0].get("delta") or {}
                for call in delta.get("tool_calls") or []:
                    function = call.get("function") or {}
                    tool_name = function.get("name") or tool_name
                    tool_arguments += function.get("arguments") or ""
                if isinstance(delta.get("content"), str) and len(text) < 20000:
                    text += delta["content"]
                if delta.get("content") or delta.get("reasoning_content") or delta.get("reasoning") or delta.get("tool_calls"):
                    now = time.perf_counter()
                    if first_at is None:
                        first_at = now
                        first_delivery = int((event.get("usage") or {}).get("completion_tokens") or 1)
                    last_at = now
    except (httpx.HTTPError, ValueError) as error:
        return {"ok": False, "error": str(error)}
    completed = time.perf_counter()

    completion = usage.get("completion_tokens")
    prompt = usage.get("prompt_tokens")
    expected = (case or {}).get("expect_tool")
    tool_ok = None
    if expected:
        try:
            tool_ok = tool_name == expected["name"] and json.loads(tool_arguments or "{}") == expected["arguments"]
        except ValueError:
            tool_ok = False
    return {
        "ok": True, "error": None,
        "prompt_tokens": prompt, "completion_tokens": completion,
        "reasoning_tokens": (usage.get("completion_tokens_details") or {}).get("reasoning_tokens"),
        "cached_tokens": (usage.get("prompt_tokens_details") or {}).get("cached_tokens"),
        "ttft_seconds": None if first_at is None else first_at - ingress,
        "decode_tokens_per_second": decode_tokens_per_second(completion, first_delivery, first_at, last_at),
        "end_to_end_tokens_per_second": end_to_end_tokens_per_second(completion, ingress, completed),
        "tool_ok": tool_ok,
        "answer_ok": None if not (case or {}).get("expect_contains") else case["expect_contains"] in text,
    }
