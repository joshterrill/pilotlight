import { describe, expect, test } from "bun:test";
import { NA, fmtBool, fmtBytes, fmtDuration, fmtNumber, fmtPercent, fmtRate, fmtTime, fmtUsd, shortSha } from "./format.ts";

describe("formatting", () => {
  test("null and undefined are always N/A, never zero", () => {
    expect(NA).toBe("N/A");
    for (const f of [fmtBytes, fmtDuration, fmtPercent, fmtUsd, fmtRate]) {
      expect(f(null)).toBe("N/A");
      expect(f(undefined)).toBe("N/A");
      expect(f(Number.NaN)).toBe("N/A");
    }
    expect(fmtNumber(null, "W")).toBe("N/A");
    expect(fmtBool(null)).toBe("N/A");
    expect(fmtTime(null, "utc")).toBe("N/A");
    expect(shortSha(null)).toBe("N/A");
  });

  test("a real zero is shown as zero with its unit", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtNumber(0, "W")).toBe("0 W");
    expect(fmtPercent(0)).toBe("0%");
    expect(fmtDuration(0)).toBe("0s");
  });

  test("bytes use binary units", () => {
    expect(fmtBytes(1023)).toBe("1023 B");
    expect(fmtBytes(1024)).toBe("1.0 KiB");
    expect(fmtBytes(96 * 1024 ** 3)).toBe("96.0 GiB");
    expect(fmtBytes(1024 ** 4)).toBe("1.00 TiB");
  });

  test("numbers carry their unit", () => {
    expect(fmtNumber(412.345, "W")).toBe("412.3 W");
    expect(fmtNumber(71, "°C", 0)).toBe("71 °C");
    expect(fmtRate(104.26)).toBe("104.3 tok/s");
    expect(fmtPercent(97.54)).toBe("97.5%");
    expect(fmtUsd(12.3456)).toBe("$12.35");
    expect(fmtUsd(0.004)).toBe("$0.004");
  });

  test("durations are human readable", () => {
    expect(fmtDuration(42)).toBe("42s");
    expect(fmtDuration(899.6)).toBe("15m 00s");
    expect(fmtDuration(900)).toBe("15m 00s");
    expect(fmtDuration(3725)).toBe("1h 02m 05s");
    expect(fmtDuration(90_000)).toBe("1d 1h 00m");
    expect(fmtDuration(0.42)).toBe("0.42s");
  });

  test("times render in UTC or the chosen zone", () => {
    expect(fmtTime("2026-12-06T20:00:00Z", "utc")).toBe("2026-12-06 20:00:00 UTC");
    expect(fmtTime("2026-12-06T20:00:00Z", "local", "America/Los_Angeles")).toBe("2026-12-06 12:00:00 PST");
    expect(fmtTime("not a date", "utc")).toBe("N/A");
    expect(fmtTime("2026-12-06T20:00:00Z", "local", "Not/AZone")).toContain("2026-12-06");
  });

  test("booleans and SHAs", () => {
    expect(fmtBool(true)).toBe("Yes");
    expect(fmtBool(false)).toBe("No");
    expect(shortSha("b9ce18a6887e18c089fdea8509a33e63429a3300")).toBe("b9ce18a6");
  });
});
