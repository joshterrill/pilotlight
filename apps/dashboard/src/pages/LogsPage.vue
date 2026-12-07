<script setup lang="ts">
import { API, GPU_LOG_SERVICES, LOG_SERVICES, type LogLine, type LogsResponse } from "@lab/contracts";
import { computed, onMounted, ref, watch } from "vue";
import { describeError } from "../api/client.ts";
import { useApp } from "../app-context.ts";

const LIMIT = 200;
const LEVELS = ["debug", "info", "warning", "error"] as const;
const LEVEL_CLASS: Record<LogLine["level"], string> = {
  debug: "text-slate-500",
  info: "",
  warning: "text-amber-700 dark:text-amber-300",
  error: "text-red-700 dark:text-red-300",
};

const ctx = useApp();
const service = ref<(typeof LOG_SERVICES)[number]>(LOG_SERVICES[0]);
const level = ref<"" | (typeof LEVELS)[number]>("");

const meta = ref<Pick<LogsResponse, "source" | "cached_at" | "service"> | null>(null);
const lines = ref<LogLine[]>([]);
const cursor = ref<string | null>(null);
const error = ref<string | null>(null);
const loading = ref(false);
let sequence = 0;

const isGpuService = computed(() => (GPU_LOG_SERVICES as readonly string[]).includes(service.value));

async function load(more: boolean) {
  const current = ++sequence;
  loading.value = true;
  error.value = null;
  try {
    const page = await ctx.api.get<LogsResponse>(API.logs, {
      query: { service: service.value, level: level.value, cursor: more ? cursor.value : undefined, limit: LIMIT },
    });
    if (current !== sequence) return;
    meta.value = { source: page.source, cached_at: page.cached_at, service: page.service };
    lines.value = more ? [...lines.value, ...page.lines] : page.lines;
    cursor.value = page.next_cursor;
  } catch (failure) {
    if (current === sequence) error.value = describeError(failure);
  } finally {
    if (current === sequence) loading.value = false;
  }
}

onMounted(() => void load(false));
watch([service, level], () => void load(false));
</script>

<template>
  <div class="space-y-4">
    <h1 class="text-xl font-semibold">Logs</h1>

    <div class="card flex flex-wrap items-end gap-3">
      <div>
        <label class="label" for="logs-service">Service</label>
        <select id="logs-service" v-model="service" class="input w-auto" data-testid="logs-service">
          <option v-for="name in LOG_SERVICES" :key="name" :value="name">{{ name }}</option>
        </select>
      </div>
      <div>
        <label class="label" for="logs-level">Minimum level</label>
        <select id="logs-level" v-model="level" class="input w-auto" data-testid="logs-level">
          <option value="">All levels</option>
          <option v-for="name in LEVELS" :key="name" :value="name">{{ name }}</option>
        </select>
      </div>
      <button type="button" class="btn" data-testid="logs-refresh" :disabled="loading" @click="load(false)">{{ loading ? "Loading…" : "Reload" }}</button>
      <span
        v-if="meta"
        data-testid="logs-source"
        class="rounded-full px-2 py-0.5 text-xs font-semibold"
        :class="meta.source === 'live' ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100' : 'bg-amber-400 text-amber-950'"
        >{{ meta.source === "live" ? "Live" : `Cached copy from ${ctx.fmtTime(meta.cached_at)} — not live` }}</span
      >
      <p class="muted w-full text-xs">
        Up to {{ LIMIT }} lines per request, secrets redacted on the host.
        <template v-if="isGpuService">GPU logs are served from the worker's cache while the GPU is stopped; reading them never starts it.</template>
      </p>
    </div>

    <p v-if="error" role="alert" class="card border-red-300 text-sm text-red-800 dark:border-red-900 dark:text-red-200">Could not load logs: {{ error }}</p>

    <section v-if="meta" class="card" aria-labelledby="logs-title">
      <h2 id="logs-title" class="card-title">{{ meta.service }}</h2>
      <p v-if="lines.length === 0" class="muted text-sm">No log lines for this service and level.</p>
      <!-- Text interpolation only: log content is untrusted and is never interpreted as HTML. -->
      <ol v-else class="mono space-y-0.5 overflow-x-auto text-xs" data-testid="logs-lines">
        <li v-for="(line, index) in lines" :key="index" class="whitespace-pre-wrap" :class="LEVEL_CLASS[line.level]">
          <span class="muted">{{ ctx.fmtTime(line.at) }} [{{ line.level }}]</span> {{ line.message }}
        </li>
      </ol>
      <button v-if="cursor" type="button" class="btn mt-3" data-testid="logs-more" :disabled="loading" @click="load(true)">Load older lines</button>
    </section>
  </div>
</template>
