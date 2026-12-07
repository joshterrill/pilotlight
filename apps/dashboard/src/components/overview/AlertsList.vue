<script setup lang="ts">
import type { Alert } from "@lab/contracts";
import { useApp } from "../../app-context.ts";

defineProps<{ alerts: Alert[] }>();
const ctx = useApp();

const STYLE: Record<Alert["severity"], string> = {
  critical: "border-red-500 bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100",
  warning: "border-amber-500 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  info: "border-sky-500 bg-sky-50 text-sky-900 dark:bg-sky-950 dark:text-sky-100",
};
</script>

<template>
  <ul v-if="alerts.length > 0" class="space-y-2" aria-label="Active alerts" data-testid="alerts">
    <li v-for="alert in alerts" :key="alert.id" class="rounded-md border-l-4 p-3 text-sm" :class="STYLE[alert.severity]">
      <span class="font-semibold uppercase">{{ alert.severity }}</span> · {{ alert.message }}
      <span class="block text-xs opacity-80">{{ alert.code }} · raised {{ ctx.fmtTime(alert.raised_at) }}</span>
    </li>
  </ul>
</template>
