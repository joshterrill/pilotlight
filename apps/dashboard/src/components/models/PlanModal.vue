<script setup lang="ts">
import { API, type JobAccepted, type ModelDownloadRequest, type ModelPlan } from "@lab/contracts";
import { computed, ref } from "vue";
import { useApp } from "../../app-context.ts";
import { useAction } from "../../composables/usePolling.ts";
import { fmtBool, fmtBytes, fmtText, fmtUsd } from "../../lib/format.ts";
import ConfirmDialog from "../ui/ConfirmDialog.vue";
import Field from "../ui/Field.vue";

const props = defineProps<{ plan: ModelPlan }>();
const emit = defineEmits<{ close: []; queued: [job: JobAccepted] }>();

const ctx = useApp();
const action = useAction();
const acceptLicense = ref(false);
const confirmWake = ref(false);

const canDownload = computed(
  () => props.plan.download_supported && confirmWake.value && (!props.plan.requires_license_acceptance || acceptLicense.value),
);
const fits = computed(() => {
  if (props.plan.disk.fits === null) return "Unknown — the GPU has not reported current disk space";
  return props.plan.disk.fits ? "Yes" : "No — not enough free space after the reserve";
});

async function download() {
  const body: ModelDownloadRequest = { plan_id: props.plan.plan_id, confirm_wake: true };
  if (props.plan.requires_license_acceptance) body.accept_license = true;
  const job = await action.run(() => ctx.api.post<JobAccepted>(API.modelsDownload, body));
  if (job) emit("queued", job);
}
</script>

<template>
  <ConfirmDialog
    open
    :title="`Download plan · ${plan.repo_id}`"
    confirm-label="Download to GPU volume"
    :busy="action.pending.value"
    :error="action.error.value"
    :confirm-disabled="!canDownload"
    @confirm="download"
    @cancel="emit('close')"
  >
    <dl>
      <Field label="Pinned revision" :hint="`requested: ${plan.requested_revision}`">
        <span class="mono break-all" data-testid="plan-revision">{{ plan.resolved_revision }}</span>
      </Field>
      <Field label="License">{{ fmtText(plan.license) }}{{ plan.gated ? " (gated repository)" : "" }}</Field>
      <Field label="Formats">{{ plan.formats.join(", ") || "N/A" }}</Field>
      <Field label="Download size">{{ plan.files.count }} files · {{ fmtBytes(plan.files.total_bytes) }}</Field>
      <Field label="Disk needed (incl. temporary files)">{{ fmtBytes(plan.disk.required_bytes) }}</Field>
      <Field label="Free on model volume" :hint="plan.disk.inventory_stale ? 'last-known value' : undefined">
        {{ fmtBytes(plan.disk.free_bytes) }} (reserve {{ fmtBytes(plan.disk.reserve_bytes) }})
      </Field>
      <Field label="Fits on disk"><span data-testid="plan-fits">{{ fits }}</span></Field>
      <Field label="Download supported"><span data-testid="plan-download-supported">{{ fmtBool(plan.download_supported) }}</span></Field>
      <Field label="Load supported" :hint="plan.profile_id ? `profile ${plan.profile_id}` : 'no vetted profile'">
        <span data-testid="plan-load-supported">{{ fmtBool(plan.load_supported) }}</span>
      </Field>
      <Field label="Estimated GPU cost of the download">
        {{ plan.estimated_gpu_cost_usd === null ? "No cost estimate (no rate file configured)" : `est. ${fmtUsd(plan.estimated_gpu_cost_usd)}` }}
      </Field>
      <Field label="Plan expires">{{ ctx.fmtTime(plan.expires_at) }}</Field>
    </dl>

    <div v-if="plan.blockers.length > 0" data-testid="plan-blockers">
      <p class="font-semibold">Blockers</p>
      <ul class="list-disc pl-5">
        <li v-for="blocker in plan.blockers" :key="blocker">{{ blocker }}</li>
      </ul>
    </div>
    <div v-if="plan.warnings.length > 0" data-testid="plan-warnings">
      <p class="font-semibold">Warnings</p>
      <ul class="list-disc pl-5">
        <li v-for="warning in plan.warnings" :key="warning">{{ warning }}</li>
      </ul>
    </div>

    <p class="muted text-xs">
      Whether a model fits in GPU or host memory is not inferred from its size or parameter count. Loading requires a vetted,
      enabled profile; a download alone never makes a model runnable.
    </p>

    <label v-if="plan.requires_license_acceptance" class="flex items-start gap-2">
      <input v-model="acceptLicense" type="checkbox" class="mt-1" data-testid="plan-accept-license" />
      <span>I have read and accept the model license ({{ fmtText(plan.license) }}).</span>
    </label>
    <label class="flex items-start gap-2">
      <input v-model="confirmWake" type="checkbox" class="mt-1" data-testid="plan-confirm-wake" />
      <span data-testid="plan-wake-label">
        <template v-if="plan.will_wake_gpu">I understand this starts the paid GPU instance and keeps it running until the download finishes.</template>
        <template v-else>I understand the download runs on the GPU instance and keeps it running (billed) until it finishes.</template>
      </span>
    </label>
  </ConfirmDialog>
</template>
