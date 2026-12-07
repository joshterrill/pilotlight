import {
  API,
  type BenchmarkListResponse,
  type CostsResponse,
  type GpuMetricsResponse,
  type InstancesResponse,
  type InventoryResponse,
  type StatusResponse,
  type WorkspacesResponse,
} from "@lab/contracts";
import { watch } from "vue";
import { useApp } from "./app-context.ts";
import { usePolling } from "./composables/usePolling.ts";
import type { MetricWindow } from "./lib/prefs.ts";

/** Polled, read-only resources: all are served from the worker's cached observations; none can wake the GPU. */
export function useStatus() {
  const { api } = useApp();
  return usePolling<StatusResponse>("status", (signal) => api.get(API.status, { signal }));
}

const STEP_SECONDS: Record<MetricWindow, number> = { 900: 5, 3600: 15, 21600: 60, 86400: 300, 604800: 1800 };

export function useGpuMetrics() {
  const { api, state } = useApp();
  const polled = usePolling<GpuMetricsResponse>("gpu-metrics", (signal) =>
    api.get(API.gpuMetrics, { signal, query: { window: state.metricWindow, step: STEP_SECONDS[state.metricWindow] } }),
  );
  watch(
    () => state.metricWindow,
    () => polled.restart(),
  );
  return polled;
}

export function useInstances() {
  const { api } = useApp();
  return usePolling<InstancesResponse>("instances", (signal) => api.get(API.instances, { signal }));
}

export function useCosts() {
  const { api } = useApp();
  return usePolling<CostsResponse>("costs", (signal) => api.get(API.costs, { signal }));
}

export function useInventory() {
  const { api } = useApp();
  return usePolling<InventoryResponse>("inventory", (signal) => api.get(API.modelsInventory, { signal }));
}

export function useBenchmarks() {
  const { api } = useApp();
  return usePolling<BenchmarkListResponse>("benchmarks", (signal) => api.get(API.benchmarks, { signal }));
}

export function useWorkspaces() {
  const { api } = useApp();
  return usePolling<WorkspacesResponse>("workspaces", (signal) => api.get(API.workspaces, { signal }));
}
