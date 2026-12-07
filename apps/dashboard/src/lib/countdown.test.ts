import { describe, expect, test } from "bun:test";
import { idleRemainingSeconds, liveSeconds } from "./countdown.ts";

const running = (remaining: number | null) => ({
  ec2_state: "running" as const,
  idle: { remaining_seconds: remaining },
});

describe("idleRemainingSeconds", () => {
  test("counts down from the server value by locally elapsed time", () => {
    expect(idleRemainingSeconds(running(600), 10_000, 10_000)).toBe(600);
    expect(idleRemainingSeconds(running(600), 10_000, 25_500)).toBe(584.5);
  });

  test("snaps to each new observation instead of continuing the old countdown", () => {
    const first = idleRemainingSeconds(running(600), 0, 30_000);
    expect(first).toBe(570);
    expect(idleRemainingSeconds(running(900), 30_000, 30_000)).toBe(900);
  });

  test("clamps at zero and never goes negative", () => {
    expect(idleRemainingSeconds(running(5), 0, 60_000)).toBe(0);
  });

  test("has no countdown when the server reports none", () => {
    expect(idleRemainingSeconds(running(null), 0, 5_000)).toBeNull();
  });

  test("has no countdown unless EC2 is running", () => {
    for (const state of ["stopped", "stopping", "pending", "unknown", "terminated", "shutting-down"] as const) {
      expect(idleRemainingSeconds({ ec2_state: state, idle: { remaining_seconds: 600 } }, 0, 0)).toBeNull();
    }
  });

  test("ignores a local clock that moved backwards", () => {
    expect(idleRemainingSeconds(running(600), 10_000, 4_000)).toBe(600);
  });
});

describe("liveSeconds", () => {
  test("extends a server duration by local elapsed time in either direction", () => {
    expect(liveSeconds(100, 0, 20_000, "up")).toBe(120);
    expect(liveSeconds(100, 0, 20_000, "down")).toBe(80);
    expect(liveSeconds(10, 0, 20_000, "down")).toBe(0);
  });
});
