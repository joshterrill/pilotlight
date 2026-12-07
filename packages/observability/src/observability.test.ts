import { describe, expect, test } from "bun:test";
import {
  cacheReuseRatio,
  costPerMillionTokens,
  createLogger,
  decodeTokensPerSecond,
  endToEndTokensPerSecond,
  estimatePromptTokens,
  redact,
} from "./index.ts";

describe("efficiency formulas (same vectors as gpu/tests/test_runtime_parts.py)", () => {
  test("decode rate and its undefined cases", () => {
    expect(decodeTokensPerSecond(201, 1, 10, 12)).toBe(100);
    expect(decodeTokensPerSecond(1, 1, 10, 12)).toBeNull();
    expect(decodeTokensPerSecond(50, 1, 10, 10)).toBeNull();
    expect(decodeTokensPerSecond(null, 1, 10, 12)).toBeNull();
  });
  test("end-to-end, cache reuse, cost per million", () => {
    expect(endToEndTokensPerSecond(100, 0, 4)).toBe(25);
    expect(endToEndTokensPerSecond(null, 0, 4)).toBeNull();
    expect(cacheReuseRatio(300, 1200)).toBe(0.25);
    expect(cacheReuseRatio(null, 1200)).toBeNull();
    expect(cacheReuseRatio(1, 0)).toBeNull();
    expect(costPerMillionTokens(2.5, 500_000)).toBe(5);
    expect(costPerMillionTokens(2.5, 0)).toBeNull();
  });
  test("prompt estimate over-counts rather than under-counts", () => {
    const text = "word ".repeat(1000);
    const estimate = estimatePromptTokens({ messages: [{ role: "user", content: text }] });
    expect(estimate).toBeGreaterThan(1000);
    expect(estimate).toBeLessThan(3000);
    expect(estimatePromptTokens({})).toBeGreaterThan(0);
  });
});

describe("logging", () => {
  test("redacts secrets in string fields and emits one JSON object per line", () => {
    const lines: string[] = [];
    const log = createLogger("control", (line) => lines.push(line));
    log.error("upstream_failed", { request_id: "req-1", detail: "Authorization: Bearer abcdef0123456789abcdef", tokens: 12 });
    const entry = JSON.parse(lines[0]!);
    expect(entry).toMatchObject({ level: "error", service: "control", event: "upstream_failed", request_id: "req-1", tokens: 12 });
    expect(lines[0]).not.toContain("abcdef0123456789");
  });
  test.each([
    "token=hf_abcdefghijklmnopqrstuvwx",
    "tskey-auth-kABCDEF123456-XYZ",
    "AKIAIOSFODNN7EXAMPLE",
    "password: hunter2hunter2",
    "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n-----END EC PRIVATE KEY-----",
  ])("redacts %s", (secret) => {
    const cleaned = redact(`starting with ${secret} ok`);
    expect(cleaned).toContain("REDACTED");
    for (const fragment of ["hf_abcdefghijklmnop", "kABCDEF123456", "IOSFODNN7EXAMPLE", "hunter2", "MHcCAQEE"]) {
      expect(cleaned).not.toContain(fragment);
    }
  });
});
