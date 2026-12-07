import { describe, expect, test } from "bun:test";
import { LIMITS } from "@lab/contracts";
import { readRefreshSeconds, REFRESH_OPTIONS, writeRefreshSeconds, type KeyValueStore } from "./prefs.ts";

function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

describe("refresh interval preference", () => {
  test("offers exactly 5, 15, 30 and 60 seconds", () => {
    expect([...REFRESH_OPTIONS]).toEqual([5, 15, 30, 60]);
    expect([...REFRESH_OPTIONS]).toEqual([...LIMITS.refreshIntervalsSeconds]);
  });

  test("defaults to 15 seconds", () => {
    expect(readRefreshSeconds(memoryStore())).toBe(15);
  });

  test("persists and restores each option", () => {
    for (const option of REFRESH_OPTIONS) {
      const store = memoryStore();
      writeRefreshSeconds(store, option);
      expect(readRefreshSeconds(store)).toBe(option);
    }
  });

  test("rejects stored values outside the four options", () => {
    for (const bad of ["1", "10", "0", "-5", "abc", "", "15.5", "600"]) {
      expect(readRefreshSeconds(memoryStore({ "lab.refreshSeconds": bad }))).toBe(15);
    }
  });

  test("refuses to store a value that is not an option", () => {
    const store = memoryStore();
    expect(() => writeRefreshSeconds(store, 10 as never)).toThrow();
    expect(store.data).toEqual({});
  });

  test("survives storage that throws", () => {
    const broken: KeyValueStore = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readRefreshSeconds(broken)).toBe(15);
    expect(() => writeRefreshSeconds(broken, 30)).not.toThrow();
  });
});
