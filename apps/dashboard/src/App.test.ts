import { errorBody, flush, flushPromises, jsonResponse, makeContext, mountWith, SESSION } from "./test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API } from "@lab/contracts";
import type { PageName } from "./router.ts";
import { statusRunningIdle, statusStopped } from "./test/fixtures.ts";

const { default: App } = await import("./App.vue");
const { createLabRouter } = await import("./router.ts");

const Page = { template: "<div data-testid='page'>page</div>" };

async function mountApp(handler: Parameters<typeof makeContext>[0]) {
  const env = makeContext(handler);
  const names = ["overview", "models", "jobs", "benchmarks", "logs", "workspaces", "settings"];
  const router = createLabRouter(Object.fromEntries(names.map((n) => [n, Page])) as Record<PageName, typeof Page>, true);
  router.push("/");
  await router.isReady();
  const wrapper = mountWith(App, env.ctx, { global: { plugins: [router] } });
  await flushPromises();
  await flush();
  return { ...env, wrapper, router };
}

describe("application shell", () => {
  test("loads the session, then shows navigation for all seven pages", async () => {
    const { wrapper, ctx } = await mountApp((call) => (call.path === API.status ? jsonResponse(statusStopped()) : undefined));
    expect(ctx.state.auth).toBe("ready");
    const links = wrapper.findAll("nav a").map((a) => a.text());
    expect(links).toEqual(["Overview", "Models", "Jobs", "Benchmarks", "Logs", "Workspaces", "Settings"]);
    expect(wrapper.text()).toContain(SESSION.identity);
    expect(wrapper.find("[data-testid='mock-banner']").exists()).toBe(false);
  });

  test("labels mock data with a persistent banner", async () => {
    const { wrapper } = await mountApp((call) => (call.path === API.status ? jsonResponse(statusStopped({ mock: true })) : undefined));
    expect(wrapper.get("[data-testid='mock-banner']").text()).toContain("MOCK DATA — local development");
  });

  test("a 401 session shows the sign-in form once and does not loop", async () => {
    const { wrapper, calls, clock } = await mountApp((call) =>
      call.path === API.session ? jsonResponse(errorBody("unauthorized", "Sign in required"), 401) : undefined,
    );
    expect(wrapper.find("[data-testid='login-form']").exists()).toBe(true);
    expect(wrapper.find("nav").exists()).toBe(false);
    await clock.advance(600_000);
    expect(calls.map((c) => c.path)).toEqual([API.session]);
  });

  test("signing in posts the credential and enters the app; a rejection stays on the form", async () => {
    let signedIn = false;
    const { wrapper, calls, ctx } = await mountApp((call) => {
      if (call.path === API.login) {
        if ((call.body as { credential: string }).credential !== "correct-horse-battery-staple") {
          return jsonResponse(errorBody("invalid_credential", "Credential rejected"), 401);
        }
        signedIn = true;
        return jsonResponse({});
      }
      if (call.path === API.session) return signedIn ? jsonResponse(SESSION) : jsonResponse(errorBody("unauthorized", "Sign in required"), 401);
      if (call.path === API.status) return jsonResponse(statusStopped());
      return undefined;
    });

    await wrapper.get("[data-testid='login-credential']").setValue("wrong-credential-000000");
    await wrapper.get("[data-testid='login-form']").trigger("submit");
    await flushPromises();
    expect(wrapper.get("[data-testid='login-error']").text()).toContain("Credential rejected");
    expect(ctx.state.auth).toBe("login");
    const afterFailure = calls.length;
    await flush();
    expect(calls.length).toBe(afterFailure);

    await wrapper.get("[data-testid='login-credential']").setValue("correct-horse-battery-staple");
    await wrapper.get("[data-testid='login-form']").trigger("submit");
    await flushPromises();
    await flush();
    expect(ctx.state.auth).toBe("ready");
    expect(wrapper.find("nav").exists()).toBe(true);
  });

  test("an unreachable worker shows an error with a retry, not a blank page", async () => {
    let reachable = false;
    const { wrapper, ctx } = await mountApp((call) => {
      if (!reachable) throw new TypeError("Failed to fetch");
      return call.path === API.status ? jsonResponse(statusStopped()) : undefined;
    });
    expect(ctx.state.auth).toBe("error");
    expect(wrapper.get("[data-testid='auth-error']").text()).toContain("Cannot reach the worker");
    reachable = true;
    await wrapper.get("[data-testid='auth-retry']").trigger("click");
    await flushPromises();
    await flush();
    expect(ctx.state.auth).toBe("ready");
  });

  test("after an accepted worker shutdown the page is terminal: message, no polling, no error", async () => {
    let offline = false;
    const { wrapper, ctx, calls, clock } = await mountApp((call) => {
      if (offline) throw new TypeError("Failed to fetch");
      return call.path === API.status ? jsonResponse(statusRunningIdle()) : undefined;
    });
    expect(wrapper.find("nav").exists()).toBe(true);

    ctx.workerShuttingDown({
      state: "shutting_down",
      message: "Worker shutting down.",
      restart_command: "./start-worker.sh",
      gpu_note: "The GPU is not touched; its own idle guard keeps running.",
    });
    offline = true;
    await flushPromises();

    const terminal = wrapper.get("[data-testid='worker-offline']");
    expect(terminal.text()).toContain("Worker shutting down. Run ./start-worker.sh from the repository root to restart it.");
    expect(terminal.text()).toContain("its own idle guard keeps running");
    expect(wrapper.find("nav").exists()).toBe(false);
    expect(wrapper.find("[data-testid='page']").exists()).toBe(false);

    const before = calls.length;
    await clock.advance(900_000);
    expect(calls.length).toBe(before);
    expect(wrapper.find("[role='alert']").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Cannot reach");
    expect(ctx.state.auth).toBe("ready");
  });

  test("header shows the stale marker when status polling fails, keeping the last data", async () => {
    let fail = false;
    const { wrapper, clock } = await mountApp((call) => {
      if (call.path !== API.status) return undefined;
      return fail ? jsonResponse(errorBody("internal", "boom"), 500) : jsonResponse(statusStopped());
    });
    expect(wrapper.find("[data-testid='stale-badge']").exists()).toBe(false);
    fail = true;
    await clock.advance(15_000);
    await flushPromises();
    expect(wrapper.find("[data-testid='stale-badge']").exists()).toBe(true);
    expect(wrapper.get("[data-testid='header-ec2']").text()).toContain("stopped");
  });
});
