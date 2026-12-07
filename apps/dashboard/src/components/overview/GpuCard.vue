<script setup lang="ts">
import type { GpuMetricsResponse } from "@lab/contracts";
import { computed } from "vue";
import { useApp } from "../../app-context.ts";
import { fmtBytes, fmtBytesPerSecond, fmtCount, fmtNumber, fmtPercent, fmtText } from "../../lib/format.ts";
import Field from "../ui/Field.vue";

const props = defineProps<{ metrics: GpuMetricsResponse | null }>();
const ctx = useApp();

const sample = computed(() => props.metrics?.current ?? null);
const live = computed(() => props.metrics?.live === true && !props.metrics.stale);
</script>

<template>
  <section class="card" aria-labelledby="gpu-card-title">
    <div class="mb-3 flex items-center justify-between gap-2">
      <h2 id="gpu-card-title" class="card-title mb-0">GPU and host</h2>
      <span
        v-if="sample"
        class="rounded-full px-2 py-0.5 text-xs font-semibold"
        :class="live ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100' : 'bg-amber-400 text-amber-950'"
        data-testid="gpu-sample-source"
        >{{ live ? "Live" : "Last known values — not live" }}</span
      >
    </div>

    <p v-if="!sample" class="muted text-sm" data-testid="gpu-no-sample">
      No current GPU sample. The GPU is not running or has not reported yet; nothing is shown rather than stale readings.
    </p>

    <template v-else>
      <p class="muted mb-2 text-xs">Sampled {{ ctx.fmtTime(sample.sampled_at) }} · boot {{ sample.boot_id.slice(0, 8) }} · sample #{{ sample.sequence }}</p>

      <div v-for="device in sample.devices" :key="device.index" class="mb-4">
        <h3 class="text-sm font-semibold">GPU {{ device.index }} · {{ fmtText(device.name) }}</h3>
        <dl class="grid gap-x-6 sm:grid-cols-2">
          <Field label="Identifier"><span class="mono">{{ fmtText(device.uuid) }}</span></Field>
          <Field label="Driver">{{ fmtText(device.driver_version) }}</Field>
          <Field label="CUDA (driver-supported)" hint="Compatibility version, not an installed toolkit">{{ fmtText(device.cuda_driver_version) }}</Field>
          <Field label="Compute capability">{{ fmtText(device.compute_capability) }}</Field>
          <Field label="VRAM used / total">{{ fmtBytes(device.memory_used_bytes) }} / {{ fmtBytes(device.memory_total_bytes) }}</Field>
          <Field label="VRAM free">{{ fmtBytes(device.memory_free_bytes) }}</Field>
          <Field label="GPU utilization">{{ fmtPercent(device.gpu_utilization_percent) }}</Field>
          <Field label="Memory controller utilization">{{ fmtPercent(device.memory_utilization_percent) }}</Field>
          <Field label="Temperature">{{ fmtNumber(device.temperature_celsius, "°C", 0) }}</Field>
          <Field label="Power draw / limit">{{ fmtNumber(device.power_watts, "W") }} / {{ fmtNumber(device.power_limit_watts, "W", 0) }}</Field>
          <Field label="Fan">{{ fmtPercent(device.fan_percent, 0) }}</Field>
          <Field label="Clocks (graphics / memory)">
            {{ fmtNumber(device.clock_graphics_mhz, "MHz", 0) }} / {{ fmtNumber(device.clock_memory_mhz, "MHz", 0) }}
          </Field>
          <Field label="Uncorrected ECC errors">{{ fmtCount(device.ecc_errors_uncorrected) }}</Field>
          <Field label="PCIe TX / RX">
            {{ fmtBytesPerSecond(device.pcie_tx_bytes_per_second) }} / {{ fmtBytesPerSecond(device.pcie_rx_bytes_per_second) }}
          </Field>
        </dl>
      </div>
      <p v-if="sample.devices.length === 0" class="muted mb-3 text-sm">The sampler reported no GPU devices.</p>

      <h3 class="text-sm font-semibold">GPU host</h3>
      <dl class="grid gap-x-6 sm:grid-cols-2">
        <Field label="CPU">{{ fmtPercent(sample.host.cpu_percent) }}</Field>
        <Field label="RAM used / total">{{ fmtBytes(sample.host.memory_used_bytes) }} / {{ fmtBytes(sample.host.memory_total_bytes) }}</Field>
        <Field label="Swap used">{{ fmtBytes(sample.host.swap_used_bytes) }}</Field>
        <Field label="Model host RAM (engine)">{{ fmtBytes(sample.engine.host_ram_used_bytes) }}</Field>
        <Field v-for="disk in sample.host.disks" :key="disk.mount" :label="`Disk ${disk.mount}`">
          {{ fmtBytes(disk.used_bytes) }} / {{ fmtBytes(disk.total_bytes) }}
        </Field>
      </dl>

      <ul v-if="sample.errors.length > 0" class="mt-3 list-disc pl-5 text-xs text-amber-700 dark:text-amber-300">
        <li v-for="(message, index) in sample.errors" :key="index">Sampler: {{ message }}</li>
      </ul>
      <p class="muted mt-3 text-xs">N/A means the sensor or counter is not exposed on this hardware; it is not a zero reading.</p>
    </template>
  </section>
</template>
