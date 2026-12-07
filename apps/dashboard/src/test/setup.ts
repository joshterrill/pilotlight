/**
 * Component-test harness. Import this FIRST in any test that touches Vue or the DOM, then load `.vue`
 * files with `await import(...)` so the SFC plugin below is registered before they are resolved.
 * (Done in-file rather than via bunfig preload so `bun test <path>` works from any directory.)
 */
import { plugin } from "bun";
import { Window } from "happy-dom";
import { compileScript, parse } from "vue/compiler-sfc";

const globals = globalThis as unknown as Record<string, unknown>;

if (globals.document === undefined) {
  const win = new Window({ url: "http://127.0.0.1:8080/" });
  const source = win as unknown as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(win)) {
    if (key in globals || key === "undefined") continue;
    globals[key] = source[key];
  }
  // Bun ships its own Event classes; DOM code that dispatches on `window` needs happy-dom's.
  for (const key of ["Event", "CustomEvent"]) globals[key] = source[key];
  globals.window = win;
  globals.document = win.document;
  globals.navigator = win.navigator;
  globals.localStorage = win.localStorage;
}

plugin({
  name: "vue-sfc",
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, async (args) => {
      const { descriptor, errors } = parse(await Bun.file(args.path).text(), { filename: args.path });
      if (errors.length > 0) throw errors[0];
      const script = compileScript(descriptor, { id: Bun.hash(args.path).toString(16), inlineTemplate: true });
      return { contents: script.content, loader: "ts" };
    });
  },
});

// Vue's DOM runtime captures `document` when it is first evaluated, so it must load after the globals
// above exist. Tests take `mount` from here instead of importing @vue/test-utils directly.
export const { mount, flushPromises } = await import("@vue/test-utils");

export function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : null });
    return handler(url, init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
