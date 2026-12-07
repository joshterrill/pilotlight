import { flush, flushPromises, jsonResponse, makeContext, mountWith, type Handler } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { API } from "@lab/contracts";
import { workspaces } from "../test/fixtures.ts";

const { default: WorkspacesPage } = await import("./WorkspacesPage.vue");

async function mountWorkspaces(extra: Handler = () => undefined, copy?: (text: string) => Promise<void>) {
  const env = makeContext((call) => {
    const custom = extra(call);
    if (custom) return custom;
    if (call.method === "GET" && call.path === API.workspaces) return jsonResponse(workspaces());
    return undefined;
  });
  const wrapper = mountWith(WorkspacesPage, env.ctx, { props: copy ? { copy } : {} });
  await flushPromises();
  await flush();
  return { ...env, wrapper };
}

describe("workspaces page", () => {
  test("lists workspaces with session state, pinned model, storage and the resume command", async () => {
    const { wrapper } = await mountWorkspaces();
    const row = wrapper.get("[data-testid='ws-row-firmware-notes']").text();
    expect(row).toContain("firmware-notes");
    expect(row).toContain("/srv/lab/workspaces/firmware-notes");
    expect(row).toContain("detached");
    expect(row).toContain("qwen-flash-primary");
    expect(row).toContain("5.0 MiB");
    expect(row).toContain("lab opencode --workspace firmware-notes");
    expect(row).toContain("N/A");
    expect(wrapper.text()).toContain("no web terminal");
  });

  test("copies the exact resume command", async () => {
    const copied: string[] = [];
    const { wrapper } = await mountWorkspaces(undefined, async (text) => void copied.push(text));
    await wrapper.get("[data-testid='ws-copy-firmware-notes']").trigger("click");
    await flush();
    expect(copied).toEqual(["lab opencode --workspace firmware-notes"]);
    expect(wrapper.get("[data-testid='ws-copy-firmware-notes']").text()).toContain("Copied");
  });

  test("rejects names outside the allowlisted pattern without calling the server", async () => {
    const { wrapper, calls } = await mountWorkspaces();
    for (const bad of ["../etc", "Has Space", "UPPER", "a", "-leading", "x".repeat(41), "semi;colon", "name/child"]) {
      await wrapper.get("[data-testid='ws-name']").setValue(bad);
      await wrapper.get("[data-testid='ws-form']").trigger("submit");
      await flush();
      expect(wrapper.get("[data-testid='ws-name-error']").text()).toContain("lowercase letters, digits and hyphens");
    }
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  test("creates a workspace by name only and refreshes the list", async () => {
    const { wrapper, calls } = await mountWorkspaces((call) => (call.method === "POST" ? jsonResponse({}, 201) : undefined));
    const listsBefore = calls.filter((c) => c.method === "GET" && c.path === API.workspaces).length;
    await wrapper.get("[data-testid='ws-name']").setValue("paper-notes-2");
    await wrapper.get("[data-testid='ws-form']").trigger("submit");
    await flushPromises();
    await flush();

    const post = calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe(API.workspaces);
    expect(post.body).toEqual({ name: "paper-notes-2" });
    expect(calls.filter((c) => c.method === "GET" && c.path === API.workspaces).length).toBe(listsBefore + 1);
    expect((wrapper.get("[data-testid='ws-name']").element as HTMLInputElement).value).toBe("");
    expect(wrapper.find("[data-testid='ws-name-error']").exists()).toBe(false);
  });

  test("a server rejection is shown and the name is kept for correction", async () => {
    const { wrapper } = await mountWorkspaces((call) =>
      call.method === "POST" ? jsonResponse({ code: "conflict", message: "Workspace already exists", request_id: "r", retryable: false }, 409) : undefined,
    );
    await wrapper.get("[data-testid='ws-name']").setValue("firmware-notes");
    await wrapper.get("[data-testid='ws-form']").trigger("submit");
    await flushPromises();
    expect(wrapper.get("[data-testid='ws-create-error']").text()).toContain("Workspace already exists");
    expect((wrapper.get("[data-testid='ws-name']").element as HTMLInputElement).value).toBe("firmware-notes");
  });

  test("an empty registry has an explicit empty state", async () => {
    const { wrapper } = await mountWorkspaces((call) => (call.method === "GET" && call.path === API.workspaces ? jsonResponse({ items: [] }) : undefined));
    expect(wrapper.text()).toContain("No workspaces yet");
  });
});
