import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Store } from "@lab/db";
import { createLogger } from "@lab/observability";
import { createApp } from "./app.ts";
import { AwsEc2 } from "./aws.ts";
import { buildServices, recoverAfterStart } from "./build.ts";
import { loadCatalog } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { createGatewayApi } from "./gateway-api.ts";
import { HttpGpuClient } from "./gpu-client.ts";
import { createWorkerSampler, secretsPresent, triggerWorkerShutdown, workerLogs } from "./host.ts";
import { buildMockServices } from "./mock.ts";
import type { Services } from "./services.ts";
import { systemClock } from "./types.ts";

const log = createLogger("control");
// A stray failure in a background task is logged; it must not take the operator's control plane down.
process.on("unhandledRejection", (reason) => log.error("unhandled_rejection", { detail: String(reason) }));
process.on("uncaughtException", (error) => log.error("uncaught_exception", { detail: String(error) }));
const config = loadConfig(process.env);
const catalogRoot = process.env.LAB_CATALOG_ROOT
  ?? (existsSync(`${config.releaseRoot}/models/catalog.yaml`) ? config.releaseRoot : join(import.meta.dir, "..", "..", ".."));
const catalog = loadCatalog(catalogRoot);

let services: Services;
if (config.mode === "mock") {
  services = buildMockServices(config, catalog, log);
  log.warn("mock_mode", { note: "simulated EC2 and GPU; no AWS access, no real model" });
} else {
  mkdirSync(`${config.dataDir}/control`, { recursive: true });
  const readSecret = (name: string) => (existsSync(`${config.secretsDir}/${name}`) ? readFileSync(`${config.secretsDir}/${name}`, "utf8").trim() : null);
  services = buildServices({
    config, catalog, log, clock: systemClock,
    store: new Store(`${config.dataDir}/control/control.sqlite`),
    ec2: new AwsEc2(config.region, { gpu: config.gpuInstanceId!, worker: config.workerInstanceId }),
    gpu: new HttpGpuClient(config.gpuUrl, config.tls),
    workerSampler: createWorkerSampler(config.dataDir),
    workerLogs,
    triggerWorkerShutdown,
    secretsPresent: () => secretsPresent(config.secretsDir),
    hubToken: readSecret("hf-token"),
  });
  const credential = readSecret("operator-credential");
  if (credential) await services.auth.setCredential(credential);
  recoverAfterStart(services);
}

function every(seconds: number, name: string, work: () => Promise<void>): void {
  void (async () => {
    for (;;) {
      try {
        await work();
      } catch (error) {
        log.error("loop_failed", { loop: name, detail: String(error) });
      }
      await systemClock.sleep(seconds);
    }
  })();
}
every(config.mode === "mock" ? 2 : config.reconcileSeconds, "reconcile", () => services.reconciler.tick());
every(config.mode === "mock" ? 2 : config.sampleSeconds, "sample", () => services.reconciler.sample());

function listenUnix(path: string, fetch: (request: Request) => Response | Promise<Response>): void {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  Bun.serve({ unix: path, fetch });
  chmodSync(path, 0o660); // the directory's group decides who may connect
}

const dashboard = createApp(services, "serve");
Bun.serve({ hostname: config.listenHost, port: config.listenPort, fetch: (request) => dashboard.fetch(request), idleTimeout: 120 });
log.info("listening", { address: `${config.listenHost}:${config.listenPort}`, mode: config.mode, version: config.version });

if (config.mode === "live") {
  const admin = createApp(services, "admin_socket");
  listenUnix(config.adminSocket, (request) => admin.fetch(request));
  const gateway = createGatewayApi(services);
  listenUnix(config.controlSocket, (request) => gateway.fetch(request));
}
