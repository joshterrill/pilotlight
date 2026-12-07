import type { BenchmarkResult } from "@lab/contracts";
import { NA } from "./format.ts";

type Cell = string | number | boolean | null;

const COLUMNS: [string, (r: BenchmarkResult) => Cell][] = [
  ["benchmark_id", (r) => r.benchmark_id],
  ["job_id", (r) => r.job_id],
  ["completed_at", (r) => r.completed_at],
  ["profile_id", (r) => r.profile_id],
  ["repo_id", (r) => r.repo_id],
  ["revision", (r) => r.revision],
  ["engine", (r) => r.engine],
  ["engine_image", (r) => r.engine_image],
  ["instance_type", (r) => r.instance_type],
  ["gpu_name", (r) => r.gpu_name],
  ["workload", (r) => r.workload],
  ["cache", (r) => r.cache],
  ["reasoning", (r) => r.reasoning],
  ["concurrency", () => 1],
  ["repetitions", (r) => r.repetitions],
  ["failures", (r) => r.failures],
  ["prompt_tokens_median", (r) => r.prompt_tokens_median],
  ["completion_tokens_median", (r) => r.completion_tokens_median],
  ["decode_tokens_per_second_median", (r) => r.decode_tokens_per_second.median],
  ["decode_tokens_per_second_p95", (r) => r.decode_tokens_per_second.p95],
  ["decode_tokens_per_second_min", (r) => r.decode_tokens_per_second.min],
  ["decode_tokens_per_second_max", (r) => r.decode_tokens_per_second.max],
  ["end_to_end_tokens_per_second_median", (r) => r.end_to_end_tokens_per_second_median],
  ["ttft_seconds_p50", (r) => r.ttft_seconds.p50],
  ["ttft_seconds_p95", (r) => r.ttft_seconds.p95],
  ["cache_reuse_ratio", (r) => r.cache_reuse_ratio],
  ["speculative_acceptance_ratio", (r) => r.speculative_acceptance_ratio],
  ["tool_calls_correct", (r) => r.tool_calls_correct],
  ["tool_calls_total", (r) => r.tool_calls_total],
  ["target_tokens_per_second", (r) => r.target_tokens_per_second],
  ["target_met", (r) => r.target_met],
];

export function benchmarksToJson(rows: readonly BenchmarkResult[]): string {
  return JSON.stringify(rows, null, 2);
}

function csvCell(value: Cell): string {
  if (value === null) return "";
  if (typeof value !== "string") return String(value);
  // Leading = + - @ would be evaluated as a formula by spreadsheet software.
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function benchmarksToCsv(rows: readonly BenchmarkResult[]): string {
  const lines = [COLUMNS.map(([name]) => name).join(",")];
  for (const row of rows) lines.push(COLUMNS.map(([, get]) => csvCell(get(row))).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

const MD_COLUMNS: [string, (r: BenchmarkResult) => Cell][] = [
  ["Completed (UTC)", (r) => r.completed_at],
  ["Profile", (r) => r.profile_id],
  ["Revision", (r) => r.revision.slice(0, 8)],
  ["Engine", (r) => r.engine],
  ["Workload", (r) => r.workload],
  ["Cache", (r) => r.cache],
  ["Reasoning", (r) => r.reasoning],
  ["Concurrency", () => 1],
  ["Reps", (r) => r.repetitions],
  ["Failures", (r) => r.failures],
  ["Decode tok/s median", (r) => r.decode_tokens_per_second.median],
  ["Decode tok/s p95", (r) => r.decode_tokens_per_second.p95],
  ["TTFT p50 (s)", (r) => r.ttft_seconds.p50],
  ["TTFT p95 (s)", (r) => r.ttft_seconds.p95],
  ["Cache reuse", (r) => r.cache_reuse_ratio],
  ["Spec. acceptance", (r) => r.speculative_acceptance_ratio],
  ["Target tok/s", (r) => r.target_tokens_per_second],
  ["Target met", (r) => r.target_met],
];

function mdCell(value: Cell): string {
  if (value === null) return NA;
  return String(value).replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

export function benchmarksToMarkdown(rows: readonly BenchmarkResult[]): string {
  const lines = [
    `| ${MD_COLUMNS.map(([name]) => name).join(" | ")} |`,
    `| ${MD_COLUMNS.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${MD_COLUMNS.map(([, get]) => mdCell(get(row))).join(" | ")} |`),
  ];
  return `${lines.join("\n")}\n`;
}

export function downloadText(filename: string, mimeType: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
