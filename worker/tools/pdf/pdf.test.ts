import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "../lib/errors.ts";
import { testEnv } from "../lib/test-env.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";
import { pdfRender, pdfText } from "./pdf.ts";

const havePoppler = ["pdfinfo", "pdftotext", "pdftoppm"].every((bin) => Bun.which(bin) !== null);
if (!havePoppler) console.warn("SKIPPED: poppler not installed (pdfinfo/pdftotext/pdftoppm) - PDF extraction tests did not run");

function makePdf(pages: string[]): Buffer {
  const objects: string[] = ["", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids: number[] = [];
  for (const text of pages) {
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const content = objects.length;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`);
    kids.push(objects.length);
  }
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "no_error";
  } catch (e) {
    return e instanceof ToolError ? e.code : `unexpected:${String(e)}`;
  }
}

let env: WorkspaceEnv;
let pdfBytes: Buffer;
beforeEach(() => {
  env = testEnv();
  pdfBytes = makePdf(Array.from({ length: 12 }, (_, i) => `Page ${i + 1} body: the quick brown fox number ${i + 1} jumps over the lazy dog.`));
  writeFileSync(join(env.workspaceDir, "repo", "paper.pdf"), pdfBytes);
});

test("argument and path validation does not need poppler", async () => {
  expect(await codeOf(() => pdfText(env, { path: "repo/missing.pdf" }))).toBe("not_found");
  expect(await codeOf(() => pdfText(env, { path: "../../etc/passwd" }))).toBe("path_escape");
  expect(await codeOf(() => pdfText(env, { path: "/etc/hosts" }))).toBe("path_escape");
  expect(await codeOf(() => pdfText(env, { path: "repo/paper.pdf", first_page: 0 }))).toBe("invalid_argument");
  expect(await codeOf(() => pdfText(env, { path: "repo/paper.pdf", first_page: 5, last_page: 2 }))).toBe("invalid_argument");
  expect(await codeOf(() => pdfRender(env, { path: "repo/paper.pdf", first_page: 1, last_page: 30 }))).toBe("invalid_argument");
});

test("a missing poppler installation is reported as such", async () => {
  const saved = process.env.PATH;
  process.env.PATH = "/nonexistent-bin";
  try {
    expect(await codeOf(() => pdfText(env, { path: "repo/paper.pdf" }))).toBe("poppler_missing");
  } finally {
    process.env.PATH = saved;
  }
});

describe.skipIf(!havePoppler)("with poppler installed", () => {
  test("extracts selected pages with page numbers, document hash and page count", async () => {
    const res = await pdfText(env, { path: "repo/paper.pdf", first_page: 3, last_page: 4 });
    expect(res.document_sha256).toBe(new Bun.CryptoHasher("sha256").update(pdfBytes).digest("hex"));
    expect(res.page_count).toBe(12);
    expect(res.pages.map((p) => p.page)).toEqual([3, 4]);
    expect(res.pages[0]?.text).toContain("Page 3 body: the quick brown fox number 3");
    expect(res.pages[1]?.text).toContain("Page 4 body");
    expect(res.pages[0]?.text).not.toContain("Page 4 body");
    expect(res.truncated).toBe(false);
    expect(res.next_page).toBe(5);
  });

  test("defaults to the first pages and reports no next page at the end", async () => {
    const all = await pdfText(env, { path: "repo/paper.pdf" });
    expect(all.pages.map((p) => p.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(all.next_page).toBeNull();
    expect(await codeOf(() => pdfText(env, { path: "repo/paper.pdf", first_page: 13 }))).toBe("invalid_argument");
  });

  test("stops at the byte budget, marks truncation, and continues from next_page", async () => {
    const first = await pdfText(env, { path: "repo/paper.pdf", max_bytes: 300 });
    expect(first.truncated).toBe(true);
    expect(first.pages.length).toBeGreaterThan(0);
    expect(first.pages.length).toBeLessThan(12);
    expect(first.pages.reduce((sum, p) => sum + Buffer.byteLength(p.text), 0)).toBeLessThanOrEqual(300);
    expect(first.next_page).toBe((first.pages.at(-1)?.page ?? 0) + 1);
    const second = await pdfText(env, { path: "repo/paper.pdf", first_page: first.next_page ?? 1, max_bytes: 300 });
    expect(second.pages[0]?.page).toBe(first.next_page ?? -1);
  });

  test("caches extracted pages by content hash", async () => {
    const first = await pdfText(env, { path: "repo/paper.pdf", first_page: 2, last_page: 2 });
    const cached = join(env.cacheDir, "pdf", first.document_sha256, "page-2.txt");
    expect(existsSync(cached)).toBe(true);
    writeFileSync(cached, "served from cache");
    expect((await pdfText(env, { path: "repo/paper.pdf", first_page: 2, last_page: 2 })).pages[0]?.text).toBe("served from cache");
  });

  test("a malformed PDF produces a structured error", async () => {
    writeFileSync(join(env.workspaceDir, "repo", "broken.pdf"), "%PDF-1.4\nthis is not really a pdf\n");
    expect(await codeOf(() => pdfText(env, { path: "repo/broken.pdf" }))).toBe("pdf_malformed");
    writeFileSync(join(env.workspaceDir, "repo", "text.pdf"), "just text");
    expect(await codeOf(() => pdfText(env, { path: "repo/text.pdf" }))).toBe("pdf_malformed");
  });

  test("renders requested pages to PNG artifacts instead of returning image data", async () => {
    const res = await pdfRender(env, { path: "repo/paper.pdf", first_page: 2, last_page: 3, dpi: 50 });
    expect(res.images.map((i) => i.page)).toEqual([2, 3]);
    for (const image of res.images) {
      expect(image.artifact.binary).toBe(true);
      expect(image.artifact.path.endsWith(".png")).toBe(true);
      expect(readFileSync(image.artifact.path).subarray(1, 4).toString("latin1")).toBe("PNG");
    }
    expect(JSON.stringify(res).length).toBeLessThan(2000);
    expect(readdirSync(join(env.cacheDir, "pdf")).filter((name) => name.startsWith("render-"))).toEqual([]);
  });
});
