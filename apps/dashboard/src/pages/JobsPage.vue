<script setup lang="ts">
import { API, apiPath, JOB_STATES, JOB_TYPES, type Job, type JobListResponse } from "@lab/contracts";
import { computed, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { describeError } from "../api/client.ts";
import { useApp } from "../app-context.ts";
import JobDetailPanel from "../components/JobDetailPanel.vue";
import JobProgress from "../components/JobProgress.vue";
import ConfirmDialog from "../components/ui/ConfirmDialog.vue";
import DataState from "../components/ui/DataState.vue";
import StatePill from "../components/ui/StatePill.vue";
import { useAction, usePolling } from "../composables/usePolling.ts";
import { fmtDuration, fmtText, humanize, shortSha } from "../lib/format.ts";
import { jobTone } from "../lib/tones.ts";

const PAGE_SIZE = 50;
const ctx = useApp();

const stateFilter = ref("");
const typeFilter = ref("");
const query = (cursor?: string) => ({ state: stateFilter.value, type: typeFilter.value, cursor, limit: PAGE_SIZE });

const firstPage = usePolling<JobListResponse>("jobs-list", (signal) => ctx.api.get(API.jobs, { signal, query: query() }));

const older = ref<Job[]>([]);
const olderCursor = ref<string | null | undefined>(undefined);
const olderError = ref<string | null>(null);
const loadingOlder = ref(false);

watch([stateFilter, typeFilter], () => {
  older.value = [];
  olderCursor.value = undefined;
  firstPage.restart();
});

const moreCursor = computed(() => (olderCursor.value === undefined ? (firstPage.data.value?.next_cursor ?? null) : olderCursor.value));

async function loadOlder() {
  const cursor = moreCursor.value;
  if (!cursor || loadingOlder.value) return;
  loadingOlder.value = true;
  olderError.value = null;
  try {
    const page = await ctx.api.get<JobListResponse>(API.jobs, { query: query(cursor) });
    older.value = [...older.value, ...page.items];
    olderCursor.value = page.next_cursor;
  } catch (failure) {
    olderError.value = describeError(failure);
  } finally {
    loadingOlder.value = false;
  }
}

type SortKey = "created_at" | "type" | "state" | "duration_seconds";
const sort = ref<{ key: SortKey; ascending: boolean }>({ key: "created_at", ascending: false });
const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "type", label: "Type" },
  { key: "state", label: "State" },
  { key: "created_at", label: "Created" },
  { key: "duration_seconds", label: "Duration" },
];

function toggleSort(key: SortKey) {
  sort.value = sort.value.key === key ? { key, ascending: !sort.value.ascending } : { key, ascending: true };
}
const ariaSort = (key: SortKey) => (sort.value.key !== key ? "none" : sort.value.ascending ? "ascending" : "descending");

const rows = computed(() => {
  const byId = new Map<string, Job>();
  for (const job of [...(firstPage.data.value?.items ?? []), ...older.value]) if (!byId.has(job.job_id)) byId.set(job.job_id, job);
  const { key, ascending } = sort.value;
  return [...byId.values()].sort((a, b) => {
    const left = a[key];
    const right = b[key];
    // Missing durations sort last in either direction.
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
    const order = left < right ? -1 : left > right ? 1 : 0;
    return ascending ? order : -order;
  });
});

const selected = ref<string | null>(null);
const cancelTarget = ref<Job | null>(null);
const cancelAction = useAction();

function askCancel(job: Job) {
  cancelAction.clear();
  cancelTarget.value = job;
}

async function cancel() {
  const job = cancelTarget.value;
  if (!job) return;
  let done = false;
  await cancelAction.run(async () => {
    await ctx.api.post(apiPath.jobCancel(job.job_id));
    done = true;
  });
  if (!done) return;
  cancelTarget.value = null;
  void ctx.pollers.refreshAll();
}

const RETRYABLE = ["failed", "canceled", "interrupted"];
function retryTarget(job: Job) {
  if (!RETRYABLE.includes(job.state)) return null;
  if (job.type === "benchmark") return { path: "/benchmarks", query: job.profile_id ? { profile: job.profile_id } : {} };
  return job.type.startsWith("model_") ? { path: "/models" } : { path: "/" };
}
</script>

<template>
  <div class="space-y-4">
    <h1 class="text-xl font-semibold">Jobs</h1>

    <div class="card flex flex-wrap items-end gap-3">
      <div>
        <label class="label" for="jobs-filter-state">State</label>
        <select id="jobs-filter-state" v-model="stateFilter" class="input w-auto" data-testid="jobs-filter-state">
          <option value="">Any state</option>
          <option v-for="state in JOB_STATES" :key="state" :value="state">{{ humanize(state) }}</option>
        </select>
      </div>
      <div>
        <label class="label" for="jobs-filter-type">Type</label>
        <select id="jobs-filter-type" v-model="typeFilter" class="input w-auto" data-testid="jobs-filter-type">
          <option value="">Any type</option>
          <option v-for="type in JOB_TYPES" :key="type" :value="type">{{ humanize(type) }}</option>
        </select>
      </div>
    </div>

    <DataState
      :has-data="firstPage.data.value !== null"
      :loading="firstPage.loading.value"
      :error="firstPage.error.value"
      :empty="rows.length === 0"
      empty-text="No jobs match. Model downloads, loads, GPU starts/stops and benchmarks appear here."
      @retry="firstPage.refresh()"
    >
      <div class="card overflow-x-auto">
        <table class="table">
          <thead>
            <tr>
              <th v-for="column in COLUMNS" :key="column.key" scope="col" :aria-sort="ariaSort(column.key)">
                <button type="button" class="font-semibold uppercase" :data-testid="`sort-${column.key}`" @click="toggleSort(column.key)">
                  {{ column.label }}
                  <span aria-hidden="true">{{ sort.key === column.key ? (sort.ascending ? "▲" : "▼") : "" }}</span>
                </button>
              </th>
              <th scope="col">Owner</th>
              <th scope="col">Model</th>
              <th scope="col">Progress</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="job in rows" :key="job.job_id" :data-testid="`job-row-${job.job_id}`">
              <td>{{ humanize(job.type) }}</td>
              <td>
                <StatePill :value="humanize(job.state)" :tone="jobTone(job.state)" />
                <span v-if="job.error" class="mt-1 block text-xs text-red-700 dark:text-red-300">{{ job.error.message }}</span>
              </td>
              <td>
                {{ ctx.fmtTime(job.created_at) }}
                <span class="muted block text-xs">started {{ ctx.fmtTime(job.started_at) }}</span>
              </td>
              <td class="tabular-nums">{{ fmtDuration(job.duration_seconds) }}</td>
              <td>{{ job.owner }}</td>
              <td>
                <span class="mono break-all">{{ fmtText(job.repo_id) }}</span>
                <span v-if="job.revision" class="muted mono block text-xs">@ {{ shortSha(job.revision) }}</span>
                <span v-if="job.profile_id" class="muted block text-xs">{{ job.profile_id }}</span>
              </td>
              <td><JobProgress :progress="job.progress" /></td>
              <td>
                <div class="flex flex-wrap gap-1">
                  <button type="button" class="btn py-1 text-xs" :data-testid="`job-open-${job.job_id}`" @click="selected = job.job_id">Details</button>
                  <button v-if="job.cancelable" type="button" class="btn py-1 text-xs" :data-testid="`job-cancel-${job.job_id}`" @click="askCancel(job)">
                    Cancel…
                  </button>
                  <RouterLink v-if="retryTarget(job)" class="btn py-1 text-xs" :data-testid="`job-retry-${job.job_id}`" :to="retryTarget(job)!">
                    Start a new job…
                  </RouterLink>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="mt-3 flex items-center gap-3">
        <button v-if="moreCursor" type="button" class="btn" data-testid="jobs-more" :disabled="loadingOlder" @click="loadOlder">
          {{ loadingOlder ? "Loading…" : "Load older jobs" }}
        </button>
        <p v-if="olderError" role="alert" class="text-sm text-red-700 dark:text-red-300">{{ olderError }}</p>
      </div>
    </DataState>

    <JobDetailPanel v-if="selected" :key="selected" :job-id="selected" @close="selected = null" />

    <ConfirmDialog
      :open="cancelTarget !== null"
      title="Cancel this job?"
      confirm-label="Cancel job"
      tone="danger"
      :busy="cancelAction.pending.value"
      :error="cancelAction.error.value"
      @confirm="cancel"
      @cancel="cancelTarget = null"
    >
      <p v-if="cancelTarget">
        {{ humanize(cancelTarget.type) }} · {{ fmtText(cancelTarget.repo_id) }} ({{ cancelTarget.job_id }}).
      </p>
      <p>
        Cancellation is cooperative: the work stops at a safe point and the state is reconciled. For downloads, partial files are kept so
        the transfer can resume later. A model switch that has not started keeps the current model.
      </p>
    </ConfirmDialog>
  </div>
</template>
