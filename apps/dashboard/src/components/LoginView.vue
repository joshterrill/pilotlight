<script setup lang="ts">
import { ref } from "vue";
import { useApp } from "../app-context.ts";

const ctx = useApp();
const credential = ref("");
const busy = ref(false);

async function submit() {
  if (busy.value || credential.value.length === 0) return;
  busy.value = true;
  try {
    await ctx.signIn(credential.value);
  } finally {
    busy.value = false;
    credential.value = "";
  }
}
</script>

<template>
  <div class="flex min-h-screen items-center justify-center p-4">
    <form class="card w-full max-w-sm" data-testid="login-form" @submit.prevent="submit">
      <h1 class="mb-1 text-lg font-semibold">AI Research Lab</h1>
      <p class="muted mb-4 text-sm">Sign in with the operator password to continue.</p>
      <label class="label" for="login-credential">Operator password</label>
      <input
        id="login-credential"
        v-model="credential"
        class="input mono"
        type="password"
        data-testid="login-credential"
        autocomplete="current-password"
        minlength="16"
        maxlength="256"
        required
      />
      <p v-if="ctx.state.authError" role="alert" data-testid="login-error" class="mt-2 text-sm text-red-700 dark:text-red-300">
        {{ ctx.state.authError }}
      </p>
      <button type="submit" class="btn btn-primary mt-4 w-full" :disabled="busy">{{ busy ? "Signing in…" : "Sign in" }}</button>
    </form>
  </div>
</template>
