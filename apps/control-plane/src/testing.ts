/** Test rig: the real control plane wired to the MOCK lab, a fake clock and an in-memory database. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADERS } from "@lab/contracts";
import { Store } from "@lab/db";
import { silentLogger } from "@lab/observability";
import { createApp } from "./app.ts";
import type { Transport } from "./auth.ts";
import { buildServices } from "./build.ts";
import { loadCatalog } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { FakeClock, FakeLab } from "./fakes.ts";
import type { FetchLike } from "./hub.ts";

export const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
export const OPERATOR = "operator@example.com";
export const ORIGIN = "https://lab-worker.example.ts.net";
export const TEST_PROFILE = { profile_id: "test-model", repo_id: "test-org/test-model", revision: "b".repeat(40) };
export const RATES = {
  source: "test fixture", as_of: "2026-12-01", region: "us-west-2", gpu_hourly_usd: 10, worker_hourly_usd: 0.2,
  ebs_gp3_gb_month_usd: 0.08, public_ipv4_hourly_usd: 0.005,
};

export function rig(options: { hubFetch?: FetchLike; rates?: object | null; env?: Record<string, string> } = {}) {
  const clock = new FakeClock();
  const lab = new FakeLab(clock);
  lab.profiles.set(TEST_PROFILE.profile_id, { repo_id: TEST_PROFILE.repo_id, revision: TEST_PROFILE.revision, engine: "vllm", downloaded: true });
  const dir = mkdtempSync(join(tmpdir(), "lab-control-test-"));
  const pricingFile = join(dir, "pricing.json");
  if (options.rates !== null) writeFileSync(pricingFile, JSON.stringify(options.rates ?? RATES));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>dashboard</title>");
  writeFileSync(join(dir, "app.js"), "console.log('asset')");

  const config = loadConfig({
    LAB_GPU_INSTANCE_ID: "i-0123456789abcdef0", LAB_ACCESS_MODE: "vpn", LAB_OPERATOR_LOGINS: OPERATOR, LAB_ALLOWED_ORIGINS: ORIGIN,
    LAB_PRICING_FILE: pricingFile, LAB_DASHBOARD_DIR: dir, LAB_DATA_DIR: join(dir, "data"), LAB_RELEASE_ROOT: REPO_ROOT,
    LAB_SECRETS_DIR: join(dir, "secrets"), ...options.env,
  });
  const catalog = loadCatalog(REPO_ROOT);
  catalog.profiles.push({
    id: TEST_PROFILE.profile_id, repo_id: TEST_PROFILE.repo_id, revision: TEST_PROFILE.revision, engine: "vllm",
    image: `registry.example/vllm@sha256:${"a".repeat(64)}`, artifact_format: "safetensors", quantization: null, architecture: null,
    purpose: "test profile", license: "apache-2.0", enabled: true, blockers: [],
    limits: { context_default: 32768, context_verified_max: 65536, output_default: 8192, concurrent_requests: 1 },
    capabilities: { tools: true, reasoning: null, images: null }, settings: {}, settings_schema_version: 1,
    resources: { min_gpu_vram_gib: null, min_host_ram_gib: null, model_disk_bytes: null }, docs_url: null,
  });

  const shutdown = { calls: 0, fail: false };
  const services = buildServices({
    config, catalog, clock, log: silentLogger, store: new Store(":memory:"), ec2: lab.ec2, gpu: lab.gpu,
    workerSampler: () => ({ cpu_percent: 5, memory_total_bytes: 16 * 2 ** 30, memory_used_bytes: 4 * 2 ** 30, swap_used_bytes: 0,
      disks: [{ mount: config.dataDir, total_bytes: 250 * 2 ** 30, used_bytes: 10 * 2 ** 30 }] }),
    workerLogs: (service) => [{ at: "2026-12-06T20:00:00Z", level: "info", message: `${service} started` }],
    triggerWorkerShutdown: async () => {
      shutdown.calls++;
      if (shutdown.fail) throw new Error("helper unit failed");
    },
    secretsPresent: () => ({ mtls_ca: true }),
    hubFetch: options.hubFetch,
    shutdownDelayMs: 5,
  });
  const apps = { serve: createApp(services, "serve"), admin_socket: createApp(services, "admin_socket") };
  const csrf = services.auth.csrfToken(OPERATOR);
  let keys = 0;

  async function call(method: string, path: string, options: {
    body?: unknown; headers?: Record<string, string | null>; transport?: Transport; key?: string;
  } = {}): Promise<{ status: number; body: any; headers: Headers }> {
    const mutating = method !== "GET";
    const headers: Record<string, string> = { [HEADERS.tailscaleLogin]: OPERATOR };
    if (mutating) Object.assign(headers, { origin: ORIGIN, [HEADERS.csrf]: csrf, [HEADERS.idempotencyKey]: options.key ?? `test-key-${++keys}`, "content-type": "application/json" });
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (value === null) delete headers[name];
      else headers[name] = value;
    }
    const response = await apps[options.transport ?? "serve"].handle(new Request(`http://127.0.0.1:8080${path}`, {
      method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }));
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON (static file)
    }
    return { status: response.status, body, headers: response.headers };
  }

  async function running(): Promise<void> {
    lab.bootNow();
    lab.loadNow(TEST_PROFILE.profile_id);
    services.store.run("UPDATE desired_state SET profile_id = ?, repo_id = ?, revision = ? WHERE id = 1", TEST_PROFILE.profile_id, TEST_PROFILE.repo_id, TEST_PROFILE.revision);
    await observe();
  }

  async function observe(): Promise<void> {
    await services.reconciler.tick();
    await services.reconciler.sample();
  }

  return { clock, lab, services, store: services.store, config, catalog, call, running, observe, shutdown, dir, pricingFile };
}
