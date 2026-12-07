<script setup lang="ts">
import type { Tone } from "../../lib/tones.ts";

withDefaults(defineProps<{ label?: string; value: string; tone?: Tone }>(), { label: undefined, tone: "neutral" });

const TONES: Record<Tone, string> = {
  ok: "border-emerald-600/40 bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  warn: "border-amber-600/40 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  bad: "border-red-600/40 bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200",
  info: "border-sky-600/40 bg-sky-50 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
  neutral: "border-slate-400/40 bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200",
};
</script>

<template>
  <span class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium" :class="TONES[tone]">
    <span v-if="label" class="opacity-70">{{ label }}</span>
    <span class="font-semibold">{{ value }}</span>
  </span>
</template>
