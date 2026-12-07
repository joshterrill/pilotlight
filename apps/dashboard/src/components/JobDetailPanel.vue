<script setup lang="ts">
import { apiPath, type JobDetail } from "@lab/contracts";
import { RouterLink } from "vue-router";
import { useApp } from "../app-context.ts";
import { usePolling } from "../composables/usePolling.ts";
import { fmtDuration, fmtText, humanize, shortSha } from "../lib/format.ts";
import { jobTone } from "../lib/tones.ts";
import JobProgress from "./JobProgress.vue";
import DataState from "./ui/DataState.vue";
import Field from "./ui/Field.vue";
import StatePill from "./ui/StatePill.vue";

/** Mount with `:key="jobId"` so each job gets its own poller. */
const props = defineProps<{ jobId: string }>();
defineEmits<{ close: [] }>();

const ctx = useApp();
const detail = usePolling<JobDetail>(`job:${props.jobId}`, (signal) => ctx.api.get(apiPath.job(props.jobId), { signal }));

const LEVEL_CLASS = { info: "", warning: "text-amber-700 dark:text-amber-300", error: "text-red-700 dark:text-red-300" } as const;
</script>

<template>
  <section class="card" aria-labelledby="job-detail-title" data-testid="job-detail">
    <div class="mb-3 flex items-center justify-between gap-2">
      <h2 id="job-detail-title" class="card-title mb-0">Job {{ jobId }}</h2>
      <button type="button" class="btn py-1 text-xs" data-testid="job-detail-close" @click="$emit('close')">Close</button>
    </div>

    <DataState :has-data="detail.data.value !== null" :loading="detail.loading.value" :error="detail.error.value" @retry="detail.refresh()">
      <template v-if="detail.data.value">
        <dl class="grid gap-x-8 md:grid-cols-2">
          <Field label="Type">{{ humanize(detail.data.value.type) }}</Field>
          <Field label="State"><StatePill :value="humanize(detail.data.value.state)" :tone="jobTone(detail.data.value.state)" /></Field>
          <Field label="Owner">{{ detail.data.value.owner }}</Field>
          <Field label="Model">
            {{ fmtText(detail.data.value.repo_id) }}
            <template v-if="detail.data.value.revision"> @ {{ shortSha(detail.data.value.revision) }}</template>
          </Field>
          <Field label="Profile">{{ fmtText(detail.data.value.profile_id) }}</Field>
          <Field label="Created">{{ ctx.fmtTime(detail.data.value.created_at) }}</Field>
          <Field label="Started">{{ ctx.fmtTime(detail.data.value.started_at) }}</Field>
          <Field label="Finished">{{ ctx.fmtTime(detail.data.value.finished_at) }}</Field>
          <Field label="Duration">{{ fmtDuration(detail.data.value.duration_seconds) }}</Field>
          <Field label="Progress"><JobProgress :progress="detail.data.value.progress" /></Field>
        </dl>
        <p v-if="detail.data.value.error" class="mt-3 rounded-md bg-red-50 p-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          {{ detail.data.value.error.message }} ({{ detail.data.value.error.code }})
        </p>

        <h3 class="mt-4 mb-2 text-sm font-semibold">Timeline</h3>
        <p v-if="detail.data.value.events.length === 0" class="muted text-sm">No events recorded yet.</p>
        <ol v-else class="mono space-y-1 text-xs" data-testid="job-events">
          <li v-for="event in detail.data.value.events" :key="event.seq" :class="LEVEL_CLASS[event.level]">
            <span class="muted">#{{ event.seq }} {{ ctx.fmtTime(event.at) }} [{{ event.level }}]</span> {{ event.message }}
          </li>
        </ol>
        <p class="muted mt-3 text-xs">Service-level output for this job is on the <RouterLink class="underline" to="/logs">Logs page</RouterLink>.</p>
      </template>
    </DataState>
  </section>
</template>
