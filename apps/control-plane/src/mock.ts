/** MOCK MODE (LAB_MODE=mock): the real management API in front of a simulated EC2 + GPU. Never used in a deployment. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@lab/db";
import type { Logger } from "@lab/observability";
import { buildServices } from "./build.ts";
import type { Catalog } from "./catalog.ts";
import type { Config } from "./config.ts";
import { FakeLab } from "./fakes.ts";
import type { Services } from "./services.ts";
import { iso, systemClock } from "./types.ts";

const MOCK_PROFILE = { profile_id: "mock-model", repo_id: "mock-org/mock-model", revision: "0".repeat(40) };
export const MOCK_SCENARIOS = ["stopped", "running_idle", "running_busy", "starting", "stale", "worker_stop_conflict"] as const;

export function buildMockServices(config: Config, catalog: Catalog, log: Logger): Services {
  const clock = systemClock;
  const store = new Store(join(mkdtempSync(join(tmpdir(), "lab-mock-")), "control.sqlite"));
  const lab = new FakeLab(clock);
  lab.profiles.set(MOCK_PROFILE.profile_id, { repo_id: MOCK_PROFILE.repo_id, revision: MOCK_PROFILE.revision, engine: "vllm", downloaded: true });

  catalog.profiles.push({
    id: MOCK_PROFILE.profile_id, repo_id: MOCK_PROFILE.repo_id, revision: MOCK_PROFILE.revision, engine: "vllm",
    image: `mock.invalid/engine@sha256:${"0".repeat(64)}`, artifact_format: "safetensors", quantization: null, architecture: null,
    purpose: "MOCK profile (synthetic; no real model)", license: null, enabled: true, blockers: [],
    limits: { context_default: 32768, context_verified_max: 32768, output_default: 8192, concurrent_requests: 1 },
    capabilities: { tools: true, reasoning: null, images: null }, settings: {}, settings_schema_version: 1,
    resources: { min_gpu_vram_gib: null, min_host_ram_gib: null, model_disk_bytes: null }, docs_url: null,
  });

  const services: Services = buildServices({
    config, store, clock, log, catalog, ec2: lab.ec2, gpu: lab.gpu,
    workerSampler: () => ({ cpu_percent: 7, memory_total_bytes: 16 * 2 ** 30, memory_used_bytes: 5 * 2 ** 30, swap_used_bytes: 0,
      disks: [{ mount: config.dataDir, total_bytes: 250 * 2 ** 30, used_bytes: 12 * 2 ** 30 }] }),
    workerLogs: (service) => [{ at: iso(clock.now()), level: "info", message: `MOCK ${service} log line (synthetic)` }],
    triggerWorkerShutdown: async () => log.info("mock_worker_shutdown", { note: "nothing is powered off in mock mode" }),
    secretsPresent: () => ({ mtls_ca: false, mtls_control_client: false, operator_credential: false, hf_token_for_metadata: false, search_api_key: false }),
    hubFetch: async () => new Response(JSON.stringify([{ id: MOCK_PROFILE.repo_id, tags: ["safetensors", "license:apache-2.0"], downloads: 0, lastModified: iso(clock.now()) }]),
      { headers: { "content-type": "application/json" } }),
    mock: { scenario: (name) => scenario(name) },
  });

  function scenario(name: string): void {
    if (!(MOCK_SCENARIOS as readonly string[]).includes(name)) throw new Error(`unknown scenario ${name}`);
    for (const table of ["jobs", "demands", "worker_shutdown", "alerts", "observations", "metrics_samples", "cost_intervals"]) store.run(`DELETE FROM ${table}`);
    store.run("UPDATE wake_state SET phase = 'idle', error_code = NULL, error_message = NULL WHERE id = 1");
    store.run("UPDATE desired_state SET profile_id = ?, repo_id = ?, revision = ? WHERE id = 1", MOCK_PROFILE.profile_id, MOCK_PROFILE.repo_id, MOCK_PROFILE.revision);
    Object.assign(lab, { ec2State: "stopped", supervisorDown: false, supervisorNeverReady: false, inferenceLeases: 0, bootSeconds: 40, startError: null });

    if (name === "stopped") return;
    if (name === "starting") {
      lab.bootSeconds = 3600;
      services.jobs.submit({ type: "gpu_start", params: { confirm_cost: true }, idempotencyKey: `mock-start-${crypto.randomUUID()}`, actor: "mock-operator" });
      return;
    }
    lab.bootNow();
    lab.loadNow(MOCK_PROFILE.profile_id);
    if (name === "running_busy") lab.inferenceLeases = 1;
    if (name === "stale") {
      void services.reconciler.tick().then(() => {
        lab.supervisorDown = true;
        const old = iso(new Date(clock.now().getTime() - 10 * 60_000));
        store.run("UPDATE observations SET observed_at = ? WHERE kind IN ('gpu_status', 'gpu_sample')", old);
      });
    }
    if (name === "worker_stop_conflict") {
      store.run(
        `INSERT INTO jobs (job_id, type, state, owner, idempotency_key, params, created_at, started_at)
         VALUES (?, 'model_download', 'running', 'mock-operator', ?, '{}', ?, ?)`,
        crypto.randomUUID(), `mock-conflict-${crypto.randomUUID()}`, iso(clock.now()), iso(clock.now()),
      );
    }
  }

  scenario("stopped");
  return services;
}
