from __future__ import annotations

import csv
import io
import subprocess

from .clock import iso

_SMI_FIELDS = ("index", "name", "uuid", "driver_version", "memory.total", "memory.used", "memory.free",
               "utilization.gpu", "utilization.memory", "temperature.gpu", "power.draw", "power.limit", "fan.speed")
_MIB = 1024 * 1024


def empty_device(index: int) -> dict:
    return {
        "index": index, "name": None, "uuid": None, "driver_version": None, "cuda_driver_version": None,
        "compute_capability": None, "memory_total_bytes": None, "memory_used_bytes": None, "memory_free_bytes": None,
        "gpu_utilization_percent": None, "memory_utilization_percent": None, "temperature_celsius": None,
        "power_watts": None, "power_limit_watts": None, "fan_percent": None, "clock_graphics_mhz": None,
        "clock_memory_mhz": None, "ecc_errors_uncorrected": None, "pcie_tx_bytes_per_second": None,
        "pcie_rx_bytes_per_second": None,
    }


class NvmlReader:
    def __init__(self) -> None:
        self._nvml = None
        try:
            import pynvml

            pynvml.nvmlInit()
            self._nvml = pynvml
        except Exception as error:
            self._init_error = f"nvml unavailable: {error}"

    def read(self) -> tuple[list[dict], list[str]]:
        if self._nvml is None:
            return read_nvidia_smi(self._init_error)
        nvml, devices, errors = self._nvml, [], []

        def optional(call, *args, scale: float = 1.0):
            try:
                value = call(*args)
            except nvml.NVMLError:
                return None
            return value * scale if isinstance(value, int | float) else value

        def text(value) -> str | None:
            return value.decode() if isinstance(value, bytes) else value

        try:
            driver = text(optional(nvml.nvmlSystemGetDriverVersion))
            cuda = optional(nvml.nvmlSystemGetCudaDriverVersion)
            for index in range(nvml.nvmlDeviceGetCount()):
                handle = nvml.nvmlDeviceGetHandleByIndex(index)
                device = empty_device(index)
                memory = optional(nvml.nvmlDeviceGetMemoryInfo, handle)
                utilization = optional(nvml.nvmlDeviceGetUtilizationRates, handle)
                capability = optional(nvml.nvmlDeviceGetCudaComputeCapability, handle)
                device.update({
                    "name": text(optional(nvml.nvmlDeviceGetName, handle)),
                    "uuid": text(optional(nvml.nvmlDeviceGetUUID, handle)),
                    "driver_version": driver,
                    "cuda_driver_version": None if cuda is None else f"{int(cuda) // 1000}.{int(cuda) % 1000 // 10}",
                    "compute_capability": None if not capability else f"{capability[0]}.{capability[1]}",
                    "memory_total_bytes": getattr(memory, "total", None),
                    "memory_used_bytes": getattr(memory, "used", None),
                    "memory_free_bytes": getattr(memory, "free", None),
                    "gpu_utilization_percent": getattr(utilization, "gpu", None),
                    "memory_utilization_percent": getattr(utilization, "memory", None),
                    "temperature_celsius": optional(nvml.nvmlDeviceGetTemperature, handle, nvml.NVML_TEMPERATURE_GPU),
                    "power_watts": optional(nvml.nvmlDeviceGetPowerUsage, handle, scale=0.001),
                    "power_limit_watts": optional(nvml.nvmlDeviceGetEnforcedPowerLimit, handle, scale=0.001),
                    "fan_percent": optional(nvml.nvmlDeviceGetFanSpeed, handle),
                    "clock_graphics_mhz": optional(nvml.nvmlDeviceGetClockInfo, handle, nvml.NVML_CLOCK_GRAPHICS),
                    "clock_memory_mhz": optional(nvml.nvmlDeviceGetClockInfo, handle, nvml.NVML_CLOCK_MEM),
                    "ecc_errors_uncorrected": optional(
                        nvml.nvmlDeviceGetTotalEccErrors, handle,
                        nvml.NVML_MEMORY_ERROR_TYPE_UNCORRECTED, nvml.NVML_VOLATILE_ECC),
                    "pcie_tx_bytes_per_second": optional(
                        nvml.nvmlDeviceGetPcieThroughput, handle, nvml.NVML_PCIE_UTIL_TX_BYTES, scale=1024.0),
                    "pcie_rx_bytes_per_second": optional(
                        nvml.nvmlDeviceGetPcieThroughput, handle, nvml.NVML_PCIE_UTIL_RX_BYTES, scale=1024.0),
                })
                devices.append(device)
        except Exception as error:
            errors.append(f"nvml read failed: {error}")
        return devices, errors


def read_nvidia_smi(reason: str | None = None) -> tuple[list[dict], list[str]]:
    errors = [reason] if reason else []
    try:
        output = subprocess.run(
            ["nvidia-smi", f"--query-gpu={','.join(_SMI_FIELDS)}", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10, check=True).stdout
    except (OSError, subprocess.SubprocessError) as error:
        return [], [*errors, f"nvidia-smi unavailable: {error}"]
    return parse_nvidia_smi_csv(output), errors


def _number(raw: dict[str, str], key: str, scale: float = 1.0) -> float | None:
    try:
        return float(raw[key]) * scale  # "[N/A]" / "[Not Supported]" fall through to None
    except ValueError:
        return None


def parse_nvidia_smi_csv(output: str) -> list[dict]:
    devices = []
    for row in csv.reader(io.StringIO(output), skipinitialspace=True):
        if len(row) != len(_SMI_FIELDS):
            continue
        raw = dict(zip(_SMI_FIELDS, (cell.strip() for cell in row), strict=True))
        index = _number(raw, "index")
        if index is None:
            continue
        device = empty_device(int(index))
        device.update({
            "name": raw["name"] or None, "uuid": raw["uuid"] or None, "driver_version": raw["driver_version"] or None,
            "memory_total_bytes": _number(raw, "memory.total", _MIB), "memory_used_bytes": _number(raw, "memory.used", _MIB),
            "memory_free_bytes": _number(raw, "memory.free", _MIB), "gpu_utilization_percent": _number(raw, "utilization.gpu"),
            "memory_utilization_percent": _number(raw, "utilization.memory"),
            "temperature_celsius": _number(raw, "temperature.gpu"), "power_watts": _number(raw, "power.draw"),
            "power_limit_watts": _number(raw, "power.limit"), "fan_percent": _number(raw, "fan.speed"),
        })
        devices.append(device)
    return devices


def read_host(models_root: str) -> tuple[dict, list[str]]:
    import psutil

    errors: list[str] = []
    disks = []
    for mount in ("/", models_root):
        try:
            usage = psutil.disk_usage(mount)
            disks.append({"mount": mount, "total_bytes": usage.total, "used_bytes": usage.used})
        except OSError as error:
            errors.append(f"disk {mount}: {error}")
    memory, swap = psutil.virtual_memory(), psutil.swap_memory()
    return {"cpu_percent": psutil.cpu_percent(interval=None), "memory_total_bytes": memory.total,
            "memory_used_bytes": memory.total - memory.available, "swap_used_bytes": swap.used, "disks": disks}, errors


def counter_rate(previous: float | None, current: float | None, seconds: float) -> float | None:
    if previous is None or current is None or seconds <= 0 or current < previous:
        return None
    return (current - previous) / seconds


class Sampler:
    def __init__(self, sup, gpu_reader=None, host_reader=read_host) -> None:
        self._sup = sup
        self._gpu = gpu_reader or NvmlReader()
        self._host = host_reader
        self._sequence = 0
        self._previous: tuple[float, object] | None = None

    async def sample(self) -> dict:
        sup = self._sup
        self._sequence += 1
        devices, errors = self._gpu.read()
        host, host_errors = self._host(sup.settings.models_root)
        leases = sup.ledger.active()

        engine = {"profile_id": sup.loaded.profile.id if sup.loaded else None, "decode_tokens_per_second": None,
                  "ttft_seconds": None, "running_requests": sum(lease.kind == "inference" for lease in leases),
                  "queued_requests": 0, "cache_reuse_ratio": None, "speculative_acceptance_ratio": None,
                  "host_ram_used_bytes": None}
        if sup.loaded is not None:
            metrics = await sup.adapter(sup.loaded.profile).metrics(sup.client)
            now = sup.clock.monotonic()
            engine["queued_requests"] = metrics.queued_requests or 0
            if self._previous is not None:
                then, before = self._previous
                tokens = counter_rate(before.generation_tokens_total, metrics.generation_tokens_total, now - then)
                engine["decode_tokens_per_second"] = tokens or None  # no tokens in the window is a gap, not zero
                count = counter_rate(before.ttft_seconds_count, metrics.ttft_seconds_count, 1.0)
                total = counter_rate(before.ttft_seconds_sum, metrics.ttft_seconds_sum, 1.0)
                engine["ttft_seconds"] = total / count if count and total is not None else None
                hits = counter_rate(before.cache_hits_total, metrics.cache_hits_total, 1.0)
                queries = counter_rate(before.cache_queries_total, metrics.cache_queries_total, 1.0)
                engine["cache_reuse_ratio"] = hits / queries if queries and hits is not None else None
                accepted = counter_rate(before.spec_accepted_total, metrics.spec_accepted_total, 1.0)
                drafted = counter_rate(before.spec_draft_total, metrics.spec_draft_total, 1.0)
                engine["speculative_acceptance_ratio"] = accepted / drafted if drafted and accepted is not None else None
            self._previous = (now, metrics)
        else:
            self._previous = None

        return {"sampled_at": iso(sup.clock.utc()), "boot_id": sup.clock.boot_id(), "sequence": self._sequence,
                "devices": devices, "host": host, "engine": engine,
                "idle": {"remaining_seconds": sup.ledger.idle_remaining()}, "errors": [*errors, *host_errors]}
