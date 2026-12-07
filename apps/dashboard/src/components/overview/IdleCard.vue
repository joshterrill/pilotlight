<script setup lang="ts">
import type { StatusResponse } from "@lab/contracts";
import { computed } from "vue";
import { useApp } from "../../app-context.ts";
import { idleRemainingSeconds } from "../../lib/countdown.ts";
import { fmtDuration, humanize } from "../../lib/format.ts";
import Field from "../ui/Field.vue";

const props = withDefaults(
  defineProps<{
    status: StatusResponse;
    receivedAt: number | null;
    stale?: boolean;
  }>(),
  { stale: false },
);
const ctx = useApp();

const remaining = computed(() =>
  props.receivedAt === null ? null : idleRemainingSeconds(props.status, props.receivedAt, ctx.nowMs.value),
);
const running = computed(() => props.status.ec2_state === "running");
</script>

<template>
  <section class="card" aria-labelledby="idle-title">
    <h2 id="idle-title" class="card-title">GPU idle shutdown</h2>

    <div v-if="remaining !== null" class="mb-3">
      <p class="muted text-xs">Stops itself in</p>
      <p class="text-3xl font-semibold tabular-nums" data-testid="idle-countdown" aria-live="off">{{ fmtDuration(remaining) }}</p>
      <p v-if="stale" data-testid="idle-stale" class="mt-1 text-xs font-semibold text-amber-700 dark:text-amber-300">
        Not updating: this is projected from the last observation and may no longer match the GPU.
      </p>
      <p v-if="remaining === 0" class="muted mt-1 text-xs">
        Cutoff reached. The GPU decides and powers itself off on its next watchdog tick; AWS can take a few minutes to report
        <code>stopped</code>.
      </p>
    </div>

    <dl>
      <Field label="Policy">{{ status.idle.timeout_seconds }} seconds without qualifying work</Field>
      <Field label="Timer state">
        <span data-testid="idle-reason">{{ humanize(status.idle.reason) }}</span>
      </Field>
      <Field label="Work on the GPU">
        {{ status.active_requests }} active · {{ status.queued_requests }} queued · {{ status.active_jobs.length }} jobs
      </Field>
      <Field label="Last qualifying work ended">{{ ctx.fmtTime(status.idle.last_work_ended_at) }}</Field>
      <Field v-if="running" label="Earliest stop">{{ ctx.fmtTime(status.idle.next_eligible_stop_at) }}</Field>
      <Field v-if="!running" label="Last stop">
        <span data-testid="last-stop">
          <template v-if="status.last_stop">{{ humanize(status.last_stop.reason) }} at {{ ctx.fmtTime(status.last_stop.at) }}</template>
          <template v-else>N/A</template>
        </span>
      </Field>
    </dl>

    <p class="muted mt-3 text-xs">
      Enforced on the GPU instance itself. Viewing or refreshing this page, health checks and metrics never extend it.
    </p>
  </section>
</template>
