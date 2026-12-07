import { Database, type SQLQueryBindings } from "bun:sqlite";
import { MIGRATIONS } from "./migrations.ts";

export type Row = Record<string, unknown>;

export class Store {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    migrate(this.db);
  }

  close(): void {
    this.db.close();
  }

  all<T = Row>(sql: string, ...params: SQLQueryBindings[]): T[] {
    return this.db.query(sql).all(...params) as T[];
  }

  get<T = Row>(sql: string, ...params: SQLQueryBindings[]): T | null {
    return (this.db.query(sql).get(...params) as T | undefined) ?? null;
  }

  run(sql: string, ...params: SQLQueryBindings[]): number {
    return this.db.query(sql).run(...params).changes;
  }

  /** BEGIN IMMEDIATE: check-then-act sequences inside are atomic. */
  tx<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  setting<T>(key: string, fallback: T): T {
    const row = this.get<{ value: string }>("SELECT value FROM operator_settings WHERE key = ?", key);
    return row ? (JSON.parse(row.value) as T) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    this.run(
      "INSERT INTO operator_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      JSON.stringify(value),
    );
  }

  observe(kind: string, observedAt: string, body: unknown, bootId: string | null = null, sequence: number | null = null): void {
    this.run(
      `INSERT INTO observations (kind, observed_at, boot_id, sequence, body) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (kind) DO UPDATE SET observed_at = excluded.observed_at, boot_id = excluded.boot_id,
         sequence = excluded.sequence, body = excluded.body`,
      kind,
      observedAt,
      bootId,
      sequence,
      JSON.stringify(body),
    );
  }

  observation<T>(kind: string): { observedAt: string; bootId: string | null; body: T } | null {
    const row = this.get<{ observed_at: string; boot_id: string | null; body: string }>(
      "SELECT observed_at, boot_id, body FROM observations WHERE kind = ?",
      kind,
    );
    return row ? { observedAt: row.observed_at, bootId: row.boot_id, body: JSON.parse(row.body) as T } : null;
  }

  audit(at: string, actor: string, action: string, outcome: string, requestId: string | null, details: unknown = null): void {
    this.run(
      "INSERT INTO audit_events (at, actor, action, outcome, request_id, details) VALUES (?, ?, ?, ?, ?, ?)",
      at,
      actor,
      action,
      outcome,
      requestId,
      details === null ? null : JSON.stringify(details),
    );
  }

  /** Never copy the live file or its WAL directly. */
  backupTo(path: string): void {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.db.query("VACUUM INTO ?").run(path);
  }
}

export function migrate(db: Database): number {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = (db.query("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").get() as { v: number }).v;
  for (let version = applied + 1; version <= MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version - 1]!);
      db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(version, new Date().toISOString());
    }).immediate();
  }
  return MIGRATIONS.length;
}

export { MIGRATIONS };
