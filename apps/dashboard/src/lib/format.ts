export const NA = "N/A";

type Maybe = number | null | undefined;

function missing(value: Maybe): value is null | undefined {
  return value === null || value === undefined || !Number.isFinite(value);
}

function trimmed(value: number, digits: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: digits, useGrouping: false }).format(value);
}

export function fmtNumber(value: Maybe, unit: string, digits = 1): string {
  if (missing(value)) return NA;
  return `${trimmed(value, digits)} ${unit}`;
}

export function fmtCount(value: Maybe): string {
  return missing(value) ? NA : new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

export function fmtPercent(value: Maybe, digits = 1): string {
  return missing(value) ? NA : `${trimmed(value, digits)}%`;
}

export function fmtRatio(value: Maybe): string {
  return missing(value) ? NA : fmtPercent(value * 100);
}

export function fmtRate(value: Maybe): string {
  return fmtNumber(value, "tok/s");
}

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

export function fmtBytes(value: Maybe): string {
  if (missing(value)) return NA;
  let unit = 0;
  let scaled = Math.abs(value);
  while (scaled >= 1024 && unit < BYTE_UNITS.length - 1) {
    scaled /= 1024;
    unit++;
  }
  const sign = value < 0 ? "-" : "";
  if (unit === 0) return `${sign}${scaled} B`;
  return `${sign}${scaled.toFixed(unit >= 4 ? 2 : 1)} ${BYTE_UNITS[unit]}`;
}

export function fmtBytesPerSecond(value: Maybe): string {
  return missing(value) ? NA : `${fmtBytes(value)}/s`;
}

export function fmtUsd(value: Maybe): string {
  if (missing(value)) return NA;
  const abs = Math.abs(value);
  return `${value < 0 ? "-" : ""}$${abs > 0 && abs < 0.01 ? abs.toFixed(3) : abs.toFixed(2)}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function fmtDuration(seconds: Maybe): string {
  if (missing(seconds)) return NA;
  if (seconds > 0 && seconds < 1) return `${trimmed(seconds, 2)}s`;
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d ${hours}h ${pad(minutes)}m`;
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(secs)}s`;
  if (minutes > 0) return `${minutes}m ${pad(secs)}s`;
  return `${secs}s`;
}

export function fmtTime(iso: string | null | undefined, mode: "utc" | "local", timeZone?: string): string {
  if (!iso) return NA;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return NA;
  const zone = mode === "utc" ? "UTC" : timeZone || undefined;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = formatter(zone).formatToParts(date);
  } catch {
    // Unknown zone name from settings: fall back to the browser's zone rather than failing the page.
    parts = formatter(undefined).formatToParts(date);
  }
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")} ${get("timeZoneName")}`.trim();
}

function formatter(timeZone: string | undefined): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
}

export function fmtBool(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return NA;
  return value ? "Yes" : "No";
}

export function fmtText(value: string | null | undefined): string {
  return value === null || value === undefined || value === "" ? NA : value;
}

export function shortSha(revision: string | null | undefined): string {
  return revision ? revision.slice(0, 8) : NA;
}

export function fmtCapability(value: boolean | null | undefined): string {
  if (value === true) return "Verified";
  if (value === false) return "Not supported";
  return "Unverified";
}

export function humanize(value: string): string {
  return value.replace(/[_-]+/g, " ");
}
