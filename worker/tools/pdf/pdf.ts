import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ArtifactRef, saveArtifact } from "../artifact/artifact.ts";
import { DEFAULT_MAX_BYTES, clip } from "../lib/bounds.ts";
import { ToolError } from "../lib/errors.ts";
import { redact } from "../lib/redact.ts";
import { type WorkspaceEnv, resolveInside } from "../lib/workspace.ts";

const MAX_PDF_BYTES = 200_000_000;
const MAX_TEXT_PAGES = 20;
const MAX_RENDER_PAGES = 5;
const POPPLER_TIMEOUT_MS = 60_000;

interface Doc {
  path: string;
  sha256: string;
  pageCount: number;
  cacheDir: string;
}

function runPoppler(bin: string, args: string[]): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new ToolError("timeout", `${bin} did not finish within ${POPPLER_TIMEOUT_MS / 1000} s`));
    }, POPPLER_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        error.code === "ENOENT"
          ? new ToolError("poppler_missing", `${bin} is not installed (poppler-utils)`)
          : new ToolError("spawn_failed", `${bin}: ${error.message}`.slice(0, 200)),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

const firstLine = (text: string) => redact(text.trim().split("\n")[0] ?? "").slice(0, 200);

function positiveInt(value: number | undefined, name: string, fallback: number): number {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < 1) throw new ToolError("invalid_argument", `${name} must be an integer >= 1`);
  return n;
}

async function openDoc(env: WorkspaceEnv, target: string): Promise<Doc> {
  mkdirSync(env.workspaceDir, { recursive: true });
  const path = resolveInside(env.workspaceDir, target);
  if (!existsSync(path) || !statSync(path).isFile()) throw new ToolError("not_found", "No such file in the workspace");
  if (statSync(path).size > MAX_PDF_BYTES) throw new ToolError("too_large", `PDF is larger than ${MAX_PDF_BYTES} bytes`);
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  const cacheDir = join(env.cacheDir, "pdf", sha256);
  const infoPath = join(cacheDir, "info.json");
  if (existsSync(infoPath)) return { path, sha256, cacheDir, pageCount: (JSON.parse(readFileSync(infoPath, "utf8")) as { page_count: number }).page_count };

  const info = await runPoppler("pdfinfo", [path]);
  const pages = /^Pages:\s+(\d+)/m.exec(info.stdout.toString("utf8"));
  if (info.code !== 0 || !pages) throw new ToolError("pdf_malformed", `Not a readable PDF: ${firstLine(info.stderr) || "no page count"}`);
  const pageCount = Number(pages[1]);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(infoPath, JSON.stringify({ page_count: pageCount }));
  return { path, sha256, cacheDir, pageCount };
}

export interface PdfTextArgs {
  path: string;
  first_page?: number;
  last_page?: number;
  max_bytes?: number;
}
export interface PdfTextResult {
  document_sha256: string;
  page_count: number;
  pages: { page: number; text: string; truncated?: true }[];
  truncated: boolean;
  next_page: number | null;
}

export async function pdfText(env: WorkspaceEnv, args: PdfTextArgs): Promise<PdfTextResult> {
  const first = positiveInt(args.first_page, "first_page", 1);
  if (args.last_page !== undefined && positiveInt(args.last_page, "last_page", first) < first) throw new ToolError("invalid_argument", "last_page is before first_page");
  const maxBytes = positiveInt(args.max_bytes, "max_bytes", DEFAULT_MAX_BYTES);
  const doc = await openDoc(env, args.path);
  if (first > doc.pageCount) throw new ToolError("invalid_argument", `first_page ${first} is past the last page (${doc.pageCount})`);
  const last = Math.min(args.last_page ?? doc.pageCount, doc.pageCount, first + MAX_TEXT_PAGES - 1);

  const cachePath = (page: number) => join(doc.cacheDir, `page-${page}.txt`);
  const wanted = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  if (!wanted.every((page) => existsSync(cachePath(page)))) {
    const run = await runPoppler("pdftotext", ["-f", String(first), "-l", String(last), "-layout", doc.path, "-"]);
    if (run.code !== 0) throw new ToolError("pdf_unreadable", `pdftotext failed: ${firstLine(run.stderr) || `exit ${run.code}`}`);
    const texts = run.stdout.toString("utf8").split("\f");
    wanted.forEach((page, i) => writeFileSync(cachePath(page), (texts[i] ?? "").trim()));
  }

  const pages: PdfTextResult["pages"] = [];
  let used = 0;
  let truncated = false;
  for (const page of wanted) {
    const text = redact(readFileSync(cachePath(page), "utf8"));
    const size = Buffer.byteLength(text);
    if (used + size > maxBytes) {
      truncated = true;
      // Always return something for the first page so a call makes progress.
      if (pages.length === 0) pages.push({ page, text: clip(text, maxBytes).text, truncated: true });
      break;
    }
    pages.push({ page, text });
    used += size;
  }
  const lastReturned = pages.at(-1)?.page ?? first;
  return {
    document_sha256: doc.sha256,
    page_count: doc.pageCount,
    pages,
    truncated,
    next_page: lastReturned < doc.pageCount ? lastReturned + 1 : null,
  };
}

export interface PdfRenderArgs {
  path: string;
  first_page: number;
  last_page?: number;
  dpi?: number;
}
export interface PdfRenderResult {
  document_sha256: string;
  page_count: number;
  images: { page: number; artifact: ArtifactRef }[];
}

export async function pdfRender(env: WorkspaceEnv, args: PdfRenderArgs): Promise<PdfRenderResult> {
  const first = positiveInt(args.first_page, "first_page", 1);
  const lastArg = positiveInt(args.last_page, "last_page", first);
  const dpi = positiveInt(args.dpi, "dpi", 100);
  if (lastArg < first || lastArg - first + 1 > MAX_RENDER_PAGES) throw new ToolError("invalid_argument", `Render between 1 and ${MAX_RENDER_PAGES} pages per call`);
  if (dpi < 36 || dpi > 200) throw new ToolError("invalid_argument", "dpi must be between 36 and 200");
  const doc = await openDoc(env, args.path);
  if (first > doc.pageCount) throw new ToolError("invalid_argument", `first_page ${first} is past the last page (${doc.pageCount})`);
  const last = Math.min(lastArg, doc.pageCount);

  mkdirSync(join(env.cacheDir, "pdf"), { recursive: true });
  const temp = mkdtempSync(join(env.cacheDir, "pdf", "render-"));
  try {
    const run = await runPoppler("pdftoppm", ["-png", "-r", String(dpi), "-f", String(first), "-l", String(last), doc.path, join(temp, "page")]);
    if (run.code !== 0) throw new ToolError("pdf_unreadable", `pdftoppm failed: ${firstLine(run.stderr) || `exit ${run.code}`}`);
    const images = readdirSync(temp)
      .map((name) => ({ name, page: Number(/-(\d+)\.png$/.exec(name)?.[1]) }))
      .filter((entry) => Number.isInteger(entry.page))
      .sort((a, b) => a.page - b.page)
      .map((entry) => ({ page: entry.page, artifact: saveArtifact(env, readFileSync(join(temp, entry.name)), { tool: "pdf_render", ext: ".png" }) }));
    return { document_sha256: doc.sha256, page_count: doc.pageCount, images };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
