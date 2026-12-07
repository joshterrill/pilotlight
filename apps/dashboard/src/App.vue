<script setup lang="ts">
import { onMounted, watchEffect } from "vue";
import { useApp } from "./app-context.ts";
import AppShell from "./components/AppShell.vue";
import LoginView from "./components/LoginView.vue";
import WorkerOffline from "./components/WorkerOffline.vue";

const ctx = useApp();

onMounted(() => void ctx.bootstrap());
watchEffect(() => document.documentElement.classList.toggle("dark", ctx.state.theme === "dark"));
</script>

<template>
  <WorkerOffline v-if="ctx.state.workerShutdown" :accepted="ctx.state.workerShutdown" />

  <div v-else-if="ctx.state.auth === 'loading'" class="flex min-h-screen items-center justify-center">
    <p class="muted" role="status">Connecting to the worker…</p>
  </div>

  <LoginView v-else-if="ctx.state.auth === 'login'" />

  <div v-else-if="ctx.state.auth === 'error'" class="flex min-h-screen items-center justify-center p-4">
    <div class="card max-w-md" role="alert" data-testid="auth-error">
      <h1 class="mb-2 text-lg font-semibold">The dashboard cannot load</h1>
      <p class="text-sm">{{ ctx.state.authError }}</p>
      <p class="muted mt-2 text-sm">
        If the worker was shut down, run <code class="mono">./start-worker.sh</code> from the repository root, then retry.
      </p>
      <button type="button" class="btn btn-primary mt-4" data-testid="auth-retry" @click="ctx.bootstrap()">Retry</button>
    </div>
  </div>

  <AppShell v-else />
</template>
