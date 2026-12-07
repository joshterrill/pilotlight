import type { LogLine } from "@lab/contracts";
import type { Store } from "@lab/db";
import type { Logger } from "@lab/observability";
import type { Auth } from "./auth.ts";
import type { Catalog } from "./catalog.ts";
import type { Config } from "./config.ts";
import type { Costs } from "./costs.ts";
import type { Hub } from "./hub.ts";
import type { JobService } from "./jobs.ts";
import type { Reconciler } from "./reconcile.ts";
import type { StatusService } from "./status.ts";
import type { Clock, Ec2, GpuClient } from "./types.ts";
import type { WakeCoordinator } from "./wake.ts";

export interface Services {
  config: Config;
  store: Store;
  clock: Clock;
  log: Logger;
  auth: Auth;
  wake: WakeCoordinator;
  jobs: JobService;
  status: StatusService;
  costs: Costs;
  hub: Hub;
  catalog: Catalog;
  gpu: GpuClient;
  ec2: Ec2;
  reconciler: Reconciler;
  triggerWorkerShutdown: () => Promise<void>;
  shutdownDelayMs: number;
  workerLogs: (service: string, limit: number) => LogLine[];
  secretsPresent: () => Record<string, boolean>;
  mock?: { scenario(name: string): void };
}

export const TASK_LIMITS = { toolCalls: 40, generatedTokens: 64_000, activeSeconds: 45 * 60 } as const;
