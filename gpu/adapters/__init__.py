from adapters.base import EngineAdapter
from adapters.llamacpp.adapter import LlamaCppAdapter
from adapters.sglang.adapter import SglangAdapter
from adapters.vllm.adapter import VllmAdapter

ADAPTERS: dict[str, EngineAdapter] = {
    "vllm": VllmAdapter(),
    "sglang": SglangAdapter(),
    "llamacpp": LlamaCppAdapter(),
}
