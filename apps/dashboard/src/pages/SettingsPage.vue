<script setup lang="ts">
import { API, LIMITS, SettingsUpdate, type SettingsResponse } from "@lab/contracts";
import { computed, onMounted, reactive, ref } from "vue";
import { useApp } from "../app-context.ts";
import DataState from "../components/ui/DataState.vue";
import Field from "../components/ui/Field.vue";
import { useAction, useAsync } from "../composables/usePolling.ts";
import { fmtBool, fmtDuration, fmtText } from "../lib/format.ts";
import { REFRESH_OPTIONS, type RefreshSeconds } from "../lib/prefs.ts";

const ctx = useApp();
const action = useAction();
const saved = ref(false);
const formError = ref<string | null>(null);

const form = reactive({ timezone: "", budgetHard: "", budgetSoft: "", searchProvider: "", keepAlive: 900 });

function adopt(settings: SettingsResponse) {
  form.timezone = settings.timezone;
  form.budgetHard = settings.gpu_budget_hard_limit_usd === null ? "" : String(settings.gpu_budget_hard_limit_usd);
  form.budgetSoft = settings.gpu_budget_soft_thresholds_percent.join(", ");
  form.searchProvider = settings.search_provider;
  form.keepAlive = settings.keep_alive_default_seconds;
  ctx.applySettings(settings);
}

const loaded = useAsync(async () => {
  const settings = await ctx.api.get<SettingsResponse>(API.settings);
  adopt(settings);
  return settings;
});
onMounted(() => void loaded.run());

const SEARCH_PROVIDERS = ["searxng", "tavily", "exa"] as const;
const KEEP_ALIVE_CHOICES = [300, 600, 900, 1800, 2700, 3600];
const keepAliveOptions = computed(() => [...new Set([...KEEP_ALIVE_CHOICES, form.keepAlive])].sort((a, b) => a - b));
const TIMEZONE = new RegExp(SettingsUpdate.properties.timezone.pattern!);

function onRefresh(event: Event) {
  const seconds = Number((event.target as HTMLSelectElement).value);
  const option = REFRESH_OPTIONS.find((o) => o === seconds);
  if (option !== undefined) ctx.setRefreshSeconds(option as RefreshSeconds);
}

function buildUpdate(): SettingsUpdate | string {
  const timezone = form.timezone.trim();
  if (!TIMEZONE.test(timezone)) return "Enter an IANA timezone name such as UTC or America/Los_Angeles.";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    return `"${timezone}" is not a known timezone.`;
  }

  let hard: number | null = null;
  if (String(form.budgetHard).trim() !== "") {
    hard = Number(String(form.budgetHard).trim());
    if (!Number.isFinite(hard) || hard < 1 || hard > 1_000_000) return "Hard GPU budget: enter an amount from 1 to 1,000,000 USD, or leave it empty to disable.";
  }

  const soft = form.budgetSoft
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map(Number);
  if (soft.length > 5 || soft.some((p) => !Number.isInteger(p) || p < 1 || p > 100)) {
    return "Soft alert thresholds: up to five whole percentages from 1 to 100, separated by commas.";
  }

  const provider = SEARCH_PROVIDERS.find((p) => p === form.searchProvider);
  if (!provider) return "Choose a search provider.";

  return {
    refresh_interval_seconds: ctx.state.refreshSeconds,
    timezone,
    gpu_budget_hard_limit_usd: hard,
    gpu_budget_soft_thresholds_percent: soft,
    search_provider: provider,
    keep_alive_default_seconds: form.keepAlive,
  };
}

async function save() {
  saved.value = false;
  action.clear();
  const update = buildUpdate();
  if (typeof update === "string") {
    formError.value = update;
    return;
  }
  formError.value = null;
  const result = await action.run(() => ctx.api.put<SettingsResponse>(API.settings, update));
  if (!result) return;
  loaded.data.value = result;
  adopt(result);
  saved.value = true;
}

const healthText = (healthy: boolean | null) => (healthy === null ? "Unknown" : healthy ? "Healthy" : "Unhealthy");
</script>

<template>
  <div class="space-y-4">
    <h1 class="text-xl font-semibold">Settings</h1>

    <DataState :has-data="loaded.data.value !== null" :loading="loaded.loading.value" :error="loaded.error.value" @retry="loaded.run()">
      <div v-if="loaded.data.value" class="grid gap-4 xl:grid-cols-2">
        <section class="card" aria-labelledby="prefs-title">
          <h2 id="prefs-title" class="card-title">Operator preferences</h2>

          <p
            v-if="loaded.data.value.gpu_budget_hard_limit_usd === null"
            data-testid="budget-unset"
            class="mb-3 rounded-md border border-amber-500 bg-amber-50 p-2 text-sm font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200"
          >
            No hard GPU budget is set. Nothing caps GPU spend except the {{ loaded.data.value.policy.idle_timeout_seconds }}-second idle
            shutdown, which is always on.
          </p>

          <form class="grid gap-3 sm:grid-cols-2" data-testid="settings-form" novalidate @submit.prevent="save">
            <div>
              <label class="label" for="settings-refresh">Dashboard refresh interval</label>
              <select id="settings-refresh" class="input" data-testid="settings-refresh" :value="ctx.state.refreshSeconds" @change="onRefresh">
                <option v-for="seconds in REFRESH_OPTIONS" :key="seconds" :value="seconds">{{ seconds }} seconds</option>
              </select>
              <p class="muted mt-1 text-xs">Applies to this browser at once. It only changes how often this page reads cached state.</p>
            </div>
            <div>
              <label class="label" for="settings-timezone">Timezone for “local” times</label>
              <input id="settings-timezone" v-model="form.timezone" class="input" data-testid="settings-timezone" maxlength="64" autocomplete="off" />
            </div>
            <div>
              <label class="label" for="settings-time-mode">Show times in</label>
              <select
                id="settings-time-mode"
                class="input"
                :value="ctx.state.timeMode"
                @change="ctx.setTimeMode(($event.target as HTMLSelectElement).value === 'local' ? 'local' : 'utc')"
              >
                <option value="utc">UTC</option>
                <option value="local">Local ({{ ctx.state.timeZone ?? "browser zone" }})</option>
              </select>
            </div>
            <div>
              <label class="label" for="settings-theme">Theme</label>
              <select
                id="settings-theme"
                class="input"
                :value="ctx.state.theme"
                @change="ctx.setTheme(($event.target as HTMLSelectElement).value === 'light' ? 'light' : 'dark')"
              >
                <option value="dark">Dark</option>
                <option value="light">Light</option>
              </select>
            </div>
            <div>
              <label class="label" for="settings-budget-hard">Hard GPU budget per month (USD, empty = disabled)</label>
              <input id="settings-budget-hard" v-model="form.budgetHard" class="input" inputmode="decimal" data-testid="settings-budget-hard" />
              <p class="muted mt-1 text-xs">At the limit, new GPU starts, jobs and keep-alive are denied and running work drains. The worker stays on.</p>
            </div>
            <div>
              <label class="label" for="settings-budget-soft">Soft alert thresholds (% of the hard budget)</label>
              <input id="settings-budget-soft" v-model="form.budgetSoft" class="input" data-testid="settings-budget-soft" placeholder="50, 80, 100" />
            </div>
            <div>
              <label class="label" for="settings-search-provider">Web search provider</label>
              <select id="settings-search-provider" v-model="form.searchProvider" class="input" data-testid="settings-search-provider">
                <option v-for="provider in SEARCH_PROVIDERS" :key="provider" :value="provider">{{ provider }}</option>
              </select>
              <p class="muted mt-1 text-xs">Tavily and Exa are optional and need their API key registered as a secret.</p>
            </div>
            <div>
              <label class="label" for="settings-keepalive">Default keep-alive duration (finite)</label>
              <select id="settings-keepalive" v-model.number="form.keepAlive" class="input" data-testid="settings-keepalive">
                <option v-for="seconds in keepAliveOptions" :key="seconds" :value="seconds">{{ fmtDuration(seconds) }}</option>
              </select>
              <p class="muted mt-1 text-xs">Maximum {{ fmtDuration(LIMITS.keepAliveMaxSeconds) }}. There is no permanent keep-alive.</p>
            </div>
            <div class="flex flex-wrap items-center gap-3 sm:col-span-2">
              <button type="submit" class="btn btn-primary" :disabled="action.pending.value">{{ action.pending.value ? "Saving…" : "Save preferences" }}</button>
              <p v-if="saved" role="status" data-testid="settings-saved" class="text-sm text-emerald-700 dark:text-emerald-300">Saved.</p>
              <p v-if="formError" role="alert" data-testid="settings-error" class="text-sm text-red-700 dark:text-red-300">{{ formError }}</p>
              <p v-if="action.error.value" role="alert" class="text-sm text-red-700 dark:text-red-300">{{ action.error.value }}</p>
            </div>
          </form>
        </section>

        <section class="card" aria-labelledby="policy-title">
          <h2 id="policy-title" class="card-title">Deployment policy (read-only)</h2>
          <div data-testid="idle-policy">
            <dl>
              <Field label="GPU idle shutdown">{{ loaded.data.value.policy.idle_timeout_seconds }} seconds without qualifying work</Field>
              <Field label="Environment">{{ loaded.data.value.policy.environment }}</Field>
              <Field label="Wake queue cap">{{ loaded.data.value.policy.wake_queue_cap }} pending requests</Field>
              <Field label="Concurrent inference per user">{{ loaded.data.value.policy.per_user_concurrency }}</Field>
            </dl>
            <p class="muted mt-2 text-xs">
              The idle timeout comes from deployment configuration (<code>gpu_idle_seconds</code> in Terraform) and is enforced on the GPU
              itself. Changing it is an infrastructure change that needs a reviewed plan and explicit approval; it cannot be changed here.
            </p>
          </div>

          <h3 class="mt-4 mb-1 text-sm font-semibold">Secrets (presence only)</h3>
          <dl data-testid="secrets">
            <Field v-for="(present, name) in loaded.data.value.secrets_present" :key="name" :label="String(name)">
              {{ present ? "Present" : "Not set" }}
            </Field>
          </dl>
          <p class="muted mt-1 text-xs">Secret values are never sent to this page. Register or rotate them with <code>./init.sh</code>.</p>
        </section>

        <section class="card" aria-labelledby="version-title">
          <h2 id="version-title" class="card-title">Version and services</h2>
          <dl>
            <Field label="Release">{{ loaded.data.value.version.release }}</Field>
            <Field label="Deployment commit"><span class="mono">{{ fmtText(loaded.data.value.version.commit) }}</span></Field>
            <Field label="Model/runtime catalog"><span class="mono">{{ loaded.data.value.version.catalog_version }}</span></Field>
            <Field v-for="service in loaded.data.value.services" :key="service.name" :label="service.name">
              <span :data-testid="`service-${service.name}`">{{ healthText(service.healthy) }}</span>
            </Field>
          </dl>
        </section>

        <section class="card" aria-labelledby="runbooks-title">
          <h2 id="runbooks-title" class="card-title">Runbooks (in the repository)</h2>
          <ul class="space-y-1 text-sm">
            <li v-for="runbook in loaded.data.value.runbooks" :key="runbook.path">
              {{ runbook.title }} — <code class="mono">{{ runbook.path }}</code>
            </li>
          </ul>
          <p v-if="loaded.data.value.runbooks.length === 0" class="muted text-sm">None listed.</p>
          <p class="muted mt-2 text-xs">Session: {{ ctx.state.session?.identity ?? "N/A" }} via {{ ctx.state.session?.auth ?? "N/A" }} · CSRF protected: {{ fmtBool(ctx.state.session !== null) }}</p>
        </section>
      </div>
    </DataState>
  </div>
</template>
