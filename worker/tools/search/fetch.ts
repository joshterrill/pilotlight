import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getArtifact, saveArtifact } from "../artifact/artifact.ts";
import { DEFAULT_MAX_BYTES, page } from "../lib/bounds.ts";
import { ToolError } from "../lib/errors.ts";
import { type GuardOptions, allowHostsFromEnv, guardedGet } from "../lib/net-guard.ts";
import { redact } from "../lib/redact.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";
import { type IngestResult, openMemory } from "../memory/memory.ts";

const MAX_BODY_BYTES = 5_000_000;
const FETCH_TIMEOUT_MS = 20_000;

const RAW_TEXT_ELEMENTS = new Set(["script", "style", "noscript", "svg", "template", "iframe", "object", "canvas"]);
const BLOCK_ELEMENTS = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "aside", "nav", "ul", "ol", "table", "tr", "blockquote", "pre", "figure", "figcaption", "dl", "dt", "dd", "form", "hr",
]);
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", bull: "•", middot: "·", rarr: "→", larr: "←", deg: "°", times: "×",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, body: string) => {
    if (body[0] !== "#") return ENTITIES[body.toLowerCase()] ?? whole;
    const code = body[1]?.toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Single forward pass over the markup: every step advances the cursor, so hostile input cannot make it quadratic. */
export function htmlToText(html: string): { title: string | null; text: string } {
  const lower = html.toLowerCase();
  let out = "";
  let title: string | null = null;
  let inPre = false;
  let i = 0;
  const endOfElement = (name: string, from: number) => {
    const close = lower.indexOf(`</${name}`, from);
    if (close === -1) return { contentEnd: html.length, next: html.length };
    const gt = html.indexOf(">", close);
    return { contentEnd: close, next: gt === -1 ? html.length : gt + 1 };
  };

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    const segment = html.slice(i, lt === -1 ? html.length : lt);
    out += inPre ? segment : segment.replace(/\s+/g, " ");
    if (lt === -1) break;
    if (!/[a-z/!?]/i.test(html[lt + 1] ?? "")) {
      out += "<";
      i = lt + 1;
      continue;
    }
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    i = gt + 1;
    const tag = /^(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(lt + 1, Math.min(gt, lt + 40)));
    if (!tag) continue;
    const closing = tag[1] === "/";
    const name = (tag[2] ?? "").toLowerCase();

    if (!closing && RAW_TEXT_ELEMENTS.has(name)) {
      i = endOfElement(name, i).next;
    } else if (!closing && name === "title") {
      const end = endOfElement("title", i);
      title ??= decodeEntities(html.slice(i, end.contentEnd)).replace(/\s+/g, " ").trim().slice(0, 300) || null;
      i = end.next;
    } else if (/^h[1-6]$/.test(name)) {
      out += closing ? "\n\n" : `\n\n${"#".repeat(Number(name[1]))} `;
    } else if (name === "br") {
      out += "\n";
    } else if (name === "li") {
      if (!closing) out += "\n- ";
    } else if (BLOCK_ELEMENTS.has(name)) {
      if (name === "pre") inPre = !closing;
      out += "\n";
    }
  }

  const text = decodeEntities(out)
    .replace(/\r/g, "")
    .replace(/[ \t\f\v ]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

const headingsOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => /^#{1,6} /.test(line))
    .slice(0, 30)
    .map((line) => line.replace(/^#+ /, "").slice(0, 120));

function sectionOf(text: string, wanted: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^#{1,6} /.test(line) && line.toLowerCase().includes(wanted.toLowerCase()));
  if (start === -1) throw new ToolError("section_not_found", `No heading contains "${wanted.slice(0, 60)}"`, false, { sections: headingsOf(text) });
  const level = /^#+/.exec(lines[start] ?? "")?.[0].length ?? 1;
  let end = lines.length;
  for (let j = start + 1; j < lines.length; j++) {
    const heading = /^(#{1,6}) /.exec(lines[j] ?? "");
    if (heading && (heading[1]?.length ?? 7) <= level) {
      end = j;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

type Kind = "html" | "text" | "binary";

function classify(contentType: string, body: Uint8Array): Kind {
  if (contentType === "text/html" || contentType === "application/xhtml+xml") return "html";
  if (contentType.startsWith("text/") || /^application\/(json|xml|javascript|x-ndjson|yaml|x-yaml)$/.test(contentType) || /\+(json|xml)$/.test(contentType)) return "text";
  if (contentType === "" && !body.subarray(0, 8192).includes(0)) {
    return /^\s*<(!doctype html|html)/i.test(new TextDecoder().decode(body.subarray(0, 200))) ? "html" : "text";
  }
  return "binary";
}

const EXTENSIONS: Record<string, string> = {
  "text/html": ".html",
  "application/xhtml+xml": ".html",
  "application/json": ".json",
  "application/pdf": ".pdf",
  "text/markdown": ".md",
  "text/xml": ".xml",
  "application/xml": ".xml",
  "image/png": ".png",
  "image/jpeg": ".jpg",
};

function decodeBody(body: Uint8Array, charset: string | undefined): string {
  try {
    // Unknown charset labels throw; the cast only widens the label type.
    return new TextDecoder((charset || "utf-8") as ConstructorParameters<typeof TextDecoder>[0]).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

interface CachedPage {
  stored_at: number;
  final_url: string;
  status: number;
  content_type: string;
  content_sha256: string;
  retrieved_at: string;
  title: string | null;
  text: string;
  binary: boolean;
  body_truncated: boolean;
  artifact_id: string;
}

export interface FetchArgs {
  url: string;
  offset?: number;
  max_bytes?: number;
  section?: string;
  remember?: boolean;
}
export interface FetchResult {
  final_url: string;
  status: number;
  content_type: string;
  content_sha256: string;
  retrieved_at: string;
  title: string | null;
  cached: boolean;
  sections: string[];
  text: string;
  offset: number;
  next_offset: number | null;
  bytes_total: number;
  artifact: { artifact_id: string; path: string; bytes: number };
  body_truncated?: true;
  content_omitted?: string;
  memory?: IngestResult;
}
export interface FetchDeps {
  guard?: GuardOptions;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export async function webFetch(env: WorkspaceEnv, args: FetchArgs, deps: FetchDeps = {}): Promise<FetchResult> {
  const config = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const offset = args.offset ?? 0;
  const maxBytes = args.max_bytes ?? DEFAULT_MAX_BYTES;
  if (typeof args.url !== "string" || !args.url || args.url.length > 2000) throw new ToolError("invalid_argument", "url must be 1-2000 characters");
  if (!Number.isInteger(offset) || offset < 0) throw new ToolError("invalid_argument", "offset must be an integer >= 0");
  if (!Number.isInteger(maxBytes) || maxBytes < 200 || maxBytes > 50_000) throw new ToolError("invalid_argument", "max_bytes must be between 200 and 50000");
  if (args.section !== undefined && (typeof args.section !== "string" || !args.section || args.section.length > 120)) {
    throw new ToolError("invalid_argument", "section must be 1-120 characters");
  }

  const cacheDir = join(env.cacheDir, "search");
  const cachePath = join(cacheDir, `f-${createHash("sha256").update(args.url).digest("hex")}.json`);
  const ttlMs = Number(config.LAB_SEARCH_CACHE_TTL_SECONDS || 900) * 1000;
  let entry: CachedPage | null = null;
  let cached = false;
  if (existsSync(cachePath)) {
    const stored = JSON.parse(readFileSync(cachePath, "utf8")) as CachedPage;
    if (now() - stored.stored_at < ttlMs) {
      entry = stored;
      cached = true;
    }
  }

  if (!entry) {
    const response = await guardedGet(args.url, { allowHosts: allowHostsFromEnv(config), maxBytes: MAX_BODY_BYTES, timeoutMs: FETCH_TIMEOUT_MS, ...deps.guard });
    const [typePart = "", ...params] = (response.headers["content-type"] ?? "").split(";");
    const contentType = typePart.trim().toLowerCase();
    const charset = params.map((p) => /^\s*charset=("?)([\w-]+)\1/i.exec(p)?.[2]).find(Boolean);
    const kind = classify(contentType, response.body);
    const extracted = kind === "binary" ? { title: null, text: "" } : kind === "html" ? htmlToText(decodeBody(response.body, charset)) : { title: null, text: decodeBody(response.body, charset).trim() };
    const artifact = saveArtifact(env, response.body, { tool: "fetch", ext: EXTENSIONS[contentType] ?? (kind === "binary" ? ".bin" : ".txt") });
    entry = {
      stored_at: now(),
      final_url: response.finalUrl,
      status: response.status,
      content_type: contentType,
      content_sha256: artifact.sha256,
      retrieved_at: new Date(now()).toISOString(),
      title: extracted.title,
      text: extracted.text,
      binary: kind === "binary",
      body_truncated: response.truncated,
      artifact_id: artifact.artifact_id,
    };
    if (response.status >= 200 && response.status < 300) {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cachePath, JSON.stringify(entry));
    }
  }

  const artifact = getArtifact(env, entry.artifact_id);
  const fullText = redact(entry.text, config);
  const body = page(args.section ? sectionOf(fullText, args.section) : fullText, offset, maxBytes);
  const result: FetchResult = {
    final_url: entry.final_url,
    status: entry.status,
    content_type: entry.content_type,
    content_sha256: entry.content_sha256,
    retrieved_at: entry.retrieved_at,
    title: entry.title ? redact(entry.title, config) : null,
    cached,
    sections: headingsOf(fullText),
    text: body.text,
    offset: body.offset,
    next_offset: body.next_offset,
    bytes_total: body.bytes_total,
    artifact: { artifact_id: artifact.artifact_id, path: artifact.path, bytes: artifact.bytes },
    ...(entry.body_truncated ? { body_truncated: true as const } : {}),
    ...(entry.binary ? { content_omitted: "binary content stored as artifact; use pdf_text on the artifact path if it is a PDF" } : {}),
  };

  if (args.remember && !entry.binary && entry.text && entry.status >= 200 && entry.status < 300) {
    const memory = openMemory(env);
    try {
      result.memory = memory.ingest({
        kind: "web",
        url: entry.final_url,
        text: entry.text,
        retrieved_at: entry.retrieved_at,
        artifact_id: entry.artifact_id,
        ...(entry.title ? { title: entry.title } : {}),
      });
    } finally {
      memory.close();
    }
  }
  return result;
}
