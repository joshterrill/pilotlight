<script setup lang="ts">
import type { JobProgress } from "@lab/contracts";
import { computed } from "vue";
import { fmtBytes, fmtBytesPerSecond, fmtDuration, humanize } from "../lib/format.ts";

const props = defineProps<{ progress: JobProgress | null }>();

const fraction = computed(() => {
  const p = props.progress;
  if (!p || p.bytes_done === null || p.bytes_total === null || p.bytes_total <= 0) return null;
  return Math.min(1, Math.max(0, p.bytes_done / p.bytes_total));
});

const transferred = computed(() => {
  const p = props.progress;
  if (!p || p.bytes_done === null) return null;
  if (p.bytes_total === null) return `${fmtBytes(p.bytes_done)} transferred (total size unknown)`;
  const percent = fraction.value === null ? "" : ` (${Math.round(fraction.value * 100)}%)`;
  return `${fmtBytes(p.bytes_done)} of ${fmtBytes(p.bytes_total)}${percent}`;
});

const rate = computed(() => {
  const p = props.progress;
  if (!p || p.bytes_done === null) return null;
  const eta = p.eta_seconds === null ? "" : ` · about ${fmtDuration(p.eta_seconds)} left`;
  return `Rate ${fmtBytesPerSecond(p.bytes_per_second)}${eta}`;
});
</script>

<template>
  <span v-if="!progress" class="muted">N/A</span>
  <div v-else class="min-w-40 text-xs" data-testid="job-progress">
    <p v-if="progress.phase" class="font-medium">{{ humanize(progress.phase) }}</p>
    <progress v-if="fraction !== null" class="h-1.5 w-full" :value.attr="fraction" max="1" :aria-label="transferred ?? undefined" />
    <p v-if="transferred" class="tabular-nums">{{ transferred }}</p>
    <p v-if="rate" class="muted tabular-nums">{{ rate }}</p>
  </div>
</template>
