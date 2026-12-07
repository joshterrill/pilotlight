<script setup lang="ts">
import type { StatusResponse } from "@lab/contracts";
import { useApp } from "../../app-context.ts";
import { humanize } from "../../lib/format.ts";
import { ec2Tone, modelTone, serviceTone } from "../../lib/tones.ts";
import StatePill from "../ui/StatePill.vue";

defineProps<{ status: StatusResponse }>();
const ctx = useApp();
</script>

<template>
  <section class="card" aria-labelledby="status-title">
    <h2 id="status-title" class="card-title">Current state</h2>
    <div class="flex flex-wrap items-center gap-2">
      <StatePill label="GPU instance (AWS)" :value="status.ec2_state" :tone="ec2Tone(status.ec2_state)" data-testid="pill-ec2" />
      <StatePill label="GPU supervisor" :value="status.service_state" :tone="serviceTone(status.service_state)" data-testid="pill-service" />
      <StatePill label="Model" :value="status.model_state" :tone="modelTone(status.model_state)" data-testid="pill-model" />
      <StatePill
        label="Worker"
        :value="humanize(status.worker.state)"
        :tone="status.worker.state === 'running' ? 'ok' : 'warn'"
        data-testid="pill-worker"
      />
      <StatePill
        label="GPU telemetry"
        :value="!status.metrics.available ? 'unavailable' : status.metrics.stale ? 'stale' : 'live'"
        :tone="!status.metrics.available ? 'neutral' : status.metrics.stale ? 'warn' : 'ok'"
        data-testid="pill-telemetry"
      />
    </div>
    <p v-if="!status.metrics.available || status.metrics.stale" class="mt-2 text-xs text-amber-800 dark:text-amber-300">
      GPU readings are not current (last sample {{ ctx.fmtTime(status.metrics.last_sample_at) }}). Missing data is not treated as idle.
    </p>
    <p class="muted mt-3 text-xs">
      AWS state observed {{ ctx.fmtTime(status.ec2_observed_at) }} · status assembled {{ ctx.fmtTime(status.observed_at) }} · worker
      {{ status.worker.version }} up since {{ ctx.fmtTime(status.worker.started_at) }}
    </p>
    <p class="mt-1 text-xs">
      <span class="muted">Actual:</span> {{ status.loaded_model ? status.loaded_model.profile_id : "no model loaded" }}
      <span class="muted ml-3">Desired:</span> {{ status.desired_model ? status.desired_model.profile_id : "none selected" }}
    </p>
  </section>
</template>
