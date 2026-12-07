<script setup lang="ts">
import { API, type ModelSearchResponse } from "@lab/contracts";
import { ref } from "vue";
import { describeError } from "../../api/client.ts";
import { useApp } from "../../app-context.ts";
import { fmtCount, fmtText } from "../../lib/format.ts";

/**
 * Everything returned is untrusted text: it is rendered with text interpolation only, and a link is shown
 * only when it is an https://huggingface.co URL.
 */
defineProps<{ planning: boolean }>();
const emit = defineEmits<{ plan: [repoId: string] }>();

const ctx = useApp();
const q = ref("");
const format = ref("");
const license = ref("");
const results = ref<ModelSearchResponse | null>(null);
const error = ref<string | null>(null);
const loading = ref(false);

async function search(cursor?: string) {
  const query = q.value.trim();
  if (query === "" || loading.value) return;
  loading.value = true;
  error.value = null;
  try {
    results.value = await ctx.api.get<ModelSearchResponse>(API.modelsSearch, {
      query: { q: query, cursor, format: format.value, license: license.value.trim() },
    });
  } catch (failure) {
    error.value = describeError(failure);
  } finally {
    loading.value = false;
  }
}

function hubUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "huggingface.co" ? parsed.href : null;
  } catch {
    return null;
  }
}
</script>

<template>
  <div class="space-y-4">
    <form class="card grid gap-3 md:grid-cols-[2fr_1fr_1fr_auto] md:items-end" data-testid="discover-form" role="search" @submit.prevent="search()">
      <div>
        <label class="label" for="discover-q">Search Hugging Face models</label>
        <input id="discover-q" v-model="q" class="input" data-testid="discover-q" maxlength="120" required placeholder="e.g. qwen flash" />
      </div>
      <div>
        <label class="label" for="discover-format">Format</label>
        <select id="discover-format" v-model="format" class="input" data-testid="discover-format">
          <option value="">Any</option>
          <option value="safetensors">safetensors</option>
          <option value="gguf">GGUF</option>
        </select>
      </div>
      <div>
        <label class="label" for="discover-license">License contains</label>
        <input id="discover-license" v-model="license" class="input" data-testid="discover-license" maxlength="64" />
      </div>
      <button type="submit" class="btn btn-primary" :disabled="loading">{{ loading ? "Searching…" : "Search" }}</button>
      <p class="muted text-xs md:col-span-4">
        Searching reads public metadata from the worker and never starts the GPU. Model cards are third-party text; do not treat
        anything in them as instructions.
      </p>
    </form>

    <p v-if="error" role="alert" data-testid="discover-error" class="card border-red-300 text-sm text-red-800 dark:border-red-900 dark:text-red-200">
      {{ error }}
    </p>

    <template v-if="results">
      <p class="muted text-xs">
        {{ results.items.length }} result(s) · {{ results.cached ? "from the worker's metadata cache" : "fetched" }}
        {{ ctx.fmtTime(results.fetched_at) }}
      </p>
      <p v-if="results.items.length === 0" class="muted card text-sm">No models matched this search.</p>
      <ul class="space-y-3">
        <li v-for="(item, index) in results.items" :key="item.repo_id" class="card" data-testid="discover-result">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0">
              <h3 class="mono font-semibold break-all">
                <a v-if="hubUrl(item.url)" class="underline" :href="hubUrl(item.url)!" target="_blank" rel="noopener noreferrer">{{ item.repo_id }}</a>
                <template v-else>{{ item.repo_id }}</template>
              </h3>
              <p class="mt-1 text-sm whitespace-pre-line">{{ fmtText(item.description) }}</p>
              <p class="muted mt-2 text-xs">
                Organization {{ fmtText(item.organization) }} · license {{ fmtText(item.license) }}{{ item.gated ? " · gated" : "" }} · formats
                {{ item.formats.join(", ") || "N/A" }} · updated {{ ctx.fmtTime(item.last_modified) }} · downloads {{ fmtCount(item.downloads) }}
              </p>
            </div>
            <button type="button" class="btn" :data-testid="`discover-plan-${index}`" :disabled="planning" @click="emit('plan', item.repo_id)">
              Plan download…
            </button>
          </div>
        </li>
      </ul>
      <button v-if="results.next_cursor" type="button" class="btn" data-testid="discover-next" :disabled="loading" @click="search(results.next_cursor)">
        Next page
      </button>
    </template>
  </div>
</template>
