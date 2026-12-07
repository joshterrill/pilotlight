<script setup lang="ts">
import {
  API,
  apiPath,
  CONFIRM,
  TERMINAL_JOB_STATES,
  type CatalogProfile,
  type CatalogResponse,
  type InventoryItem,
  type JobAccepted,
  type JobListResponse,
  type ModelDeleteRequest,
  type ModelPlan,
  type ModelPlanRequest,
} from "@lab/contracts";
import { computed, onMounted, ref } from "vue";
import { RouterLink } from "vue-router";
import { useApp } from "../app-context.ts";
import JobProgress from "../components/JobProgress.vue";
import DiscoverTab from "../components/models/DiscoverTab.vue";
import LoadDialog from "../components/models/LoadDialog.vue";
import PlanModal from "../components/models/PlanModal.vue";
import ConfirmDialog from "../components/ui/ConfirmDialog.vue";
import DataState from "../components/ui/DataState.vue";
import StatePill from "../components/ui/StatePill.vue";
import { useAction, useAsync, usePolling } from "../composables/usePolling.ts";
import { fmtBytes, fmtCapability, fmtCount, fmtText, humanize, shortSha } from "../lib/format.ts";
import { jobTone } from "../lib/tones.ts";
import { useInventory, useStatus, useWorkspaces } from "../resources.ts";

const ctx = useApp();
const status = useStatus();
const inventory = useInventory();
const workspaces = useWorkspaces();
const jobs = usePolling<JobListResponse>("jobs-recent", (signal) => ctx.api.get(API.jobs, { signal, query: { limit: 50 } }));
const catalog = useAsync(() => ctx.api.get<CatalogResponse>(API.modelsCatalog));
onMounted(() => void catalog.run());

const tab = ref<"installed" | "discover">("installed");
const expanded = ref<string | null>(null);
const lastQueued = ref<JobAccepted | null>(null);

type Dialog =
  | { kind: "plan"; plan: ModelPlan }
  | { kind: "load"; profiles: CatalogProfile[] }
  | { kind: "unload" }
  | { kind: "delete"; item: InventoryItem };
const dialog = ref<Dialog | null>(null);
const planAction = useAction();
const action = useAction();
const deleteWake = ref(false);

const gpuRunning = computed(() => status.data.value?.ec2_state === "running");
const profiles = computed(() => catalog.data.value?.profiles ?? []);
const items = computed(() => inventory.data.value?.items ?? []);
const modelJobs = computed(() =>
  (jobs.data.value?.items ?? []).filter(
    (j) =>
      j.type.startsWith("model_") &&
      (!(TERMINAL_JOB_STATES as readonly string[]).includes(j.state) || j.state === "failed" || j.state === "interrupted"),
  ),
);

const hasVerifiedSnapshot = (p: CatalogProfile) =>
  items.value.some((i) => i.repo_id === p.repo_id && i.revision === p.revision && i.state === "verified");

function loadBlockers(p: CatalogProfile): string[] {
  if (!p.enabled) return p.blockers.length > 0 ? p.blockers : ["This profile is not enabled in the catalog."];
  if (!hasVerifiedSnapshot(p)) {
    return [`No verified snapshot of ${p.repo_id ?? "this model"} at the pinned revision is on the model volume — download it first.`];
  }
  return [];
}

const candidates = (item: InventoryItem) => profiles.value.filter((p) => item.compatible_profiles.includes(p.id));
function itemLoadBlocked(item: InventoryItem): string | null {
  if (item.state !== "verified") return "Only a fully verified snapshot can be loaded.";
  const enabled = candidates(item).filter((p) => p.enabled);
  if (enabled.length === 0) return "No enabled profile can launch this snapshot (see vetted profiles below).";
  return null;
}
function removeBlocked(item: InventoryItem): string | null {
  if (item.loaded) return "Loaded in GPU memory. Unload it first.";
  if (item.desired) return "This is the desired model. Select a different model before removing it.";
  return null;
}

async function plan(request: ModelPlanRequest) {
  const result = await planAction.run(() => ctx.api.post<ModelPlan>(API.modelsPlan, request));
  if (result) dialog.value = { kind: "plan", plan: result };
}
const planProfile = (p: CatalogProfile) =>
  p.repo_id && plan({ repo_id: p.repo_id, profile_id: p.id, ...(p.revision ? { revision: p.revision } : {}) });

function open(next: Dialog) {
  action.clear();
  deleteWake.value = false;
  dialog.value = next;
}

function queued(job: JobAccepted) {
  dialog.value = null;
  lastQueued.value = job;
  void ctx.pollers.refreshAll();
}

async function unload() {
  const job = await action.run(() => ctx.api.post<JobAccepted>(API.modelsUnload, {}));
  if (job) queued(job);
}

async function remove(item: InventoryItem) {
  const body: ModelDeleteRequest = { confirm: CONFIRM.deleteModel };
  if (!gpuRunning.value) body.confirm_wake = true;
  const job = await action.run(() => ctx.api.delete<JobAccepted>(apiPath.inventoryItem(item.inventory_id), body));
  if (job) queued(job);
}

function onTabKey(event: KeyboardEvent) {
  if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
  tab.value = tab.value === "installed" ? "discover" : "installed";
  (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`#tab-${tab.value}`)?.focus();
}
</script>

<template>
  <div class="space-y-4">
    <h1 class="text-xl font-semibold">Models</h1>

    <div role="tablist" aria-label="Model views" class="flex gap-1 border-b border-slate-200 dark:border-slate-800" @keydown="onTabKey">
      <button
        v-for="name in ['installed', 'discover'] as const"
        :id="`tab-${name}`"
        :key="name"
        type="button"
        role="tab"
        :aria-selected="tab === name"
        :aria-controls="`panel-${name}`"
        :tabindex="tab === name ? 0 : -1"
        class="border-b-2 px-4 py-2 text-sm font-medium"
        :class="tab === name ? 'border-sky-500 text-sky-700 dark:text-sky-300' : 'border-transparent'"
        @click="tab = name"
      >
        {{ name === "installed" ? "Installed" : "Discover" }}
      </button>
    </div>

    <p v-if="lastQueued" role="status" data-testid="job-queued" class="card border-sky-400 text-sm">
      Job {{ lastQueued.job_id }} ({{ humanize(lastQueued.type) }}) accepted and {{ lastQueued.state }}.
      <RouterLink class="underline" to="/jobs">Follow it on the Jobs page</RouterLink>.
    </p>
    <p v-if="planAction.error.value" role="alert" class="card border-red-300 text-sm text-red-800 dark:border-red-900 dark:text-red-200">
      Could not create a plan: {{ planAction.error.value }}
    </p>

    <div v-show="tab === 'installed'" id="panel-installed" role="tabpanel" aria-labelledby="tab-installed" class="space-y-4">
      <section v-if="modelJobs.length > 0" class="card" aria-labelledby="model-jobs-title">
        <h2 id="model-jobs-title" class="card-title">Model jobs · in progress and recently failed</h2>
        <ul class="space-y-3">
          <li v-for="job in modelJobs" :key="job.job_id" class="flex flex-wrap items-start justify-between gap-3 text-sm">
            <span>
              {{ humanize(job.type) }} · {{ fmtText(job.repo_id) }} ·
              <StatePill :value="humanize(job.state)" :tone="jobTone(job.state)" />
              <span v-if="job.error" class="mt-1 block text-xs text-red-700 dark:text-red-300">{{ job.error.message }} ({{ job.error.code }})</span>
            </span>
            <JobProgress v-if="job.progress" :progress="job.progress" />
          </li>
        </ul>
        <p class="mt-2 text-xs"><RouterLink class="underline" to="/jobs">All jobs, logs and cancel</RouterLink></p>
      </section>

      <section class="card" aria-labelledby="inventory-title">
        <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="inventory-title" class="card-title mb-0">On the GPU model volume</h2>
          <span
            v-if="inventory.data.value"
            data-testid="inventory-source"
            class="rounded-full px-2 py-0.5 text-xs font-semibold"
            :class="inventory.data.value.stale ? 'bg-amber-400 text-amber-950' : 'bg-emerald-100 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100'"
          >
            {{ inventory.data.value.stale ? "Last-known disk state — GPU is not running" : "Current disk state" }}
            · observed {{ ctx.fmtTime(inventory.data.value.observed_at) }}
          </span>
        </div>

        <DataState
          :has-data="inventory.data.value !== null"
          :loading="inventory.loading.value"
          :error="inventory.error.value"
          :empty="items.length === 0"
          empty-text="No models are on the model volume yet. Use a vetted profile below or Discover to plan a download."
          @retry="inventory.refresh()"
        >
          <p v-if="inventory.data.value?.volume" class="muted mb-3 text-xs">
            Volume {{ fmtBytes(inventory.data.value.volume.total_bytes) }} · free {{ fmtBytes(inventory.data.value.volume.free_bytes) }} · kept in
            reserve {{ fmtBytes(inventory.data.value.volume.reserve_bytes) }}
          </p>
          <div class="overflow-x-auto">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">State</th>
                  <th scope="col">Model</th>
                  <th scope="col">Format</th>
                  <th scope="col">Profiles</th>
                  <th scope="col">Size</th>
                  <th scope="col">Reclaimable</th>
                  <th scope="col">Verified</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="item in items" :key="item.inventory_id">
                  <tr :data-testid="`inventory-row-${item.inventory_id}`">
                    <td>
                      <StatePill :value="item.state" :tone="item.state === 'verified' ? 'ok' : item.state === 'partial' ? 'warn' : 'bad'" />
                      <span v-if="item.loaded" class="mt-1 block text-xs font-semibold text-emerald-700 dark:text-emerald-300">Loaded</span>
                      <span v-if="item.desired" class="mt-1 block text-xs font-semibold text-sky-700 dark:text-sky-300">Desired</span>
                    </td>
                    <td>
                      <span class="mono break-all">{{ item.repo_id }}</span>
                      <span class="muted mono block text-xs" :title="item.revision">@ {{ shortSha(item.revision) }}</span>
                    </td>
                    <td>{{ fmtText(item.artifact_format) }}<span class="muted block text-xs">{{ fmtText(item.quantization) }}</span></td>
                    <td>{{ item.compatible_profiles.join(", ") || "None" }}</td>
                    <td class="tabular-nums">{{ fmtBytes(item.logical_bytes) }}</td>
                    <td class="tabular-nums">{{ fmtBytes(item.reclaimable_bytes) }}</td>
                    <td>{{ ctx.fmtTime(item.verified_at) }}</td>
                    <td>
                      <div class="flex flex-wrap gap-1">
                        <button
                          type="button"
                          class="btn py-1 text-xs"
                          :data-testid="`inv-manifest-${item.inventory_id}`"
                          :aria-expanded="expanded === item.inventory_id"
                          @click="expanded = expanded === item.inventory_id ? null : item.inventory_id"
                        >
                          Manifest
                        </button>
                        <button
                          v-if="item.state !== 'verified'"
                          type="button"
                          class="btn py-1 text-xs"
                          :data-testid="`inv-download-${item.inventory_id}`"
                          :disabled="planAction.pending.value"
                          @click="plan({ repo_id: item.repo_id, revision: item.revision })"
                        >
                          {{ item.state === "partial" ? "Resume download…" : "Download…" }}
                        </button>
                        <button
                          type="button"
                          class="btn py-1 text-xs"
                          :data-testid="`inv-load-${item.inventory_id}`"
                          :disabled="itemLoadBlocked(item) !== null || item.loaded"
                          :title="item.loaded ? 'Already loaded' : (itemLoadBlocked(item) ?? undefined)"
                          @click="open({ kind: 'load', profiles: candidates(item).filter((p) => p.enabled) })"
                        >
                          Load…
                        </button>
                        <button
                          v-if="item.loaded"
                          type="button"
                          class="btn py-1 text-xs"
                          :data-testid="`inv-unload-${item.inventory_id}`"
                          @click="open({ kind: 'unload' })"
                        >
                          Unload…
                        </button>
                        <RouterLink
                          v-for="p in candidates(item).filter((c) => c.enabled)"
                          :key="p.id"
                          class="btn py-1 text-xs"
                          :data-testid="`inv-benchmark-${item.inventory_id}`"
                          :to="{ path: '/benchmarks', query: { profile: p.id } }"
                          >Benchmark {{ p.id }}</RouterLink
                        >
                        <button
                          type="button"
                          class="btn py-1 text-xs"
                          :data-testid="`inv-remove-${item.inventory_id}`"
                          :disabled="removeBlocked(item) !== null"
                          :title="removeBlocked(item) ?? undefined"
                          @click="open({ kind: 'delete', item })"
                        >
                          Remove…
                        </button>
                      </div>
                      <p v-if="itemLoadBlocked(item) && !item.loaded" class="muted mt-1 text-xs">Load: {{ itemLoadBlocked(item) }}</p>
                      <p v-if="removeBlocked(item)" class="muted mt-1 text-xs">Remove: {{ removeBlocked(item) }}</p>
                    </td>
                  </tr>
                  <tr v-if="expanded === item.inventory_id">
                    <td colspan="8" class="bg-slate-50 text-xs dark:bg-slate-950" :data-testid="`manifest-${item.inventory_id}`">
                      <p class="mono break-all">{{ item.repo_id }} @ {{ item.revision }} · inventory {{ item.inventory_id }}</p>
                      <p v-if="item.verification" class="mt-1">
                        {{ item.verification.files_total }} files checked: {{ item.verification.files_sha256 }} by SHA-256 against a Hub-provided hash,
                        {{ item.verification.files_git_sha1 }} by git blob hash, {{ item.verification.files_size_only }} by size only.
                      </p>
                      <p v-else class="mt-1">No verification record: this snapshot has not been verified and cannot be loaded.</p>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </DataState>
      </section>

      <section class="card" aria-labelledby="catalog-title">
        <h2 id="catalog-title" class="card-title">Vetted profiles</h2>
        <DataState
          :has-data="catalog.data.value !== null"
          :loading="catalog.loading.value"
          :error="catalog.error.value"
          :empty="profiles.length === 0"
          empty-text="The catalog has no profiles."
          @retry="catalog.run()"
        >
          <p class="muted mb-3 text-xs">
            Catalog {{ catalog.data.value?.catalog_version }}. Profiles are added or enabled only through a reviewed change to
            <code>models/catalog.yaml</code> and <code>config/versions.lock.yaml</code>; nothing here can launch an arbitrary image or command.
          </p>
          <ul class="space-y-3">
            <li v-for="p in profiles" :key="p.id" class="rounded-md border border-slate-200 p-3 dark:border-slate-800" :data-testid="`profile-row-${p.id}`">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0 text-sm">
                  <p class="font-semibold">
                    {{ p.id }}
                    <StatePill :value="p.enabled ? 'enabled' : 'not enabled'" :tone="p.enabled ? 'ok' : 'warn'" />
                  </p>
                  <p class="mono break-all">{{ fmtText(p.repo_id) }} @ {{ shortSha(p.revision) }}</p>
                  <p class="muted text-xs">
                    {{ p.purpose }} · engine {{ p.engine }} · {{ p.artifact_format }} · quantization {{ fmtText(p.quantization) }} · license
                    {{ fmtText(p.license) }}
                  </p>
                  <p class="muted text-xs">
                    Context {{ fmtCount(p.limits.context_default) }} tokens (verified max
                    {{ p.limits.context_verified_max === null ? "not measured" : fmtCount(p.limits.context_verified_max) }}) · output
                    {{ fmtCount(p.limits.output_default) }} tokens · tools {{ fmtCapability(p.capabilities.tools) }} · reasoning
                    {{ fmtCapability(p.capabilities.reasoning) }} · images {{ fmtCapability(p.capabilities.images) }}
                  </p>
                  <p class="muted text-xs">Engine image: {{ p.image ?? "unresolved (not pinned)" }}</p>
                </div>
                <div class="flex gap-1">
                  <button
                    type="button"
                    class="btn py-1 text-xs"
                    :data-testid="`profile-plan-${p.id}`"
                    :disabled="p.repo_id === null || planAction.pending.value"
                    @click="planProfile(p)"
                  >
                    Plan download…
                  </button>
                  <button
                    type="button"
                    class="btn btn-primary py-1 text-xs"
                    :data-testid="`profile-load-${p.id}`"
                    :disabled="loadBlockers(p).length > 0"
                    @click="open({ kind: 'load', profiles: [p] })"
                  >
                    Load…
                  </button>
                </div>
              </div>
              <div v-if="loadBlockers(p).length > 0" class="mt-2 text-xs text-amber-800 dark:text-amber-300" :data-testid="`load-blockers-${p.id}`">
                <p class="font-semibold">Cannot be loaded yet:</p>
                <ul class="list-disc pl-5">
                  <li v-for="blocker in loadBlockers(p)" :key="blocker">{{ blocker }}</li>
                </ul>
              </div>
            </li>
          </ul>
        </DataState>
      </section>
    </div>

    <div v-show="tab === 'discover'" id="panel-discover" role="tabpanel" aria-labelledby="tab-discover">
      <DiscoverTab :planning="planAction.pending.value" @plan="(repoId) => plan({ repo_id: repoId })" />
    </div>

    <PlanModal v-if="dialog?.kind === 'plan'" :plan="dialog.plan" @close="dialog = null" @queued="queued" />
    <LoadDialog
      v-if="dialog?.kind === 'load'"
      :profiles="dialog.profiles"
      :status="status.data.value"
      :workspaces="workspaces.data.value?.items ?? []"
      @close="dialog = null"
      @queued="queued"
    />

    <ConfirmDialog
      :open="dialog?.kind === 'unload'"
      title="Unload the model?"
      confirm-label="Unload model"
      :busy="action.pending.value"
      :error="action.error.value"
      @confirm="unload"
      @cancel="dialog = null"
    >
      <p>
        New inference is refused while requests already running drain, then the engine stops and GPU memory is released. The weights
        stay on disk. The GPU keeps running until its idle timer expires.
      </p>
    </ConfirmDialog>

    <ConfirmDialog
      :open="dialog?.kind === 'delete'"
      title="Remove this model from the GPU volume?"
      confirm-label="Remove model"
      tone="danger"
      :require-text="CONFIRM.deleteModel"
      :busy="action.pending.value"
      :error="action.error.value"
      :confirm-disabled="!gpuRunning && !deleteWake"
      @confirm="dialog?.kind === 'delete' && remove(dialog.item)"
      @cancel="dialog = null"
    >
      <template v-if="dialog?.kind === 'delete'">
        <p>
          Deletes the downloaded files of <span class="mono">{{ dialog.item.repo_id }} @ {{ shortSha(dialog.item.revision) }}</span>
          ({{ fmtBytes(dialog.item.logical_bytes) }}; reclaimable {{ fmtBytes(dialog.item.reclaimable_bytes) }}). Files shared with other
          snapshots are kept. It can be downloaded again later.
        </p>
        <label v-if="!gpuRunning" class="flex items-start gap-2">
          <input v-model="deleteWake" type="checkbox" class="mt-1" data-testid="delete-confirm-wake" />
          <span>The GPU is stopped and the files live on its volume. I understand this starts the paid GPU instance to delete them.</span>
        </label>
      </template>
    </ConfirmDialog>
  </div>
</template>
