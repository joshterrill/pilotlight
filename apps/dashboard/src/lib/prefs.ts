import { LIMITS } from "@lab/contracts";

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const REFRESH_OPTIONS = LIMITS.refreshIntervalsSeconds;
export type RefreshSeconds = (typeof REFRESH_OPTIONS)[number];

export const METRIC_WINDOWS = LIMITS.metricsWindowsSeconds;
export type MetricWindow = (typeof METRIC_WINDOWS)[number];

export type Theme = "dark" | "light";
export type TimeMode = "utc" | "local";

const KEYS = {
  refresh: "lab.refreshSeconds",
  theme: "lab.theme",
  timeMode: "lab.timeMode",
  metricWindow: "lab.metricWindowSeconds",
} as const;

function read(store: KeyValueStore, key: string): string | null {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

function write(store: KeyValueStore, key: string, value: string): void {
  try {
    store.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode); the preference then lasts for this page only.
  }
}

function oneOf<T extends string | number>(options: readonly T[], raw: string | null, fallback: T): T {
  return options.find((option) => String(option) === raw) ?? fallback;
}

export function readRefreshSeconds(store: KeyValueStore): RefreshSeconds {
  return oneOf(REFRESH_OPTIONS, read(store, KEYS.refresh), LIMITS.defaultRefreshSeconds);
}

export function writeRefreshSeconds(store: KeyValueStore, seconds: RefreshSeconds): void {
  if (!REFRESH_OPTIONS.includes(seconds)) throw new RangeError(`Refresh interval must be one of ${REFRESH_OPTIONS.join(", ")} seconds`);
  write(store, KEYS.refresh, String(seconds));
}

export function readMetricWindow(store: KeyValueStore): MetricWindow {
  return oneOf(METRIC_WINDOWS, read(store, KEYS.metricWindow), METRIC_WINDOWS[0]);
}

export function writeMetricWindow(store: KeyValueStore, seconds: MetricWindow): void {
  write(store, KEYS.metricWindow, String(seconds));
}

export function readTheme(store: KeyValueStore, prefersDark: boolean): Theme {
  return oneOf<Theme>(["dark", "light"], read(store, KEYS.theme), prefersDark ? "dark" : "light");
}

export function writeTheme(store: KeyValueStore, theme: Theme): void {
  write(store, KEYS.theme, theme);
}

export function readTimeMode(store: KeyValueStore): TimeMode {
  return oneOf<TimeMode>(["utc", "local"], read(store, KEYS.timeMode), "utc");
}

export function writeTimeMode(store: KeyValueStore, mode: TimeMode): void {
  write(store, KEYS.timeMode, mode);
}
