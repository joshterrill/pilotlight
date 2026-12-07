<script setup lang="ts">
import { API, BENCHMARK_WORKLOADS, type BenchmarkRequest, type BenchmarkResult, type CatalogResponse, type JobAccepted } from "@lab/contracts";
import { computed, onMounted, reactive, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { useApp } from "../app-context.ts";
import DataState from "../components/ui/DataState.vue";
import { useAction, useAsync } from "../composables/usePolling.ts";
import { benchmarksToCsv, benchmarksToJson, benchmarksToMarkdown, downloadText } from "../lib/export.ts";
import { fmtBool, fmtCount, fmtDuration, fmtNumber, fmtRate, fmtRatio, fmtText, fmtUsd, humanize, shortSha } from "../lib/format.ts";
import { useBenchmarks, useCosts, useStatus } from "../resources.ts";

const props = withDefaults(
  defineProps<{
    initialProfile?: string;
    save?: (filename: string, mimeType: string, text: string) => void;
  }>(),
  { initialProfile: undefined, save: downloadText },
);

const ctx = useApp();
const status = useStatus();
const costs = useCosts();
const history = useBenchmarks();
const catalog = useAsync(() => ctx.api.get<CatalogResponse>(API.modelsCatalog));
onMounted(() => void catalog.run());

const profiles = computed(() => (catalog.data.value?.profiles ?? []).filter((p) => p.enabled));

const form = reactive({
  profile_id: "",
  workload: BENCHMARK_WORKLOADS[0] as (typeof BENCHMARK_WORKLOADS)[number],
  repetitions: "5",
  context_tokens: "",
  max_output_tokens: "",
  reasoning: "" as "" | "off" | "low" | "medium" | "high",
  cache: "warm" as "cold" | "warm",
});
const confirmCost = ref(false);
const queued = ref<JobAccepted | null>(null);
const action = useAction();

watch(
  profiles,
  (list) => {
    if (list.some((p) => p.id === form.profile_id)) return;
    form.profile_id = list.find((p) => p.id === props.initialProfile)?.id ?? list[0]?.id ?? "";
  },
  { immediate: true },
);

function wholeNumber(raw: string, label: string, min: number, max: number): number | string {
  const value = Number(raw.trim());
  return Number.isInteger(value) && value >= min && value <= max ? value : `${label}: enter a whole number from ${min} to ${max}.`;
}

const request = computed<BenchmarkRequest | string>(() => {
  if (form.profile_id === "") return "Choose a profile.";
  const repetitions = wholeNumber(String(form.repetitions), "Repetitions", 1, 20);
  if (typeof repetitions === "string") return repetitions;
  const body: BenchmarkRequest = { profile_id: form.profile_id, workload: form.workload, repetitions, cache: form.cache, confirm_cost: true };
  if (String(form.context_tokens).trim() !== "") {
    const context = wholeNumber(String(form.context_tokens), "Context tokens", 1024, 1048576);
    if (typeof context === "string") return context;
    body.context_tokens = context;
  }
  if (String(form.max_output_tokens).trim() !== "") {
    const output = wholeNumber(String(form.max_output_tokens), "Max output tokens", 16, 16384);
    if (typeof output === "string") return output;
    body.max_output_tokens = output;
  }
  if (form.reasoning !== "") body.reasoning = form.reasoning;
  return body;
});
const formError = computed(() => (profiles.value.length > 0 && typeof request.value === "string" ? request.value : null));
const canStart = computed(() => typeof request.value !== "string" && confirmCost.value && !action.pending.value);

const gpuStopped = computed(() => status.data.value !== null && status.data.value.ec2_state !== "running");
const hourly = computed(() => costs.data.value?.rates?.gpu_hourly_usd ?? null);

async function start() {
  if (typeof request.value === "string" || !confirmCost.value) return;
  const body = request.value;
  const job = await action.run(() => ctx.api.post<JobAccepted>(API.benchmarks, body));
  if (!job) return;
  queued.value = job;
  confirmCost.value = false;
  void ctx.pollers.refreshAll();
}

const rows = computed<BenchmarkResult[]>(() => history.data.value?.items ?? []);
const stamp = () => new Date(ctx.nowMs.value).toISOString().slice(0, 19).replaceAll(":", "");

function exportAs(kind: "json" | "csv" | "md") {
  if (kind === "json") props.save(`benchmarks-${stamp()}.json`, "application/json", benchmarksToJson(rows.value));
  else if (kind === "csv") props.save(`benchmarks-${stamp()}.csv`, "text/csv", benchmarksToCsv(rows.value));
  else props.save(`benchmarks-${stamp()}.md`, "text/markdown", benchmarksToMarkdown(rows.value));
}

function targetText(row: BenchmarkResult): string {
  if (row.target_met === null) return `Not measured (target ${fmtRate(row.target_tokens_per_second)})`;
  return `${fmtBool(row.target_met)} (target ${fmtRate(row.target_tokens_per_second)})`;
}
</script>

<template>
  <div class="space-y-4">
    <h1 class="text-xl font-semibold">Benchmarks</h1>

    <section class="card" aria-labelledby="bench-form-title">
      <h2 id="bench-form-title" class="card-title">Run a benchmark</h2>
      <p v-if="catalog.error.value" role="alert" class="mb-3 text-sm text-red-700 dark:text-red-300">Could not load the catalog: {{ catalog.error.value }}</p>
      <p v-else-if="catalog.data.value && profiles.length === 0" data-testid="bench-unavailable" class="mb-3 rounded-md bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
        No enabled profile. Benchmarks run only against a vetted, enabled profile with verified weights — see
        <RouterLink class="underline" to="/models">Models</RouterLink> for what blocks each one.
      </p>

      <form class="grid gap-3 md:grid-cols-3 xl:grid-cols-4" @submit.prevent="start">
        <div>
          <label class="label" for="bench-profile">Profile</label>
          <select id="bench-profile" v-model="form.profile_id" class="input" data-testid="bench-profile" :disabled="profiles.length === 0">
            <option v-for="p in profiles" :key="p.id" :value="p.id">{{ p.id }}</option>
          </select>
        </div>
        <div>
          <label class="label" for="bench-workload">Workload</label>
          <select id="bench-workload" v-model="form.workload" class="input" data-testid="bench-workload">
            <option v-for="w in BENCHMARK_WORKLOADS" :key="w" :value="w">{{ humanize(w) }}</option>
          </select>
        </div>
        <div>
          <label class="label" for="bench-repetitions">Repetitions (1–20)</label>
          <input id="bench-repetitions" v-model="form.repetitions" class="input" inputmode="numeric" data-testid="bench-repetitions" />
        </div>
        <div>
          <label class="label" for="bench-cache">Prefix cache</label>
          <select id="bench-cache" v-model="form.cache" class="input" data-testid="bench-cache">
            <option value="warm">Warm</option>
            <option value="cold">Cold</option>
          </select>
        </div>
        <div>
          <label class="label" for="bench-context">Context tokens (optional)</label>
          <input id="bench-context" v-model="form.context_tokens" class="input" inputmode="numeric" data-testid="bench-context" placeholder="workload default" />
        </div>
        <div>
          <label class="label" for="bench-max-output">Max output tokens (optional)</label>
          <input id="bench-max-output" v-model="form.max_output_tokens" class="input" inputmode="numeric" data-testid="bench-max-output" placeholder="workload default" />
        </div>
        <div>
          <label class="label" for="bench-reasoning">Reasoning mode</label>
          <select id="bench-reasoning" v-model="form.reasoning" class="input" data-testid="bench-reasoning">
            <option value="">Profile default</option>
            <option value="off">Off</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        </div>
        <p class="muted self-end text-sm">Concurrency 1 (single-stream baseline; batched throughput is a different measurement).</p>

        <div class="md:col-span-3 xl:col-span-4" data-testid="bench-cost-warning">
          <p class="rounded-md border border-amber-500/40 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            <template v-if="gpuStopped">The GPU is stopped: this starts the paid GPU instance and loads the model first. </template>
            <template v-else>The GPU is held running (billed) for the whole benchmark. </template>
            <template v-if="hourly !== null">GPU time is estimated at {{ fmtUsd(hourly) }} per hour.</template>
            <template v-else>No rate file is configured, so the cost cannot be estimated here.</template>
            Run time depends on the workload and repetitions and is bounded by the GPU's benchmark time limit; it is not predicted.
          </p>
          <label class="mt-2 flex items-start gap-2 text-sm">
            <input v-model="confirmCost" type="checkbox" class="mt-1" data-testid="bench-confirm-cost" />
            <span>I approve the GPU cost of this benchmark.</span>
          </label>
        </div>

        <div class="flex flex-wrap items-center gap-3 md:col-span-3 xl:col-span-4">
          <button type="submit" class="btn btn-primary" data-testid="bench-start" :disabled="!canStart" @click.prevent="start">
            {{ action.pending.value ? "Submitting…" : "Start benchmark" }}
          </button>
          <p v-if="formError" data-testid="bench-error" role="alert" class="text-sm text-red-700 dark:text-red-300">{{ formError }}</p>
          <p v-if="action.error.value" role="alert" class="text-sm text-red-700 dark:text-red-300">{{ action.error.value }}</p>
        </div>
      </form>

      <p v-if="queued" role="status" data-testid="bench-queued" class="mt-3 rounded-md border border-sky-400 p-2 text-sm">
        Benchmark job {{ queued.job_id }} accepted ({{ queued.state }}).
        <RouterLink class="underline" to="/jobs">Watch or cancel it on the Jobs page</RouterLink>.
      </p>
    </section>

    <section class="card" aria-labelledby="bench-history-title">
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 id="bench-history-title" class="card-title mb-0">Results</h2>
        <div class="flex gap-1">
          <button type="button" class="btn py-1 text-xs" data-testid="export-json" :disabled="rows.length === 0" @click="exportAs('json')">Export JSON</button>
          <button type="button" class="btn py-1 text-xs" data-testid="export-csv" :disabled="rows.length === 0" @click="exportAs('csv')">Export CSV</button>
          <button type="button" class="btn py-1 text-xs" data-testid="export-md" :disabled="rows.length === 0" @click="exportAs('md')">Export Markdown</button>
        </div>
      </div>

      <DataState
        :has-data="history.data.value !== null"
        :loading="history.loading.value"
        :error="history.error.value"
        :empty="rows.length === 0"
        empty-text="No benchmark results yet. Nothing has been measured on this deployment."
        @retry="history.refresh()"
      >
        <div class="overflow-x-auto">
          <table class="table">
            <thead>
              <tr>
                <th scope="col">Completed</th>
                <th scope="col">Model</th>
                <th scope="col">Hardware</th>
                <th scope="col">Workload</th>
                <th scope="col">Runs</th>
                <th scope="col">Tokens (median)</th>
                <th scope="col">Decode throughput</th>
                <th scope="col">TTFT</th>
                <th scope="col">Cache / speculative</th>
                <th scope="col">Tool calls</th>
                <th scope="col">≥ target</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.benchmark_id" :data-testid="`bench-row-${row.benchmark_id}`">
                <td>{{ ctx.fmtTime(row.completed_at) }}</td>
                <td>
                  {{ row.profile_id }}
                  <span class="muted mono block text-xs" :title="row.revision">{{ row.repo_id }} @ {{ shortSha(row.revision) }}</span>
                  <span class="muted block text-xs break-all">{{ row.engine }} · {{ fmtText(row.engine_image) }}</span>
                </td>
                <td>{{ fmtText(row.instance_type) }}<span class="muted block text-xs">{{ fmtText(row.gpu_name) }}</span></td>
                <td>
                  {{ humanize(row.workload) }}
                  <span class="muted block text-xs">cache {{ row.cache }} · reasoning {{ fmtText(row.reasoning) }}</span>
                </td>
                <td class="tabular-nums">{{ row.repetitions }}<span class="muted block text-xs">{{ row.failures }} failed</span></td>
                <td class="tabular-nums">
                  in {{ fmtCount(row.prompt_tokens_median) }}
                  <span class="block">out {{ fmtCount(row.completion_tokens_median) }}</span>
                </td>
                <td class="tabular-nums" data-testid="bench-decode">
                  median {{ fmtRate(row.decode_tokens_per_second.median) }}
                  <span class="muted block text-xs">
                    p95 {{ fmtRate(row.decode_tokens_per_second.p95) }} · range {{ fmtNumber(row.decode_tokens_per_second.min, "") }}–{{
                      fmtRate(row.decode_tokens_per_second.max)
                    }}
                  </span>
                  <span class="muted block text-xs">end-to-end {{ fmtRate(row.end_to_end_tokens_per_second_median) }}</span>
                </td>
                <td class="tabular-nums">
                  p50 {{ fmtDuration(row.ttft_seconds.p50) }}
                  <span class="block">p95 {{ fmtDuration(row.ttft_seconds.p95) }}</span>
                </td>
                <td class="tabular-nums">
                  reuse {{ fmtRatio(row.cache_reuse_ratio) }}
                  <span class="block">accept {{ fmtRatio(row.speculative_acceptance_ratio) }}</span>
                </td>
                <td class="tabular-nums">
                  {{ row.tool_calls_total === null ? "N/A" : `${fmtCount(row.tool_calls_correct)} / ${fmtCount(row.tool_calls_total)}` }}
                </td>
                <td data-testid="bench-target">{{ targetText(row) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="muted mt-3 text-xs">
          All rows are single-stream (concurrency 1) measurements of committed output tokens over the stated repetitions. Compare rows
          only when model revision, engine image, hardware, workload, cache state and reasoning mode match. N/A means the engine did not
          expose the value or it was not measured.
        </p>
      </DataState>
    </section>
  </div>
</template>
