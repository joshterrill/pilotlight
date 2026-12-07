import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clip, headTail, page } from "./bounds.ts";
import { ToolError } from "./errors.ts";
import { redact } from "./redact.ts";
import { loadEnv, resolveInside } from "./workspace.ts";

describe("redact", () => {
  test("masks bearer tokens, AWS keys, HF and Tailscale tokens and private key blocks", () => {
    const input = [
      "Authorization: Bearer abcDEF123456._-tokenvalue",
      "aws_access_key_id = AKIAIOSFODNN7EXAMPLE",
      "temp ASIAIOSFODNN7EXAMPLE",
      "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      '"SecretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"',
      "HF_TOKEN=hf_abcdefghijklmnopqrstuvwxyz012345",
      "tskey-auth-kABCDEF1CNTRL-abcdefghijklmnop",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----",
      "plain line stays",
    ].join("\n");
    const out = redact(input, {});
    for (const secret of [
      "abcDEF123456",
      "AKIAIOSFODNN7EXAMPLE",
      "ASIAIOSFODNN7EXAMPLE",
      "wJalrXUtnFEMI",
      "hf_abcdefghijklmnop",
      "kABCDEF1CNTRL",
      "b3BlbnNzaC1rZXktdjEAAAAA",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("plain line stays");
    expect(out).toContain("aws_secret_access_key");
    expect(out).toContain("[REDACTED");
  });

  test("masks the literal values of secret environment variables", () => {
    const out = redact("token is s3cr3t-gateway-token-value here", { LAB_INFERENCE_TOKEN: "s3cr3t-gateway-token-value" });
    expect(out).toBe("token is [REDACTED:LAB_INFERENCE_TOKEN] here");
  });

  test("leaves ordinary text and short values alone", () => {
    expect(redact("the bearer of good news; hf_ is a prefix", { LAB_INFERENCE_TOKEN: "abc" })).toBe("the bearer of good news; hf_ is a prefix");
  });
});

describe("bounds", () => {
  test("clip keeps text under the byte budget on a UTF-8 boundary and reports totals", () => {
    const text = "héllo wörld ".repeat(100);
    const out = clip(text, 50);
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(50);
    expect(out.truncated).toBe(true);
    expect(out.bytes_total).toBe(Buffer.byteLength(text));
    expect(out.text).not.toContain("�");
    expect(clip("short", 50)).toEqual({ text: "short", truncated: false, bytes_total: 5 });
  });

  test("headTail keeps both ends and marks the cut explicitly", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
    const out = headTail(lines, 400);
    expect(out.truncated).toBe(true);
    expect(out.text.startsWith("line 0\n")).toBe(true);
    expect(out.text.endsWith("line 999")).toBe(true);
    expect(out.text).toMatch(/\[\.\.\. \d+ bytes omitted \.\.\.\]/);
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(400 + 40);
    expect(headTail("tiny", 400)).toEqual({ text: "tiny", truncated: false, bytes_total: 4 });
  });

  test("page walks the whole text without losing or duplicating bytes", () => {
    const text = "αβγδε ".repeat(500);
    let offset: number | null = 0;
    let rebuilt = "";
    let pages = 0;
    while (offset !== null) {
      const p = page(text, offset, 333);
      expect(Buffer.byteLength(p.text)).toBeLessThanOrEqual(333);
      rebuilt += p.text;
      offset = p.next_offset;
      pages += 1;
    }
    expect(rebuilt).toBe(text);
    expect(pages).toBeGreaterThan(5);
    expect(page(text, 10_000_000, 100)).toMatchObject({ text: "", next_offset: null });
  });
});

describe("workspace", () => {
  test("loadEnv requires a valid workspace name and derives per-workspace directories", () => {
    expect(() => loadEnv({})).toThrow(ToolError);
    expect(() => loadEnv({ LAB_WORKSPACE: "../etc" })).toThrow(ToolError);
    expect(() => loadEnv({ LAB_WORKSPACE: "Bad Name" })).toThrow(ToolError);
    expect(loadEnv({ LAB_WORKSPACE: "demo" })).toEqual({
      workspace: "demo",
      workspaceDir: "/srv/lab/workspaces/demo",
      knowledgeDir: "/srv/lab/knowledge/demo",
      cacheDir: "/srv/lab/cache/demo",
    });
    expect(loadEnv({ LAB_WORKSPACE: "demo", LAB_WORKSPACE_DIR: "/w", LAB_KNOWLEDGE_DIR: "/k", LAB_CACHE_DIR: "/c" })).toMatchObject({
      workspaceDir: "/w",
      knowledgeDir: "/k",
      cacheDir: "/c",
    });
  });

  test("resolveInside rejects traversal, absolute escapes and symlink escapes", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lab-ws-")));
    const root = join(base, "ws");
    const outside = join(base, "outside");
    mkdirSync(join(root, "repo"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "x");
    symlinkSync(outside, join(root, "link"));
    symlinkSync(join(outside, "secret.txt"), join(root, "repo", "leak.txt"));

    expect(resolveInside(root, "repo/a.txt")).toBe(join(root, "repo", "a.txt"));
    expect(resolveInside(root, join(root, "repo"))).toBe(join(root, "repo"));
    expect(resolveInside(root, "new/dir/file.txt")).toBe(join(root, "new", "dir", "file.txt"));
    for (const bad of ["../outside/secret.txt", "repo/../../outside", "/etc/passwd", outside, "link/secret.txt", "repo/leak.txt", `${root}-sibling/x`]) {
      expect(() => resolveInside(root, bad)).toThrow(ToolError);
    }
  });
});
