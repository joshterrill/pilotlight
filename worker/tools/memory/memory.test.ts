import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { saveArtifact } from "../artifact/artifact.ts";
import { ToolError } from "../lib/errors.ts";
import { testEnv } from "../lib/test-env.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";
import { type Memory, canonicalizeUrl, chunkText, openMemory } from "./memory.ts";

const EXAMPLE = new URL("../../../examples/research-project/", import.meta.url).pathname;

let env: WorkspaceEnv;
let memory: Memory;
beforeEach(() => {
  env = testEnv();
  memory = openMemory(env);
});
afterEach(() => memory.close());

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "no_error";
  } catch (e) {
    return e instanceof ToolError ? e.code : `unexpected:${String(e)}`;
  }
}

test("canonicalizeUrl normalises the things that should not create a second source", () => {
  expect(canonicalizeUrl("HTTPS://Example.COM:443/Paper/?utm_source=x&b=2&a=1#section")).toBe("https://example.com/Paper?b=2&a=1");
  expect(canonicalizeUrl("http://example.com/")).toBe("http://example.com/");
  expect(canonicalizeUrl("not a url")).toBeNull();
});

test("chunkText produces small ordered chunks with line ranges that cover the text", () => {
  const text = Array.from({ length: 200 }, (_, i) => `Line number ${i + 1} of the document.`).join("\n");
  const chunks = chunkText(text, 500);
  expect(chunks.length).toBeGreaterThan(5);
  expect(chunks[0]?.line_start).toBe(1);
  expect(chunks.at(-1)?.line_end).toBe(200);
  for (const [i, chunk] of chunks.entries()) {
    expect(chunk.text.length).toBeLessThanOrEqual(500);
    if (i > 0) expect(chunk.line_start).toBe((chunks[i - 1]?.line_end ?? 0) + 1);
  }
  expect(chunkText("   \n\n", 500)).toEqual([]);
});

describe("database", () => {
  test("uses WAL, foreign keys and versioned migrations, and reopening is idempotent", () => {
    const db = new Database(join(env.knowledgeDir, "research.sqlite"));
    expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    for (const name of ["sources", "documents", "chunks", "chunks_fts", "findings", "hypotheses", "experiments", "artifacts", "relations", "task_checkpoints", "schema_migrations"]) {
      expect(tables).toContain(name);
    }
    const versions = db.query("SELECT version FROM schema_migrations").all();
    db.close();
    const again = openMemory(env);
    again.close();
    const db2 = new Database(join(env.knowledgeDir, "research.sqlite"));
    expect(db2.query("SELECT version FROM schema_migrations").all()).toEqual(versions);
    db2.close();
  });
});

describe("ingest", () => {
  test("stores a source with provenance, chunks it, and deduplicates by content hash and canonical URL", () => {
    const text = readFileSync(join(EXAMPLE, "sources/gpu-idle-notes.md"), "utf8");
    const first = memory.ingest({ kind: "web", url: "https://Example.com/notes?utm_campaign=z", title: "Notes", text });
    expect(first.deduplicated).toBe(false);
    expect(first.chunks).toBeGreaterThanOrEqual(1);
    expect(first.content_sha256).toBe(new Bun.CryptoHasher("sha256").update(text).digest("hex"));

    const same = memory.ingest({ kind: "web", url: "https://example.com/notes", title: "Notes again", text });
    expect(same).toMatchObject({ deduplicated: true, source_ref: first.source_ref, document_ref: first.document_ref, chunks: first.chunks });

    const changed = memory.ingest({ kind: "web", url: "https://example.com/notes#top", text: `${text}\nA new closing line.` });
    expect(changed.deduplicated).toBe(false);
    expect(changed.source_ref).toBe(first.source_ref);
    expect(changed.document_ref).not.toBe(first.document_ref);
  });

  test("keeps page numbers for paged documents", () => {
    memory.ingest({ kind: "pdf", title: "Paper", pages: [{ page: 3, text: "Thermal throttling begins near the limit." }, { page: 4, text: "Fan curves are unavailable on this host." }] });
    const hit = memory.search({ query: "fan curves unavailable" }).results[0];
    expect(hit).toMatchObject({ kind: "chunk" });
    expect(hit?.citation).toMatchObject({ title: "Paper", page: 4 });
  });

  test("rejects empty documents and unknown artifacts", () => {
    expect(codeOf(() => memory.ingest({ kind: "note", text: "   " }))).toBe("invalid_argument");
    expect(codeOf(() => memory.ingest({ kind: "note", text: "x", artifact_id: "a-0000000000000000" }))).toBe("not_found");
  });
});

describe("findings and hypotheses", () => {
  test("verified requires provenance; claims and hypotheses are stored as what they are", () => {
    expect(codeOf(() => memory.recordFinding({ claim: "Water is wet.", status: "verified" }))).toBe("provenance_required");
    const verified = memory.recordFinding({ claim: "Water is wet.", status: "verified", evidence: "measured in experiment 1", source_url: "https://example.com/water", page: 2, line: 14 });
    const claim = memory.recordFinding({ claim: "The model says ice is warm.", status: "claim" });
    const hypothesis = memory.recordFinding({ claim: "Ice melts faster in the dark.", status: "hypothesis" });
    expect(verified.ref).toMatch(/^finding:\d+$/);
    expect(claim.ref).toMatch(/^finding:\d+$/);
    expect(hypothesis.ref).toMatch(/^hypothesis:\d+$/);

    const hit = memory.search({ query: "water wet" }).results[0];
    expect(hit).toMatchObject({ ref: verified.ref, kind: "finding", status: "verified" });
    expect(hit?.citation).toMatchObject({ source_url: "https://example.com/water", page: 2, line_start: 14 });
    expect(memory.search({ query: "ice warm" }).results[0]).toMatchObject({ kind: "finding", status: "claim" });
    expect(memory.search({ query: "melts dark" }).results[0]).toMatchObject({ kind: "hypothesis", status: "open" });
  });

  test("recording the same statement again updates it instead of duplicating; a hypothesis can be marked failed", () => {
    const open = memory.recordFinding({ claim: "Ice melts faster in the dark.", status: "hypothesis" });
    const failed = memory.recordFinding({ claim: "  ice melts FASTER in the dark. ", status: "failed", evidence: "experiment showed no difference" });
    expect(failed).toMatchObject({ ref: open.ref, deduplicated: true, status: "failed" });
    const hits = memory.search({ query: "ice melts dark" }).results;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ kind: "hypothesis", status: "failed" });

    const claim = memory.recordFinding({ claim: "Cache reuse lowers latency.", status: "claim" });
    const upgraded = memory.recordFinding({ claim: "Cache reuse lowers latency.", status: "verified", evidence: "benchmark artifact" });
    expect(upgraded).toMatchObject({ ref: claim.ref, deduplicated: true, status: "verified" });
  });

  test("relations record supporting and contradicting evidence and reject dangling references", () => {
    const hypothesis = memory.recordFinding({ claim: "Larger batches always help.", status: "hypothesis" });
    const against = memory.recordFinding({ claim: "Throughput fell at batch 64.", status: "verified", evidence: "run 7", relates_to: hypothesis.ref, relation: "contradicts" });
    expect(memory.relationsOf(hypothesis.ref)).toEqual([{ from_ref: against.ref, relation: "contradicts", to_ref: hypothesis.ref }]);
    expect(codeOf(() => memory.recordFinding({ claim: "x y z", status: "claim", relates_to: "hypothesis:9999", relation: "supports" }))).toBe("not_found");
    expect(codeOf(() => memory.recordFinding({ claim: "x y z", status: "claim", relates_to: "bogus", relation: "supports" }))).toBe("invalid_argument");
  });
});

test("experiments keep parameters, command and result artifact", () => {
  const artifact = saveArtifact(env, "tok/s: 12\n", { tool: "test" });
  const hypothesis = memory.recordFinding({ claim: "Prefix caching speeds up repeated prompts.", status: "hypothesis" });
  const experiment = memory.recordExperiment({
    title: "Repeated prefix run",
    hypothesis: hypothesis.ref,
    params: { repetitions: 5, cache: "warm" },
    command: "bench --workload repeated_prefix",
    result: "Median latency dropped on warm runs.",
    status: "succeeded",
    artifact_id: artifact.artifact_id,
  });
  expect(experiment.ref).toMatch(/^experiment:\d+$/);
  const hit = memory.search({ query: "median latency warm runs" }).results[0];
  expect(hit).toMatchObject({ ref: experiment.ref, kind: "experiment", status: "succeeded" });
  expect(hit?.citation).toMatchObject({ artifact_id: artifact.artifact_id });
  expect(memory.relationsOf(hypothesis.ref)).toEqual([{ from_ref: experiment.ref, relation: "tests", to_ref: hypothesis.ref }]);
});

describe("checkpoints", () => {
  test("the latest checkpoint for a task is returned, and history is kept", () => {
    expect(memory.loadCheckpoint({})).toBeNull();
    memory.saveCheckpoint({ task: "idle-review", goal: "Summarise the idle policy", constraints: ["no GPU"], next_actions: ["read notes"] });
    memory.saveCheckpoint({
      task: "idle-review",
      goal: "Summarise the idle policy",
      constraints: ["no GPU"],
      evidence: ["finding:1"],
      commands: [{ command: "rg idle", result: "3 matches" }],
      unresolved: ["cold start time"],
      next_actions: ["measure cold start"],
    });
    memory.saveCheckpoint({ task: "other", goal: "Something else" });
    const latest = memory.loadCheckpoint({ task: "idle-review" });
    expect(latest).toMatchObject({
      task: "idle-review",
      goal: "Summarise the idle policy",
      constraints: ["no GPU"],
      evidence: ["finding:1"],
      commands: [{ command: "rg idle", result: "3 matches" }],
      unresolved: ["cold start time"],
      next_actions: ["measure cold start"],
    });
    expect(memory.loadCheckpoint({})?.task).toBe("other");
    expect(memory.loadCheckpoint({ task: "missing" })).toBeNull();
  });
});

describe("search", () => {
  test("returns at most k small snippets (default 6, hard maximum 8) and survives hostile query syntax", () => {
    for (let i = 0; i < 20; i++) memory.recordFinding({ claim: `Observation ${i}: the widget count grew again.`, status: "claim" });
    expect(memory.search({ query: "widget" }).results).toHaveLength(6);
    expect(memory.search({ query: "widget", k: 100 }).results).toHaveLength(8);
    expect(memory.search({ query: "widget", k: 2 }).results).toHaveLength(2);
    for (const hit of memory.search({ query: "widget", k: 8 }).results) expect(hit.snippet.length).toBeLessThanOrEqual(400);
    for (const query of ['"unbalanced', "widget) OR (", "NEAR(", "col:widget", "*", "'; DROP TABLE findings; --", ""]) {
      expect(() => memory.search({ query })).not.toThrow();
    }
    expect(memory.search({ query: "'; DROP TABLE findings; --" }).results).toEqual([]);
    expect(memory.search({ query: "widget" }).results).toHaveLength(6);
  });

  test("never returns another workspace's data, even from the same database file", () => {
    memory.recordFinding({ claim: "Alpha workspace secret plan.", status: "claim" });
    memory.ingest({ kind: "note", title: "Alpha notes", text: "Alpha workspace secret document body." });
    memory.saveCheckpoint({ task: "alpha-task", goal: "Alpha goal" });
    const other = openMemory({ ...env, workspace: "other-ws" });
    try {
      expect(other.search({ query: "alpha secret" }).results).toEqual([]);
      expect(other.loadCheckpoint({})).toBeNull();
      expect(other.loadCheckpoint({ task: "alpha-task" })).toBeNull();
      const alphaRef = memory.search({ query: "alpha secret plan" }).results[0]?.ref ?? "";
      expect(alphaRef).toMatch(/^finding:/);
      expect(codeOf(() => other.recordFinding({ claim: "link attempt", status: "claim", relates_to: alphaRef, relation: "supports" }))).toBe("not_found");
    } finally {
      other.close();
    }
    expect(memory.search({ query: "alpha secret" }).results.length).toBeGreaterThan(0);
  });
});

test("example research project: ingest, record and retrieve match the expected fixture", () => {
  const expected = JSON.parse(readFileSync(join(EXAMPLE, "expected-memory.json"), "utf8")) as {
    source: { path: string; title: string; min_chunks: number };
    findings: { claim: string; status: "verified" | "claim" | "hypothesis" | "failed"; evidence?: string }[];
    searches: { query: string; expect_kind: string; expect_status?: string; expect_text?: string }[];
  };
  const ingested = memory.ingest({ kind: "file", title: expected.source.title, text: readFileSync(join(EXAMPLE, expected.source.path), "utf8") });
  expect(ingested.chunks).toBeGreaterThanOrEqual(expected.source.min_chunks);
  for (const finding of expected.findings) memory.recordFinding(finding);
  for (const search of expected.searches) {
    const top = memory.search({ query: search.query, k: 3 }).results;
    const match = top.find((r) => r.kind === search.expect_kind);
    expect(match).toBeDefined();
    if (search.expect_status) expect(match?.status).toBe(search.expect_status);
    if (search.expect_text) expect(match?.snippet.replace(/[[\]]/g, "")).toContain(search.expect_text);
  }
});
