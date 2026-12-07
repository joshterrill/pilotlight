/** Every statement is parameterised and filtered by the workspace taken from the environment. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getArtifact } from "../artifact/artifact.ts";
import { ToolError } from "../lib/errors.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE sources (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('web','pdf','file','repo','note')),
    url TEXT,
    canonical_url TEXT,
    title TEXT,
    retrieved_at TEXT NOT NULL,
    content_sha256 TEXT
  );
  CREATE UNIQUE INDEX sources_canonical ON sources(workspace, canonical_url) WHERE canonical_url IS NOT NULL;

  CREATE TABLE documents (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    content_sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    artifact_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (workspace, content_sha256)
  );

  CREATE TABLE chunks (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    page INTEGER,
    line_start INTEGER,
    line_end INTEGER,
    text TEXT NOT NULL,
    UNIQUE (document_id, seq)
  );
  CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id', tokenize='porter unicode61');
  CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;

  CREATE TABLE findings (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    claim TEXT NOT NULL,
    claim_sha256 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('verified','claim')),
    confidence REAL,
    evidence TEXT,
    source_url TEXT,
    source_sha256 TEXT,
    retrieved_at TEXT,
    page INTEGER,
    line INTEGER,
    artifact_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace, claim_sha256)
  );

  CREATE TABLE hypotheses (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    claim TEXT NOT NULL,
    claim_sha256 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','failed')),
    confidence REAL,
    evidence TEXT,
    source_url TEXT,
    source_sha256 TEXT,
    retrieved_at TEXT,
    page INTEGER,
    line INTEGER,
    artifact_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace, claim_sha256)
  );

  CREATE TABLE experiments (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    title TEXT NOT NULL,
    params_json TEXT NOT NULL,
    command TEXT,
    result TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('succeeded','failed','inconclusive')),
    artifact_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE artifacts (
    workspace TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    path TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    PRIMARY KEY (workspace, artifact_id)
  );

  CREATE TABLE relations (
    workspace TEXT NOT NULL,
    from_ref TEXT NOT NULL,
    relation TEXT NOT NULL CHECK (relation IN ('supports','contradicts','derived_from','tests')),
    to_ref TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace, from_ref, relation, to_ref)
  );

  CREATE TABLE task_checkpoints (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    task TEXT NOT NULL,
    goal TEXT NOT NULL,
    constraints_json TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    commands_json TEXT NOT NULL,
    unresolved_json TEXT NOT NULL,
    next_actions_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX task_checkpoints_latest ON task_checkpoints(workspace, task, id);

  CREATE VIRTUAL TABLE notes_fts USING fts5(text, kind UNINDEXED, ref_id UNINDEXED, workspace UNINDEXED, tokenize='porter unicode61');
  `,
];

export type SourceKind = "web" | "pdf" | "file" | "repo" | "note";
export type FindingStatus = "verified" | "claim" | "hypothesis" | "failed";
export type Relation = "supports" | "contradicts" | "derived_from";

export interface IngestArgs {
  kind: SourceKind;
  url?: string;
  title?: string;
  retrieved_at?: string;
  text?: string;
  pages?: { page: number; text: string }[];
  artifact_id?: string;
}
export interface IngestResult {
  source_ref: string;
  document_ref: string;
  content_sha256: string;
  chunks: number;
  deduplicated: boolean;
}

export interface FindingArgs {
  claim: string;
  status: FindingStatus;
  evidence?: string;
  confidence?: number;
  source_url?: string;
  source_sha256?: string;
  retrieved_at?: string;
  page?: number;
  line?: number;
  artifact_id?: string;
  relates_to?: string;
  relation?: Relation;
}

export interface ExperimentArgs {
  title: string;
  hypothesis?: string;
  params?: Record<string, unknown>;
  command?: string;
  result: string;
  status: "succeeded" | "failed" | "inconclusive";
  artifact_id?: string;
}

export interface CheckpointArgs {
  task: string;
  goal: string;
  constraints?: string[];
  evidence?: string[];
  commands?: { command: string; result: string }[];
  unresolved?: string[];
  next_actions?: string[];
}
export interface Checkpoint extends Required<CheckpointArgs> {
  ref: string;
  created_at: string;
}

export interface Citation {
  source_url?: string;
  title?: string;
  retrieved_at?: string;
  source_sha256?: string;
  page?: number;
  line_start?: number;
  line_end?: number;
  artifact_id?: string;
}
export interface SearchHit {
  ref: string;
  kind: "chunk" | "finding" | "hypothesis" | "experiment";
  status?: string;
  snippet: string;
  citation?: Citation;
}

const CHUNK_CHARS = 1200;
const SNIPPET_CHARS = 400;
const SOURCE_KINDS = new Set<string>(["web", "pdf", "file", "repo", "note"]);
const REF_TABLES: Record<string, string> = {
  source: "sources",
  document: "documents",
  chunk: "chunks",
  finding: "findings",
  hypothesis: "hypotheses",
  experiment: "experiments",
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const now = () => new Date().toISOString();

function requireText(value: unknown, name: string, maxChars: number): string {
  if (typeof value !== "string" || !value.trim()) throw new ToolError("invalid_argument", `${name} must be a non-empty string`);
  if (value.length > maxChars) throw new ToolError("invalid_argument", `${name} is longer than ${maxChars} characters; store long material as an artifact`);
  return value.trim();
}

function optionalText(value: unknown, name: string, maxChars: number): string | null {
  return value === undefined || value === null || value === "" ? null : requireText(value, name, maxChars);
}

function stringList(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) throw new ToolError("invalid_argument", `${name} must be an array of at most 20 strings`);
  return value.map((item, i) => requireText(item, `${name}[${i}]`, 500));
}

export function canonicalizeUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$)/i.test(key)) parsed.searchParams.delete(key);
  }
  if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString();
}

export interface Chunk {
  text: string;
  line_start: number;
  line_end: number;
}

export function chunkText(text: string, maxChars = CHUNK_CHARS): Chunk[] {
  const chunks: Chunk[] = [];
  let lines: string[] = [];
  let size = 0;
  let start = 1;
  const flush = (end: number) => {
    const body = lines.join("\n");
    if (body.trim()) chunks.push({ text: body, line_start: start, line_end: end });
    lines = [];
    size = 0;
  };
  text.split("\n").forEach((line, index) => {
    const number = index + 1;
    for (let offset = 0; offset < Math.max(line.length, 1); offset += maxChars) {
      const piece = line.slice(offset, offset + maxChars);
      if (lines.length > 0 && size + piece.length + 1 > maxChars) flush(offset === 0 ? number - 1 : number);
      if (lines.length === 0) start = number;
      lines.push(piece);
      size += piece.length + 1;
    }
  });
  flush(text.split("\n").length);
  return chunks;
}

function ftsQuery(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const tokens = [...new Set(input.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 12);
  return tokens.length ? tokens.map((token) => `"${token}"`).join(" OR ") : null;
}

function compact<T extends object>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, v]) => v !== null && v !== undefined);
  return entries.length ? (Object.fromEntries(entries) as T) : undefined;
}

interface ClaimRow {
  id: number;
  status: string;
  evidence: string | null;
}

export class Memory {
  private readonly db: Database;
  private readonly workspace: string;

  constructor(private readonly env: WorkspaceEnv) {
    mkdirSync(env.knowledgeDir, { recursive: true });
    this.workspace = env.workspace;
    this.db = new Database(join(env.knowledgeDir, "research.sqlite"), { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const applied = new Set((this.db.query("SELECT version FROM schema_migrations").all() as { version: number }[]).map((row) => row.version));
    MIGRATIONS.forEach((sql, index) => {
      const version = index + 1;
      if (applied.has(version)) return;
      this.db.transaction(() => {
        this.db.exec(sql);
        this.db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)").run(version, now());
      })();
    });
  }

  private registerArtifact(artifactId: string | undefined): string | null {
    if (artifactId === undefined) return null;
    const ref = getArtifact(this.env, artifactId);
    this.db
      .query("INSERT OR IGNORE INTO artifacts (workspace, artifact_id, sha256, bytes, path, registered_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .run(this.workspace, ref.artifact_id, ref.sha256, ref.bytes, ref.path, now());
    return ref.artifact_id;
  }

  private requireRef(ref: unknown): string {
    const match = typeof ref === "string" ? /^([a-z]+):(\d+)$/.exec(ref) : null;
    const table = match ? REF_TABLES[match[1] ?? ""] : undefined;
    if (!match || !table) throw new ToolError("invalid_argument", "References look like finding:12, hypothesis:3, experiment:4, chunk:9 or source:1");
    const row = this.db.query(`SELECT 1 FROM ${table} WHERE id = ?1 AND workspace = ?2`).get(Number(match[2]), this.workspace);
    if (!row) throw new ToolError("not_found", `No ${match[1]} ${match[2]} in this workspace`);
    return ref as string;
  }

  private relate(fromRef: string, relation: string, toRef: string): void {
    this.db
      .query("INSERT OR IGNORE INTO relations (workspace, from_ref, relation, to_ref, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(this.workspace, fromRef, relation, toRef, now());
  }

  private indexNote(kind: string, id: number, text: string): void {
    this.db.query("DELETE FROM notes_fts WHERE kind = ?1 AND ref_id = ?2 AND workspace = ?3").run(kind, id, this.workspace);
    this.db.query("INSERT INTO notes_fts (text, kind, ref_id, workspace) VALUES (?1, ?2, ?3, ?4)").run(text, kind, id, this.workspace);
  }

  ingest(args: IngestArgs): IngestResult {
    if (!SOURCE_KINDS.has(args.kind)) throw new ToolError("invalid_argument", "kind must be one of web, pdf, file, repo, note");
    const pages = args.pages ?? (typeof args.text === "string" ? [{ page: null as number | null, text: args.text }] : []);
    const content = pages.map((p) => p.text).join("\f");
    if (!content.trim()) throw new ToolError("invalid_argument", "Document text is empty");
    const title = optionalText(args.title, "title", 300);
    const url = optionalText(args.url, "url", 2000);
    const canonical = url ? canonicalizeUrl(url) : null;
    const contentHash = sha256(content);
    const retrievedAt = args.retrieved_at ?? now();

    return this.db.transaction((): IngestResult => {
      const artifactId = this.registerArtifact(args.artifact_id);
      const existing = this.db
        .query("SELECT d.id, d.source_id, (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunks FROM documents d WHERE d.workspace = ?1 AND d.content_sha256 = ?2")
        .get(this.workspace, contentHash) as { id: number; source_id: number; chunks: number } | null;
      if (existing) {
        return { source_ref: `source:${existing.source_id}`, document_ref: `document:${existing.id}`, content_sha256: contentHash, chunks: existing.chunks, deduplicated: true };
      }

      const known = canonical
        ? (this.db.query("SELECT id FROM sources WHERE workspace = ?1 AND canonical_url = ?2").get(this.workspace, canonical) as { id: number } | null)
        : null;
      let sourceId: number;
      if (known) {
        sourceId = known.id;
        this.db.query("UPDATE sources SET retrieved_at = ?1, content_sha256 = ?2, title = COALESCE(?3, title) WHERE id = ?4").run(retrievedAt, contentHash, title, sourceId);
      } else {
        sourceId = Number(
          this.db
            .query("INSERT INTO sources (workspace, kind, url, canonical_url, title, retrieved_at, content_sha256) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
            .run(this.workspace, args.kind, url, canonical, title, retrievedAt, contentHash).lastInsertRowid,
        );
      }
      const documentId = Number(
        this.db
          .query("INSERT INTO documents (workspace, source_id, content_sha256, bytes, artifact_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
          .run(this.workspace, sourceId, contentHash, Buffer.byteLength(content), artifactId, now()).lastInsertRowid,
      );
      const insert = this.db.query("INSERT INTO chunks (workspace, document_id, seq, page, line_start, line_end, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)");
      let seq = 0;
      for (const page of pages) {
        for (const chunk of chunkText(page.text)) insert.run(this.workspace, documentId, seq++, page.page, chunk.line_start, chunk.line_end, chunk.text);
      }
      return { source_ref: `source:${sourceId}`, document_ref: `document:${documentId}`, content_sha256: contentHash, chunks: seq, deduplicated: false };
    })();
  }

  /** Recording the same statement again updates it (claim -> verified, open -> failed) and never downgrades it. */
  recordFinding(args: FindingArgs): { ref: string; status: string; deduplicated: boolean } {
    const claim = requireText(args.claim, "claim", 2000).replace(/\s+/g, " ");
    const evidence = optionalText(args.evidence, "evidence", 4000);
    const sourceUrl = optionalText(args.source_url, "source_url", 2000);
    const isHypothesis = args.status === "hypothesis" || args.status === "failed";
    if (!isHypothesis && args.status !== "verified" && args.status !== "claim") {
      throw new ToolError("invalid_argument", "status must be one of verified, claim, hypothesis, failed");
    }
    if (args.status === "verified" && !evidence && !sourceUrl && !args.artifact_id) {
      throw new ToolError("provenance_required", "A verified finding needs evidence, a source_url or an artifact_id; otherwise record it as a claim");
    }
    if ((args.relates_to === undefined) !== (args.relation === undefined)) throw new ToolError("invalid_argument", "relates_to and relation go together");
    if (args.relation !== undefined && !["supports", "contradicts", "derived_from"].includes(args.relation)) {
      throw new ToolError("invalid_argument", "relation must be supports, contradicts or derived_from");
    }
    const table = isHypothesis ? "hypotheses" : "findings";
    const kind = isHypothesis ? "hypothesis" : "finding";
    const status = args.status === "hypothesis" ? "open" : args.status;
    const strongest = isHypothesis ? "failed" : "verified";
    const claimHash = sha256(claim.toLowerCase());

    return this.db.transaction(() => {
      const target = args.relates_to === undefined ? null : this.requireRef(args.relates_to);
      const artifactId = this.registerArtifact(args.artifact_id);
      const existing = this.db.query(`SELECT id, status, evidence FROM ${table} WHERE workspace = ?1 AND claim_sha256 = ?2`).get(this.workspace, claimHash) as ClaimRow | null;
      let id: number;
      let stored = status;
      let mergedEvidence = evidence;
      if (existing) {
        id = existing.id;
        stored = existing.status === strongest ? strongest : status;
        mergedEvidence = evidence && existing.evidence && !existing.evidence.includes(evidence) ? `${existing.evidence}\n${evidence}` : (existing.evidence ?? evidence);
        this.db
          .query(
            `UPDATE ${table} SET status = ?1, evidence = ?2, confidence = COALESCE(?3, confidence), source_url = COALESCE(?4, source_url),
               source_sha256 = COALESCE(?5, source_sha256), retrieved_at = COALESCE(?6, retrieved_at), page = COALESCE(?7, page),
               line = COALESCE(?8, line), artifact_id = COALESCE(?9, artifact_id), updated_at = ?10 WHERE id = ?11`,
          )
          .run(stored, mergedEvidence, args.confidence ?? null, sourceUrl, args.source_sha256 ?? null, args.retrieved_at ?? null, args.page ?? null, args.line ?? null, artifactId, now(), id);
      } else {
        id = Number(
          this.db
            .query(
              `INSERT INTO ${table} (workspace, claim, claim_sha256, status, confidence, evidence, source_url, source_sha256, retrieved_at, page, line, artifact_id, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)`,
            )
            .run(this.workspace, claim, claimHash, status, args.confidence ?? null, evidence, sourceUrl, args.source_sha256 ?? null, args.retrieved_at ?? null, args.page ?? null, args.line ?? null, artifactId, now()).lastInsertRowid,
        );
      }
      this.indexNote(kind, id, mergedEvidence ? `${claim}\n${mergedEvidence}` : claim);
      const ref = `${kind}:${id}`;
      if (target && args.relation) this.relate(ref, args.relation, target);
      return { ref, status: stored, deduplicated: existing !== null };
    })();
  }

  recordExperiment(args: ExperimentArgs): { ref: string } {
    const title = requireText(args.title, "title", 300);
    const result = requireText(args.result, "result", 4000);
    const command = optionalText(args.command, "command", 2000);
    if (!["succeeded", "failed", "inconclusive"].includes(args.status)) throw new ToolError("invalid_argument", "status must be succeeded, failed or inconclusive");
    const params = JSON.stringify(args.params ?? {});
    if (params.length > 4000) throw new ToolError("invalid_argument", "params is larger than 4000 characters; store it as an artifact");

    return this.db.transaction(() => {
      const hypothesis = args.hypothesis === undefined ? null : this.requireRef(args.hypothesis);
      const artifactId = this.registerArtifact(args.artifact_id);
      const id = Number(
        this.db
          .query("INSERT INTO experiments (workspace, title, params_json, command, result, status, artifact_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
          .run(this.workspace, title, params, command, result, args.status, artifactId, now()).lastInsertRowid,
      );
      this.indexNote("experiment", id, `${title}\n${result}`);
      const ref = `experiment:${id}`;
      if (hypothesis) this.relate(ref, "tests", hypothesis);
      return { ref };
    })();
  }

  relationsOf(ref: string): { from_ref: string; relation: string; to_ref: string }[] {
    this.requireRef(ref);
    return this.db
      .query("SELECT from_ref, relation, to_ref FROM relations WHERE workspace = ?1 AND (from_ref = ?2 OR to_ref = ?2) ORDER BY created_at, rowid")
      .all(this.workspace, ref) as { from_ref: string; relation: string; to_ref: string }[];
  }

  saveCheckpoint(args: CheckpointArgs): { ref: string; created_at: string } {
    const task = requireText(args.task, "task", 120);
    const goal = requireText(args.goal, "goal", 1000);
    const commands = args.commands ?? [];
    if (!Array.isArray(commands) || commands.length > 20) throw new ToolError("invalid_argument", "commands must be an array of at most 20 entries");
    const boundedCommands = commands.map((entry, i) => ({
      command: requireText(entry?.command, `commands[${i}].command`, 500),
      result: requireText(entry?.result, `commands[${i}].result`, 500),
    }));
    const createdAt = now();
    const id = this.db
      .query(
        `INSERT INTO task_checkpoints (workspace, task, goal, constraints_json, evidence_json, commands_json, unresolved_json, next_actions_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .run(
        this.workspace,
        task,
        goal,
        JSON.stringify(stringList(args.constraints, "constraints")),
        JSON.stringify(stringList(args.evidence, "evidence")),
        JSON.stringify(boundedCommands),
        JSON.stringify(stringList(args.unresolved, "unresolved")),
        JSON.stringify(stringList(args.next_actions, "next_actions")),
        createdAt,
      ).lastInsertRowid;
    return { ref: `checkpoint:${id}`, created_at: createdAt };
  }

  loadCheckpoint(args: { task?: string }): Checkpoint | null {
    const row = this.db
      .query("SELECT * FROM task_checkpoints WHERE workspace = ?1 AND (?2 IS NULL OR task = ?2) ORDER BY id DESC LIMIT 1")
      .get(this.workspace, args.task ?? null) as Record<string, string | number> | null;
    if (!row) return null;
    return {
      ref: `checkpoint:${row.id}`,
      task: String(row.task),
      goal: String(row.goal),
      constraints: JSON.parse(String(row.constraints_json)),
      evidence: JSON.parse(String(row.evidence_json)),
      commands: JSON.parse(String(row.commands_json)),
      unresolved: JSON.parse(String(row.unresolved_json)),
      next_actions: JSON.parse(String(row.next_actions_json)),
      created_at: String(row.created_at),
    };
  }

  search(args: { query: string; k?: number }): { results: SearchHit[] } {
    const limit = Math.min(Math.max(1, Math.trunc(Number(args.k ?? 6)) || 6), 8);
    const match = ftsQuery(args.query);
    if (!match) return { results: [] };
    const clipSnippet = (text: string) => (text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS - 2)} …` : text);

    const notes = this.db
      .query(
        `SELECT kind, ref_id, snippet(notes_fts, 0, '[', ']', ' … ', 32) AS snip, bm25(notes_fts) AS score
         FROM notes_fts WHERE notes_fts MATCH ?1 AND workspace = ?2 ORDER BY score LIMIT ?3`,
      )
      .all(match, this.workspace, limit) as { kind: "finding" | "hypothesis" | "experiment"; ref_id: number; snip: string; score: number }[];
    const chunks = this.db
      .query(
        `SELECT c.id, c.page, c.line_start, c.line_end, d.content_sha256, d.artifact_id, s.url, s.title, s.retrieved_at,
                snippet(chunks_fts, 0, '[', ']', ' … ', 32) AS snip, bm25(chunks_fts) AS score
         FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid JOIN documents d ON d.id = c.document_id JOIN sources s ON s.id = d.source_id
         WHERE chunks_fts MATCH ?1 AND c.workspace = ?2 ORDER BY score LIMIT ?3`,
      )
      .all(match, this.workspace, limit) as Record<string, string | number | null>[];

    const scored: { score: number; hit: SearchHit }[] = [];
    for (const note of notes) {
      const table = REF_TABLES[note.kind];
      const row = this.db.query(`SELECT * FROM ${table} WHERE id = ?1 AND workspace = ?2`).get(note.ref_id, this.workspace) as Record<string, string | number | null> | null;
      if (!row) continue;
      const citation = compact<Citation>({
        source_url: row.source_url as string,
        source_sha256: row.source_sha256 as string,
        retrieved_at: row.retrieved_at as string,
        page: row.page as number,
        line_start: row.line as number,
        artifact_id: row.artifact_id as string,
      });
      scored.push({ score: note.score, hit: { ref: `${note.kind}:${note.ref_id}`, kind: note.kind, status: String(row.status), snippet: clipSnippet(note.snip), ...(citation ? { citation } : {}) } });
    }
    for (const chunk of chunks) {
      const citation = compact<Citation>({
        source_url: chunk.url as string,
        title: chunk.title as string,
        retrieved_at: chunk.retrieved_at as string,
        source_sha256: chunk.content_sha256 as string,
        page: chunk.page as number,
        line_start: chunk.line_start as number,
        line_end: chunk.line_end as number,
        artifact_id: chunk.artifact_id as string,
      });
      scored.push({ score: Number(chunk.score), hit: { ref: `chunk:${chunk.id}`, kind: "chunk", snippet: clipSnippet(String(chunk.snip)), ...(citation ? { citation } : {}) } });
    }
    scored.sort((a, b) => a.score - b.score);
    return { results: scored.slice(0, limit).map((entry) => entry.hit) };
  }
}

export function openMemory(env: WorkspaceEnv): Memory {
  return new Memory(env);
}
