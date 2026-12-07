/** A missing sample is `null` and is drawn as a gap, never as zero (§12.1). */
export type Series = readonly (number | null)[];
export type PlotData = [number[], ...(number | null)[][]];

export function toPlotData(t: readonly number[], series: readonly Series[], scales: readonly number[] = []): PlotData {
  const aligned = series.map((values, s) => {
    const scale = scales[s] ?? 1;
    return t.map((_, i) => {
      const value = values[i];
      return typeof value === "number" && Number.isFinite(value) ? value * scale : null;
    });
  });
  return [[...t], ...aligned];
}

export function latestValue(values: Series): number | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const value = values[i];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}
