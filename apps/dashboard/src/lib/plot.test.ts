import { describe, expect, test } from "bun:test";
import { latestValue, toPlotData } from "./plot.ts";

describe("chart data", () => {
  test("keeps nulls as gaps and never turns them into zeros", () => {
    const data = toPlotData([10, 20, 30, 40], [[1, null, null, 4]]);
    expect(data).toEqual([
      [10, 20, 30, 40],
      [1, null, null, 4],
    ]);
  });

  test("applies a unit scale to values but not to gaps", () => {
    const gib = 1024 ** 3;
    expect(toPlotData([1, 2], [[2 * gib, null]], [1 / gib])[1]).toEqual([2, null]);
  });

  test("pads or trims series that do not align with the time axis", () => {
    const data = toPlotData([1, 2, 3], [[5], [1, 2, 3, 4]]);
    expect(data[1]).toEqual([5, null, null]);
    expect(data[2]).toEqual([1, 2, 3]);
  });

  test("treats non-finite numbers as gaps", () => {
    expect(toPlotData([1, 2], [[Number.NaN, Number.POSITIVE_INFINITY]])[1]).toEqual([null, null]);
  });

  test("latestValue returns the most recent real sample or null", () => {
    expect(latestValue([1, 2, null])).toBe(2);
    expect(latestValue([null, null])).toBeNull();
    expect(latestValue([])).toBeNull();
    expect(latestValue([0, null])).toBe(0);
  });
});
