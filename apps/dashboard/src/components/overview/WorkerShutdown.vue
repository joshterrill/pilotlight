<script setup lang="ts">
import { API, CONFIRM, WORKER_RESTART_COMMAND, type WorkerStopAccepted, type WorkerStopRequest } from "@lab/contracts";
import { ref } from "vue";
import { useApp } from "../../app-context.ts";
import { useAction } from "../../composables/usePolling.ts";
import ConfirmDialog from "../ui/ConfirmDialog.vue";

const ctx = useApp();
const action = useAction();
const open = ref(false);

function show() {
  action.clear();
  open.value = true;
}

async function confirm() {
  const accepted = await action.run(() =>
    ctx.api.post<WorkerStopAccepted>(API.workerStop, { confirm: CONFIRM.stopWorker } satisfies WorkerStopRequest),
  );
  if (accepted) ctx.workerShuttingDown(accepted);
}
</script>

<template>
  <section class="card border-l-4 border-l-violet-500 bg-violet-50/40 dark:bg-violet-950/20" aria-labelledby="worker-controls-title">
    <h2 id="worker-controls-title" class="card-title text-violet-700 dark:text-violet-300">Worker instance (CPU) · this dashboard</h2>
    <p class="text-sm">
      The worker hosts OpenCode, this dashboard, the management API and the inference gateway. It stays on unless you shut it
      down here. This does not start, stop or change the GPU.
    </p>
    <button
      type="button"
      class="btn mt-3 border-violet-600 bg-violet-600 text-white hover:bg-violet-700 dark:border-violet-500 dark:bg-violet-600 dark:hover:bg-violet-500"
      data-testid="worker-shutdown-open"
      @click="show"
    >
      Shut down worker
    </button>

    <ConfirmDialog
      :open="open"
      title="Shut down the worker instance?"
      confirm-label="Shut down worker"
      tone="danger"
      :require-text="CONFIRM.stopWorker"
      :busy="action.pending.value"
      :error="action.error.value"
      @confirm="confirm"
      @cancel="open = false"
    >
      <p>
        This stops the EC2 instance that hosts <strong>OpenCode, this dashboard, the management API and the inference gateway</strong>.
      </p>
      <ul class="list-disc space-y-1 pl-5">
        <li>This dashboard will become unavailable as soon as the worker powers off.</li>
        <li>In-progress agent sessions will end. Saved sessions and workspace files can be resumed later.</li>
        <li>Persistent EBS volumes and saved workspace data remain intact. EBS charges continue while it is stopped.</li>
        <li>The GPU is not touched. If it is running, its own watchdog still stops it after 900 idle seconds.</li>
        <li>If inference, queued requests or jobs are still active, the worker refuses and tells you what to finish first.</li>
      </ul>
      <p>
        To restore access, run <code class="mono font-semibold">{{ WORKER_RESTART_COMMAND }}</code> from the repository root on your
        own machine.
      </p>
    </ConfirmDialog>
  </section>
</template>
