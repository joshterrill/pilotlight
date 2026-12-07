<script setup lang="ts">
import AlertsList from "../components/overview/AlertsList.vue";
import CostsPanel from "../components/overview/CostsPanel.vue";
import GpuCard from "../components/overview/GpuCard.vue";
import GpuControls from "../components/overview/GpuControls.vue";
import IdleCard from "../components/overview/IdleCard.vue";
import InstancesCard from "../components/overview/InstancesCard.vue";
import MetricsCharts from "../components/overview/MetricsCharts.vue";
import ModelCard from "../components/overview/ModelCard.vue";
import StatusBar from "../components/overview/StatusBar.vue";
import WorkerShutdown from "../components/overview/WorkerShutdown.vue";
import DataState from "../components/ui/DataState.vue";
import { useCosts, useGpuMetrics, useInstances, useStatus } from "../resources.ts";

const status = useStatus();
const metrics = useGpuMetrics();
const instances = useInstances();
const costs = useCosts();
</script>

<template>
  <div class="space-y-4">
    <h1 class="sr-only">Overview</h1>
    <DataState :has-data="status.data.value !== null" :loading="status.loading.value" :error="status.error.value" @retry="status.refresh()">
      <div v-if="status.data.value" class="space-y-4">
        <StatusBar :status="status.data.value" />
        <AlertsList :alerts="status.data.value.alerts" />

        <div class="grid gap-4 lg:grid-cols-2">
          <GpuControls :status="status.data.value" :received-at="status.receivedAt.value" />
          <WorkerShutdown />
        </div>

        <div class="grid gap-4 xl:grid-cols-3">
          <IdleCard :status="status.data.value" :received-at="status.receivedAt.value" :stale="status.stale.value" />
          <ModelCard :status="status.data.value" />
          <GpuCard :metrics="metrics.data.value" />
        </div>
      </div>
    </DataState>

    <MetricsCharts :metrics="metrics.data.value" :error="metrics.error.value" :stale="metrics.stale.value" />

    <div class="grid gap-4 xl:grid-cols-2">
      <DataState :has-data="costs.data.value !== null" :loading="costs.loading.value" :error="costs.error.value" @retry="costs.refresh()">
        <CostsPanel v-if="costs.data.value" :costs="costs.data.value" />
      </DataState>
      <DataState :has-data="instances.data.value !== null" :loading="instances.loading.value" :error="instances.error.value" @retry="instances.refresh()">
        <InstancesCard v-if="instances.data.value" :instances="instances.data.value" />
      </DataState>
    </div>
  </div>
</template>
