// The review journal (docs/permissions.md, "The review journal"): every decision the rules or audit mode
// make about an agent's command, in either mode, append-only and hash-chained. Who (actor, pane, session),
// when, the command with the value guard applied, its class, what allowed or refused it, and the exit code.
// Never a value. The owner's reviews (accept, revoke, seen) are rows in the same chain, pointing at the row
// they review (`ref`). The chain's head is kept in perm_meta, so a truncated journal shows too.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { redact } from "./prompt";

export type Verdict = "allowed" | "refused" | "passed" | "asked"; // passed: no rule, explicit mode: the command's own checks decide; asked: the external hook asked the owner
export type Review = "accept" | "revoke" | "seen";
export interface Entry {
  actor: string; session: string | null; pane: string; mode: string;
  command: string; class: string; decision: Verdict | "review"; by: string; exit: number | null;
  ref?: number | null; review?: Review | null;
}
export interface Row extends Required<Entry> { id: number; at: number; redacted: number; prev: string; hash: string }

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS perm_journal (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, session TEXT, pane TEXT NOT NULL,
      mode TEXT NOT NULL, command TEXT NOT NULL, redacted INTEGER NOT NULL DEFAULT 0, class TEXT NOT NULL, decision TEXT NOT NULL, by TEXT NOT NULL,
      exit INTEGER, ref INTEGER, review TEXT, prev TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS perm_journal_ref ON perm_journal (ref);
    CREATE TRIGGER IF NOT EXISTS perm_journal_no_update BEFORE UPDATE ON perm_journal BEGIN SELECT RAISE(ABORT, 'perm_journal is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS perm_journal_no_delete BEFORE DELETE ON perm_journal BEGIN SELECT RAISE(ABORT, 'perm_journal is append-only'); END;
    CREATE TABLE IF NOT EXISTS perm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
}

/** Reads create the table when it's missing, never the triggers again (a read changes nothing). */
const ready = (db: Database) => { if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'perm_journal'").get()) ensure(db); };

const FIELDS = ["at", "actor", "session", "pane", "mode", "command", "redacted", "class", "decision", "by", "exit", "ref", "review"] as const;
const digest = (prev: string, r: Record<string, unknown>) => createHash("sha256").update(`${prev}\n${JSON.stringify(FIELDS.map((f) => r[f] ?? null))}`).digest("hex");

/** Append one row to the chain. The command goes through the value guard first. */
export function append(db: Database, e: Entry, at = Date.now()): number {
  ensure(db);
  const command = redact(e.command).slice(0, 2000);
  const r = { ...e, at, command, redacted: command === e.command ? 0 : 1, ref: e.ref ?? null, review: e.review ?? null };
  const write = () => {
    const prev = db.query<{ value: string }, []>("SELECT value FROM perm_meta WHERE key = 'journal_head'").get()?.value ?? "";
    const hash = digest(prev, r);
    const id = Number(db.run(`INSERT INTO perm_journal (${FIELDS.join(", ")}, prev, hash) VALUES (${FIELDS.map(() => "?").join(", ")}, ?, ?)`,
      [...FIELDS.map((f) => (r as any)[f] ?? null), prev, hash]).lastInsertRowid);
    db.run("INSERT INTO perm_meta (key, value) VALUES ('journal_head', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [hash]);
    return id;
  };
  return db.inTransaction ? write() : db.transaction(write).immediate();
}

/** Walk the chain: ok, or the first row whose hash or link doesn't hold (an edit, an insert, a removal, a truncation). */
export function verify(db: Database): { ok: true; rows: number } | { ok: false; at: number | null; why: string } {
  ready(db);
  let prev = "";
  let n = 0;
  for (const r of db.query<Row, []>("SELECT * FROM perm_journal ORDER BY id").iterate()) {
    if (r.prev !== prev) return { ok: false, at: r.id, why: `#${r.id} doesn't follow the row before it (a row removed or inserted)` };
    if (digest(prev, r as any) !== r.hash) return { ok: false, at: r.id, why: `#${r.id} was changed after it was written` };
    prev = r.hash; n++;
  }
  const head = db.query<{ value: string }, []>("SELECT value FROM perm_meta WHERE key = 'journal_head'").get()?.value ?? "";
  if (head !== prev) return { ok: false, at: null, why: "the journal ends before its recorded head (rows removed from the end)" };
  return { ok: true, rows: n };
}

/** Rows audit mode allowed by class that the owner hasn't reviewed yet. */
const NEEDS = "decision = 'allowed' AND by LIKE 'class %' AND NOT EXISTS (SELECT 1 FROM perm_journal v WHERE v.ref = perm_journal.id)";
export function needsReview(db: Database): number {
  try { ready(db); return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM perm_journal WHERE ${NEEDS}`).get()!.n; } catch { return 0; }
}

export interface Filter { since?: number; by?: string; denied?: boolean; needs?: boolean; limit?: number }
export function list(db: Database, f: Filter = {}): (Row & { reviewed: Review | null })[] {
  ready(db);
  const where: string[] = [], args: (string | number)[] = [];
  if (f.since) { where.push("at >= ?"); args.push(f.since); }
  if (f.by) { where.push("(pane = ? OR session = ? OR actor = ?)"); args.push(f.by, f.by, f.by); }
  if (f.denied) where.push("decision = 'refused'");
  if (f.needs) where.push(NEEDS);
  const rows = db.query<Row, any[]>(`SELECT * FROM (SELECT * FROM perm_journal ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?) ORDER BY id`).all(...args, f.limit ?? 50);
  const reviewOf = db.query<{ review: Review }, [number]>("SELECT review FROM perm_journal WHERE ref = ? ORDER BY id DESC LIMIT 1");
  return rows.map((r) => ({ ...r, reviewed: reviewOf.get(r.id)?.review ?? null }));
}

export function get(db: Database, id: number): Row | null {
  ready(db);
  return db.query<Row, [number]>("SELECT * FROM perm_journal WHERE id = ?").get(id);
}

/** "30m", "2h", "7d", or a date: the time (ms) a --since means. */
export function parseSince(s: string, now = Date.now()): number {
  const m = /^(\d+)\s*(m|h|d)$/i.exec(s.trim());
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase() as "m"];
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`--since takes 30m, 2h, 7d or a date; got "${s}"`);
  return t;
}
