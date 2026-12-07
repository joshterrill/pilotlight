import { redact } from "./redact.ts";

export type LogLevel = "debug" | "info" | "warning" | "error";
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  log(level: LogLevel, event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/**
 * Callers pass identifiers and counts, never prompt or completion text. String values are redacted anyway as a
 * second line of defence.
 */
export function createLogger(service: string, write: (line: string) => void = (line) => console.log(line)): Logger {
  const log = (level: LogLevel, event: string, fields: LogFields = {}) => {
    const entry: Record<string, unknown> = { ts: new Date().toISOString(), level, service, event };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) entry[key] = typeof value === "string" ? redact(value) : value;
    }
    write(JSON.stringify(entry));
  };
  return {
    log,
    info: (event, fields) => log("info", event, fields),
    warn: (event, fields) => log("warning", event, fields),
    error: (event, fields) => log("error", event, fields),
  };
}

export const silentLogger: Logger = { log() {}, info() {}, warn() {}, error() {} };
