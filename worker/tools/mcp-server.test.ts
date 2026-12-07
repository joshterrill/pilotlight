import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { browserMcpCommand } from "./browser/config.ts";
import { testEnv } from "./lib/test-env.ts";
import type { WorkspaceEnv } from "./lib/workspace.ts";
import { createServer } from "./mcp-server.ts";
import { TOOLS, callTool, enabledTools } from "./registry.ts";

const ALL_TOOLS = [
  "artifact_read",
  "artifact_run",
  "fetch",
  "memory_checkpoint_load",
  "memory_checkpoint_save",
  "memory_experiment",
  "memory_finding",
  "memory_ingest",
  "memory_search",
  "pdf_render",
  "pdf_text",
  "search",
];

let ws: WorkspaceEnv;
let procEnv: Record<string, string>;
beforeEach(() => {
  ws = testEnv();
  procEnv = { LAB_WORKSPACE: ws.workspace, LAB_WORKSPACE_DIR: ws.workspaceDir, LAB_KNOWLEDGE_DIR: ws.knowledgeDir, LAB_CACHE_DIR: ws.cacheDir };
});

async function connect(env: Record<string, string>) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer(env);
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

function payload(result: unknown): { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } } {
  const content = (result as { content: { type: string; text: string }[] }).content;
  return JSON.parse(content[0]?.text ?? "{}");
}

describe("registry", () => {
  test("the tool surface is small, named stably and described concisely", () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    for (const tool of TOOLS) {
      expect(tool.name).toMatch(/^[a-z][a-z_]{2,30}$/);
      expect(tool.description.length).toBeLessThanOrEqual(260);
    }
  });

  test("LAB_TOOL_GROUPS enables a subset; unset enables all; unknown groups enable nothing extra", () => {
    expect(enabledTools({}).length).toBe(ALL_TOOLS.length);
    expect(enabledTools({ LAB_TOOL_GROUPS: "memory, artifact" }).map((t) => t.group)).toEqual(expect.arrayContaining(["memory", "artifact"]));
    expect(enabledTools({ LAB_TOOL_GROUPS: "memory,artifact" }).every((t) => t.group === "memory" || t.group === "artifact")).toBe(true);
    expect(enabledTools({ LAB_TOOL_GROUPS: "nonsense" })).toEqual([]);
  });

  test("callTool returns structured errors for bad arguments, unknown tools and a missing workspace", async () => {
    expect(await callTool("artifact_read", { artifact_id: "../../etc/passwd" }, procEnv)).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    expect(await callTool("artifact_run", { argv: "ls -la" }, procEnv)).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    expect(await callTool("search", { query: "x", workspace: "other" }, procEnv)).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    expect(await callTool("no_such_tool", {}, procEnv)).toMatchObject({ ok: false, error: { code: "unknown_tool" } });
    expect(await callTool("memory_search", { query: "x" }, {})).toMatchObject({ ok: false, error: { code: "workspace_not_configured" } });
    expect(await callTool("fetch", { url: "http://169.254.169.254/latest/meta-data/" }, procEnv)).toMatchObject({ ok: false, error: { code: "address_blocked" } });
  });

  test("a disabled group cannot be called even by name", async () => {
    expect(await callTool("artifact_run", { argv: ["echo", "hi"] }, { ...procEnv, LAB_TOOL_GROUPS: "memory" })).toMatchObject({ ok: false, error: { code: "unknown_tool" } });
  });

  test("memory_ingest reads a workspace file by path and refuses paths outside it", async () => {
    writeFileSync(join(ws.workspaceDir, "repo", "notes.md"), "# Notes\n\nThe cooling loop was replaced in March.\n");
    const ingested = await callTool("memory_ingest", { path: "repo/notes.md", title: "Notes" }, procEnv);
    expect(ingested).toMatchObject({ ok: true, result: { deduplicated: false } });
    const found = await callTool("memory_search", { query: "cooling loop replaced" }, procEnv);
    expect(found).toMatchObject({ ok: true });
    expect(JSON.stringify(found)).toContain("cooling");
    expect(await callTool("memory_ingest", { path: "/etc/hosts" }, procEnv)).toMatchObject({ ok: false, error: { code: "path_escape" } });
    expect(await callTool("memory_ingest", {}, procEnv)).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
  });
});

describe("MCP server (in-process transport)", () => {
  test("lists the tools with compact schemas", async () => {
    const client = await connect(procEnv);
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    expect(JSON.stringify(listed.tools).length).toBeLessThan(9000);
    await client.close();
  });

  test("round trip: run a command, record a finding, retrieve it", async () => {
    const client = await connect(procEnv);
    const run = payload(await client.callTool({ name: "artifact_run", arguments: { argv: ["echo", "measured 42"] } }));
    expect(run.ok).toBe(true);
    const artifactId = (run.result?.stdout as { artifact: { artifact_id: string } }).artifact.artifact_id;

    const finding = payload(
      await client.callTool({ name: "memory_finding", arguments: { claim: "The probe measured 42.", status: "verified", evidence: "echo output", artifact_id: artifactId } }),
    );
    expect(finding).toMatchObject({ ok: true, result: { status: "verified" } });

    const search = payload(await client.callTool({ name: "memory_search", arguments: { query: "probe measured" } }));
    expect(search.ok).toBe(true);
    expect((search.result?.results as { ref: string; citation: { artifact_id: string } }[])[0]).toMatchObject({ ref: finding.result?.ref, citation: { artifact_id: artifactId } });

    const saved = payload(await client.callTool({ name: "memory_checkpoint_save", arguments: { task: "probe", goal: "Measure the probe", evidence: [String(finding.result?.ref)] } }));
    expect(saved.ok).toBe(true);
    const loaded = payload(await client.callTool({ name: "memory_checkpoint_load", arguments: { task: "probe" } }));
    expect(loaded.result?.checkpoint).toMatchObject({ goal: "Measure the probe" });
    await client.close();
  });

  test("tool failures come back as isError with a structured body", async () => {
    const client = await connect(procEnv);
    const result = await client.callTool({ name: "artifact_read", arguments: { artifact_id: "a-0000000000000000" } });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ ok: false, error: { code: "not_found" } });
    await client.close();
  });

  test("only enabled groups are advertised", async () => {
    const client = await connect({ ...procEnv, LAB_TOOL_GROUPS: "memory" });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n.startsWith("memory_"))).toBe(true);
    await client.close();
  });
});

test("MCP server over stdio and the CLI dispatcher work as real processes", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "mcp-server.ts")], env: { ...procEnv, PATH: process.env.PATH ?? "" } });
  const client = new Client({ name: "stdio-test", version: "0" });
  await client.connect(transport);
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
  expect(payload(await client.callTool({ name: "artifact_run", arguments: { argv: ["echo", "over stdio"] } })).ok).toBe(true);
  await client.close();

  const cli = (args: string[], stdin?: string) =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), ...args], { env: { ...procEnv, PATH: process.env.PATH ?? "" }, ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }) });
  const ok = cli(["memory_finding", JSON.stringify({ claim: "CLI works.", status: "claim" })]);
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(ok.stdout.toString())).toMatchObject({ ok: true, result: { status: "claim" } });
  const viaStdin = cli(["memory_search", "-"], JSON.stringify({ query: "CLI works" }));
  expect(JSON.parse(viaStdin.stdout.toString()).result.results[0].kind).toBe("finding");
  const bad = cli(["artifact_read", '{"artifact_id":"nope"}']);
  expect(bad.exitCode).toBe(1);
  expect(JSON.parse(bad.stdout.toString())).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
  const notJson = cli(["memory_search", "{not json"]);
  expect(notJson.exitCode).toBe(1);
  expect(JSON.parse(notJson.stdout.toString()).error.code).toBe("invalid_argument");
  const list = cli(["list"]);
  expect(JSON.parse(list.stdout.toString()).tools.map((t: { name: string }) => t.name).sort()).toEqual(ALL_TOOLS);
  expect(cli([]).exitCode).toBe(2);
}, 30_000);

test("browser MCP command is headless, isolated and inherits no profile or cookies", () => {
  const command = browserMcpCommand({ outputDir: "/srv/lab/workspaces/demo/artifacts/browser" });
  expect(command[0]).toBe("playwright-mcp");
  for (const flag of ["--headless", "--isolated", "--no-webmcp", "--block-service-workers"]) expect(command).toContain(flag);
  expect(command.slice(command.indexOf("--image-responses"), command.indexOf("--image-responses") + 2)).toEqual(["--image-responses", "omit"]);
  expect(command.slice(command.indexOf("--output-dir"), command.indexOf("--output-dir") + 2)).toEqual(["--output-dir", "/srv/lab/workspaces/demo/artifacts/browser"]);
  for (const forbidden of ["--user-data-dir", "--storage-state", "--extension", "--cdp-endpoint", "--allow-unrestricted-file-access", "--secrets"]) {
    expect(command).not.toContain(forbidden);
  }
});
