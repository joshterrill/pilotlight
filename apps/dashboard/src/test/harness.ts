/** TEST HARNESS. Import from here first; load `.vue` files with `await import(...)`. */
import { jsonResponse, mount } from "./setup.ts";
import { API } from "@lab/contracts";
import type { Component } from "vue";
import { FakeClock } from "./fake-clock.ts";

// Anything that imports "vue" must load after setup.ts has installed the DOM globals.
const { APP_CONTEXT, createAppContext } = await import("../app-context.ts");

export { flushPromises, jsonResponse, mount } from "./setup.ts";
export { flush } from "./fake-clock.ts";

export interface RecordedCall {
  url: string;
  path: string;
  method: string;
  body: unknown;
}

export type Handler = (call: RecordedCall) => Response | Promise<Response> | undefined;

export const SESSION = { identity: "op@example.com", auth: "tailscale", csrf_token: "csrf-test" };

export function makeContext(handler: Handler = () => undefined, stored: Record<string, string> = {}) {
  const clock = new FakeClock();
  const calls: RecordedCall[] = [];
  const data = { ...stored };
  const storage = {
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  };
  const ctx = createAppContext({
    storage,
    pollerDeps: clock,
    prefersDark: true,
    fetch: async (url, init = {}) => {
      const call: RecordedCall = {
        url,
        path: url.split("?")[0]!,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      };
      calls.push(call);
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const response = await handler(call);
      if (response) return response;
      if (call.path === API.session) return jsonResponse(SESSION);
      return jsonResponse({ code: "not_found", message: `No test handler for ${call.method} ${call.path}`, request_id: "t", retryable: false }, 404);
    },
  });
  return { ctx, clock, calls, storage: data };
}

export function mountWith(component: Component, ctx: ReturnType<typeof makeContext>["ctx"], options: Record<string, unknown> = {}) {
  const global = (options.global ?? {}) as Record<string, unknown>;
  return mount(component, {
    ...options,
    global: { ...global, provide: { [APP_CONTEXT as symbol]: ctx, ...((global.provide as object) ?? {}) } },
  });
}

export const errorBody = (code: string, message: string) => ({ code, message, request_id: "req-test", retryable: false });
