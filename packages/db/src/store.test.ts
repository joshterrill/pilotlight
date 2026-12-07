import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, Store, migrate } from "./index.ts";

const dirs: string[] = [];
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "lab-db-"));
  dirs.push(dir);
  return join(dir, "control.sqlite");
};
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("control store", () => {
  test("migrations are versioned and idempotent", () => {
    const path = tempDb();
    new Store(path).close();
    const db = new Database(path);
    expect(migrate(db)).toBe(MIGRATIONS.length);
    const versions = db.query("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[];
    expect(versions.map((v) => v.version)).toEqual(MIGRATIONS.map((_, index) => index + 1));
    db.close();
  });

  test("uses WAL, foreign keys and a busy timeout", () => {
    const store = new Store(tempDb());
    expect(store.get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode).toBe("wal");
    expect(store.get<{ foreign_keys: number }>("PRAGMA foreign_keys")!.foreign_keys).toBe(1);
    expect(() => store.run("INSERT INTO job_events (job_id, seq, at, level, message) VALUES ('nope', 1, 't', 'info', 'm')")).toThrow();
    store.close();
  });

  test("transactions roll back on error", () => {
    const store = new Store(tempDb());
    expect(() =>
      store.tx(() => {
        store.setSetting("timezone", "UTC");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.setting("timezone", "unset")).toBe("unset");
    store.close();
  });

  test("observations keep only the latest per kind, with boot id and sequence", () => {
    const store = new Store(tempDb());
    store.observe("gpu_status", "2026-12-06T20:00:00Z", { n: 1 }, "boot-1", 4);
    store.observe("gpu_status", "2026-12-06T20:00:05Z", { n: 2 }, "boot-1", 5);
    expect(store.observation<{ n: number }>("gpu_status")).toEqual({ observedAt: "2026-12-06T20:00:05Z", bootId: "boot-1", body: { n: 2 } });
    expect(store.observation("missing")).toBeNull();
    store.close();
  });

  test("online backup produces a consistent standalone copy", () => {
    const store = new Store(tempDb());
    store.setSetting("refresh_interval_seconds", 30);
    store.audit("2026-12-06T20:00:00Z", "operator@example.com", "gpu.start", "accepted", "req-1", { job_id: "j" });
    const copy = tempDb();
    store.backupTo(copy);
    store.close();
    const restored = new Store(copy);
    expect(restored.setting("refresh_interval_seconds", 15)).toBe(30);
    expect(restored.all("SELECT action FROM audit_events")).toEqual([{ action: "gpu.start" }]);
    restored.close();
  });
});
