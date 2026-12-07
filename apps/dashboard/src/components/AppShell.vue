<script setup lang="ts">
import { API, type SettingsResponse } from "@lab/contracts";
import { onBeforeUnmount, onMounted } from "vue";
import { RouterLink, RouterView } from "vue-router";
import { useApp } from "../app-context.ts";
import { ec2Tone, modelTone, serviceTone } from "../lib/tones.ts";
import { useStatus } from "../resources.ts";
import { NAV } from "../router.ts";
import MockBanner from "./MockBanner.vue";
import RefreshControl from "./RefreshControl.vue";
import StatePill from "./ui/StatePill.vue";

const ctx = useApp();
const status = useStatus();

const onVisibility = () => ctx.pollers.visibilityChanged();

onMounted(() => {
  document.addEventListener("visibilitychange", onVisibility);
  ctx.api
    .get<SettingsResponse>(API.settings)
    .then((settings) => ctx.applySettings(settings))
    .catch(() => undefined);
});
onBeforeUnmount(() => document.removeEventListener("visibilitychange", onVisibility));
</script>

<template>
  <div class="min-h-screen">
    <a href="#main" class="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-white focus:p-2 focus:text-slate-900">Skip to content</a>
    <MockBanner :mock="status.data.value?.mock === true" />

    <header class="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <div class="mx-auto flex max-w-[1600px] flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2">
        <p class="text-base font-semibold">AI Research Lab</p>

        <div v-if="status.data.value" class="flex flex-wrap items-center gap-2">
          <StatePill label="GPU" :value="status.data.value.ec2_state" :tone="ec2Tone(status.data.value.ec2_state)" data-testid="header-ec2" />
          <StatePill label="Supervisor" :value="status.data.value.service_state" :tone="serviceTone(status.data.value.service_state)" />
          <StatePill label="Model" :value="status.data.value.model_state" :tone="modelTone(status.data.value.model_state)" />
        </div>

        <div class="ml-auto flex flex-wrap items-center gap-3">
          <RefreshControl :received-at="status.receivedAt.value" :stale="status.stale.value" />
          <button
            type="button"
            class="btn py-1 text-xs"
            :aria-pressed="ctx.state.timeMode === 'local'"
            data-testid="time-mode"
            @click="ctx.setTimeMode(ctx.state.timeMode === 'utc' ? 'local' : 'utc')"
          >
            Times: {{ ctx.state.timeMode === "utc" ? "UTC" : "local" }}
          </button>
          <button
            type="button"
            class="btn py-1 text-xs"
            data-testid="theme-toggle"
            @click="ctx.setTheme(ctx.state.theme === 'dark' ? 'light' : 'dark')"
          >
            Theme: {{ ctx.state.theme }}
          </button>
          <span v-if="ctx.state.session" class="muted text-xs" data-testid="identity">
            {{ ctx.state.session.identity }} ({{ ctx.state.session.auth }})
          </span>
          <button v-if="ctx.state.session?.auth === 'password'" type="button" class="btn py-1 text-xs" @click="ctx.signOut()">Sign out</button>
        </div>
      </div>

      <nav aria-label="Primary" class="mx-auto flex max-w-[1600px] gap-1 overflow-x-auto px-3">
        <RouterLink
          v-for="item in NAV"
          :key="item.name"
          :to="item.path"
          class="border-b-2 border-transparent px-3 py-2 text-sm font-medium whitespace-nowrap hover:border-slate-400"
          exact-active-class="border-sky-500! text-sky-700 dark:text-sky-300"
          >{{ item.label }}</RouterLink
        >
      </nav>
    </header>

    <main id="main" class="mx-auto max-w-[1600px] p-4" tabindex="-1">
      <RouterView />
    </main>
  </div>
</template>
