<script setup lang="ts">
import uPlot from "uplot";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useApp } from "../../app-context.ts";
import { NA } from "../../lib/format.ts";
import { latestValue, toPlotData, type Series } from "../../lib/plot.ts";

const props = withDefaults(
  defineProps<{
    title: string;
    t: readonly number[];
    series: readonly { label: string; values: Series }[];
    unit: string;
    scale?: number;
  }>(),
  { scale: 1 },
);

const ctx = useApp();
const host = ref<HTMLElement | null>(null);
let plot: uPlot | null = null;
let observer: ResizeObserver | null = null;

const COLORS = ["#0ea5e9", "#f59e0b", "#10b981"];
const HEIGHT = 150;

const data = computed(() =>
  toPlotData(
    props.t,
    props.series.map((s) => s.values),
    props.series.map(() => props.scale),
  ),
);
const hasPoints = computed(() => props.series.some((s) => latestValue(s.values) !== null));

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const summary = computed(() =>
  props.series
    .map((s) => {
      const latest = latestValue(s.values);
      return `${s.label}: ${latest === null ? NA : `${number.format(latest * props.scale)} ${props.unit}`}`;
    })
    .join(" · "),
);

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#64748b";
}

function build() {
  plot?.destroy();
  plot = null;
  if (!host.value) return;
  const axis = cssVar("--chart-axis");
  const grid = cssVar("--chart-grid");
  const zone = ctx.state.timeMode === "utc" ? "UTC" : (ctx.state.timeZone ?? undefined);
  plot = new uPlot(
    {
      width: Math.max(host.value.clientWidth, 200),
      height: HEIGHT,
      legend: { show: false },
      cursor: { y: false },
      tzDate: zone ? (ts) => uPlot.tzDate(new Date(ts * 1000), zone) : undefined,
      scales: { x: { time: true } },
      series: [{}, ...props.series.map((s, i) => ({ label: s.label, stroke: COLORS[i % COLORS.length], width: 1.5, spanGaps: false, points: { show: false } }))],
      axes: [
        { stroke: axis, grid: { stroke: grid, width: 1 }, ticks: { stroke: grid } },
        { stroke: axis, grid: { stroke: grid, width: 1 }, ticks: { stroke: grid }, size: 52 },
      ],
    },
    data.value as uPlot.AlignedData,
    host.value,
  );
}

onMounted(() => {
  build();
  if (typeof ResizeObserver === "undefined" || !host.value) return;
  observer = new ResizeObserver(() => {
    if (plot && host.value) plot.setSize({ width: Math.max(host.value.clientWidth, 200), height: HEIGHT });
  });
  observer.observe(host.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  plot?.destroy();
});

watch(data, (next) => plot?.setData(next as uPlot.AlignedData));
watch(
  () => [ctx.state.theme, ctx.state.timeMode, ctx.state.timeZone, props.series.length],
  () => build(),
  { flush: "post" },
);
</script>

<template>
  <figure class="min-w-0" role="group" :aria-label="`${title} (${unit}). ${summary}`">
    <figcaption class="mb-1 flex items-baseline justify-between gap-2 text-xs">
      <span class="font-semibold">{{ title }} <span class="muted font-normal">({{ unit }})</span></span>
      <span class="muted tabular-nums">{{ summary }}</span>
    </figcaption>
    <div class="relative">
      <div ref="host" aria-hidden="true"></div>
      <p v-if="!hasPoints" class="muted absolute inset-0 flex items-center justify-center text-xs">No samples in this window</p>
    </div>
  </figure>
</template>
