import { describe, expect, test } from "bun:test";
import { BenchmarkResult } from "@lab/contracts";
import { Value } from "@sinclair/typebox/value";
import { benchmarkResult } from "../test/fixtures.ts";
import { benchmarksToCsv, benchmarksToJson, benchmarksToMarkdown } from "./export.ts";

const rows = [
  benchmarkResult(),
  benchmarkResult({
    benchmark_id: "b2",
    workload: "tool_calling",
    reasoning: null,
    decode_tokens_per_second: { median: null, p95: null, min: null, max: null },
    target_met: null,
    gpu_name: 'RTX "PRO", 6000',
  }),
];

describe("benchmark export", () => {
  test("fixtures match the API contract", () => {
    for (const row of rows) expect(Value.Check(BenchmarkResult, row)).toBe(true);
  });

  test("JSON round-trips the fetched results unchanged", () => {
    expect(JSON.parse(benchmarksToJson(rows))).toEqual(rows);
  });

  test("CSV has a header, one line per result, quoting and empty cells for null", () => {
    const lines = benchmarksToCsv(rows).trimEnd().split("\r\n");
    expect(lines.length).toBe(3);
    const header = lines[0]!.split(",");
    expect(header).toContain("decode_tokens_per_second_median");
    expect(header).toContain("ttft_seconds_p95");
    expect(header).toContain("revision");
    expect(lines[2]).toContain('"RTX ""PRO"", 6000"');

    const medianIndex = header.indexOf("decode_tokens_per_second_median");
    expect(lines[1]!.split(",")[medianIndex]).toBe("104.2");
    const parsed = parseCsvLine(lines[2]!);
    expect(parsed[medianIndex]).toBe("");
    expect(parsed[header.indexOf("target_met")]).toBe("");
  });

  test("CSV neutralises spreadsheet formulas", () => {
    const csv = benchmarksToCsv([benchmarkResult({ workload: "=HYPERLINK(1)" })]);
    expect(csv).toContain("'=HYPERLINK(1)");
  });

  test("Markdown is a table that shows N/A for unmeasured values and escapes pipes", () => {
    const md = benchmarksToMarkdown([rows[1]!, benchmarkResult({ profile_id: "a|b" })]);
    const lines = md.trimEnd().split("\n");
    expect(lines[0]).toStartWith("| Completed (UTC) |");
    expect(lines[1]).toMatch(/^\|( ?-+ ?\|)+$/);
    expect(lines.length).toBe(4);
    expect(lines[2]).toContain("N/A");
    expect(lines[3]).toContain("a\\|b");
  });
});

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cell);
      cell = "";
    } else cell += ch;
  }
  out.push(cell);
  return out;
}
