import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { testEnv } from "../lib/test-env.ts";
import { ToolError } from "../lib/errors.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";
import { readArtifact, runCommand, saveArtifact } from "./artifact.ts";

let env: WorkspaceEnv;
beforeEach(() => {
  env = testEnv();
});

async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn();
    return "no_error";
  } catch (e) {
    return e instanceof ToolError ? e.code : `unexpected:${String(e)}`;
  }
}

describe("saveArtifact", () => {
  test("stores content-addressed files with hash, size and line count inside the workspace", () => {
    const ref = saveArtifact(env, "alpha\nbeta\n", { tool: "test" });
    expect(ref.artifact_id).toMatch(/^a-[0-9a-f]{16}$/);
    expect(ref.sha256).toBe(new Bun.CryptoHasher("sha256").update("alpha\nbeta\n").digest("hex"));
    expect(ref).toMatchObject({ bytes: 11, lines: 2, binary: false });
    expect(ref.path.startsWith(`${env.workspaceDir}/artifacts/`)).toBe(true);
    expect(readFileSync(ref.path, "utf8")).toBe("alpha\nbeta\n");
    expect(saveArtifact(env, "alpha\nbeta\n", { tool: "test" })).toEqual(ref);
  });
});

describe("runCommand", () => {
  test("captures exit code and output without a shell", async () => {
    const res = await runCommand(env, { argv: ["sh", "-c", "printf 'hello\\nworld\\n'; echo oops >&2; exit 3"] });
    expect(res.exit_code).toBe(3);
    expect(res.timed_out).toBe(false);
    expect(res.stdout.excerpt).toBe("hello\nworld\n");
    expect(res.stdout.truncated).toBe(false);
    expect(res.stdout.artifact).toMatchObject({ bytes: 12, lines: 2, binary: false });
    expect(res.stderr.excerpt).toBe("oops\n");
    expect(existsSync(res.stdout.artifact?.path ?? "")).toBe(true);

    const literal = await runCommand(env, { argv: ["echo", "$(whoami); touch pwned"] });
    expect(literal.stdout.excerpt).toBe("$(whoami); touch pwned\n");
    expect(existsSync(`${env.workspaceDir}/pwned`)).toBe(false);
  });

  test("bounds what is returned, keeps the full output as an artifact, and supports explicit ranged reads", async () => {
    const res = await runCommand(env, { argv: ["seq", "1", "100000"] });
    expect(res.exit_code).toBe(0);
    expect(res.stdout.truncated).toBe(true);
    expect(Buffer.byteLength(res.stdout.excerpt ?? "")).toBeLessThan(9000);
    expect(res.stdout.excerpt?.startsWith("1\n2\n")).toBe(true);
    expect(res.stdout.excerpt?.endsWith("99999\n100000\n")).toBe(true);
    expect(res.stdout.excerpt).toContain("bytes omitted");
    expect(res.stdout.artifact).toMatchObject({ bytes: 588895, lines: 100000 });

    const id = res.stdout.artifact?.artifact_id ?? "";
    const slice = readArtifact(env, { artifact_id: id, start_line: 50000, max_lines: 3 });
    expect(slice).toMatchObject({ text: "50000\n50001\n50002\n", start_line: 50000, end_line: 50002, total_lines: 100000, next_start_line: 50003 });
    const last = readArtifact(env, { artifact_id: id, start_line: 99999, max_lines: 50 });
    expect(last).toMatchObject({ text: "99999\n100000\n", end_line: 100000, next_start_line: null });
    const capped = readArtifact(env, { artifact_id: id, start_line: 1, max_lines: 100000, max_bytes: 2000 });
    expect(Buffer.byteLength(capped.text)).toBeLessThanOrEqual(2000);
    expect(capped.next_start_line).toBe(capped.end_line + 1);
    expect(capped.text.endsWith("\n")).toBe(true);
  });

  test("enforces the timeout and kills the whole process group", async () => {
    const started = Date.now();
    const res = await runCommand(env, { argv: ["sh", "-c", "sleep 30 & sleep 30"], timeout_seconds: 1 });
    expect(res.timed_out).toBe(true);
    expect(res.exit_code).toBeNull();
    expect(Date.now() - started).toBeLessThan(6000);
  });

  test("stops a runaway writer at the output cap and says so", async () => {
    const started = Date.now();
    const res = await runCommand(env, { argv: ["yes", "runaway"], max_output_bytes: 20_000, timeout_seconds: 20 });
    expect(res.stdout.storage_truncated).toBe(true);
    expect(res.stdout.artifact?.bytes).toBe(20_000);
    expect(Date.now() - started).toBeLessThan(6000);
  });

  test("redacts secrets in returned text but keeps the raw artifact", async () => {
    const res = await runCommand(env, { argv: ["echo", "Authorization: Bearer abcdefghijklmnop123456"] });
    expect(res.stdout.excerpt).toBe("Authorization: Bearer [REDACTED]\n");
    const id = res.stdout.artifact?.artifact_id ?? "";
    expect(readArtifact(env, { artifact_id: id }).text).toBe("Authorization: Bearer [REDACTED]\n");
    expect(readFileSync(res.stdout.artifact?.path ?? "", "utf8")).toContain("abcdefghijklmnop123456");
  });

  test("tool-side secrets are not inherited by the command", async () => {
    process.env.TAVILY_API_KEY = "tvly-not-for-agent-code";
    process.env.LAB_INFERENCE_TOKEN = "gateway-token-not-for-children";
    try {
      const res = await runCommand(env, { argv: ["sh", "-c", 'echo "[$TAVILY_API_KEY][$LAB_INFERENCE_TOKEN][${PATH:+path-kept}]"'] });
      expect(res.stdout.excerpt).toBe("[][][path-kept]\n");
    } finally {
      delete process.env.TAVILY_API_KEY;
      delete process.env.LAB_INFERENCE_TOKEN;
    }
  });

  test("binary output is stored, never returned", async () => {
    const res = await runCommand(env, { argv: ["sh", "-c", "printf 'ab\\000\\001\\002cd'"] });
    expect(res.stdout.artifact).toMatchObject({ binary: true, bytes: 7, lines: null });
    expect(res.stdout.excerpt).toBeNull();
    expect(await codeOf(() => readArtifact(env, { artifact_id: res.stdout.artifact?.artifact_id ?? "" }))).toBe("binary_artifact");
  });

  test("rejects shell strings, bad arguments, unknown commands and directories outside the workspace", async () => {
    expect(await codeOf(() => runCommand(env, { argv: "ls -la" as unknown as string[] }))).toBe("invalid_argument");
    expect(await codeOf(() => runCommand(env, { argv: [] }))).toBe("invalid_argument");
    expect(await codeOf(() => runCommand(env, { argv: ["ls", 5 as unknown as string] }))).toBe("invalid_argument");
    expect(await codeOf(() => runCommand(env, { argv: ["definitely-not-a-command-xyz"] }))).toBe("command_not_found");
    expect(await codeOf(() => runCommand(env, { argv: ["ls"], cwd: "../.." }))).toBe("path_escape");
    expect(await codeOf(() => runCommand(env, { argv: ["ls"], cwd: "/etc" }))).toBe("path_escape");
    expect(await codeOf(() => runCommand(env, { argv: ["ls"], timeout_seconds: 100000 }))).toBe("invalid_argument");
  });
});

describe("readArtifact", () => {
  test("rejects malformed and unknown IDs", async () => {
    expect(await codeOf(() => readArtifact(env, { artifact_id: "../../etc/passwd" }))).toBe("invalid_argument");
    expect(await codeOf(() => readArtifact(env, { artifact_id: "a-0000000000000000" }))).toBe("not_found");
  });
});
