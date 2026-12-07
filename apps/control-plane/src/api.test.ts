import { describe, expect, test } from "bun:test";
import {
  API,
  CONFIRM,
  CostsResponse,
  ErrorBody,
  GpuMetricsResponse,
  HEADERS,
  InstancesResponse,
  InventoryResponse,
  JobAccepted,
  JobDetail,
  JobListResponse,
  LogsResponse,
  ModelPlan,
  NO_WAKE_ROUTES,
  SessionResponse,
  SettingsResponse,
  StatusResponse,
  WorkerStopAccepted,
  WorkspaceCreateResponse,
  WorkspacesResponse,
  apiPath,
  validationErrors,
} from "@lab/contracts";
import { recoverAfterStart } from "./build.ts";
import { loadConfig } from "./config.ts";
import { ORIGIN, RATES, TEST_PROFILE, rig } from "./testing.ts";

const conforms = (schema: Parameters<typeof validationErrors>[0], value: unknown) => expect(validationErrors(schema, value)).toEqual([]);

const hubRevision = (files: Array<{ rfilename: string; size?: number }>, extra: object = {}) =>
  (async () => new Response(JSON.stringify({ sha: "c".repeat(40), siblings: files, tags: ["license:apache-2.0"], gated: false, ...extra }), { headers: { "content-type": "application/json" } }));

describe("deployment configuration", () => {
  const base = { LAB_GPU_INSTANCE_ID: "i-0123456789abcdef0" };

  test("access defaults to private and needs no Tailscale login", () => {
    expect(loadConfig(base)).toMatchObject({ accessMode: "private", operatorLogins: [] });
    expect(loadConfig({ ...base, LAB_ACCESS_MODE: "public" }).accessMode).toBe("public");
  });

  test("vpn access needs at least one operator login", () => {
    expect(() => loadConfig({ ...base, LAB_ACCESS_MODE: "vpn" })).toThrow("LAB_OPERATOR_LOGINS");
    expect(loadConfig({ ...base, LAB_ACCESS_MODE: "vpn", LAB_OPERATOR_LOGINS: "Operator@Example.com" })).toMatchObject({ accessMode: "vpn", operatorLogins: ["operator@example.com"] });
  });

  test("an unknown access mode is refused rather than guessed", () => {
    expect(() => loadConfig({ ...base, LAB_ACCESS_MODE: "open" })).toThrow("LAB_ACCESS_MODE");
  });

  test.each(["private", "public", "vpn"])("%s access: the admin listener still binds loopback only", (mode) => {
    expect(() => loadConfig({ ...base, LAB_ACCESS_MODE: mode, LAB_OPERATOR_LOGINS: "operator@example.com", LAB_LISTEN_HOST: "0.0.0.0" })).toThrow("127.0.0.1");
  });
});

describe("authentication and request forgery", () => {
  test("no identity is refused; the allowlisted Tailscale identity is accepted", async () => {
    const { call } = rig();
    expect((await call("GET", API.status, { headers: { [HEADERS.tailscaleLogin]: null } })).status).toBe(401);
    const session = await call("GET", API.session);
    expect(session.status).toBe(200);
    conforms(SessionResponse, session.body);
    expect(session.body).toMatchObject({ identity: "operator@example.com", auth: "tailscale" });
  });

  test("another tailnet user (or a forged identity header) is refused, including for reads", async () => {
    const { call, lab } = rig();
    for (const login of ["attacker@example.com", "OPERATOR@evil.example", "operator@example.com.evil.example"]) {
      const response = await call("GET", API.status, { headers: { [HEADERS.tailscaleLogin]: login } });
      expect(response.status).toBe(403);
      conforms(ErrorBody, response.body);
      expect(response.body.code).toBe("identity_not_allowed");
      expect((await call("POST", API.gpuStart, { body: { confirm_cost: true }, headers: { [HEADERS.tailscaleLogin]: login } })).status).toBe(403);
    }
    expect(lab.startCalls).toBe(0);
  });

  test.each([
    ["missing Origin", { origin: null }, "origin_not_allowed"],
    ["foreign Origin", { origin: "https://evil.example" }, "origin_not_allowed"],
    ["cross-site fetch metadata", { "sec-fetch-site": "cross-site" }, "origin_not_allowed"],
    ["missing CSRF token", { [HEADERS.csrf]: null }, "csrf_invalid"],
    ["wrong CSRF token", { [HEADERS.csrf]: "0".repeat(64) }, "csrf_invalid"],
  ] as const)("mutation with %s is refused and changes nothing", async (_name, headers, code) => {
    const { call, lab, store } = rig();
    const response = await call("POST", API.gpuStart, { body: { confirm_cost: true }, headers });
    expect([response.status, response.body.code]).toEqual([403, code]);
    expect(lab.startCalls).toBe(0);
    expect(store.all("SELECT 1 FROM jobs")).toEqual([]);
  });

  test("mutations need an idempotency key, valid JSON and only known fields", async () => {
    const { call } = rig();
    expect((await call("POST", API.gpuStart, { body: { confirm_cost: true }, headers: { [HEADERS.idempotencyKey]: null } })).status).toBe(400);
    expect((await call("POST", API.gpuStart, { body: { confirm_cost: true, instance_id: "i-0attacker" } })).status).toBe(422);
    expect((await call("POST", API.gpuStart, { body: { confirm_cost: "yes" } })).status).toBe(422);
    expect((await call("POST", API.gpuStart, { body: { confirm_cost: false } })).body.code).toBe("confirmation_required");
  });

  test("the admin socket (operator CLI) needs no browser tokens; the dashboard listener has no CLI-only routes", async () => {
    const { call, services } = rig();
    await call("POST", API.workspaces, { body: { name: "ws-one" } });
    const viaSocket = await call("POST", `${API.workspaces}/ws-one/token`, { transport: "admin_socket", headers: { origin: null, [HEADERS.csrf]: null, [HEADERS.tailscaleLogin]: null } });
    expect(viaSocket.status).toBe(200);
    expect(viaSocket.body.gateway_token).toMatch(/^lab_/);
    expect((await call("POST", `${API.workspaces}/ws-one/token`)).status).toBe(404);
    expect(services.store.all<{ actor: string }>("SELECT actor FROM audit_events WHERE action = 'workspace.rotate_token'")).toEqual([{ actor: "local-operator" }]);
  });

  test("password fallback: Argon2id hash, strict cookie, rate limit", async () => {
    const { call, services, store } = rig();
    await services.auth.setCredential("correct horse battery staple 42");
    expect(store.setting<string>("operator_credential_hash", "")).toStartWith("$argon2id$");
    const anonymous = { [HEADERS.tailscaleLogin]: null };

    const good = await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: anonymous });
    expect(good.status).toBe(200);
    const cookie = good.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Secure");
    const session = await call("GET", API.session, { headers: { ...anonymous, cookie: cookie.split(";")[0]! } });
    expect(session.body).toMatchObject({ auth: "password" });

    expect((await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: { ...anonymous, origin: "https://evil.example" } })).status).toBe(403);
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await call("POST", API.login, { body: { credential: "wrong credential value!" }, headers: anonymous })).status).toBe(401);
    }
    expect((await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: anonymous })).status).toBe(429);
  });

  test.each(["public", "private"])("%s access: the Tailscale identity header is ignored, even when it names the operator", async (mode) => {
    const { call, lab } = rig({ env: { LAB_ACCESS_MODE: mode } });
    expect((await call("GET", API.status)).status).toBe(401);
    expect((await call("GET", API.session)).status).toBe(401);
    expect((await call("POST", API.gpuStart, { body: { confirm_cost: true } })).status).toBe(401);
    expect(lab.startCalls).toBe(0);
  });

  test("public access: the generated password is the way in, and no Tailscale login has to be configured", async () => {
    const publicOrigin = "https://lab.example.com";
    const { call, services, lab } = rig({ env: { LAB_ACCESS_MODE: "public", LAB_OPERATOR_LOGINS: "", LAB_ALLOWED_ORIGINS: publicOrigin } });
    await services.auth.setCredential("correct horse battery staple 42");
    const anonymous = { [HEADERS.tailscaleLogin]: null, origin: publicOrigin };

    expect((await call("GET", API.status, { headers: anonymous })).status).toBe(401);
    expect((await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: { ...anonymous, origin: ORIGIN } })).status).toBe(403);
    const login = await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: anonymous });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const session = await call("GET", API.session, { headers: { ...anonymous, cookie } });
    expect(session.body).toMatchObject({ identity: "operator", auth: "password" });
    conforms(SessionResponse, session.body);

    const start = await call("POST", API.gpuStart, { body: { confirm_cost: true }, headers: { ...anonymous, cookie, [HEADERS.csrf]: session.body.csrf_token } });
    expect(start.status).toBe(202);
    expect((await call("POST", API.gpuStop, { body: {}, headers: { ...anonymous, cookie, [HEADERS.csrf]: "0".repeat(64) } })).status).toBe(403);
    expect(lab.startCalls).toBeLessThanOrEqual(1);
  });

  test("private access: signing in through a port-forward works in browsers that refuse Secure cookies on http://localhost", async () => {
    const { call, services } = rig({ env: { LAB_ACCESS_MODE: "private", LAB_OPERATOR_LOGINS: "", LAB_ALLOWED_ORIGINS: "" } });
    await services.auth.setCredential("correct horse battery staple 42");
    for (const origin of ["http://localhost:8080", "http://127.0.0.1:8080"]) {
      const anonymous = { [HEADERS.tailscaleLogin]: null, origin };
      const login = await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: anonymous });
      expect(login.status).toBe(200);
      const cookie = login.headers.get("set-cookie")!;
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).not.toContain("Secure");
      const session = await call("GET", API.session, { headers: { ...anonymous, cookie: cookie.split(";")[0]! } });
      expect(session.body).toMatchObject({ identity: "operator", auth: "password" });
      const stop = await call("POST", API.gpuStop, { body: {}, headers: { ...anonymous, cookie: cookie.split(";")[0]!, [HEADERS.csrf]: session.body.csrf_token } });
      expect(stop.status).not.toBe(403);
      const logout = await call("POST", API.logout, { body: {}, headers: { ...anonymous, cookie: cookie.split(";")[0]!, [HEADERS.csrf]: session.body.csrf_token } });
      expect(logout.headers.get("set-cookie")).not.toContain("Secure");
    }
    expect((await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: { [HEADERS.tailscaleLogin]: null, origin: "http://localhost:9999" } })).status).toBe(403);
  });

  test("public access: failed sign-ins are counted per client address, so a stranger cannot lock the operator out", async () => {
    const { call, services } = rig({ env: { LAB_ACCESS_MODE: "public" } });
    await services.auth.setCredential("correct horse battery staple 42");
    const from = (address: string) => ({ [HEADERS.tailscaleLogin]: null, "x-forwarded-for": address });
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await call("POST", API.login, { body: { credential: "wrong credential value!" }, headers: from("203.0.113.9") })).status).toBe(401);
    }
    expect((await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: from("203.0.113.9") })).status).toBe(429);
    // The proxy appends the real peer last; anything before it was supplied by the client.
    expect((await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: from("198.51.100.7, 203.0.113.9") })).status).toBe(429);
    expect((await call("POST", API.login, { body: { credential: "correct horse battery staple 42" }, headers: from("198.51.100.7") })).status).toBe(200);
  });

  test("public access: failed sign-ins from many addresses are capped overall", async () => {
    const { call } = rig({ env: { LAB_ACCESS_MODE: "public" } });
    const attempt = (address: string) => call("POST", API.login, { body: { credential: "wrong credential value!" }, headers: { [HEADERS.tailscaleLogin]: null, "x-forwarded-for": address } });
    for (let client = 0; client < 50; client++) expect((await attempt(`198.51.100.${client}`)).status).toBe(401);
    expect((await attempt("203.0.113.200")).status).toBe(429);
  });

  test.each(["vpn", "private"])("%s access: X-Forwarded-For comes from the client there and cannot dodge the sign-in limit", async (mode) => {
    const { call } = rig({ env: { LAB_ACCESS_MODE: mode } });
    const attempt = (address: string) => call("POST", API.login, { body: { credential: "wrong credential value!" }, headers: { [HEADERS.tailscaleLogin]: null, "x-forwarded-for": address } });
    for (let client = 0; client < 5; client++) expect((await attempt(`198.51.100.${client}`)).status).toBe(401);
    expect((await attempt("203.0.113.200")).status).toBe(429);
  });

  test("responses carry CSP and framing headers; static files cannot escape the bundle", async () => {
    const { call } = rig();
    const api = await call("GET", API.status);
    expect(api.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(api.headers.get("x-frame-options")).toBe("DENY");
    expect(api.headers.get("cache-control")).toBe("no-store");
    expect(api.headers.get("access-control-allow-origin")).toBeNull();

    expect((await call("GET", "/app.js")).body).toContain("asset");
    for (const path of ["/../../../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/..%2f..%2fetc%2fpasswd", "/some/spa/route"]) {
      const response = await call("GET", path, { headers: { [HEADERS.tailscaleLogin]: null } });
      expect(String(response.body)).not.toContain("root:");
      expect(String(response.body)).toContain("<title>dashboard</title>");
    }
    expect((await call("GET", "/api/v1/nope")).status).toBe(404);
  });
});

describe("read routes never wake the GPU (L03, L14)", () => {
  const hub = hubRevision([{ rfilename: "model.safetensors", size: 100 }]);

  test("L14: with the GPU stopped, every read route is served without touching EC2 or the GPU", async () => {
    const { call, lab, observe } = rig({ hubFetch: hub });
    await observe();
    const before = { start: lab.startCalls, describe: lab.describeCalls, status: lab.statusCalls };
    const schemas: Record<string, Parameters<typeof validationErrors>[0]> = {
      [API.status]: StatusResponse, [API.gpuMetrics]: GpuMetricsResponse, [API.instances]: InstancesResponse, [API.modelsInventory]: InventoryResponse,
      [API.costs]: CostsResponse, [API.jobs]: JobListResponse, [API.settings]: SettingsResponse, [API.workspaces]: WorkspacesResponse, [API.session]: SessionResponse,
    };
    for (let round = 0; round < 5; round++) {
      for (const route of NO_WAKE_ROUTES) {
        if (route === API.modelsPlan) continue;
        const query = route === API.modelsSearch ? "?q=qwen" : route === API.logs ? "?service=supervisor" : "";
        const response = await call("GET", `${route}${query}`);
        expect([route, response.status]).toEqual([route, 200]);
        if (schemas[route]) conforms(schemas[route]!, response.body);
      }
      expect((await call("POST", API.modelsPlan, { body: { repo_id: "some-org/some-model" } })).status).toBe(200);
    }
    expect({ start: lab.startCalls, describe: lab.describeCalls, status: lab.statusCalls }).toEqual(before);

    const status = (await call("GET", API.status)).body;
    expect(status).toMatchObject({ ec2_state: "stopped", service_state: "offline", loaded_model: null, model_state: "none" });
    expect(status.idle).toMatchObject({ remaining_seconds: null, reason: "instance_stopped" });
    expect(status.metrics).toMatchObject({ available: false, stale: true });
  });

  test("L03: dashboard polling of a running GPU reads the worker's cache only", async () => {
    const { call, lab, running, clock } = rig();
    await running();
    const before = lab.statusCalls;
    const first = (await call("GET", API.status)).body;
    expect(first).toMatchObject({ ec2_state: "running", service_state: "ready", model_state: "ready" });
    expect(first.loaded_model.profile_id).toBe(TEST_PROFILE.profile_id);
    for (let i = 0; i < 200; i++) await call("GET", API.status);
    await call("GET", `${API.gpuMetrics}?window=900&step=5`);
    expect(lab.statusCalls).toBe(before);

    clock.advance(30);
    const later = (await call("GET", API.status)).body;
    expect(later.idle.remaining_seconds).toBeCloseTo(first.idle.remaining_seconds - 30, 0);
    expect((await lab.gpu.status()).leases.active).toBe(0);
  });

  test("a stopped GPU never reports a loaded model, but desired and last-loaded are kept", async () => {
    const { call, running, observe, store, services } = rig();
    await running();
    store.run("UPDATE desired_state SET last_loaded_profile_id = profile_id, last_loaded_repo_id = repo_id, last_loaded_revision = revision WHERE id = 1");
    await call("POST", API.gpuStop, { body: {} });
    await services.jobs.settled();
    await observe();
    const status = (await call("GET", API.status)).body;
    expect(status).toMatchObject({ ec2_state: "stopped", loaded_model: null, desired_model: { profile_id: TEST_PROFILE.profile_id }, last_loaded_model: { profile_id: TEST_PROFILE.profile_id } });
    expect(status.last_stop).toMatchObject({ reason: "manual_stop" });
    const metrics = (await call("GET", API.gpuMetrics)).body;
    expect(metrics).toMatchObject({ live: false, stale: true, current: null });
  });

  test("metrics series use gaps (null), never zeros, where there is no sample", async () => {
    const { call, running, clock, services } = rig();
    await running();
    clock.advance(600);
    await services.reconciler.sample();
    const metrics = (await call("GET", `${API.gpuMetrics}?window=900&step=5`)).body;
    conforms(GpuMetricsResponse, metrics);
    const power: Array<number | null> = metrics.gpu.power_watts;
    expect(power.filter((value) => value !== null).length).toBe(2);
    expect(power.filter((value) => value === null).length).toBeGreaterThan(100);
    expect(power).not.toContain(0);
  });
});

describe("GPU lifecycle controls", () => {
  test("manual start is one job per idempotency key and one StartInstances", async () => {
    const { call, lab, services } = rig();
    const first = await call("POST", API.gpuStart, { body: { confirm_cost: true }, key: "click-0001" });
    expect(first.status).toBe(202);
    conforms(JobAccepted, first.body);
    const again = await call("POST", API.gpuStart, { body: { confirm_cost: true }, key: "click-0001" });
    expect(again.body.job_id).toBe(first.body.job_id);
    const other = await call("POST", API.gpuStart, { body: { confirm_cost: true }, key: "click-0002" });
    expect([other.status, other.body.code]).toEqual([409, "conflict"]);

    await services.jobs.settled();
    expect(lab.startCalls).toBe(1);
    const job = (await call("GET", apiPath.job(first.body.job_id))).body;
    conforms(JobDetail, job);
    expect(job.state).toBe("succeeded");
    expect(job.events.length).toBeGreaterThan(0);
    expect(services.store.all("SELECT action, outcome FROM audit_events WHERE action = 'gpu.start'")).toEqual([{ action: "gpu.start", outcome: "accepted" }]);
  });

  test("graceful stop drains through the GPU's own gate; EC2 StopInstances is not used", async () => {
    const { call, lab, running, services } = rig();
    await running();
    const response = await call("POST", API.gpuStop, { body: {} });
    expect(response.status).toBe(202);
    await services.jobs.settled();
    expect((await call("GET", apiPath.job(response.body.job_id))).body.state).toBe("succeeded");
    expect([lab.ec2State, lab.stopCalls]).toEqual(["stopped", 0]);
  });

  test("force stop is separate and needs its confirmation phrase", async () => {
    const { call, running } = rig();
    await running();
    expect((await call("POST", API.gpuStop, { body: { force: true } })).body.code).toBe("confirmation_required");
    expect((await call("POST", API.gpuStop, { body: { force: true, confirm: CONFIRM.forceStopGpu } })).status).toBe(202);
  });

  test("EC2 stop is the fallback only for an explicit operator stop of an unreachable supervisor", async () => {
    const { call, lab, running, services } = rig();
    await running();
    lab.supervisorDown = true;
    await call("POST", API.gpuStop, { body: {} });
    await services.jobs.settled();
    expect(lab.stopCalls).toBe(1);
    expect(lab.ec2State).toBe("stopped");
  });

  test("keep-alive is finite, visible, and never starts a stopped GPU", async () => {
    const { call, lab, running, observe } = rig();
    const stopped = await call("PUT", API.gpuKeepAlive, { body: { duration_seconds: 600, reason: "debugging" } });
    expect([stopped.status, lab.startCalls]).toEqual([409, 0]);

    await running();
    expect((await call("PUT", API.gpuKeepAlive, { body: { duration_seconds: 7200, reason: "too long" } })).status).toBe(422);
    const ok = await call("PUT", API.gpuKeepAlive, { body: { duration_seconds: 600, reason: "debugging" } });
    expect(ok.body).toMatchObject({ active: true, remaining_seconds: 600 });
    await observe();
    const status = (await call("GET", API.status)).body;
    expect(status.keep_alive).toMatchObject({ reason: "debugging" });
    expect(status.idle).toMatchObject({ reason: "keep_alive", remaining_seconds: null });

    expect((await call("DELETE", API.gpuKeepAlive)).body.active).toBe(false);
    expect((await lab.gpu.status()).keep_alive).toBeNull();
  });
});

describe("worker shutdown (§23)", () => {
  const stop = { body: { confirm: CONFIRM.stopWorker } };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

  test("accepted shutdown answers 202 first, then asks the helper once; duplicates are safe", async () => {
    const { call, shutdown, lab, running, store } = rig();
    await running();
    const response = await call("POST", API.workerStop, stop);
    expect(response.status).toBe(202);
    conforms(WorkerStopAccepted, response.body);
    expect(response.body.message).toBe("Worker shutting down. Run ./start-worker.sh from the repository root to restart it.");
    expect(shutdown.calls).toBe(0);

    const duplicate = await call("POST", API.workerStop, stop);
    expect(duplicate.status).toBe(202);
    await settle();
    expect(shutdown.calls).toBe(1);
    expect((await call("GET", API.status)).body.worker.state).toBe("shutting_down");
    expect(store.all("SELECT action, outcome FROM audit_events WHERE action = 'worker.stop'")).toEqual([{ action: "worker.stop", outcome: "accepted" }]);

    expect([lab.stopCalls, lab.startCalls]).toEqual([0, 0]);
    const gpu = await lab.gpu.status();
    expect([gpu.draining, gpu.idle.timeout_seconds]).toEqual([false, 900]);
  });

  test("active work is a 409 with an explanation, never a silent interruption", async () => {
    const { call, shutdown, store, services } = rig();
    const job = await call("POST", API.gpuStart, { body: { confirm_cost: true } });
    expect(job.status).toBe(202);
    const response = await call("POST", API.workerStop, stop);
    expect(response.status).toBe(409);
    conforms(ErrorBody, response.body);
    expect(response.body.message).toContain("job(s) in progress");
    await settle();
    expect(shutdown.calls).toBe(0);
    expect(store.all("SELECT 1 FROM worker_shutdown")).toEqual([]);
    await services.jobs.settled();
  });

  test("queued or streaming inference also blocks shutdown", async () => {
    const { call, store } = rig();
    store.run("INSERT INTO demands (demand_id, kind, request_id, state, created_at, deadline_at) VALUES ('d1', 'inference', 'req-1', 'ready', 't', 't')");
    const response = await call("POST", API.workerStop, stop);
    expect([response.status, response.body.details.active_inference]).toEqual([409, 1]);
  });

  test("once accepted, new jobs and new inference demand are refused", async () => {
    const { call, services } = rig();
    await call("POST", API.workerStop, stop);
    const job = await call("POST", API.gpuStart, { body: { confirm_cost: true } });
    expect([job.status, job.body.code]).toEqual([503, "worker_shutting_down"]);
    expect(services.wake.ensureReady({ kind: "inference", requestId: "req-late", needModel: true })).rejects.toMatchObject({ code: "worker_shutting_down" });
  });

  test("if the helper cannot be reached the shutdown is aborted and admission reopens", async () => {
    const { call, shutdown, store } = rig();
    shutdown.fail = true;
    expect((await call("POST", API.workerStop, stop)).status).toBe(202);
    await settle();
    expect(store.all("SELECT 1 FROM worker_shutdown")).toEqual([]);
    expect(store.all<{ outcome: string }>("SELECT outcome FROM audit_events WHERE action = 'worker.stop' ORDER BY id").map((row) => row.outcome)).toEqual(["accepted", "failed"]);
    expect((await call("POST", API.gpuStart, { body: { confirm_cost: true } })).status).toBe(202);
  });

  test("unauthenticated, cross-origin, unconfirmed and target-carrying requests are refused", async () => {
    const { call, shutdown } = rig();
    expect((await call("POST", API.workerStop, { ...stop, headers: { [HEADERS.tailscaleLogin]: null } })).status).toBe(401);
    expect((await call("POST", API.workerStop, { ...stop, headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await call("POST", API.workerStop, { body: {} })).status).toBe(422);
    expect((await call("POST", API.workerStop, { body: { confirm: CONFIRM.stopWorker, instance_id: "i-0abc", force: true } })).status).toBe(422);
    await settle();
    expect(shutdown.calls).toBe(0);
  });

  test("§23.2.6: after restart the shutdown state is cleared and nothing is started or replayed", async () => {
    const { call, services, store, lab } = rig();
    store.run("INSERT INTO jobs (job_id, type, state, owner, idempotency_key, params, created_at) VALUES ('j1', 'model_load', 'running', 'op', 'k1', '{}', 't')");
    store.run("INSERT INTO demands (demand_id, kind, request_id, state, created_at, deadline_at) VALUES ('d1', 'inference', 'req-1', 'pending', 't', 't')");
    store.run("INSERT INTO worker_shutdown (id, requested_at, actor) VALUES (1, 't', 'op')");

    recoverAfterStart(services);
    await services.jobs.settled();
    expect((await call("GET", API.status)).body.worker.state).toBe("running");
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE job_id = 'j1'")!.state).toBe("interrupted");
    expect(store.get<{ state: string }>("SELECT state FROM demands")!.state).toBe("failed");
    expect([lab.startCalls, lab.submitted.length]).toEqual([0, 0]);
  });
});

describe("models", () => {
  test("plan separates 'can download' from 'can load' and never promises fit", async () => {
    const { call } = rig({ hubFetch: hubRevision([{ rfilename: "model-00001.safetensors", size: 5e9 }, { rfilename: "config.json", size: 900 }, { rfilename: "pytorch_model.bin", size: 5e9 }, { rfilename: "modeling.py", size: 100 }]) });
    const plan = (await call("POST", API.modelsPlan, { body: { repo_id: "unknown-org/unknown-model" } })).body;
    conforms(ModelPlan, plan);
    expect(plan).toMatchObject({ resolved_revision: "c".repeat(40), download_supported: true, load_supported: false, will_wake_gpu: true, profile_id: null });
    expect(plan.files).toEqual({ count: 2, total_bytes: 5e9 + 900 });
    expect(plan.blockers.join(" ")).toContain("No vetted profile");
    expect(plan.warnings.join(" ")).toContain("not inferred");
  });

  test.each([
    ["unsafe file names", [{ rfilename: "../../escape.safetensors", size: 1 }, { rfilename: "model.safetensors", size: 1 }]],
    ["only pickle weights", [{ rfilename: "pytorch_model.bin", size: 1 }, { rfilename: "config.json", size: 1 }]],
  ])("a repository with %s cannot be downloaded", async (_name, files) => {
    const { call, lab, services } = rig({ hubFetch: hubRevision(files) });
    const plan = (await call("POST", API.modelsPlan, { body: { repo_id: "some-org/some-model" } })).body;
    expect(plan.download_supported).toBe(false);
    const download = await call("POST", API.modelsDownload, { body: { plan_id: plan.plan_id, confirm_wake: true } });
    expect([download.status, download.body.code]).toEqual([422, "profile_blocked"]);
    await services.jobs.settled();
    expect(lab.startCalls).toBe(0);
  });

  test("download needs a reviewed plan, wake consent, and license acceptance for gated repositories", async () => {
    const { call, lab, services } = rig({ hubFetch: hubRevision([{ rfilename: "model.safetensors", size: 1000 }], { gated: "manual" }) });
    expect((await call("POST", API.modelsDownload, { body: { plan_id: "not-a-real-plan", confirm_wake: true } })).status).toBe(422);
    const plan = (await call("POST", API.modelsPlan, { body: { repo_id: "some-org/gated-model", revision: "main" } })).body;
    expect(plan.requires_license_acceptance).toBe(true);
    expect((await call("POST", API.modelsDownload, { body: { plan_id: plan.plan_id, confirm_wake: true } })).body.code).toBe("confirmation_required");
    expect((await call("POST", API.modelsDownload, { body: { plan_id: plan.plan_id, accept_license: true, confirm_wake: false } })).body.code).toBe("confirmation_required");
    expect(lab.startCalls).toBe(0);

    const accepted = await call("POST", API.modelsDownload, { body: { plan_id: plan.plan_id, accept_license: true, confirm_wake: true } });
    expect(accepted.status).toBe(202);
    await services.jobs.settled();
    expect(lab.submitted).toEqual([{ job_id: accepted.body.job_id, type: "download", params: { repo_id: "some-org/gated-model", revision: "c".repeat(40), artifact_format: "safetensors" } }]);
    expect((await call("GET", apiPath.job(accepted.body.job_id))).body).toMatchObject({ state: "succeeded", revision: "c".repeat(40) });
  });

  test("nothing in the shipped catalog can be loaded until it is pinned and verified", async () => {
    const { call, lab } = rig();
    for (const profile of ["qwen-flash-primary", "qwen-flash-sglang", "gguf-baseline", "deepseek-offload-research"]) {
      const response = await call("POST", API.modelsLoad, { body: { profile_id: profile, confirm_wake: true } });
      expect([response.status, response.body.code]).toEqual([422, "profile_blocked"]);
      expect(response.body.details.blockers.length).toBeGreaterThan(0);
    }
    expect((await call("POST", API.modelsLoad, { body: { profile_id: "no-such-profile" } })).status).toBe(422);
    expect(lab.startCalls).toBe(0);
  });

  test("the desired model changes only after a successful load", async () => {
    const { call, lab, services, store } = rig();
    const desired = () => store.get<{ profile_id: string | null }>("SELECT profile_id FROM desired_state WHERE id = 1")!.profile_id;
    expect((await call("POST", API.modelsLoad, { body: { profile_id: TEST_PROFILE.profile_id } })).body.code).toBe("confirmation_required");

    lab.profiles.get(TEST_PROFILE.profile_id)!.loadFails = { code: "engine_exited", message: "out of memory" };
    const failed = await call("POST", API.modelsLoad, { body: { profile_id: TEST_PROFILE.profile_id, confirm_wake: true } });
    await services.jobs.settled();
    expect((await call("GET", apiPath.job(failed.body.job_id))).body).toMatchObject({ state: "failed", error: { code: "engine_exited" } });
    expect(desired()).toBeNull();

    lab.profiles.get(TEST_PROFILE.profile_id)!.loadFails = undefined;
    const ok = await call("POST", API.modelsLoad, { body: { profile_id: TEST_PROFILE.profile_id, settings: { context_tokens: 65536 } } });
    await services.jobs.settled();
    expect((await call("GET", apiPath.job(ok.body.job_id))).body.state).toBe("succeeded");
    expect(desired()).toBe(TEST_PROFILE.profile_id);
    expect(lab.submitted.at(-1)!.params).toEqual({ profile_id: TEST_PROFILE.profile_id, overrides: { context_tokens: 65536 } });
    expect(lab.startCalls).toBe(1);
  });

  test("model settings are limited to the allowlisted, bounded overrides", async () => {
    const { call } = rig();
    for (const settings of [{ context_tokens: 5 }, { image: "evil/image" }, { extra_args: "--trust-remote-code" }, { concurrent_requests: 99 }]) {
      expect((await call("POST", API.modelsLoad, { body: { profile_id: TEST_PROFILE.profile_id, settings, confirm_wake: true } })).status).toBe(422);
    }
  });

  test("unload does not start a stopped GPU; the selected or loaded model cannot be deleted", async () => {
    const { call, lab, services, running } = rig();
    const unload = await call("POST", API.modelsUnload, { body: {} });
    await services.jobs.settled();
    expect((await call("GET", apiPath.job(unload.body.job_id))).body.state).toBe("succeeded");
    expect(lab.startCalls).toBe(0);

    await running();
    await services.reconciler.refreshInventory();
    const inventory = (await call("GET", API.modelsInventory)).body;
    conforms(InventoryResponse, inventory);
    expect(inventory.items[0]).toMatchObject({ loaded: true, desired: true, compatible_profiles: [TEST_PROFILE.profile_id] });
    const remove = await call("DELETE", apiPath.inventoryItem(inventory.items[0].inventory_id), { body: { confirm: CONFIRM.deleteModel } });
    expect([remove.status, remove.body.code]).toEqual([409, "conflict"]);
    expect((await call("DELETE", apiPath.inventoryItem("nope"), { body: { confirm: CONFIRM.deleteModel } })).status).toBe(404);
  });

  test("benchmarks need consent and a loadable profile", async () => {
    const { call } = rig();
    const request = { profile_id: TEST_PROFILE.profile_id, workload: "short_mixed", repetitions: 5, cache: "warm" };
    expect((await call("POST", API.benchmarks, { body: { ...request, confirm_cost: false } })).body.code).toBe("confirmation_required");
    expect((await call("POST", API.benchmarks, { body: { ...request, workload: "rm -rf", confirm_cost: true } })).status).toBe(422);
    expect((await call("POST", API.benchmarks, { body: { ...request, profile_id: "qwen-flash-primary", confirm_cost: true } })).body.code).toBe("profile_blocked");
  });
});

describe("settings, workspaces, logs, costs", () => {
  test("refresh interval accepts exactly 5, 15, 30, 60 and the idle policy is not editable", async () => {
    const { call } = rig();
    const settings = (await call("GET", API.settings)).body;
    conforms(SettingsResponse, settings);
    expect(settings).toMatchObject({ refresh_interval_seconds: 15, policy: { idle_timeout_seconds: 900, idle_timeout_source: "deployment" } });
    for (const seconds of [5, 15, 30, 60]) expect((await call("PUT", API.settings, { body: { refresh_interval_seconds: seconds } })).body.refresh_interval_seconds).toBe(seconds);
    for (const bad of [{ refresh_interval_seconds: 10 }, { idle_timeout_seconds: 86400 }, { csrf_secret: "x" }, { timezone: "Not/AZone" }]) {
      expect((await call("PUT", API.settings, { body: bad })).status).toBe(422);
    }
    expect((await call("GET", API.settings)).body.policy.idle_timeout_seconds).toBe(900);
    expect(JSON.stringify(settings)).not.toContain("csrf");
  });

  test("workspace names are allowlisted; the inference token is shown once and stored only as a hash", async () => {
    const { call, store } = rig();
    for (const name of ["../etc", "UPPER", "a", "with space", "x".repeat(60)]) expect((await call("POST", API.workspaces, { body: { name } })).status).toBe(422);
    const created = await call("POST", API.workspaces, { body: { name: "paper-review" } });
    expect(created.status).toBe(201);
    conforms(WorkspaceCreateResponse, created.body);
    expect(JSON.stringify(store.all("SELECT * FROM workspace_registry"))).not.toContain(created.body.gateway_token);
    expect((await call("POST", API.workspaces, { body: { name: "paper-review" } })).status).toBe(409);
    const list = (await call("GET", API.workspaces)).body;
    expect(list.items).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("token");
  });

  test("logs come only from allowlisted services; GPU logs are served from cache while it is stopped", async () => {
    const { call, lab, running, observe } = rig();
    for (const service of ["sshd", "../../etc/passwd", "supervisor; reboot"]) {
      expect((await call("GET", `${API.logs}?service=${encodeURIComponent(service)}`)).status).toBe(422);
    }
    await running();
    await lab.gpu.drain({ request_id: "stop-0001", reason: "manual_stop" });
    lab.clock.sleep(60);
    await observe();
    const before = lab.statusCalls;
    const logs = (await call("GET", `${API.logs}?service=supervisor`)).body;
    conforms(LogsResponse, logs);
    expect(logs).toMatchObject({ source: "cached" });
    expect(logs.lines.length).toBeGreaterThan(0);
    expect([lab.statusCalls, lab.startCalls]).toEqual([before, 0]);
    expect((await call("GET", `${API.logs}?service=control`)).body.source).toBe("live");
  });

  test("costs are estimates from observed intervals and the operator's rate file; no rates means null, not zero", async () => {
    const withRates = rig();
    await withRates.running();
    withRates.lab.inferenceLeases = 1; // busy for the hour, so it does not idle out
    withRates.clock.advance(3600);
    await withRates.observe();
    const costs = (await withRates.call("GET", API.costs)).body;
    conforms(CostsResponse, costs);
    expect(costs.rates).toMatchObject({ source: "test fixture", as_of: "2026-12-01" });
    expect(costs.gpu.session_estimate_usd).toBeCloseTo(RATES.gpu_hourly_usd, 0);
    expect(costs.budget.state).toBe("unset");

    const noRates = rig({ rates: null });
    await noRates.running();
    const unknown = (await noRates.call("GET", API.costs)).body;
    expect(unknown.rates).toBeNull();
    expect(unknown.rates_missing_reason).toContain("rate file");
    expect([unknown.gpu.month_estimate_usd, unknown.fixed_monthly.worker_compute_usd]).toEqual([null, null]);
  });
});

describe("budget (L23)", () => {
  test("a hard limit needs rates; once reached, new GPU work is denied and a running GPU is drained, not killed", async () => {
    const none = rig({ rates: null });
    expect((await none.call("PUT", API.settings, { body: { gpu_budget_hard_limit_usd: 50 } })).status).toBe(422);

    const { call, lab, running, clock, observe, services, shutdown } = rig();
    expect((await call("PUT", API.settings, { body: { gpu_budget_hard_limit_usd: 50 } })).status).toBe(200);
    await running();
    lab.inferenceLeases = 1;
    clock.advance(6 * 3600); // $60 at the fixture rate
    await observe();

    const status = (await call("GET", API.status)).body;
    expect(status.budget).toMatchObject({ can_start: false, hard_limit_usd: 50 });
    expect(status.alerts.map((alert: { code: string }) => alert.code)).toContain("budget_hard_limit");
    const gpu = await lab.gpu.status();
    expect([gpu.draining, gpu.drain_reason, lab.ec2State]).toEqual([true, "budget_stop", "running"]);
    expect(lab.stopCalls).toBe(0);

    expect(services.wake.ensureReady({ kind: "inference", requestId: "req-over", needModel: true })).rejects.toMatchObject({ code: "budget_exhausted" });
    const keep = await call("PUT", API.gpuKeepAlive, { body: { duration_seconds: 600, reason: "more" } });
    expect(keep.body.code).toBe("budget_exhausted");
    expect(shutdown.calls).toBe(0);
    expect((await call("GET", API.costs)).body.budget.state).toBe("hard_limit");
    expect(ORIGIN).toBeTruthy();
  });
});
