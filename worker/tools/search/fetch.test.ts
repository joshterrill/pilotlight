import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ToolError } from "../lib/errors.ts";
import type { Hop, HopResponse, Resolver } from "../lib/net-guard.ts";
import { testEnv } from "../lib/test-env.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";
import { openMemory } from "../memory/memory.ts";
import { htmlToText, webFetch } from "./fetch.ts";

let env: WorkspaceEnv;
beforeEach(() => {
  env = testEnv();
});

const publicResolver: Resolver = async () => [{ address: "93.184.216.34", family: 4 }];
const enc = (text: string) => new TextEncoder().encode(text);

function site(pages: Record<string, Partial<HopResponse> & { body?: Uint8Array }>) {
  const hops: Hop[] = [];
  const transport = async (hop: Hop): Promise<HopResponse> => {
    hops.push(hop);
    const page = pages[hop.path];
    if (!page) return { status: 404, headers: { "content-type": "text/plain" }, body: enc("not found"), truncated: false };
    return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: new Uint8Array(), truncated: false, ...page };
  };
  return { hops, guard: { transport, resolve: publicResolver } };
}

async function errorOf(p: Promise<unknown>): Promise<ToolError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a ToolError");
}

const ARTICLE = `<!doctype html>
<html><head><title>Idle &amp; Wake &mdash; Notes</title>
<style>body { color: red }</style>
<script>var secret = "should never appear";</script>
</head><body>
<!-- a comment that should vanish -->
<nav><a href="/home">Home</a></nav>
<h1>Idle shutdown</h1>
<p>The GPU stops after <b>900&nbsp;seconds</b> without work.<br>Polling does not count.</p>
<h2>Watchdog</h2>
<ul><li>Ticks every 5 seconds</li><li>Closes admission first</li></ul>
<h2>Storage &amp; weights</h2>
<p>Weights live on a persistent volume. 2 &lt; 3 &#38; 4 &gt; 1. Token: Bearer abcdefghijklmnop123456</p>
<noscript>enable js</noscript>
</body></html>`;

describe("htmlToText", () => {
  test("keeps readable text and headings, drops scripts, styles and comments, decodes entities", () => {
    const { title, text } = htmlToText(ARTICLE);
    expect(title).toBe("Idle & Wake — Notes");
    expect(text).toContain("# Idle shutdown");
    expect(text).toContain("## Watchdog");
    expect(text).toContain("## Storage & weights");
    expect(text).toContain("The GPU stops after 900 seconds without work.\nPolling does not count.");
    expect(text).toContain("- Ticks every 5 seconds\n- Closes admission first");
    expect(text).toContain("2 < 3 & 4 > 1.");
    for (const gone of ["should never appear", "color: red", "a comment", "enable js", "<p>", "&amp;"]) expect(text).not.toContain(gone);
    expect(text).not.toMatch(/\n{3,}/);
  });

  test("is linear on hostile markup", () => {
    const hostile = `${"<script>".repeat(200_000)}${"<".repeat(100_000)}${"<!--".repeat(100_000)}text after`;
    const started = performance.now();
    htmlToText(hostile);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe("webFetch", () => {
  test("returns provenance, bounded readable text and a raw-body artifact", async () => {
    const { guard, hops } = site({ "/article": { body: enc(ARTICLE) } });
    const res = await webFetch(env, { url: "https://example.com/article" }, { guard });
    expect(hops).toHaveLength(1);
    expect(res).toMatchObject({
      final_url: "https://example.com/article",
      status: 200,
      content_type: "text/html",
      title: "Idle & Wake — Notes",
      cached: false,
      offset: 0,
      next_offset: null,
    });
    expect(res.content_sha256).toBe(new Bun.CryptoHasher("sha256").update(ARTICLE).digest("hex"));
    expect(Number.isNaN(Date.parse(res.retrieved_at))).toBe(false);
    expect(res.sections).toEqual(["Idle shutdown", "Watchdog", "Storage & weights"]);
    expect(res.text).toContain("# Idle shutdown");
    expect(res.text).toContain("Bearer [REDACTED]");
    expect(res.text).not.toContain("abcdefghijklmnop123456");
    expect(readFileSync(res.artifact.path, "utf8")).toBe(ARTICLE);
    expect(res.artifact.path.endsWith(".html")).toBe(true);
  });

  test("follows redirects through the guard and reports the final URL", async () => {
    const { guard } = site({
      "/old": { status: 301, headers: { location: "/article" } },
      "/article": { body: enc(ARTICLE) },
    });
    const res = await webFetch(env, { url: "http://example.com/old" }, { guard });
    expect(res.final_url).toBe("http://example.com/article");
  });

  test("paginates by offset from the cached extraction without refetching", async () => {
    const long = `<h1>Long</h1>${Array.from({ length: 400 }, (_, i) => `<p>Paragraph ${i} with some filler words to take up space.</p>`).join("")}`;
    const { guard, hops } = site({ "/long": { body: enc(long) } });
    const first = await webFetch(env, { url: "https://example.com/long", max_bytes: 2000 }, { guard });
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(2000);
    expect(first.next_offset).not.toBeNull();
    expect(first.bytes_total).toBeGreaterThan(10_000);
    const second = await webFetch(env, { url: "https://example.com/long", max_bytes: 2000, offset: first.next_offset ?? 0 }, { guard });
    expect(second.cached).toBe(true);
    expect(second.offset).toBe(first.next_offset ?? -1);
    expect(second.retrieved_at).toBe(first.retrieved_at);
    expect(hops).toHaveLength(1);
    expect(first.text.endsWith(second.text.slice(0, 5))).toBe(false);
  });

  test("extracts one named section and reports the available ones when it is missing", async () => {
    const { guard } = site({ "/article": { body: enc(ARTICLE) } });
    const res = await webFetch(env, { url: "https://example.com/article", section: "watchdog" }, { guard });
    expect(res.text).toBe("## Watchdog\n\n- Ticks every 5 seconds\n- Closes admission first");
    const missing = await errorOf(webFetch(env, { url: "https://example.com/article", section: "pricing" }, { guard }));
    expect(missing.code).toBe("section_not_found");
    expect(missing.details).toEqual({ sections: ["Idle shutdown", "Watchdog", "Storage & weights"] });
  });

  test("blocked destinations are refused before any connection", async () => {
    for (const url of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:8080/api/v1/status", "http://10.42.10.20:9443/internal/status", "file:///etc/passwd"]) {
      const error = await errorOf(webFetch(env, { url }));
      expect(["address_blocked", "scheme_not_allowed"]).toContain(error.code);
    }
  });

  test("binary content is stored as an artifact and not returned", async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0x01, 0x02, 0xff]);
    const { guard } = site({ "/paper.pdf": { headers: { "content-type": "application/pdf" }, body: pdf } });
    const res = await webFetch(env, { url: "https://example.com/paper.pdf" }, { guard });
    expect(res.text).toBe("");
    expect(res.content_omitted).toContain("binary");
    expect(res.artifact).toMatchObject({ bytes: 9 });
    expect(res.artifact.path.endsWith(".pdf")).toBe(true);
    expect(res.artifact.path.startsWith(env.workspaceDir)).toBe(true);
  });

  test("plain text and JSON are returned as they are; error statuses are reported, not hidden or cached", async () => {
    const { guard, hops } = site({ "/data.json": { headers: { "content-type": "application/json" }, body: enc('{"a": 1}') } });
    expect((await webFetch(env, { url: "https://example.com/data.json" }, { guard })).text).toBe('{"a": 1}');
    const missing = await webFetch(env, { url: "https://example.com/nope" }, { guard });
    expect(missing).toMatchObject({ status: 404, text: "not found", cached: false });
    await webFetch(env, { url: "https://example.com/nope" }, { guard });
    expect(hops.filter((h) => h.path === "/nope")).toHaveLength(2);
  });

  test("a body cut at the download cap is flagged", async () => {
    const { guard } = site({ "/huge": { body: enc("<p>partial</p>"), truncated: true } });
    expect((await webFetch(env, { url: "https://example.com/huge" }, { guard })).body_truncated).toBe(true);
  });

  test("remember:true stores the page in research memory with its citation, without passing text through the model", async () => {
    const { guard } = site({ "/article?utm_source=feed": { body: enc(ARTICLE) } });
    expect((await webFetch(env, { url: "https://example.com/missing", remember: true }, { guard })).memory).toBeUndefined();
    const res = await webFetch(env, { url: "https://example.com/article?utm_source=feed", remember: true, max_bytes: 200 }, { guard });
    expect(res.memory).toMatchObject({ deduplicated: false });
    const memory = openMemory(env);
    try {
      const hit = memory.search({ query: "closes admission first" }).results[0];
      expect(hit?.kind).toBe("chunk");
      expect(hit?.citation).toMatchObject({ source_url: "https://example.com/article?utm_source=feed", title: "Idle & Wake — Notes", artifact_id: res.artifact.artifact_id });
    } finally {
      memory.close();
    }
  });

  test("validates arguments", async () => {
    expect((await errorOf(webFetch(env, { url: "" }))).code).toBe("invalid_argument");
    expect((await errorOf(webFetch(env, { url: "https://example.com/", offset: -1 }))).code).toBe("invalid_argument");
    expect((await errorOf(webFetch(env, { url: "https://example.com/", max_bytes: 10_000_000 }))).code).toBe("invalid_argument");
  });
});
