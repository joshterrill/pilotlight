<script setup lang="ts">
import type { ModelRef, StatusResponse } from "@lab/contracts";
import { RouterLink } from "vue-router";
import { useApp } from "../../app-context.ts";
import { fmtBytes, fmtCapability, fmtCount, fmtText, shortSha } from "../../lib/format.ts";
import Field from "../ui/Field.vue";

defineProps<{ status: StatusResponse }>();
const ctx = useApp();

const describe = (ref: ModelRef | null) => (ref ? `${ref.profile_id} · ${ref.repo_id} @ ${shortSha(ref.revision)}` : "None");
const hubUrl = (repoId: string) => `https://huggingface.co/${repoId.split("/").map(encodeURIComponent).join("/")}`;
</script>

<template>
  <section class="card" aria-labelledby="model-title">
    <h2 id="model-title" class="card-title">Active model</h2>

    <dl>
      <Field label="Loaded in GPU memory">
        <span data-testid="loaded-model">
          <template v-if="status.loaded_model">
            <a class="underline" :href="hubUrl(status.loaded_model.repo_id)" target="_blank" rel="noopener noreferrer">{{
              status.loaded_model.repo_id
            }}</a>
            ({{ status.loaded_model.profile_id }})
          </template>
          <template v-else>None</template>
        </span>
      </Field>

      <template v-if="status.loaded_model">
        <Field label="Revision"
          ><span class="mono" :title="status.loaded_model.revision">{{ shortSha(status.loaded_model.revision) }}</span></Field
        >
        <Field label="Quantization">{{ fmtText(status.loaded_model.quantization) }}</Field>
        <Field label="Engine">{{ status.loaded_model.engine }} {{ fmtText(status.loaded_model.engine_version) }}</Field>
        <Field label="Context limit">{{ fmtCount(status.loaded_model.context_limit_tokens) }} tokens</Field>
        <Field label="Output limit">{{ fmtCount(status.loaded_model.output_limit_tokens) }} tokens</Field>
        <Field label="Tool calling"><span data-testid="cap-tools">{{ fmtCapability(status.loaded_model.capabilities.tools) }}</span></Field>
        <Field label="Reasoning"><span data-testid="cap-reasoning">{{ fmtCapability(status.loaded_model.capabilities.reasoning) }}</span></Field>
        <Field label="Image input"><span data-testid="cap-images">{{ fmtCapability(status.loaded_model.capabilities.images) }}</span></Field>
        <Field label="Model epoch"><span data-testid="model-epoch">{{ status.loaded_model.epoch }}</span></Field>
        <Field label="Loaded at">{{ ctx.fmtTime(status.loaded_model.loaded_at) }}</Field>
        <Field label="VRAM in use">{{ fmtBytes(status.loaded_model.vram_used_bytes) }}</Field>
        <Field label="Host RAM in use"><span data-testid="model-host-ram">{{ fmtBytes(status.loaded_model.host_ram_used_bytes) }}</span></Field>
      </template>

      <Field label="Desired (for the next load)"><span data-testid="desired-model">{{ describe(status.desired_model) }}</span></Field>
      <Field label="Last loaded"><span data-testid="last-loaded-model">{{ describe(status.last_loaded_model) }}</span></Field>
    </dl>

    <p
      v-if="status.last_model_error"
      data-testid="model-error"
      class="mt-3 rounded-md bg-red-50 p-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200"
    >
      Last startup error ({{ ctx.fmtTime(status.last_model_error.at) }}): {{ status.last_model_error.message }}
    </p>

    <p class="mt-3 text-sm"><RouterLink class="underline" to="/models">Manage models</RouterLink></p>
  </section>
</template>
