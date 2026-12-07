<script setup lang="ts">
import type { GpuMetricsResponse } from "@lab/contracts";
import { computed } from "vue";
import { useApp } from "../../app-context.ts";
import { METRIC_WINDOWS, type MetricWindow } from "../../lib/prefs.ts";
import TimeSeriesChart from "./TimeSeriesChart.vue";

const props = defineProps<{ metrics: GpuMetricsResponse | null; error: string | null; stale: boolean }>();
const ctx = useApp();

const WINDOW_LABELS: Record<MetricWindow, string> = {
  900: "15 minutes",
  3600: "1 hour",
  21600: "6 hours",
  86400: "24 hours",
  604800: "7 days",
};
const GIB = 1 / 1024 ** 3;

const source = computed(() => {
  if (!props.metrics) return null;
  if (!props.metrics.live) return { text: "Cached history — GPU is not running", tone: "cached" };
  if (props.metrics.stale || props.stale) return { text: "Stale — latest samples are missing", tone: "cached" };
  return { text: "Live", tone: "live" };
});

function onWindow(event: Event) {
  const seconds = Number((event.target as HTMLSelectElement).value);
  const option = METRIC_WINDOWS.find((w) => w === seconds);
  if (option !== undefined) ctx.setMetricWindow(option);
}
</script>

<template>
  <section class="card" aria-labelledby="metrics-title">
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h2 id="metrics-title" class="card-title mb-0">Metrics history</h2>
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span
          v-if="source"
          data-testid="metrics-source"
          class="rounded-full px-2 py-0.5 font-semibold"
          :class="source.tone === 'live' ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100' : 'bg-amber-400 text-amber-950'"
          >{{ source.text }}</span
        >
        <span v-if="metrics" class="muted">Last sample {{ ctx.fmtTime(metrics.last_sample_at) }}</span>
        <label class="sr-only" for="metric-window">History window</label>
        <select id="metric-window" class="input w-auto py-1 text-xs" data-testid="metric-window" :value="ctx.state.metricWindow" @change="onWindow">
          <option v-for="seconds in METRIC_WINDOWS" :key="seconds" :value="seconds">{{ WINDOW_LABELS[seconds] }}</option>
        </select>
      </div>
    </div>

    <p v-if="error && !metrics" role="alert" class="text-sm text-red-700 dark:text-red-300">Could not load metrics: {{ error }}</p>
    <p v-else-if="!metrics" class="muted text-sm">No metrics have been received yet.</p>
    <template v-else>
      <p v-if="error" class="mb-2 text-xs text-amber-700 dark:text-amber-300">Latest update failed ({{ error }}); showing the last data received.</p>
      <h3 class="mb-2 text-sm font-semibold">GPU and inference</h3>
      <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <TimeSeriesChart title="GPU utilization" unit="%" :t="metrics.gpu.t" :series="[{ label: 'Utilization', values: metrics.gpu.gpu_utilization_percent }]" />
        <TimeSeriesChart title="VRAM used" unit="GiB" :scale="GIB" :t="metrics.gpu.t" :series="[{ label: 'VRAM', values: metrics.gpu.memory_used_bytes }]" />
        <TimeSeriesChart title="Power draw" unit="W" :t="metrics.gpu.t" :series="[{ label: 'Power', values: metrics.gpu.power_watts }]" />
        <TimeSeriesChart title="Temperature" unit="°C" :t="metrics.gpu.t" :series="[{ label: 'GPU', values: metrics.gpu.temperature_celsius }]" />
        <TimeSeriesChart
          title="Decode throughput"
          unit="tok/s"
          :t="metrics.gpu.t"
          :series="[{ label: 'Committed tokens', values: metrics.gpu.decode_tokens_per_second }]"
        />
        <TimeSeriesChart title="Time to first token" unit="s" :t="metrics.gpu.t" :series="[{ label: 'TTFT', values: metrics.gpu.ttft_seconds }]" />
        <TimeSeriesChart
          title="Requests"
          unit="count"
          :t="metrics.gpu.t"
          :series="[
            { label: 'Active', values: metrics.gpu.active_requests },
            { label: 'Queued', values: metrics.gpu.queued_requests },
          ]"
        />
      </div>

      <h3 class="mt-5 mb-2 text-sm font-semibold">Worker host</h3>
      <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <TimeSeriesChart title="Worker CPU" unit="%" :t="metrics.worker.t" :series="[{ label: 'CPU', values: metrics.worker.cpu_percent }]" />
        <TimeSeriesChart title="Worker memory" unit="GiB" :scale="GIB" :t="metrics.worker.t" :series="[{ label: 'RAM', values: metrics.worker.memory_used_bytes }]" />
        <TimeSeriesChart title="Worker swap" unit="GiB" :scale="GIB" :t="metrics.worker.t" :series="[{ label: 'Swap', values: metrics.worker.swap_used_bytes }]" />
        <TimeSeriesChart
          title="Worker data disk"
          unit="GiB"
          :scale="GIB"
          :t="metrics.worker.t"
          :series="[{ label: 'Used', values: metrics.worker.data_disk_used_bytes }]"
        />
      </div>
      <p class="muted mt-3 text-xs">Gaps mean no sample was recorded (for example while the GPU was stopped). They are not zeros.</p>
    </template>
  </section>
</template>
