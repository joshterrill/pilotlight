<script setup lang="ts">
import { API, CONFIRM, LIMITS, type GpuStartRequest, type GpuStopRequest, type KeepAliveRequest, type StatusResponse } from "@lab/contracts";
import { computed, ref } from "vue";
import { useApp } from "../../app-context.ts";
import { useAction } from "../../composables/usePolling.ts";
import { liveSeconds } from "../../lib/countdown.ts";
import { fmtDuration, humanize } from "../../lib/format.ts";
import ConfirmDialog from "../ui/ConfirmDialog.vue";

const props = defineProps<{ status: StatusResponse; receivedAt: number | null }>();
const ctx = useApp();
const action = useAction();

type Dialog = "start" | "stop" | "force" | "keepalive";
const dialog = ref<Dialog | null>(null);

const inBounds = (seconds: number) => seconds >= LIMITS.keepAliveMinSeconds && seconds <= LIMITS.keepAliveMaxSeconds;
const keepAliveChoices = computed(() =>
  [...new Set([900, 1800, 2700, 3600, ctx.state.keepAliveDefaultSeconds])].filter(inBounds).sort((a, b) => a - b),
);
const keepAliveSeconds = ref(900);
const keepAliveReason = ref("");

const ec2 = computed(() => props.status.ec2_state);
const wakeInProgress = computed(() => props.status.wake !== null && !["ready", "failed"].includes(props.status.wake.phase));

const startBlocked = computed<string | null>(() => {
  if (wakeInProgress.value) return "A start is already in progress.";
  if (ec2.value === "running") return "The GPU is already running.";
  if (ec2.value === "pending") return "The GPU is starting.";
  if (ec2.value === "stopping") return "The GPU is stopping. It can be started once AWS reports it stopped.";
  if (ec2.value !== "stopped") return `AWS reports the GPU instance as ${ec2.value}.`;
  if (!props.status.budget.can_start) return props.status.budget.reason ?? "Blocked by the GPU budget policy.";
  return null;
});
const stopBlocked = computed<string | null>(() => {
  if (ec2.value !== "running") return "The GPU is not running.";
  if (props.status.service_state === "draining") return "The GPU is already draining and will stop when current work finishes.";
  return null;
});
const forceBlocked = computed<string | null>(() => (ec2.value === "running" ? null : "The GPU is not running."));
const keepAliveBlocked = computed<string | null>(() => {
  if (ec2.value !== "running") return "Keep-alive applies only while the GPU is running.";
  if (props.status.service_state === "draining") return "The GPU is draining.";
  return null;
});

const elapsed = (base: number, direction: "up" | "down") =>
  props.receivedAt === null ? base : liveSeconds(base, props.receivedAt, ctx.nowMs.value, direction);

const wakeElapsed = computed(() => {
  const wake = props.status.wake;
  if (!wake) return null;
  return wakeInProgress.value ? elapsed(wake.elapsed_seconds, "up") : wake.elapsed_seconds;
});
const keepAliveRemaining = computed(() => (props.status.keep_alive ? elapsed(props.status.keep_alive.remaining_seconds, "down") : null));

function open(which: Dialog) {
  action.clear();
  if (which === "keepalive") {
    keepAliveSeconds.value = inBounds(ctx.state.keepAliveDefaultSeconds) ? ctx.state.keepAliveDefaultSeconds : 900;
  }
  dialog.value = which;
}

async function send(request: () => Promise<unknown>) {
  let ok = false;
  await action.run(async () => {
    await request();
    ok = true;
  });
  if (!ok) return;
  dialog.value = null;
  void ctx.pollers.refreshAll();
}

const start = () => send(() => ctx.api.post(API.gpuStart, { confirm_cost: true } satisfies GpuStartRequest));
const stop = () => send(() => ctx.api.post(API.gpuStop, {} satisfies GpuStopRequest));
const forceStop = () => send(() => ctx.api.post(API.gpuStop, { force: true, confirm: CONFIRM.forceStopGpu } satisfies GpuStopRequest));
const keepAlive = () =>
  send(() =>
    ctx.api.put(API.gpuKeepAlive, { duration_seconds: keepAliveSeconds.value, reason: keepAliveReason.value.trim() } satisfies KeepAliveRequest),
  );
const cancelKeepAlive = () => send(() => ctx.api.delete(API.gpuKeepAlive));
</script>

<template>
  <section class="card border-l-4 border-l-sky-500" aria-labelledby="gpu-controls-title">
    <h2 id="gpu-controls-title" class="card-title">GPU instance · lifecycle</h2>

    <div
      v-if="status.wake"
      data-testid="wake-progress"
      role="status"
      class="mb-3 rounded-md border p-2 text-sm"
      :class="status.wake.error ? 'border-red-400 bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100' : 'border-sky-400/50 bg-sky-50 dark:bg-sky-950'"
    >
      <p>
        <span class="font-semibold">Start: {{ humanize(status.wake.phase) }}</span>
        · elapsed {{ fmtDuration(wakeElapsed) }} · began {{ ctx.fmtTime(status.wake.started_at) }}
      </p>
      <p v-if="status.wake.error" class="mt-1">{{ status.wake.error.message }} ({{ status.wake.error.code }})</p>
    </div>

    <div class="grid gap-3 sm:grid-cols-2">
      <div>
        <button type="button" class="btn btn-primary w-full" data-testid="gpu-start" :disabled="startBlocked !== null" @click="open('start')">
          Start GPU
        </button>
        <p v-if="startBlocked" class="muted mt-1 text-xs" data-testid="gpu-start-reason">{{ startBlocked }}</p>
      </div>
      <div>
        <button type="button" class="btn w-full" data-testid="gpu-stop" :disabled="stopBlocked !== null" @click="open('stop')">
          Stop GPU (graceful)
        </button>
        <p v-if="stopBlocked" class="muted mt-1 text-xs" data-testid="gpu-stop-reason">{{ stopBlocked }}</p>
      </div>
    </div>

    <div class="mt-4 border-t border-slate-200 pt-3 dark:border-slate-800">
      <h3 class="mb-2 text-sm font-semibold">Keep-alive (finite)</h3>
      <div v-if="status.keep_alive" class="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p>
          Holding the GPU awake for
          <span class="font-semibold tabular-nums" data-testid="keep-alive-remaining">{{ fmtDuration(keepAliveRemaining) }}</span>
          — {{ status.keep_alive.reason }}
        </p>
        <button type="button" class="btn" data-testid="keep-alive-cancel" :disabled="action.pending.value" @click="cancelKeepAlive">
          Cancel keep-alive
        </button>
      </div>
      <div v-else>
        <button type="button" class="btn" data-testid="keep-alive-open" :disabled="keepAliveBlocked !== null" @click="open('keepalive')">
          Keep GPU awake…
        </button>
        <p class="muted mt-1 text-xs">{{ keepAliveBlocked ?? "Off. The GPU stops itself after 900 seconds without work." }}</p>
      </div>
      <p v-if="action.error.value && dialog === null" role="alert" class="mt-2 text-sm text-red-700 dark:text-red-300">{{ action.error.value }}</p>
    </div>

    <details class="mt-4 border-t border-slate-200 pt-3 text-sm dark:border-slate-800">
      <summary class="cursor-pointer font-semibold">Emergency: force stop</summary>
      <p class="muted mt-2 text-xs">Cancels running work instead of draining it. Use the graceful stop unless the GPU is stuck.</p>
      <button type="button" class="btn btn-danger mt-2" data-testid="gpu-force-stop" :disabled="forceBlocked !== null" @click="open('force')">
        Force stop GPU…
      </button>
      <p v-if="forceBlocked" class="muted mt-1 text-xs">{{ forceBlocked }}</p>
    </details>

    <ConfirmDialog
      :open="dialog === 'start'"
      title="Start the GPU instance?"
      confirm-label="Start GPU"
      :busy="action.pending.value"
      :error="action.error.value"
      @confirm="start"
      @cancel="dialog = null"
    >
      <p>
        Starting the GPU incurs on-demand compute charges for as long as it runs, including boot, model load and idle minutes.
      </p>
      <p>It powers itself off after {{ status.idle.timeout_seconds }} seconds without qualifying work.</p>
      <p class="muted">A stopped instance does not reserve capacity: AWS can refuse the start. That is reported here, not retried forever.</p>
    </ConfirmDialog>

    <ConfirmDialog
      :open="dialog === 'stop'"
      title="Stop the GPU gracefully?"
      confirm-label="Stop GPU"
      :busy="action.pending.value"
      :error="action.error.value"
      @confirm="stop"
      @cancel="dialog = null"
    >
      <p>
        No new work is admitted. {{ status.active_requests }} active request(s) and {{ status.active_jobs.length }} job(s) drain to
        completion, then the GPU powers itself off.
      </p>
      <p class="muted">Downloaded model weights stay on the model volume. AWS can take a few minutes to report the instance as stopped.</p>
    </ConfirmDialog>

    <ConfirmDialog
      :open="dialog === 'force'"
      title="Force stop the GPU?"
      confirm-label="Force stop GPU"
      tone="danger"
      :require-text="CONFIRM.forceStopGpu"
      :busy="action.pending.value"
      :error="action.error.value"
      @confirm="forceStop"
      @cancel="dialog = null"
    >
      <p>
        This cancels running inference, downloads and jobs immediately instead of draining them. In-flight responses are lost;
        partial downloads stay resumable.
      </p>
      <p>{{ status.active_requests }} active request(s), {{ status.queued_requests }} queued, {{ status.active_jobs.length }} job(s) will be interrupted.</p>
    </ConfirmDialog>

    <ConfirmDialog
      :open="dialog === 'keepalive'"
      title="Keep the GPU awake for a fixed time?"
      confirm-label="Start keep-alive"
      :busy="action.pending.value"
      :error="action.error.value"
      :confirm-disabled="keepAliveReason.trim() === ''"
      @confirm="keepAlive"
      @cancel="dialog = null"
    >
      <p>The GPU stays running (and billed) for this long even with no work. It expires on its own; a fresh idle interval then begins.</p>
      <label class="label" for="keep-alive-duration">Duration</label>
      <select id="keep-alive-duration" v-model.number="keepAliveSeconds" class="input" data-testid="keep-alive-duration">
        <option v-for="seconds in keepAliveChoices" :key="seconds" :value="seconds">{{ fmtDuration(seconds) }}</option>
      </select>
      <label class="label mt-2" for="keep-alive-reason">Reason (recorded in the audit log)</label>
      <input id="keep-alive-reason" v-model="keepAliveReason" class="input" data-testid="keep-alive-reason" maxlength="200" />
    </ConfirmDialog>
  </section>
</template>
