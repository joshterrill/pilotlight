<script setup lang="ts">
import {
  API,
  type CatalogProfile,
  type JobAccepted,
  type ModelLoadRequest,
  type ModelSettingsOverride,
  type StatusResponse,
  type Workspace,
} from "@lab/contracts";
import { computed, reactive, ref } from "vue";
import { useApp } from "../../app-context.ts";
import { useAction } from "../../composables/usePolling.ts";
import { fmtCount } from "../../lib/format.ts";
import ConfirmDialog from "../ui/ConfirmDialog.vue";

const props = defineProps<{ profiles: CatalogProfile[]; status: StatusResponse | null; workspaces: Workspace[] }>();
const emit = defineEmits<{ close: []; queued: [job: JobAccepted] }>();

const ctx = useApp();
const action = useAction();
const profileId = ref(props.profiles[0]?.id ?? "");
const confirmWake = ref(false);

const profile = computed(() => props.profiles.find((p) => p.id === profileId.value) ?? null);
const gpuRunning = computed(() => props.status?.ec2_state === "running");
const loaded = computed(() => props.status?.loaded_model ?? null);

const affected = computed(() => {
  const current = loaded.value?.profile_id;
  if (!current || current === profileId.value) return [];
  return props.workspaces.filter((w) => w.pinned_profile_id === current && w.session_state !== null && w.session_state !== "none");
});

const form = reactive({ context_tokens: "", concurrent_requests: "", speculative_tokens: "", kv_cache_dtype: "", gpu_layers: "" });

const NUMERIC = [
  { key: "context_tokens", label: "Context window (tokens)", min: 4096, max: 1048576 },
  { key: "concurrent_requests", label: "Concurrent requests", min: 1, max: 8 },
  { key: "speculative_tokens", label: "Speculative (MTP) draft tokens, 0 = off", min: 0, max: 4 },
  { key: "gpu_layers", label: "GPU layers (llama.cpp only)", min: 0, max: 999 },
] as const;

const settings = computed<ModelSettingsOverride | string>(() => {
  const out: ModelSettingsOverride = {};
  for (const field of NUMERIC) {
    const raw = String(form[field.key]).trim();
    if (raw === "") continue;
    if (field.key === "gpu_layers" && profile.value?.engine !== "llamacpp") continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < field.min || value > field.max) {
      return `${field.label}: enter a whole number from ${field.min} to ${field.max}.`;
    }
    out[field.key] = value;
  }
  if (form.kv_cache_dtype === "auto" || form.kv_cache_dtype === "fp8") out.kv_cache_dtype = form.kv_cache_dtype;
  return out;
});
const settingsError = computed(() => (typeof settings.value === "string" ? settings.value : null));

const blocked = computed<string | null>(() => {
  if (!profile.value) return "No profile selected.";
  if (!profile.value.enabled) return `Profile ${profile.value.id} is not enabled.`;
  if (settingsError.value) return settingsError.value;
  if (!gpuRunning.value && !confirmWake.value) return "Acknowledge that this starts the paid GPU.";
  return null;
});

async function load() {
  if (!profile.value || typeof settings.value === "string") return;
  const body: ModelLoadRequest = { profile_id: profile.value.id };
  if (Object.keys(settings.value).length > 0) body.settings = settings.value;
  if (!gpuRunning.value) body.confirm_wake = true;
  const job = await action.run(() => ctx.api.post<JobAccepted>(API.modelsLoad, body));
  if (job) emit("queued", job);
}
</script>

<template>
  <ConfirmDialog
    open
    title="Load model"
    confirm-label="Load model"
    :busy="action.pending.value"
    :error="action.error.value"
    :confirm-disabled="blocked !== null"
    @confirm="load"
    @cancel="emit('close')"
  >
    <label class="label" for="load-profile">Profile</label>
    <select id="load-profile" v-model="profileId" class="input" data-testid="load-profile">
      <option v-for="p in profiles" :key="p.id" :value="p.id">{{ p.id }} · {{ p.engine }}{{ p.enabled ? "" : " (not enabled)" }}</option>
    </select>

    <template v-if="profile">
      <p class="muted text-xs">
        {{ profile.repo_id }} · quantization {{ profile.quantization ?? "N/A" }} · default context
        {{ fmtCount(profile.limits.context_default) }} tokens, verified max
        {{ profile.limits.context_verified_max === null ? "not measured" : `${fmtCount(profile.limits.context_verified_max)} tokens` }}
      </p>
      <ul v-if="profile.blockers.length > 0" class="list-disc pl-5 text-red-700 dark:text-red-300">
        <li v-for="blocker in profile.blockers" :key="blocker">{{ blocker }}</li>
      </ul>
    </template>

    <p>
      One model is active at a time. Loading closes admission, lets requests already running drain, stops the current engine and
      starts the new one. If the new model fails to start, the previous one is restored once and the error is shown.
    </p>

    <div v-if="loaded && loaded.profile_id !== profileId" class="rounded-md border border-amber-500/50 bg-amber-50 p-2 dark:bg-amber-950" data-testid="affected-sessions">
      <p class="font-semibold">This replaces {{ loaded.profile_id }}.</p>
      <p v-if="affected.length === 0">No workspace sessions are pinned to it.</p>
      <template v-else>
        <p>Sessions pinned to it will get a model-changed error and must be restarted explicitly:</p>
        <ul class="list-disc pl-5">
          <li v-for="w in affected" :key="w.name">{{ w.name }} ({{ w.session_state }})</li>
        </ul>
      </template>
    </div>

    <details>
      <summary class="cursor-pointer font-semibold">Model settings (optional)</summary>
      <p class="muted mt-1 text-xs">
        Leave a field empty to keep the profile default. Changes apply to this load and restart the engine. Quantization is a
        property of the checkpoint: pick a different profile to change it; nothing is converted automatically.
      </p>
      <div class="mt-2 grid gap-2 sm:grid-cols-2">
        <div v-for="field in NUMERIC" :key="field.key">
          <label class="label" :for="`setting-${field.key}`">{{ field.label }}</label>
          <input
            :id="`setting-${field.key}`"
            v-model="form[field.key]"
            class="input"
            inputmode="numeric"
            :data-testid="`setting-${field.key}`"
            :placeholder="`${field.min}–${field.max}`"
            :disabled="field.key === 'gpu_layers' && profile?.engine !== 'llamacpp'"
          />
        </div>
        <div>
          <label class="label" for="setting-kv_cache_dtype">KV cache type</label>
          <select id="setting-kv_cache_dtype" v-model="form.kv_cache_dtype" class="input" data-testid="setting-kv_cache_dtype">
            <option value="">Profile default</option>
            <option value="auto">auto</option>
            <option value="fp8">fp8</option>
          </select>
        </div>
      </div>
      <p v-if="settingsError" role="alert" class="mt-2 text-sm text-red-700 dark:text-red-300">{{ settingsError }}</p>
      <p v-if="profile?.docs_url" class="mt-2 text-xs">
        Source documentation:
        <a
          v-if="profile.docs_url.startsWith('https://')"
          class="underline"
          :href="profile.docs_url"
          target="_blank"
          rel="noopener noreferrer"
          >{{ profile.docs_url }}</a
        >
      </p>
    </details>

    <label v-if="!gpuRunning" class="flex items-start gap-2">
      <input v-model="confirmWake" type="checkbox" class="mt-1" data-testid="load-confirm-wake" />
      <span>The GPU is not running. I understand this starts the paid GPU instance to load the model.</span>
    </label>
  </ConfirmDialog>
</template>
