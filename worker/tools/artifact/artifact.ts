import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DEFAULT_MAX_BYTES, clip, headTail } from "../lib/bounds.ts";
import { ToolError } from "../lib/errors.ts";
import { SECRET_ENV_NAMES, redact } from "../lib/redact.ts";
import { type WorkspaceEnv, resolveInside } from "../lib/workspace.ts";

export interface ArtifactRef {
  artifact_id: string;
  path: string;
  sha256: string;
  bytes: number;
  lines: number | null;
  binary: boolean;
}

interface ArtifactMeta extends Omit<ArtifactRef, "path"> {
  file: string;
  tool: string;
  created_at: string;
}

const ARTIFACT_ID = /^a-[0-9a-f]{16}$/;
const EXTENSION = /^\.[a-z0-9]{1,8}$/;

function artifactsDir(env: WorkspaceEnv): string {
  const dir = join(env.workspaceDir, "artifacts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.subarray(0, 8192).includes(0)) return true;
  try {
    // stream:true tolerates a multi-byte character cut off at a storage cap.
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
    return false;
  } catch {
    return true;
  }
}

function countLines(bytes: Uint8Array): number {
  let lines = 0;
  for (const byte of bytes) if (byte === 0x0a) lines++;
  return bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a ? lines + 1 : lines;
}

function writeAtomic(path: string, data: Uint8Array | string): void {
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, data);
  renameSync(temp, path);
}

export function saveArtifact(env: WorkspaceEnv, data: Uint8Array | string, options: { tool: string; ext?: string }): ArtifactRef {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const artifact_id = `a-${sha256.slice(0, 16)}`;
  const dir = artifactsDir(env);
  const metaPath = join(dir, `${artifact_id}.json`);

  if (existsSync(metaPath)) {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as ArtifactMeta;
    if (meta.sha256 !== sha256) throw new ToolError("artifact_id_collision", "Artifact ID collision; refusing to overwrite");
    return { artifact_id, path: join(dir, basename(meta.file)), sha256, bytes: meta.bytes, lines: meta.lines, binary: meta.binary };
  }

  const binary = looksBinary(bytes);
  const ext = options.ext ?? (binary ? ".bin" : ".txt");
  if (!EXTENSION.test(ext)) throw new ToolError("invalid_argument", "Artifact extension must look like .txt");
  const meta: ArtifactMeta = {
    artifact_id,
    file: `${artifact_id}${ext}`,
    sha256,
    bytes: bytes.length,
    lines: binary ? null : countLines(bytes),
    binary,
    tool: options.tool,
    created_at: new Date().toISOString(),
  };
  writeAtomic(join(dir, meta.file), bytes);
  writeAtomic(metaPath, JSON.stringify(meta));
  return { artifact_id, path: join(dir, meta.file), sha256, bytes: meta.bytes, lines: meta.lines, binary };
}

export function getArtifact(env: WorkspaceEnv, artifactId: string): ArtifactRef {
  if (typeof artifactId !== "string" || !ARTIFACT_ID.test(artifactId)) throw new ToolError("invalid_argument", "artifact_id must look like a-0123456789abcdef");
  const dir = artifactsDir(env);
  const metaPath = join(dir, `${artifactId}.json`);
  if (!existsSync(metaPath)) throw new ToolError("not_found", `No artifact ${artifactId} in this workspace`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as ArtifactMeta;
  return { artifact_id: artifactId, path: join(dir, basename(meta.file)), sha256: meta.sha256, bytes: meta.bytes, lines: meta.lines, binary: meta.binary };
}

export interface ReadArgs {
  artifact_id: string;
  start_line?: number;
  max_lines?: number;
  max_bytes?: number;
}

export interface ReadResult {
  artifact_id: string;
  text: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  next_start_line: number | null;
  line_truncated: boolean;
}

export function readArtifact(env: WorkspaceEnv, args: ReadArgs): ReadResult {
  const ref = getArtifact(env, args.artifact_id);
  const start = args.start_line ?? 1;
  const maxLines = args.max_lines ?? 200;
  const maxBytes = args.max_bytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isInteger(start) || start < 1) throw new ToolError("invalid_argument", "start_line must be an integer >= 1");
  if (!Number.isInteger(maxLines) || maxLines < 1) throw new ToolError("invalid_argument", "max_lines must be an integer >= 1");
  if (ref.binary) {
    throw new ToolError("binary_artifact", "Artifact is binary and is not returned as text", false, { path: ref.path, bytes: ref.bytes, sha256: ref.sha256 });
  }

  const lines = redact(readFileSync(ref.path, "utf8")).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let text = "";
  let used = 0;
  let end = start - 1;
  let lineTruncated = false;
  for (let i = start - 1; i < lines.length && end - start + 1 < maxLines; i++) {
    const line = lines[i] ?? "";
    const size = Buffer.byteLength(line);
    if (used + size > maxBytes) {
      if (used > 0) break;
      // A single line larger than the budget: return its start, flagged, rather than nothing.
      text = clip(line, maxBytes).text;
      lineTruncated = true;
      end = i + 1;
      break;
    }
    text += line;
    used += size;
    end = i + 1;
  }
  return {
    artifact_id: ref.artifact_id,
    text,
    start_line: start,
    end_line: end,
    total_lines: lines.length,
    next_start_line: end < lines.length ? end + 1 : null,
    line_truncated: lineTruncated,
  };
}

export interface RunArgs {
  argv: string[];
  cwd?: string;
  timeout_seconds?: number;
  max_output_bytes?: number;
}

export interface StreamResult {
  artifact: ArtifactRef | null;
  excerpt: string | null;
  truncated: boolean;
  storage_truncated: boolean;
}

export interface RunResult {
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  duration_ms: number;
  stdout: StreamResult;
  stderr: StreamResult;
}

const STDOUT_EXCERPT_BYTES = 8_000;
const STDERR_EXCERPT_BYTES = 3_000;

function summarize(env: WorkspaceEnv, chunks: Buffer[], excerptBytes: number, storageTruncated: boolean): StreamResult {
  const bytes = Buffer.concat(chunks);
  if (bytes.length === 0) return { artifact: null, excerpt: "", truncated: false, storage_truncated: storageTruncated };
  const artifact = saveArtifact(env, bytes, { tool: "artifact_run" });
  if (artifact.binary) return { artifact, excerpt: null, truncated: true, storage_truncated: storageTruncated };
  const excerpt = headTail(redact(bytes.toString("utf8")), excerptBytes);
  return { artifact, excerpt: excerpt.text, truncated: excerpt.truncated, storage_truncated: storageTruncated };
}

export function runCommand(env: WorkspaceEnv, args: RunArgs): Promise<RunResult> {
  const { argv } = args;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 256 || !argv.every((a) => typeof a === "string" && !a.includes("\0")) || !argv[0]) {
    throw new ToolError("invalid_argument", "argv must be a non-empty array of strings (a command and its arguments, not a shell string)");
  }
  const timeoutSeconds = args.timeout_seconds ?? 120;
  const maxOutput = args.max_output_bytes ?? 20_000_000;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 1800) throw new ToolError("invalid_argument", "timeout_seconds must be between 1 and 1800");
  if (!Number.isInteger(maxOutput) || maxOutput < 1 || maxOutput > 50_000_000) throw new ToolError("invalid_argument", "max_output_bytes must be between 1 and 50000000");
  mkdirSync(env.workspaceDir, { recursive: true });
  const cwd = resolveInside(env.workspaceDir, args.cwd ?? (existsSync(join(env.workspaceDir, "repo")) ? "repo" : "."));

  return new Promise<RunResult>((resolve, reject) => {
    const started = Date.now();
    const childEnv = { ...process.env };
    for (const name of SECRET_ENV_NAMES) delete childEnv[name];
    const child = spawn(argv[0] as string, argv.slice(1), { cwd, env: childEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = { chunks: [] as Buffer[], size: 0, capped: false };
    const err = { chunks: [] as Buffer[], size: 0, capped: false };
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = () => {
      if (killTimer || child.pid === undefined) return;
      const pid = child.pid;
      const signalGroup = (signal: NodeJS.Signals) => {
        try {
          process.kill(-pid, signal);
        } catch {
          // already gone
        }
      };
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => {
        signalGroup("SIGKILL");
        // A descendant that left the group may still hold the pipes; stop waiting for it.
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1500);
    };
    const collect = (sink: typeof out) => (chunk: Buffer) => {
      const room = maxOutput - sink.size;
      if (chunk.length > room) {
        sink.chunks.push(chunk.subarray(0, room));
        sink.size += room;
        sink.capped = true;
        killGroup();
      } else {
        sink.chunks.push(chunk);
        sink.size += chunk.length;
      }
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));

    const timeout = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutSeconds * 1000);

    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      reject(
        error.code === "ENOENT"
          ? new ToolError("command_not_found", `Command not found: ${String(argv[0]).slice(0, 80)}`)
          : new ToolError("spawn_failed", `${error.code ?? "error"}: ${error.message}`.slice(0, 200)),
      );
    });
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      try {
        resolve({
          exit_code: timedOut ? null : code,
          signal,
          timed_out: timedOut,
          duration_ms: Date.now() - started,
          stdout: summarize(env, out.chunks, STDOUT_EXCERPT_BYTES, out.capped),
          stderr: summarize(env, err.chunks, STDERR_EXCERPT_BYTES, err.capped),
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}
