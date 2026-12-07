import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GPU_API, GpuStatus, HEADERS, validationErrors } from "@lab/contracts";
import { HttpGpuClient } from "@lab/control-plane/src/gpu-client.ts";
import { GpuApiError, GpuUnreachable } from "@lab/control-plane/src/types.ts";

const REPO = join(import.meta.dir, "..", "..");
const dir = mkdtempSync(join(tmpdir(), "lab-wire-"));
const certs = join(dir, "pki");
let server: ReturnType<typeof spawnSupervisor>;
const spawnSupervisor = (stateDir: string) =>
  Bun.spawn(["uv", "run", "--quiet", "python", "-m", "tests.serve_mock", certs, stateDir], { cwd: join(REPO, "gpu"), stdout: "pipe", stderr: "inherit" });
let url = "";
const available = Bun.which("uv") !== null;
const files = (identity: string) => ({ cert: join(certs, `${identity}.crt`), key: join(certs, `${identity}.key`), ca: join(certs, "ca.crt") });
const tls = (identity: string) => ({ cert: readFileSync(files(identity).cert, "utf8"), key: readFileSync(files(identity).key, "utf8"), ca: readFileSync(files(identity).ca, "utf8") });

beforeAll(async () => {
  if (!available) return;
  expect(Bun.spawnSync([join(REPO, "scripts", "gen-certs.sh"), certs, "127.0.0.1", "2"]).exitCode).toBe(0);
  server = spawnSupervisor(join(dir, "state"));
  const reader = server.stdout.getReader();
  let output = "";
  while (!output.includes("READY")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`supervisor exited before it was ready: ${output}`);
    output += new TextDecoder().decode(value);
  }
  url = `https://127.0.0.1:${/READY (\d+)/.exec(output)![1]}`;
  await Bun.sleep(300);
}, 60_000);

afterAll(() => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!available)("worker clients against the Python supervisor over mTLS", () => {
  test("control client: status, reservation, job and inventory all satisfy the shared contracts", async () => {
    const control = new HttpGpuClient(url, files("control-client"));
    const status = await control.status();
    expect(validationErrors(GpuStatus, status)).toEqual([]);
    expect(status).toMatchObject({ service_state: "ready", loaded_model: null, draining: false });

    const reservation = await control.reserve({ request_id: "wake-integration-1", kind: "reservation", ttl_seconds: 60, reason: "integration test" });
    expect((await control.status()).leases.by_kind.reservation).toBe(1);
    await control.releaseReservation(reservation.reservation_id);

    const jobId = crypto.randomUUID();
    await control.submitJob({ job_id: jobId, type: "load", params: { profile_id: "test-model" } });
    let job = await control.job(jobId);
    for (let i = 0; i < 100 && job.state === "running"; i++) {
      await Bun.sleep(50);
      job = await control.job(jobId);
    }
    expect(job.state).toBe("succeeded");
    const loaded = (await control.status()).loaded_model!;
    expect(loaded).toMatchObject({ profile_id: "test-model", epoch: 1, capabilities: { tools: true } });
    expect((await control.inventory()).items[0]).toMatchObject({ state: "verified", loaded: true });
    expect((await control.metrics()).errors).toEqual(["nvml unavailable: MOCK host has no GPU"]);

    const refused = control.submitJob({ job_id: crypto.randomUUID(), type: "load", params: { profile_id: "no-such-profile" } });
    expect(refused).rejects.toBeInstanceOf(GpuApiError);
    expect(refused).rejects.toMatchObject({ status: 422, preAdmission: true });
  });

  test("gateway client: streams a completion; the control certificate cannot run inference and vice versa", async () => {
    const chat = (identity: string) => fetch(`${url}${GPU_API.chat}`, {
      method: "POST", tls: tls(identity), headers: { "content-type": "application/json", [HEADERS.requestId]: `req-${crypto.randomUUID()}` },
      body: JSON.stringify({ model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const response = await chat("gateway-client");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get(HEADERS.modelEpoch)).toBe("1");
    const text = await response.text();
    expect(text).toContain('"content": "tok0 "');
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);

    const asControl = await chat("control-client");
    expect(asControl.status).toBe(403);
    expect(await asControl.json()).toMatchObject({ code: "forbidden_role" });
    expect(new HttpGpuClient(url, files("gateway-client")).status()).rejects.toMatchObject({ status: 403 });

    const control = new HttpGpuClient(url, files("control-client"));
    expect((await control.status()).leases.active).toBe(0);
  });

  test("a drain is a retryable pre-admission refusal on the wire", async () => {
    const control = new HttpGpuClient(url, files("control-client"));
    expect((await control.drain({ request_id: "stop-integration-1", reason: "manual_stop" })).draining).toBe(true);
    const response = await fetch(`${url}${GPU_API.chat}`, {
      method: "POST", tls: tls("gateway-client"), headers: { "content-type": "application/json", [HEADERS.requestId]: "req-after-drain-1" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).not.toBeNull();
    expect(await response.json()).toMatchObject({ code: "admission_closed", retryable: true, pre_admission: true });
  });

  test("without a client certificate, or to an untrusted server, the client reports the GPU as unreachable", async () => {
    expect(fetch(`${url}/health`, { tls: { ca: readFileSync(files("control-client").ca, "utf8") } })).rejects.toThrow();
    const rogue = join(dir, "rogue");
    Bun.spawnSync([join(REPO, "scripts", "gen-certs.sh"), rogue, "127.0.0.1", "2"]);
    const wrongCa = new HttpGpuClient(url, { ...files("control-client"), ca: join(rogue, "ca.crt") });
    expect(wrongCa.status()).rejects.toBeInstanceOf(GpuUnreachable);
  });
});
