import type { LogLine } from "@lab/contracts";
import type { Store } from "@lab/db";
import type { Logger } from "@lab/observability";
import { Auth } from "./auth.ts";
import type { Catalog } from "./catalog.ts";
import type { Config } from "./config.ts";
import { Costs, type StorageSizes } from "./costs.ts";
import { type FetchLike, Hub } from "./hub.ts";
import { JobService } from "./jobs.ts";
import { Reconciler, type WorkerSampler } from "./reconcile.ts";
import type { Services } from "./services.ts";
import { StatusService } from "./status.ts";
import type { Clock, Ec2, GpuClient } from "./types.ts";
import { WakeCoordinator } from "./wake.ts";

export interface BuildInput {
  config: Config;
  store: Store;
  clock: Clock;
  log: Logger;
  ec2: Ec2;
  gpu: GpuClient;
  catalog: Catalog;
  workerSampler: WorkerSampler;
  workerLogs: (service: string, limit: number) => LogLine[];
  triggerWorkerShutdown: () => Promise<void>;
  secretsPresent: () => Record<string, boolean>;
  hubFetch?: FetchLike;
  hubToken?: string | null;
  storage?: StorageSizes;
  shutdownDelayMs?: number;
  mock?: Services["mock"];
}

export const DEFAULT_STORAGE: StorageSizes = {
  workerRootGib: 30, workerDataGib: 250, gpuRootGib: 100, gpuModelGib: 1024, gpuModelIops: 6000, gpuModelThroughputMibps: 500,
};

export function buildServices(input: BuildInput): Services {
  const { config, store, clock, log, ec2, gpu, catalog } = input;
  const costs = new Costs(store, clock, config, input.storage ?? DEFAULT_STORAGE);
  const wake = new WakeCoordinator({
    store, ec2, gpu, clock, log, budget: costs,
    options: { wakeDeadlineSeconds: config.wakeDeadlineSeconds, modelLoadSeconds: config.modelLoadSeconds, reservationSeconds: config.reservationSeconds, queueCap: config.queueCap },
  });
  const reconciler = new Reconciler({ store, ec2, gpu, clock, log, costs, config, workerSampler: input.workerSampler });
  const jobs = new JobService({ store, wake, ec2, gpu, clock, log, reconciler, stopWaitSeconds: 900 });
  const status = new StatusService({ store, clock, config, wake, costs, catalog, startedAt: clock.now() });
  return {
    config, store, clock, log, catalog, gpu, ec2, costs, wake, reconciler, jobs, status,
    auth: new Auth(store, clock, config),
    hub: new Hub(store, clock, input.hubFetch, input.hubToken ?? null),
    triggerWorkerShutdown: input.triggerWorkerShutdown,
    shutdownDelayMs: input.shutdownDelayMs ?? 1000,
    workerLogs: input.workerLogs,
    secretsPresent: input.secretsPresent,
    mock: input.mock,
  };
}

export function recoverAfterStart(services: Services): void {
  services.store.run("DELETE FROM worker_shutdown WHERE id = 1");
  services.wake.recover();
  services.jobs.recover();
}
