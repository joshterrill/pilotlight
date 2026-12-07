<script setup lang="ts">
import type { WorkerStopAccepted } from "@lab/contracts";

defineProps<{ accepted: WorkerStopAccepted }>();
</script>

<template>
  <main class="flex min-h-screen items-center justify-center p-4">
    <div class="card max-w-xl border-l-4 border-l-violet-500" role="status" data-testid="worker-offline">
      <h1 class="mb-3 text-xl font-semibold">
        Worker shutting down. Run {{ accepted.restart_command }} from the repository root to restart it.
      </h1>
      <ul class="list-disc space-y-1 pl-5 text-sm">
        <li>This dashboard, OpenCode, the management API and the inference gateway are now going offline. That is expected.</li>
        <li>Workspace data and EBS volumes are intact; EBS storage is still billed while the worker is stopped.</li>
        <li>{{ accepted.gpu_note }}</li>
        <li>This page will not reconnect by itself. Reload it after the start script reports the worker is running.</li>
      </ul>
      <pre class="mono mt-4 rounded-md bg-slate-100 p-3 dark:bg-slate-800"># From the repository root, with the lab's AWS credentials:
{{ accepted.restart_command }}</pre>
    </div>
  </main>
</template>
