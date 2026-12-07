<script setup lang="ts">
import { computed } from "vue";
import { useApp } from "../app-context.ts";
import { REFRESH_OPTIONS, type RefreshSeconds } from "../lib/prefs.ts";

const props = defineProps<{ receivedAt: number | null; stale: boolean }>();
const ctx = useApp();

const updated = computed(() => (props.receivedAt === null ? "never" : ctx.fmtTime(new Date(props.receivedAt).toISOString())));

function onInterval(event: Event) {
  const seconds = Number((event.target as HTMLSelectElement).value);
  const option = REFRESH_OPTIONS.find((o) => o === seconds);
  if (option !== undefined) ctx.setRefreshSeconds(option as RefreshSeconds);
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-2 text-xs">
    <span v-if="stale" data-testid="stale-badge" class="rounded-full bg-amber-400 px-2 py-0.5 font-semibold text-amber-950" role="status">
      Stale — not updating
    </span>
    <span class="muted" data-testid="last-updated">Updated {{ updated }}</span>
    <select
      class="input w-auto py-1 text-xs"
      data-testid="refresh-interval"
      aria-label="Refresh interval"
      :value="ctx.state.refreshSeconds"
      @change="onInterval"
    >
      <option v-for="seconds in REFRESH_OPTIONS" :key="seconds" :value="seconds">Every {{ seconds }} s</option>
    </select>
    <button type="button" class="btn py-1 text-xs" data-testid="refresh-now" @click="ctx.pollers.refreshAll()">Refresh</button>
  </div>
</template>
