import { describe, expect, test } from "bun:test";
import { API, Alert, validationErrors } from "@lab/contracts";
import { createGatewayApi } from "./gateway-api.ts";
import { TASK_LIMITS } from "./services.ts";
import { TEST_PROFILE, rig } from "./testing.ts";

describe("reconciler", () => {
  test("L25: an unobservable GPU is reported stale and is never stopped or drained by the worker", async () => {
    const { call, lab, running, clock, observe } = rig();
    await running();
    lab.inferenceLeases = 1;
    lab.supervisorDown = true;

    for (let i = 0; i < 40; i++) {
      clock.advance(30);
      await observe();
    }
    const status = (await call("GET", API.status)).body;
    expect(status.ec2_state).toBe("running");
    expect(status.service_state).not.toBe("ready");
    expect(status.idle).toMatchObject({ remaining_seconds: null, reason: "offline" });
    expect(status.metrics).toMatchObject({ available: false, stale: true });
    expect(status.loaded_model).toBeNull();
    const alerts: Array<{ code: string }> = status.alerts;
    for (const alert of alerts) expect(validationErrors(Alert, alert)).toEqual([]);
    expect(alerts.map((alert) => alert.code)).toContain("stale_observations");

    expect([lab.stopCalls, lab.startCalls, lab.ec2State]).toEqual([0, 0, "running"]);
    lab.supervisorDown = false;
    expect((await lab.gpu.status()).draining).toBe(false);
  });

  test("L11: with the worker gone, the GPU still stops itself; the worker later records why", async () => {
    const { call, lab, running, clock, observe } = rig();
    await running();
    clock.advance(1000);
    await observe();
    expect(lab.ec2State).not.toBe("running");
    expect(lab.stopCalls).toBe(0);
    lab.bootNow();
    await observe();
    expect((await call("GET", API.status)).body.last_stop).toMatchObject({ reason: "idle_timeout" });
  });

  test("GPU running intervals follow EC2 observations and never double-count", async () => {
    const { lab, running, observe, clock, store, services } = rig();
    await running();
    lab.inferenceLeases = 1;
    for (let i = 0; i < 10; i++) {
      clock.advance(60);
      await observe();
    }
    expect(store.all("SELECT 1 FROM cost_intervals")).toHaveLength(1);
    lab.inferenceLeases = 0;
    await lab.gpu.drain({ request_id: "stop-0001", reason: "manual_stop" });
    clock.advance(60);
    await observe();
    const intervals = store.all<{ ended_at: string | null }>("SELECT ended_at FROM cost_intervals");
    expect(intervals).toHaveLength(1);
    expect(intervals[0]!.ended_at).not.toBeNull();
    expect(services.costs.gpuSeconds(new Date(0)).seconds).toBeGreaterThan(600);
  });

  test("the worker's own telemetry is sampled while the GPU is stopped, without any GPU call", async () => {
    const { lab, observe, store, clock } = rig();
    for (let i = 0; i < 5; i++) {
      clock.advance(5);
      await observe();
    }
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM metrics_samples WHERE source = 'worker'")!.n).toBe(5);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM metrics_samples WHERE source = 'gpu'")!.n).toBe(0);
    expect([lab.statusCalls, lab.startCalls]).toEqual([0, 0]);
  });

  test("swap use and a long-running GPU raise alerts; alerts clear when the condition does", async () => {
    const { call, running, lab, clock, observe, services } = rig();
    await running();
    lab.inferenceLeases = 1;
    clock.advance(13 * 3600);
    await observe();
    const codes = async () => ((await call("GET", API.status)).body.alerts as Array<{ code: string }>).map((alert) => alert.code);
    expect(await codes()).toContain("gpu_session_long");
    lab.inferenceLeases = 0;
    await lab.gpu.drain({ request_id: "stop-0002", reason: "manual_stop" });
    clock.advance(60);
    await observe();
    expect(await codes()).not.toContain("gpu_session_long");
    expect(services.store.all("SELECT 1 FROM alerts WHERE code = 'gpu_session_long'")).toEqual([]);
  });
});

describe("gateway control socket", () => {
  async function gateway() {
    const context = rig();
    await context.call("POST", API.workspaces, { body: { name: "ws-one" }, key: "ws-create-1" });
    const token = (await context.call("POST", `${API.workspaces}/ws-one/token`, { transport: "admin_socket" })).body.gateway_token as string;
    const api = createGatewayApi(context.services);
    const send = async (method: string, path: string, body?: unknown) => {
      const response = await api.handle(new Request(`http://control${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } }));
      return { status: response.status, body: (await response.json()) as any };
    };
    const select = () => context.store.run("UPDATE desired_state SET profile_id = ?, repo_id = ?, revision = ? WHERE id = 1", TEST_PROFILE.profile_id, TEST_PROFILE.repo_id, TEST_PROFILE.revision);
    return { ...context, token, send, select };
  }

  test("L14: listing models uses the worker's records only and never wakes the GPU", async () => {
    const { send, select, lab } = await gateway();
    expect((await send("GET", "/gateway/models")).body.data).toEqual([]);
    select();
    const models = (await send("GET", "/gateway/models")).body;
    expect(models.data.map((model: { id: string }) => model.id)).toEqual([TEST_PROFILE.profile_id, "lab-active"]);
    expect(models.data[0].lab).toMatchObject({ revision: TEST_PROFILE.revision, context_limit_tokens: 32768, capabilities: { tools: true } });
    expect([lab.startCalls, lab.statusCalls, lab.describeCalls]).toEqual([0, 0, 0]);
  });

  test("authorization: token, model identity and session pinning", async () => {
    const { send, select, token, lab } = await gateway();
    expect((await send("POST", "/gateway/authorize", { token: "lab_wrong", model: TEST_PROFILE.profile_id })).status).toBe(401);
    expect((await send("POST", "/gateway/authorize", { token, model: TEST_PROFILE.profile_id })).body.code).toBe("no_model_selected");
    select();
    const ok = await send("POST", "/gateway/authorize", { token, model: TEST_PROFILE.profile_id });
    expect(ok.body).toMatchObject({ workspace: "ws-one", model: { profile_id: TEST_PROFILE.profile_id } });
    expect((await send("POST", "/gateway/authorize", { token, model: "lab-active" })).status).toBe(200);

    const changed = await send("POST", "/gateway/authorize", { token, model: "qwen-flash-primary" });
    expect([changed.status, changed.body.code]).toEqual([409, "model_changed"]);
    expect((await send("POST", "/gateway/authorize", { token, model: "gpt-4o" })).status).toBe(404);
    expect(lab.startCalls).toBe(0);
  });

  test("demand wakes the GPU once, reports progress by polling, and is released on completion", async () => {
    const { send, select, lab, store } = await gateway();
    select();
    const first = await send("POST", "/gateway/demand", { request_id: "req-00000001", workspace: "ws-one" });
    expect(first.body.state).toBe("ready"); // the fake clock makes the simulated wake immediate
    expect((await send("POST", "/gateway/demand", { request_id: "req-00000001", workspace: "ws-one" })).body.boot_id).toBe(first.body.boot_id);
    expect(lab.startCalls).toBe(1);
    expect((await send("GET", "/gateway/demand/req-00000001")).body.state).toBe("ready");

    await send("POST", "/gateway/complete", { request_id: "req-00000001", workspace: "ws-one", status: "completed", http_status: 200, admitted: true,
      prompt_tokens: 100, completion_tokens: 50, tool_calls: 2, total_seconds: 3.5, profile_id: TEST_PROFILE.profile_id });
    expect(store.get("SELECT state FROM demands")).toEqual({ state: "done" });
    const recorded = store.get<Record<string, unknown>>("SELECT workspace, completion_tokens, admitted, status FROM inference_requests");
    expect(recorded).toEqual({ workspace: "ws-one", completion_tokens: 50, admitted: 1, status: "completed" });
    expect((await lab.gpu.status()).leases.by_kind.reservation).toBeUndefined();
  });

  test("a failed wake is reported to the gateway with its code; cancel releases the demand", async () => {
    const { send, select, lab, store } = await gateway();
    select();
    lab.profiles.get(TEST_PROFILE.profile_id)!.loadFails = { code: "engine_exited", message: "out of memory" };
    const failed = await send("POST", "/gateway/demand", { request_id: "req-00000002", workspace: "ws-one" });
    expect(failed.body).toMatchObject({ state: "failed", error: { code: "model_load_failed", retryable: false } });
    expect((await send("DELETE", "/gateway/demand/req-00000002")).status).toBe(200);
    expect((await send("GET", "/gateway/demand/req-00000002")).status).toBe(404);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM demands WHERE state IN ('pending', 'ready')")!.n).toBe(0);
  });

  test("task budget: generated tokens and tool calls are capped until the operator approves continuing", async () => {
    const { send, select, token, call } = await gateway();
    select();
    await send("POST", "/gateway/complete", { request_id: "req-00000003", workspace: "ws-one", status: "completed", completion_tokens: TASK_LIMITS.generatedTokens, tool_calls: 1 });
    const blocked = await send("POST", "/gateway/authorize", { token, model: TEST_PROFILE.profile_id });
    expect([blocked.status, blocked.body.code]).toEqual([429, "task_budget_exceeded"]);
    expect(blocked.body.message).toContain("lab task continue ws-one");

    await call("PUT", `${API.workspaces}/ws-one/session`, { transport: "admin_socket", body: { state: "active", new_task: true } });
    expect((await send("POST", "/gateway/authorize", { token, model: TEST_PROFILE.profile_id })).status).toBe(200);
  });
});
