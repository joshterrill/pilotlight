<script setup lang="ts">
import type { InstancesResponse } from "@lab/contracts";
import { useApp } from "../../app-context.ts";
import { fmtBytes, fmtPercent, fmtText } from "../../lib/format.ts";
import { ec2Tone } from "../../lib/tones.ts";
import Field from "../ui/Field.vue";
import StatePill from "../ui/StatePill.vue";

defineProps<{ instances: InstancesResponse }>();
const ctx = useApp();
</script>

<template>
  <section class="card" aria-labelledby="instances-title">
    <h2 id="instances-title" class="card-title">Instances</h2>
    <div class="grid gap-6 md:grid-cols-2">
      <div v-for="instance in instances.instances" :key="instance.role">
        <h3 class="mb-1 flex items-center gap-2 text-sm font-semibold">
          {{ instance.role === "gpu" ? "GPU instance" : "Worker instance (CPU)" }}
          <StatePill :value="instance.ec2_state" :tone="ec2Tone(instance.ec2_state)" />
          <span v-if="instance.stale" class="rounded-full bg-amber-400 px-2 py-0.5 text-xs font-semibold text-amber-950">stale</span>
        </h3>
        <dl>
          <Field label="Instance type">{{ fmtText(instance.instance_type) }}</Field>
          <Field label="Instance ID"><span class="mono">{{ fmtText(instance.instance_id) }}</span></Field>
          <Field label="Region / AZ">{{ instance.region }} / {{ fmtText(instance.availability_zone) }}</Field>
          <Field label="Private IP"><span class="mono">{{ fmtText(instance.private_ip) }}</span></Field>
          <Field label="Launched">{{ ctx.fmtTime(instance.launch_time) }}</Field>
          <template v-if="instance.system">
            <Field label="CPU">{{ fmtPercent(instance.system.cpu_percent) }}</Field>
            <Field label="RAM used / total">{{ fmtBytes(instance.system.memory_used_bytes) }} / {{ fmtBytes(instance.system.memory_total_bytes) }}</Field>
            <Field label="Swap used">{{ fmtBytes(instance.system.swap_used_bytes) }}</Field>
            <Field v-for="disk in instance.system.disks" :key="disk.mount" :label="`Disk ${disk.mount}`">
              {{ fmtBytes(disk.used_bytes) }} / {{ fmtBytes(disk.total_bytes) }}
            </Field>
            <Field label="System metrics observed">{{ ctx.fmtTime(instance.system_observed_at) }}</Field>
          </template>
          <Field v-else label="System metrics">N/A (not reporting)</Field>
        </dl>
      </div>
    </div>
  </section>
</template>
