// The one table of cleanup requests for every resource kind (docs/processes.md, "Resources"). Ids are shared
// across kinds, so a request number names one request whatever its kind. It began as storage's own table
// (storage_clean_requests); the first open after the change renames it and keeps every id.
import type { Database } from "bun:sqlite";

export const KINDS = ["storage", "memory", "cpu", "gpu"] as const;
export type Kind = (typeof KINDS)[number];

const ready = new WeakSet<Database>();
export function ensureRequests(db: Database) {
  if (ready.has(db) && db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resource_requests'").get()) return;
  const has = (t: string) => !!db.query<{ n: string }, [string]>("SELECT name AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  if (!has("resource_requests") && has("storage_clean_requests")) db.exec("ALTER TABLE storage_clean_requests RENAME TO resource_requests");
  db.exec(`CREATE TABLE IF NOT EXISTS resource_requests (id INTEGER PRIMARY KEY, host TEXT NOT NULL, by TEXT NOT NULL, reason TEXT NOT NULL,
    plan TEXT NOT NULL, at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', run_id INTEGER, result TEXT,
    kind TEXT NOT NULL DEFAULT 'storage')`);
  if (!db.query<{ name: string }, []>("PRAGMA table_info(resource_requests)").all().some((c) => c.name === "kind"))
    db.exec("ALTER TABLE resource_requests ADD COLUMN kind TEXT NOT NULL DEFAULT 'storage'");
  // verb: clean (free storage) or allocate (a lease request, resource-alloc.ts)
  if (!db.query<{ name: string }, []>("PRAGMA table_info(resource_requests)").all().some((c) => c.name === "verb"))
    db.exec("ALTER TABLE resource_requests ADD COLUMN verb TEXT NOT NULL DEFAULT 'clean'");
  // A board server started before the rename still reads the old name until it restarts; give it storage's clean rows.
  if (!has("storage_clean_requests")) db.exec("DROP VIEW IF EXISTS storage_clean_requests; CREATE VIEW storage_clean_requests AS SELECT id, host, by, reason, plan, at, expires_at, state, run_id, result FROM resource_requests WHERE kind = 'storage' AND verb = 'clean'");
  ready.add(db);
}
