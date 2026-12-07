import { expect, test } from "bun:test";
import {
  BenchmarkResult,
  CatalogProfile,
  CatalogResponse,
  CostsResponse,
  GpuMetricsResponse,
  GpuSample,
  InstancesResponse,
  InventoryItem,
  InventoryResponse,
  Job,
  JobDetail,
  LogsResponse,
  ModelPlan,
  ModelSearchResponse,
  SettingsResponse,
  StatusResponse,
  WorkspacesResponse,
} from "@lab/contracts";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import * as f from "./fixtures.ts";

const cases: [string, TSchema, unknown][] = [
  ["statusStopped", StatusResponse, f.statusStopped()],
  ["statusRunningIdle", StatusResponse, f.statusRunningIdle()],
  ["gpuSample", GpuSample, f.gpuSample()],
  ["gpuMetrics", GpuMetricsResponse, f.gpuMetrics()],
  ["benchmarkResult", BenchmarkResult, f.benchmarkResult()],
  ["catalogProfile", CatalogProfile, f.catalogProfile()],
  ["inventoryItem", InventoryItem, f.inventoryItem()],
  ["job", Job, f.job()],
  ["modelPlan", ModelPlan, f.modelPlan()],
  ["costs", CostsResponse, f.costs()],
  ["instances", InstancesResponse, f.instances()],
  ["inventory", InventoryResponse, f.inventory()],
  ["catalog", CatalogResponse, f.catalog()],
  ["searchResults", ModelSearchResponse, f.searchResults()],
  ["jobDetail", JobDetail, f.jobDetail()],
  ["logs", LogsResponse, f.logs()],
  ["workspaces", WorkspacesResponse, f.workspaces()],
  ["settings", SettingsResponse, f.settings()],
];

for (const [name, schema, value] of cases) {
  test(`fixture ${name} matches its API contract`, () => {
    const errors = [...Value.Errors(schema, value)].map((e) => `${e.path}: ${e.message}`);
    expect(errors).toEqual([]);
  });
}
