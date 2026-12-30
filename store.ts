import { SCHEMA } from "./version";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DB_PATH as CONFIG_DB, LEGACY_CONFIG, currentDb, useDatabase } from "./config";
import { migrateLegacyConfig } from "./settings";
import { seedIfEmpty } from "./seed";

export const DB_PATH = CONFIG_DB;
export const INBOX = "Inbox";

export type Kind = "needs-you" | "pr" | "run" | "task" | "idea" | "goal";

export interface Table {
  id: number;
  name: string;
  rank: number;
  parked: number;
  note: string;
}

export interface Item {
  id: number;
  table_id: number;
  title: string;
  kind: Kind;
  link: string;
  owner_pane: string;
  status: "open" | "done" | "dismissed";
  archived_at?: number | null;
  trashed_at?: number | null;
  pinned: number;
  needs_you: number;
  source: string;
  key: string;
  meta: string;
  pos: number;
  created_at: number;
  updated_at: number;
  priority?: number | null;
  claimed_by?: string | null;
  run_state?: string;
  ask?: string;
  rev?: number;
  owner_runs?: number;
  machine?: string; // where it runs, when someone said so ('' = derive it: machine-chip.ts)
}

export interface Pane {
  name: string;
  table_id: number | null;
  workspace: string;
  surface: string;
  state: string;
  seen_at: number;
}

export type ErrorCode = "not_found" | "invalid" | "conflict" | "forbidden";

/** A typed, user-facing error: `code` for programs, `fix` is one line telling the caller what to do. */
export class BoardError extends Error {
  /** data: what the caller needs to act next (a refused close request carries the fresh preview). */
  constructor(message: string, public code: ErrorCode = "invalid", public fix = "", public data?: unknown) {
    super(message);
  }
}

/**
 * Who is writing. `actor` goes into history ("ui", "cli:<pane>", "mcp:<pane>", "import").
 * `role` decides the two hard rules: only the owner (the human) or the master pane marks a needs-you item done.
 */
export interface Ctx {
  actor: string;
  role: "owner" | "master" | "agent" | "import";
  reason?: string;
  /** The calling pane's Claude session (actorFor), so an approval's target can close what it was sent. */
  session?: string | null;
  /** Set by the server only for a request from the board page in a browser (gate.ts). */
  browser?: boolean;
  /** Set when an agent runs a command as the owner because an allow rule matched (perms.ts). */
  granted?: string;
  /** The agent token the caller carried (agent-tokens.ts): its id, when it is live. */
  token?: number;
  /** Set by actorFor when the pane was read from the environment (OM_PANE, cmux) with no token: the calls that matter see an unknown agent. */
  guessed?: boolean;
  /** Set by actorFor when the pane was read from its cmux surface (CMUX_SURFACE_ID names a pane the board knows, and OM_PANE, if set, agrees): the only claim a pane's token file is handed to (agent-tokens.ts withPaneFile). */
  surface?: string | null;
}
export const UI: Ctx = { actor: "ui", role: "owner" };
export const IMPORT: Ctx = { actor: "import", role: "import" };

/**
 * db.query() backed by a 500-statement cache. bun's own cache holds only a few statements, and one /api/state
 * read runs about 50 distinct ones, so it kept compiling them again: 40% of the request in prepare(). Least
 * recently used goes first, so SQL built with values in it can't grow the cache without bound.
 */
function cacheStatements(db: Database, max = 500) {
  const cache = new Map<string, ReturnType<Database["prepare"]>>();
  (db as any).query = (sql: string) => {
    let st = cache.get(sql);
    if (st) { cache.delete(sql); cache.set(sql, st); return st; }
    st = db.prepare(sql);
    cache.set(sql, st);
    if (cache.size > max) cache.delete(cache.keys().next().value!);
    return st;
  };
}

export function open(path = DB_PATH): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true }); // a fresh install's data folder
  const db = new Database(path, { create: true });
  cacheStatements(db);
  db.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;"); // the timeout first: switching to WAL takes a lock too
  // The schema this file was last opened with (docs/releasing.md): only ever raised, never lowered.
  if ((db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0) < SCHEMA) db.exec(`PRAGMA user_version = ${SCHEMA}`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tables (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      rank INTEGER NOT NULL DEFAULT 0,
      parked INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY,
      table_id INTEGER NOT NULL REFERENCES tables(id),
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'task',
      link TEXT NOT NULL DEFAULT '',
      owner_pane TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      pinned INTEGER NOT NULL DEFAULT 0,
      needs_you INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'manual',
      key TEXT UNIQUE,
      meta TEXT NOT NULL DEFAULT '',
      pos INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      item_id INTEGER NOT NULL,
      at INTEGER NOT NULL DEFAULT (unixepoch()),
      what TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_item ON events (item_id, at);
    CREATE TABLE IF NOT EXISTS panes (
      name TEXT PRIMARY KEY,
      table_id INTEGER REFERENCES tables(id),
      workspace TEXT NOT NULL DEFAULT '',
      surface TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'gone',
      seen_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  const cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(events)").all().map((c) => c.name));
  if (!cols.has("actor")) db.exec("ALTER TABLE events ADD COLUMN actor TEXT NOT NULL DEFAULT 'ui'");
  if (!cols.has("reason")) db.exec("ALTER TABLE events ADD COLUMN reason TEXT NOT NULL DEFAULT ''");
  if (!cols.has("table_id")) db.exec("ALTER TABLE events ADD COLUMN table_id INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS events_table ON events (table_id, at)");
  db.exec("CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, color TEXT NOT NULL DEFAULT '')");
  if (!db.query<{ name: string }, []>("PRAGMA table_info(tags)").all().some((c) => c.name === "priority"))
    db.exec("ALTER TABLE tags ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      color TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS item_tags (
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (item_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS item_tags_tag ON item_tags (tag_id);
    CREATE TABLE IF NOT EXISTS pane_tags (
      pane TEXT NOT NULL,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (pane, tag_id)
    );
  `);
  db.run("INSERT OR IGNORE INTO tables (name, rank) VALUES (?, -1)", [INBOX]);
  db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_by TEXT NOT NULL DEFAULT '')`);
  // State that used to live in process memory: pane → session facts, probe and context caches.
  const paneCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(panes)").all().map((c) => c.name));
  for (const [c, t] of [["session_id", "TEXT"], ["session_name", "TEXT"], ["pid", "INTEGER"], ["status_at", "INTEGER"], ["socket", "TEXT"], ["pstates", "TEXT NOT NULL DEFAULT ''"], ["denied", "INTEGER NOT NULL DEFAULT 0"], ["limited", "INTEGER NOT NULL DEFAULT 0"], ["in_tree", "INTEGER NOT NULL DEFAULT 1"]] as const)
    if (!paneCols.has(c)) db.exec(`ALTER TABLE panes ADD COLUMN ${c} ${t}`);
  db.exec(`CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)`);
  // Item reports: an append-only log of what the item's agents did or are blocked on (chaos item report).
  db.exec(`CREATE TABLE IF NOT EXISTS item_reports (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, at INTEGER NOT NULL DEFAULT (unixepoch()), actor TEXT NOT NULL, pane TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, link TEXT NOT NULL DEFAULT '')`);
  db.exec(`CREATE INDEX IF NOT EXISTS item_reports_item ON item_reports (item_id, at)`);
  if (!db.query<{ name: string }, []>("PRAGMA table_info(items)").all().some((c) => c.name === "priority"))
    db.exec("ALTER TABLE items ADD COLUMN priority INTEGER"); // agent urgency P0-P3 (null = none); distinct from manual order
  const itemCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(items)").all().map((c) => c.name));
  if (!itemCols.has("claimed_by")) db.exec("ALTER TABLE items ADD COLUMN claimed_by TEXT"); // pane working on it now (chaos claim)
  // An item's ask (the exact action the master will take once the owner approves) and its revision:
  // an approval binds to both, so editing the ask voids it (approvals.ts).
  if (!itemCols.has("ask")) db.exec("ALTER TABLE items ADD COLUMN ask TEXT NOT NULL DEFAULT ''");
  if (!itemCols.has("rev")) db.exec("ALTER TABLE items ADD COLUMN rev INTEGER NOT NULL DEFAULT 1");
  // Only the owner can run it (a keychain password, an interactive login, sudo): no LGTM to an agent.
  if (!itemCols.has("owner_runs")) db.exec("ALTER TABLE items ADD COLUMN owner_runs INTEGER NOT NULL DEFAULT 0");
  db.exec(`CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, decision TEXT NOT NULL, ask_text TEXT NOT NULL,
    item_rev INTEGER NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL DEFAULT (unixepoch()), reason TEXT NOT NULL DEFAULT '',
    closed_at INTEGER, void_at INTEGER)`);
  db.exec("CREATE INDEX IF NOT EXISTS approvals_item ON approvals (item_id, at)");
  // Where an approval went (pane, session) and how (sent, queued in the pane, queued by the board, not sent).
  const apCols = new Set(db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('approvals')").all().map((c) => c.name));
  for (const [c, t] of [["sent_pane", "TEXT"], ["sent_session", "TEXT"], ["delivery", "TEXT"], ["sent_at", "INTEGER"]] as const)
    if (!apCols.has(c)) db.exec(`ALTER TABLE approvals ADD COLUMN ${c} ${t}`);
  // Approvals from before that was recorded: their pane and delivery from the submit event (no session: the
  // pane name then stands in for it).
  if (!apCols.has("delivery"))
    for (const r of db.query<{ id: number; item_id: number; at: number }, []>("SELECT id, item_id, at FROM approvals WHERE decision = 'approved' AND sent_pane IS NULL").all()) {
      const e = db.query<{ what: string }, [string, number, number]>("SELECT what FROM events WHERE what LIKE ? AND at BETWEEN ? AND ? ORDER BY id LIMIT 1").get(`approval of item #${r.item_id} submitted to %`, r.at, r.at + 10);
      const m = e && /^approval of item #\d+ submitted to (.+?)( \(queued in the pane[^)]*\)| \(queued by the board[^)]*\))?: /.exec(e.what);
      if (m) db.run("UPDATE approvals SET sent_pane = ?, delivery = ?, sent_at = ? WHERE id = ?", [m[1], m[2] ? (m[2].includes("board") ? "queued by the board" : "queued in the pane") : "sent", r.at, r.id]);
    }
  // What the importer last wrote, so it never overwrites a field someone edited since (see importer upsert).
  for (const [c, t] of [["imp_title", "TEXT"], ["imp_meta", "TEXT"], ["imp_needs", "INTEGER"], ["imp_link", "TEXT"]] as const)
    if (!itemCols.has(c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} ${t}`);
  if (!itemCols.has("closed_owner")) db.exec("ALTER TABLE items ADD COLUMN closed_owner TEXT NOT NULL DEFAULT ''"); // owner pane that closed (system cleanup)
  if (!itemCols.has("run_state")) db.exec("ALTER TABLE items ADD COLUMN run_state TEXT NOT NULL DEFAULT 'unowned'"); // derived, see deriveRunStates
  // The lifecycle (lifecycle.ts): restorable flags, and the append-only ledger every transition writes.
  for (const c of ["archived_at", "trashed_at"]) if (!itemCols.has(c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} INTEGER`);
  // Goals (the Focus page): an item can move several goals forward, each link with its own line on what it adds.
  db.exec(`CREATE TABLE IF NOT EXISTS goal_links (goal_id INTEGER NOT NULL, item_id INTEGER NOT NULL, contributes TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (goal_id, item_id))`);
  db.exec("CREATE INDEX IF NOT EXISTS goal_links_item ON goal_links (item_id)");
  // A step's role in its goal (focus-groups.ts): '' a step, 'gate' one the landing bar counts, 'later' a later-phase step it leaves out.
  if (!db.query<{ name: string }, []>("PRAGMA table_info(goal_links)").all().some((c) => c.name === "role")) db.exec("ALTER TABLE goal_links ADD COLUMN role TEXT NOT NULL DEFAULT ''");
  // A step's place in its goal's declared order (views.ts): 1..N per goal, set when linked, moved by step move. One-time:
  // the steps linked before it keep the order they were linked in.
  if (!db.query<{ name: string }, []>("PRAGMA table_info(goal_links)").all().some((c) => c.name === "seq")) db.transaction(() => {
    db.exec("ALTER TABLE goal_links ADD COLUMN seq INTEGER");
    db.exec(`UPDATE goal_links SET seq = (SELECT n FROM (SELECT goal_id AS g, item_id AS i, ROW_NUMBER() OVER (PARTITION BY goal_id ORDER BY created_at, item_id) AS n FROM goal_links) o
      WHERE o.g = goal_links.goal_id AND o.i = goal_links.item_id)`);
  })();
  db.exec(`CREATE TABLE IF NOT EXISTS item_events (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, at INTEGER NOT NULL DEFAULT (unixepoch()),
    actor TEXT NOT NULL, session TEXT, kind TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}')`);
  db.exec("CREATE INDEX IF NOT EXISTS item_events_item ON item_events (item_id, at)");
  db.exec("CREATE TRIGGER IF NOT EXISTS item_events_no_update BEFORE UPDATE ON item_events BEGIN SELECT RAISE(ABORT, 'item_events is append-only'); END");
  db.exec("CREATE TRIGGER IF NOT EXISTS item_events_no_delete BEFORE DELETE ON item_events BEGIN SELECT RAISE(ABORT, 'item_events is append-only'); END");
  // The machine an item runs on, when its owner or an agent says so (machine-chip.ts derives it otherwise). The view
  // lists the table's columns as they were when it was made, so it is made again with the new one.
  if (!itemCols.has("machine")) db.exec("ALTER TABLE items ADD COLUMN machine TEXT NOT NULL DEFAULT ''; DROP VIEW IF EXISTS live_items");
  // What every view shows: items not archived or trashed. Views read live_items, never items.
  // One-time: a single parent goal per item (parent_id, contributes) became goal_links.
  if (itemCols.has("parent_id")) db.transaction(() => {
    db.run("INSERT OR IGNORE INTO goal_links (goal_id, item_id, contributes) SELECT parent_id, id, COALESCE(contributes, '') FROM items WHERE parent_id IS NOT NULL");
    db.exec("DROP VIEW IF EXISTS live_items; ALTER TABLE items DROP COLUMN parent_id");
    if (itemCols.has("contributes")) db.exec("ALTER TABLE items DROP COLUMN contributes");
  })();
  db.exec("CREATE VIEW IF NOT EXISTS live_items AS SELECT * FROM items WHERE archived_at IS NULL AND trashed_at IS NULL");
  // One-time: the importers' old "gone" state is an adapter's dismissal now (it reopens if the row comes back).
  db.transaction(() => {
    for (const g of db.query<{ id: number }, []>("SELECT id FROM items WHERE status = 'gone'").all()) {
      db.run("INSERT INTO item_events (item_id, actor, kind, data) VALUES (?, 'import', 'auto', ?)", [g.id, JSON.stringify({ to: "dismissed", from: "gone", rule: "gone from its source (before the lifecycle)" })]);
      db.run("UPDATE items SET status = 'dismissed' WHERE id = ?", [g.id]);
    }
  })();
  useDatabase(db);
  if (path === DB_PATH) migrateLegacyConfig(db, LEGACY_CONFIG);
  seedIfEmpty(db);
  return db;
}

/** A table by name, or by the id the board prints (12 or #12) when no table has that name. Null when neither. */
export function findTable(db: Database, ref: string): Table | null {
  const byName = db.query<Table, [string]>("SELECT * FROM tables WHERE name = ?").get(ref);
  if (byName) return byName;
  const m = /^#?(\d+)$/.exec(String(ref).trim());
  return m ? db.query<Table, [number]>("SELECT * FROM tables WHERE id = ?").get(Number(m[1])) : null;
}

/** A table by name or id; not_found names the tables (with their ids) otherwise. */
export function table(db: Database, ref: string): Table {
  const t = findTable(db, ref);
  if (!t) {
    const names = db.query<{ id: number; name: string }, []>("SELECT id, name FROM tables ORDER BY parked, rank").all().map((r) => `${r.name} (${r.id})`);
    throw new BoardError(`no table "${ref}"`, "not_found", `use a name or id: ${names.join(", ")} (chaos table list)`);
  }
  return t;
}

export function inbox(db: Database): Table {
  return table(db, INBOX);
}

export function item(db: Database, id: number): Item {
  const i = db.query<Item, [number]>("SELECT * FROM items WHERE id = ?").get(id);
  if (!i) throw new BoardError(`no item ${id}`, "not_found", "find the id with: chaos search <words> --json");
  return i;
}

export function itemByKey(db: Database, key: string): Item | null {
  return db.query<Item, [string]>("SELECT * FROM items WHERE key = ?").get(key);
}

function rankedIds(db: Database): number[] {
  return db
    .query<{ id: number }, []>(`SELECT id FROM tables WHERE parked = 0 AND name != '${INBOX}' ORDER BY rank, id`)
    .all()
    .map((r) => r.id);
}

function writeRanks(db: Database, ids: number[]) {
  const set = db.query("UPDATE tables SET rank = ? WHERE id = ?");
  ids.forEach((id, i) => set.run(i + 1, id));
}

function notInbox(t: Table) {
  if (t.name === INBOX) throw new BoardError("Inbox is fixed", "invalid", "pick a named table; Inbox can't be renamed, ranked, parked or deleted");
}

/** History row. Item events carry item_id; table events carry table_id (item_id 0). */
/** A pane's own items: it owns it, its table is the pane's, or they share a tag. */
export function ownsItem(db: Database, pane: string, i: Pick<Item, "id" | "owner_pane" | "table_id">) {
  if (i.owner_pane === pane) return true;
  if (db.query<{ table_id: number | null }, [string]>("SELECT table_id FROM panes WHERE name = ?").get(pane)?.table_id === i.table_id) return true;
  return db.query<{ n: number }, [number, string]>("SELECT COUNT(*) AS n FROM item_tags it JOIN pane_tags pt ON pt.tag_id = it.tag_id WHERE it.item_id = ? AND pt.pane = ?").get(i.id, pane)!.n > 0;
}

export interface LastReport { text: string; at: number; pane: string }
/** Each item's latest report (item_reports), for rows: what its pane last said and when. */
export function lastReports(db: Database): Map<number, LastReport> {
  return new Map(db.query<LastReport & { item_id: number }, []>(
    "SELECT r.item_id, r.text, r.at, r.pane FROM item_reports r JOIN (SELECT item_id, MAX(id) AS id FROM item_reports GROUP BY item_id) m ON m.id = r.id").all()
    .map(({ item_id, ...r }) => [item_id, r]));
}

export function logEvent(db: Database, ctx: Ctx, ref: { item?: number; table?: number }, what: string) {
  db.run("INSERT INTO events (item_id, table_id, what, actor, reason) VALUES (?, ?, ?, ?, ?)", [
    ref.item ?? 0, ref.table ?? null, what, ctx.actor, ctx.reason ?? "",
  ]);
}

const tableName = (db: Database, id: number) => db.query<{ name: string }, [number]>("SELECT name FROM tables WHERE id = ?").get(id)?.name ?? `table ${id}`;

/** Open items of a table in display order: pinned first, then pos. */
function displayOrder(db: Database, tableId: number, except?: number): number[] {
  return db
    .query<{ id: number }, [number, number]>("SELECT id FROM live_items WHERE table_id = ? AND status = 'open' AND id != ? ORDER BY pinned DESC, pos, id")
    .all(tableId, except ?? -1)
    .map((r) => r.id);
}

function writePos(db: Database, ids: number[]) {
  const set = db.query("UPDATE items SET pos = ? WHERE id = ?");
  ids.forEach((x, i) => set.run(i + 1, x));
}

export type Position = number | "top" | "bottom" | "up" | "down";

/** Index to insert at in a list that excludes the item; `cur` is its old index (for up/down). */
function slot(to: Position | undefined, len: number, cur: number): number {
  if (to === undefined || to === "bottom") return len;
  if (to === "top") return 0;
  if (to === "up") return Math.max(0, cur - 1);
  if (to === "down") return Math.min(len, cur + 1);
  if (!Number.isInteger(to) || to < 1) throw new BoardError(`position must be a number from 1, top, bottom, up or down; got ${to}`, "invalid", "e.g. --position 1 or --position top");
  return Math.min(len, to - 1);
}

export interface ItemFields {
  title?: string;
  kind?: Kind;
  link?: string;
  owner_pane?: string;
  needs_you?: number;
  pinned?: number;
  source?: string;
  key?: string | null;
  meta?: string;
  ask?: string;
  owner_runs?: number;
  machine?: string;
}

const EDITABLE = ["title", "kind", "link", "owner_pane", "needs_you", "meta", "ask", "owner_runs", "machine"] as const;

export const TAG_RULE = "tag names are 1–24 chars: a–z, 0–9, - _ . (one separator between letters or digits)";
const TAG_RE = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/;
const NAMED: Record<number, string> = {
  0x200b: "zero-width space", 0x200c: "zero-width non-joiner", 0x200d: "zero-width joiner", 0x200e: "left-to-right mark",
  0x200f: "right-to-left mark", 0x2060: "word joiner", 0xfeff: "zero-width no-break space", 0x00a0: "no-break space",
  0x202a: "left-to-right embedding", 0x202b: "right-to-left embedding", 0x202c: "pop directional formatting",
  0x202d: "left-to-right override", 0x202e: "right-to-left override", 0x2066: "left-to-right isolate",
  0x2067: "right-to-left isolate", 0x2068: "first strong isolate", 0x2069: "pop directional isolate", 0x00ad: "soft hyphen",
};
const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;

/** Why one character is not allowed in a tag, naming it as a codepoint; null if it is allowed. */
function badChar(ch: string): string | null {
  const cp = ch.codePointAt(0)!;
  if (/[a-z0-9._-]/.test(ch)) return null;
  const what =
    NAMED[cp] ??
    (/\p{Cc}/u.test(ch) ? "control character" :
     (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2060 && cp <= 0x206f) ? "invisible character" :
     (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) ? "bidi control" :
     /\p{Cf}/u.test(ch) ? "invisible format character" :
     /\p{M}/u.test(ch) ? "combining mark" :
     /\p{Extended_Pictographic}/u.test(ch) ? "emoji" :
     /\s/u.test(ch) ? "whitespace" :
     /\p{Script=Cyrillic}/u.test(ch) ? "Cyrillic letter (looks like Latin)" :
     /\p{Script=Greek}/u.test(ch) ? "Greek letter (looks like Latin)" :
     /\p{L}/u.test(ch) ? "non-ASCII letter" :
     /[A-Z]/.test(ch) ? "uppercase letter" :
     cp > 0x7e ? "non-ASCII character" : "punctuation");
  return `${hex(cp)} ${what}`;
}

/**
 * The one tag-name gate (every write path calls it: UI, CLI, MCP, import, rename, merge, pane tags).
 * NFKC (fullwidth → ASCII), lowercase, drop one leading "#"; then only a–z 0–9 with single
 * - _ . between them, 1–24 chars. Errors name the offending character by codepoint.
 */
export function tagName(raw: string): string {
  const n = String(raw).normalize("NFKC").toLowerCase().replace(/^#/, "");
  const shown = JSON.stringify(visibleTag(String(raw)));
  if (!n) throw new BoardError("empty tag name", "invalid", TAG_RULE);
  for (const ch of n) {
    const why = badChar(ch);
    if (why) throw new BoardError(`tag ${shown} contains ${why}`, "invalid", TAG_RULE);
  }
  if (n.length > 24) throw new BoardError(`tag ${shown} is ${n.length} chars; the limit is 24`, "invalid", TAG_RULE);
  if (!TAG_RE.test(n)) throw new BoardError(`tag ${shown} starts, ends or doubles a separator (- _ .)`, "invalid", TAG_RULE);
  return n;
}

/** Display defence for legacy names: invisible or odd characters shown as ⟦U+XXXX⟧. */
export function visibleTag(s: string): string {
  return [...s].map((ch) => (/[\p{L}\p{N}\p{P}\p{S}]/u.test(ch) && !/\p{Cf}/u.test(ch) && ch.codePointAt(0)! < 0x2000 ? ch : /[ -~]/.test(ch) ? ch : `⟦${hex(ch.codePointAt(0)!)}⟧`)).join("");
}

/** Existing tags that fail today's gate (reported, never renamed automatically). */
export function auditTags(db: Database): { name: string; shown: string; problem: string }[] {
  const out: { name: string; shown: string; problem: string }[] = [];
  for (const { name } of db.query<{ name: string }, []>("SELECT name FROM tags").all()) {
    try {
      if (tagName(name) !== name) out.push({ name, shown: visibleTag(name), problem: "not in normal form" });
    } catch (e) {
      out.push({ name, shown: visibleTag(name), problem: (e as Error).message });
    }
  }
  return out;
}

const tagId = (db: Database, name: string) => db.query<{ id: number }, [string]>("SELECT id FROM tags WHERE name = ?").get(name)?.id;
const COLOR = /^(#[0-9a-f]{3}|#[0-9a-f]{6}|)$/i;

export function paneTagsOf(db: Database, pane: string): string[] {
  return db.query<{ name: string }, [string]>("SELECT t.name FROM pane_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.pane = ? ORDER BY t.name").all(pane).map((r) => r.name);
}

export function tagsOf(db: Database, itemId: number): string[] {
  return db.query<{ name: string }, [number]>("SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? ORDER BY t.name").all(itemId).map((r) => r.name);
}

export const ops = {
  /** Add and remove tags on an item (tags are created on first use). Returns the item's tags after. */
  itemTag(db: Database, ctx: Ctx, id: number, add: string[], remove: string[]) {
    const cur = item(db, id);
    const plus = [...new Set(add.map(tagName))];
    const minus = [...new Set(remove.map(tagName))].filter((t) => !plus.includes(t));
    const before = new Set(tagsOf(db, id));
    for (const t of plus) {
      db.run("INSERT OR IGNORE INTO tags (name) VALUES (?)", [t]);
      db.run("INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)", [id, tagId(db, t)!]);
    }
    for (const t of minus) {
      const tid = tagId(db, t);
      if (tid) db.run("DELETE FROM item_tags WHERE item_id = ? AND tag_id = ?", [id, tid]);
    }
    const after = tagsOf(db, id);
    const diff = [...plus.filter((t) => !before.has(t)).map((t) => `+${t}`), ...minus.filter((t) => before.has(t)).map((t) => `-${t}`)];
    if (diff.length) {
      db.run("UPDATE items SET updated_at = unixepoch() WHERE id = ?", [id]);
      logEvent(db, ctx, { item: id, table: cur.table_id }, `tags ${diff.join(" ")}`);
    }
    return { tags: after, changed: diff };
  },
  /** Tags on a pane: its chip shows under those tag groups. */
  paneTags(db: Database, ctx: Ctx, pane: string, add: string[], remove: string[]) {
    const plus = [...new Set(add.map(tagName))];
    const minus = [...new Set(remove.map(tagName))].filter((t) => !plus.includes(t));
    const before = new Set(paneTagsOf(db, pane));
    for (const t of plus) {
      db.run("INSERT OR IGNORE INTO tags (name) VALUES (?)", [t]);
      db.run("INSERT OR IGNORE INTO pane_tags (pane, tag_id) VALUES (?, ?)", [pane, tagId(db, t)!]);
    }
    for (const t of minus) {
      const tid = tagId(db, t);
      if (tid) db.run("DELETE FROM pane_tags WHERE pane = ? AND tag_id = ?", [pane, tid]);
    }
    const diff = [...plus.filter((t) => !before.has(t)).map((t) => `+${t}`), ...minus.filter((t) => before.has(t)).map((t) => `-${t}`)];
    if (diff.length) logEvent(db, ctx, {}, `pane ${pane} tags ${diff.join(" ")}`);
    return { tags: paneTagsOf(db, pane), changed: diff };
  },
  tagRename(db: Database, ctx: Ctx, from: string, to: string) {
    const f = tagName(from), t = tagName(to);
    const id = tagId(db, f);
    if (!id) throw new BoardError(`no tag "${f}"`, "not_found", "chaos tag list");
    if (f !== t && tagId(db, t)) throw new BoardError(`tag "${t}" already exists`, "conflict", `merge instead: chaos tag merge ${f} ${t}`);
    db.run("UPDATE tags SET name = ? WHERE id = ?", [t, id]);
    logEvent(db, ctx, {}, `tag ${f} renamed to ${t}`);
  },
  /** Move every item tagged `from` to `into`, then drop `from`. */
  tagMerge(db: Database, ctx: Ctx, from: string, into: string) {
    const f = tagName(from), t = tagName(into);
    const fid = tagId(db, f);
    if (!fid) throw new BoardError(`no tag "${f}"`, "not_found", "chaos tag list");
    if (f === t) return 0;
    db.run("INSERT OR IGNORE INTO tags (name) VALUES (?)", [t]);
    const tid = tagId(db, t)!;
    const n = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM item_tags WHERE tag_id = ?").get(fid)!.n;
    db.run("INSERT OR IGNORE INTO item_tags (item_id, tag_id) SELECT item_id, ? FROM item_tags WHERE tag_id = ?", [tid, fid]);
    db.run("DELETE FROM tags WHERE id = ?", [fid]);
    logEvent(db, ctx, {}, `tag ${f} merged into ${t} (${n} item${n === 1 ? "" : "s"})`);
    return n;
  },
  tagDelete(db: Database, ctx: Ctx, name: string) {
    const n_ = tagName(name);
    const id = tagId(db, n_);
    if (!id) throw new BoardError(`no tag "${n_}"`, "not_found", "chaos tag list");
    const n = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM item_tags WHERE tag_id = ?").get(id)!.n;
    db.run("DELETE FROM tags WHERE id = ?", [id]);
    logEvent(db, ctx, {}, `tag ${n_} deleted (was on ${n} item${n === 1 ? "" : "s"})`);
    return n;
  },
  /** A pane says it is working on an item now (or stops: pane null). */
  itemClaim(db: Database, ctx: Ctx, id: number, pane: string | null) {
    const cur = item(db, id);
    if (cur.claimed_by === pane) return false;
    db.run("UPDATE items SET claimed_by = ?, owner_pane = CASE WHEN ? IS NOT NULL AND owner_pane = '' THEN ? ELSE owner_pane END, updated_at = unixepoch() WHERE id = ?", [pane, pane, pane, id]);
    logEvent(db, ctx, { item: id, table: cur.table_id }, pane ? `claimed by ${pane}` : "unclaimed");
    return true;
  },
  /** Agent urgency P0 (highest) to P3, or null. Agents: only items in their own scope (owner, table or a shared tag), with a reason. */
  itemPriority(db: Database, ctx: Ctx, id: number, priority: number | null) {
    const cur = item(db, id);
    if (ctx.role === "agent") {
      if (!ctx.reason) throw new BoardError("agents set priority with --reason", "invalid", 'chaos item priority <id> P1 --reason "…"');
      const pane = ctx.actor.replace(/^[a-z]+:/, "");
      if (!ownsItem(db, pane, cur))
        throw new BoardError(`#${id} is outside ${pane}'s items (owner, table or tags)`, "forbidden", "ask the owner or the master to set it");
    }
    if ((cur as Item & { priority?: number | null }).priority === priority) return false;
    db.run("UPDATE items SET priority = ?, updated_at = unixepoch() WHERE id = ?", [priority, id]);
    logEvent(db, ctx, { item: id, table: cur.table_id }, priority === null ? "priority cleared" : `priority P${priority}`);
    return true;
  },
  /** Pill order: higher priority first (0 = normal), then by how many open items carry the tag. */
  tagPriority(db: Database, ctx: Ctx, name: string, priority: number) {
    const n_ = tagName(name);
    if (!Number.isInteger(priority) || priority < 0 || priority > 9) throw new BoardError(`priority must be 0-9, got ${priority}`, "invalid", "0 = normal, 9 = always first");
    if (!tagId(db, n_)) throw new BoardError(`no tag "${n_}"`, "not_found", "chaos tag list");
    db.run("UPDATE tags SET priority = ? WHERE name = ?", [priority, n_]);
    logEvent(db, ctx, {}, `tag ${n_} priority ${priority}`);
  },
  tagColor(db: Database, ctx: Ctx, name: string, color: string) {
    const n_ = tagName(name);
    if (!COLOR.test(color)) throw new BoardError(`bad colour "${color}"`, "invalid", "use #rgb or #rrggbb, or an empty string to clear");
    db.run("INSERT OR IGNORE INTO tags (name) VALUES (?)", [n_]);
    db.run("UPDATE tags SET color = ? WHERE name = ?", [color, n_]);
    logEvent(db, ctx, {}, `tag ${n_} colour ${color || "cleared"}`);
  },
  tableNew(db: Database, ctx: Ctx, name: string, opts: { parked?: boolean } = {}) {
    if (!name.trim()) throw new BoardError("table name is empty", "invalid", 'chaos table new "Name"');
    if (db.query("SELECT 1 FROM tables WHERE name = ?").get(name))
      throw new BoardError(`table "${name}" already exists`, "conflict", "pick another name, or use the existing table");
    const r = db.run("INSERT INTO tables (name, rank, parked) VALUES (?, ?, ?)", [name, rankedIds(db).length + 1, opts.parked ? 1 : 0]);
    const id = Number(r.lastInsertRowid);
    logEvent(db, ctx, { table: id }, `table "${name}" created${opts.parked ? " (parked)" : ""}`);
    return id;
  },
  tableRename(db: Database, ctx: Ctx, name: string, to: string) {
    const t = table(db, name);
    notInbox(t);
    if (!to.trim()) throw new BoardError("new name is empty", "invalid", 'chaos table rename "Old" "New"');
    if (to.toLowerCase() !== t.name.toLowerCase() && db.query("SELECT 1 FROM tables WHERE name = ?").get(to))
      throw new BoardError(`table "${to}" already exists`, "conflict", "pick another name");
    db.run("UPDATE tables SET name = ? WHERE id = ?", [to, t.id]);
    logEvent(db, ctx, { table: t.id }, `table "${t.name}" renamed to "${to}"`);
  },
  /** to: a 1-based position, or "up" / "down". */
  tableRank(db: Database, ctx: Ctx, name: string, to: string) {
    const t = table(db, name);
    notInbox(t);
    if (t.parked) throw new BoardError(`"${t.name}" is parked`, "conflict", `unpark it first: chaos table unpark "${t.name}"`);
    const all = rankedIds(db);
    const cur = all.indexOf(t.id);
    const ids = all.filter((id) => id !== t.id);
    const target = to === "up" ? cur - 1 : to === "down" ? cur + 1 : Number(to) - 1;
    if (!Number.isInteger(target)) throw new BoardError(`rank must be a number, up or down; got "${to}"`, "invalid", "e.g. chaos table rank \"Roadmap\" 1");
    const at = Math.max(0, Math.min(ids.length, target));
    ids.splice(at, 0, t.id);
    writeRanks(db, ids);
    if (at !== cur) logEvent(db, ctx, { table: t.id }, `table "${t.name}" ranked ${cur + 1} → ${at + 1}`);
    return at + 1;
  },
  tablePark(db: Database, ctx: Ctx, name: string) {
    const t = table(db, name);
    notInbox(t);
    if (t.parked) return;
    db.run("UPDATE tables SET parked = 1 WHERE id = ?", [t.id]);
    writeRanks(db, rankedIds(db));
    logEvent(db, ctx, { table: t.id }, `table "${t.name}" parked`);
  },
  tableUnpark(db: Database, ctx: Ctx, name: string) {
    const t = table(db, name);
    notInbox(t);
    if (!t.parked) return;
    db.run("UPDATE tables SET parked = 0, rank = ? WHERE id = ?", [rankedIds(db).length + 1, t.id]);
    logEvent(db, ctx, { table: t.id }, `table "${t.name}" unparked (ranked last)`);
  },
  /** Hard rule: only a table with no open items. Its done/gone items go to Inbox; its panes are untagged. */
  tableDelete(db: Database, ctx: Ctx, name: string) {
    const t = table(db, name);
    notInbox(t);
    const open = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM live_items WHERE table_id = ? AND status = 'open'").get(t.id)!.n;
    if (open) throw new BoardError(`table "${t.name}" has ${open} open item${open === 1 ? "" : "s"}`, "conflict", "move or finish its items first (chaos item move / chaos item done), then delete");
    const ib = inbox(db);
    db.run("UPDATE items SET table_id = ? WHERE table_id = ?", [ib.id, t.id]);
    db.run("UPDATE panes SET table_id = NULL WHERE table_id = ?", [t.id]);
    db.run("DELETE FROM tables WHERE id = ?", [t.id]);
    writeRanks(db, rankedIds(db));
    logEvent(db, ctx, { table: t.id }, `table "${t.name}" deleted`);
  },
  itemAdd(db: Database, ctx: Ctx, tableName_: string, title: string, f: ItemFields = {}) {
    const t = table(db, tableName_);
    if (!title.trim()) throw new BoardError("item title is empty", "invalid", 'chaos item add "Table" "What to do"');
    const kind = f.kind ?? (f.needs_you ? "needs-you" : "task");
    const pos = db.query<{ p: number }, [number]>("SELECT COALESCE(MAX(pos), 0) + 1 AS p FROM items WHERE table_id = ?").get(t.id)!.p;
    const r = db.run(
      "INSERT INTO items (table_id, title, kind, link, owner_pane, needs_you, pinned, source, key, meta, pos, ask, owner_runs, machine) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [t.id, title, kind, f.link ?? "", f.owner_pane ?? "", f.needs_you ?? 0, f.pinned ?? 0, f.source ?? "manual", f.key ?? null, f.meta ?? "", pos, f.ask ?? "", f.owner_runs ?? 0, f.machine ?? ""],
    );
    const id = Number(r.lastInsertRowid);
    logEvent(db, ctx, { item: id, table: t.id }, `added to ${t.name}${f.source && f.source !== "manual" ? ` (${f.source})` : ""}`);
    return id;
  },
  /** Change fields; returns the names that changed. */
  itemUpdate(db: Database, ctx: Ctx, id: number, f: ItemFields) {
    const cur = item(db, id);
    const changed: (typeof EDITABLE)[number][] = EDITABLE.filter((k) => f[k] !== undefined && f[k] !== cur[k]);
    if (changed.includes("needs_you") && cur.needs_you && !f.needs_you && ctx.role === "agent")
      throw new BoardError(`#${id} is a needs-you item; only the owner or the master pane clears that flag`, "forbidden", "ask the master, or leave evidence with chaos item note <id> \"…\"");
    if (f.title !== undefined && !f.title.trim()) throw new BoardError("title can't be empty", "invalid", "pass a non-empty --title");
    if (changed.includes("needs_you") && !f.needs_you && cur.kind === "needs-you" && f.kind === undefined) {
      f = { ...f, kind: "task" }; // a cleared needs-you item becomes an ordinary task
      changed.push("kind");
    }
    if (!changed.length) return [];
    db.run(`UPDATE items SET ${changed.map((k) => `${k} = ?`).join(", ")}${changed.includes("ask") ? ", rev = rev + 1" : ""}, updated_at = unixepoch() WHERE id = ?`, [...changed.map((k) => f[k] as string | number), id]);
    // An approval binds to the exact ask: a new ask voids it, and the item needs the owner again.
    if (changed.includes("ask")) {
      const v = db.run("UPDATE approvals SET void_at = unixepoch() WHERE item_id = ? AND closed_at IS NULL AND void_at IS NULL", [id]);
      if (v.changes) logEvent(db, ctx, { item: id, table: cur.table_id }, "approval void: the ask changed");
    }
    const label = (k: string) => (k === "meta" ? "note" : k === "owner_pane" ? "owner" : k === "needs_you" ? (f.needs_you ? "needs you on" : "needs you off") : k === "owner_runs" ? (f.owner_runs ? "owner runs it" : "agents may run it") : k);
    logEvent(db, ctx, { item: id, table: cur.table_id }, `edited ${changed.map(label).join(", ")}`);
    return changed.map((k) => (k === "meta" ? "note" : k === "owner_pane" ? "owner" : k));
  },
  /** Move to a table (default: its own) at a position (default: bottom); `before` lands above that item. */
  itemMove(db: Database, ctx: Ctx, id: number, tableName_?: string, to?: Position, before?: number) {
    const cur = item(db, id);
    const t = tableName_ ? table(db, tableName_) : db.query<Table, [number]>("SELECT * FROM tables WHERE id = ?").get(cur.table_id)!;
    const same = t.id === cur.table_id;
    const before_ = same ? displayOrder(db, t.id) : null;
    const curIdx = before_ ? before_.indexOf(id) : -1;
    const ids = displayOrder(db, t.id, id);
    const b = before === undefined ? -1 : ids.indexOf(before);
    const at = b >= 0 ? b : slot(to ?? (same ? undefined : "bottom"), ids.length, curIdx < 0 ? ids.length : curIdx);
    ids.splice(at, 0, id);
    if (!same) db.run("UPDATE items SET table_id = ?, updated_at = unixepoch() WHERE id = ?", [t.id, id]);
    writePos(db, ids);
    if (!same) logEvent(db, ctx, { item: id, table: t.id }, `moved ${tableName(db, cur.table_id)} → ${t.name}`);
    else if (at !== curIdx) logEvent(db, ctx, { item: id, table: t.id }, `reordered in ${t.name}: ${curIdx + 1} → ${at + 1}`);
    return { table: t.name, position: at + 1 };
  },
  /** Append one report to an item's log (never edited or deleted). The text is redacted by the caller. */
  itemReport(db: Database, ctx: Ctx, id: number, text: string, link = "") {
    const i = item(db, id);
    const t = String(text ?? "").trim();
    if (!t) throw new BoardError("a report needs text", "invalid", 'chaos item report <id> "what I did, or what blocks me"');
    if (t.length > 4000) throw new BoardError("a report is at most 4000 characters", "invalid", "link the long version with --link");
    if (link && !/^(https?:\/\/|\/|~\/)/.test(link)) throw new BoardError("--link must be a URL or a file path", "invalid", "--link https://… or --link ~/path/to/file");
    const pane = /^cli:(.+)$/.exec(ctx.actor)?.[1] ?? "";
    const report = Number(db.run("INSERT INTO item_reports (item_id, actor, pane, text, link) VALUES (?, ?, ?, ?, ?)", [id, ctx.actor, pane, t, link]).lastInsertRowid);
    logEvent(db, ctx, { item: id, table: i.table_id }, `report: ${t.replace(/\s+/g, " ").slice(0, 200)}`); // its own row: last_insert_rowid() is the event's now
    return report;
  },

  itemPin(db: Database, ctx: Ctx, id: number, on: boolean) {
    const cur = item(db, id);
    if (!!cur.pinned === on) return false;
    db.run("UPDATE items SET pinned = ?, updated_at = unixepoch() WHERE id = ?", [on ? 1 : 0, id]);
    logEvent(db, ctx, { item: id, table: cur.table_id }, on ? "pinned" : "unpinned");
    return true;
  },
  paneTag(db: Database, ctx: Ctx, pane: string, tableName_: string | null) {
    const t = tableName_ ? table(db, tableName_) : null;
    if (t?.name === INBOX) throw new BoardError("tag panes to a table, not Inbox", "invalid", "pass a named table, or - to untag");
    const prev = db.query<{ table_id: number | null }, [string]>("SELECT table_id FROM panes WHERE name = ?").get(pane);
    db.run(
      "INSERT INTO panes (name, table_id) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET table_id = excluded.table_id",
      [pane, t?.id ?? null],
    );
    if ((prev?.table_id ?? null) !== (t?.id ?? null)) logEvent(db, ctx, { table: t?.id ?? prev?.table_id ?? undefined }, t ? `pane ${pane} tagged to ${t.name}` : `pane ${pane} untagged`);
  },
};

export const RUN_STATES = ["running", "needs", "blocked", "queued", "unowned", "done", "parked"] as const;
export type RunState = (typeof RUN_STATES)[number];

/**
 * Derived item status, stored on items.run_state (refreshed on every pane sync and board read):
 * done; parked (its table is parked); needs (needs-you); blocked (owner pane waiting on something);
 * running (owner pane busy, and the item is claimed by it or is its only open owned item);
 * queued (owner pane live but idle, or busy on another item); unowned (no owner, or the owner is gone).
 */
export function deriveRunStates(db: Database) {
  const panes = new Map(db.query<{ name: string; state: string }, []>("SELECT name, state FROM panes").all().map((p) => [p.name, p.state]));
  const rows = db.query<{ id: number; status: string; needs_you: number; owner_pane: string; claimed_by: string | null; parked: number; run_state: string }, []>(
    "SELECT i.id, i.status, i.needs_you, i.owner_pane, i.claimed_by, t.parked, i.run_state FROM live_items i JOIN tables t ON t.id = i.table_id",
  ).all();
  const openOwned = new Map<string, number>();
  for (const r of rows) if (r.status === "open" && r.owner_pane) openOwned.set(r.owner_pane, (openOwned.get(r.owner_pane) ?? 0) + 1);
  const set = db.query("UPDATE items SET run_state = ? WHERE id = ?");
  let changed = 0;
  for (const r of rows) {
    // The pane working on it: whoever claimed it (a ✓ or reply hands it over), else its owner.
    const who = r.claimed_by || r.owner_pane;
    const pane = who ? panes.get(who) : undefined;
    const live = pane && pane !== "gone";
    const s: RunState =
      r.status !== "open" ? "done" :
      r.parked ? "parked" :
      r.needs_you && !(r.claimed_by && live) ? "needs" : // handed to a live pane: it progresses like any other item
      live && pane === "waiting" ? "blocked" :
      live && pane === "busy" && (r.claimed_by === who || openOwned.get(who) === 1) ? "running" :
      live ? "queued" : "unowned";
    if (s !== r.run_state) { set.run(s, r.id); changed++; }
  }
  return changed;
}

export const PANE_STATES = ["moving", "waiting", "denied", "idle", "paused", "exited", "limited"] as const;

/**
 * Pane states (a pane can have several), stored on panes.pstates, with the denial count on panes.denied:
 * moving (busy or running a command); waiting (its session waits on the owner, or it owns an open
 * needs-you item); denied (new Denied rows in the last `deniedMinutes`); idle (finished its turn);
 * paused (idle, and its table is parked); exited (no Claude session any more); limited (its transcript's
 * last record is a usage-limit error; set by the panes view's transcript read).
 */
export function derivePaneStates(db: Database, deniedMinutes = 60) {
  const hasDenials = !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'denials'").get();
  const since = Math.floor(Date.now() / 1000) - deniedMinutes * 60;
  const rows = db.query<{ name: string; state: string; session_id: string | null; table_parked: number | null; limited: number; pstates: string; denied: number }, []>(
    "SELECT p.name, p.state, p.session_id, t.parked AS table_parked, p.limited, p.pstates, p.denied FROM panes p LEFT JOIN tables t ON t.id = p.table_id",
  ).all();
  const needs = new Set(db.query<{ owner_pane: string }, []>("SELECT DISTINCT owner_pane FROM live_items WHERE status = 'open' AND needs_you = 1 AND owner_pane != ''").all().map((r) => r.owner_pane));
  const set = db.query("UPDATE panes SET pstates = ?, denied = ? WHERE name = ?");
  for (const p of rows) {
    const denied = hasDenials && p.session_id
      ? db.query<{ n: number }, [string, number]>("SELECT COUNT(*) AS n FROM denials WHERE session_id = ? AND state = 'new' AND last_at >= ?").get(p.session_id, since)!.n
      : 0;
    const s: string[] = [];
    if (p.state === "gone") s.push("exited");
    else {
      if (p.state === "busy" || p.state === "shell") s.push("moving");
      if (p.state === "waiting" || needs.has(p.name)) s.push("waiting");
      if (p.state === "idle") s.push(p.table_parked ? "paused" : "idle");
      if (p.limited) s.push("limited");
    }
    if (denied) s.push("denied");
    const v = s.join(",");
    if (v !== p.pstates || denied !== p.denied) set.run(v, denied, p.name);
  }
}

export interface TableView extends Table {
  items: Item[];
  panes: Pane[];
}

export interface TagInfo { name: string; color: string; priority: number; items: number; panes: number }

export interface State {
  tags: TagInfo[];
  focus: TableView[];
  parked: TableView[];
  inbox: TableView;
  untagged: Pane[];
  tagPanes: Pane[];
  done: Item[];
}

/**
 * System rule: an open item whose owner pane is gone (exited or closed for 10 minutes, or never a pane and
 * the item is 10 minutes old) becomes unowned, remembering that owner as closed_owner for the "owner closed" chip and its
 * handoff note. A new owner clears it; if that pane comes back, the item is its own again. Idempotent;
 * logs actor "system".
 */
export function releaseGoneOwners(db: Database, now = Math.floor(Date.now() / 1000)) {
  const gone = db.query<{ id: number; owner_pane: string; table_id: number }, [number, number]>(
    `SELECT id, owner_pane, table_id FROM live_items WHERE status = 'open' AND owner_pane != ''
       AND owner_pane NOT IN (SELECT name FROM panes WHERE state != 'gone')
       AND (owner_pane IN (SELECT name FROM panes WHERE state = 'gone' AND seen_at <= ?)
            OR (owner_pane NOT IN (SELECT name FROM panes) AND created_at <= ?))`,
  ).all(now - 600, now - 600);
  const SYS: Ctx = { actor: "system", role: "import", reason: "cleanup rule" };
  db.transaction(() => {
    for (const i of gone) {
      db.run("UPDATE items SET closed_owner = owner_pane, owner_pane = '', claimed_by = NULL WHERE id = ?", [i.id]);
      logEvent(db, SYS, { item: i.id, table: i.table_id }, `owner pane ${i.owner_pane} closed: item is now unowned`);
    }
    db.run("UPDATE items SET closed_owner = '' WHERE owner_pane != '' AND closed_owner != ''");
    // The pane came back (a resumed session in the same pane): its items go back to it.
    for (const i of db.query<{ id: number; closed_owner: string; table_id: number }, []>(
      "SELECT id, closed_owner, table_id FROM live_items WHERE status = 'open' AND owner_pane = '' AND closed_owner IN (SELECT name FROM panes WHERE state != 'gone')",
    ).all()) {
      db.run("UPDATE items SET owner_pane = closed_owner, closed_owner = '' WHERE id = ?", [i.id]);
      logEvent(db, SYS, { item: i.id, table: i.table_id }, `owner pane ${i.closed_owner} is back: item is owned again`);
    }
  })();
  return gone.length;
}

/** Hours after which an exited pane leaves the lists (setting panes.exited_hide_hours). */
export function exitedCutoff(db: Database, now = Math.floor(Date.now() / 1000)) {
  const h = Number((require("./settings") as typeof import("./settings")).getSetting(db, "panes.exited_hide_hours")) || 6;
  return now - h * 3600;
}

export function state(db: Database): State {
  releaseGoneOwners(db);
  deriveRunStates(db);
  derivePaneStates(db, Number((require("./settings") as typeof import("./settings")).getSetting(db, "panes.denied_minutes")) || 60);
  const tables = db.query<Table, []>("SELECT * FROM tables ORDER BY parked, rank, id").all();
  const items = db.query<Item & { tags: string[] }, []>("SELECT * FROM live_items WHERE status = 'open' AND kind != 'goal' ORDER BY pinned DESC, pos, id").all(); // goals live on the Focus page
  const tagRows = db.query<{ item_id: number; name: string }, []>("SELECT it.item_id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id ORDER BY t.name").all();
  const byItem = new Map<number, string[]>();
  for (const r of tagRows) (byItem.get(r.item_id) ?? byItem.set(r.item_id, []).get(r.item_id)!).push(r.name);
  const reports = lastReports(db);
  for (const i of items) { i.tags = byItem.get(i.id) ?? []; (i as Item & { last_report?: LastReport | null }).last_report = reports.get(i.id) ?? null; }
  // Exited panes stay listed for panes.exited_hide_hours, then only Stats keeps them.
  const panes = db.query<Pane & { tags: string[] }, [number]>("SELECT * FROM panes WHERE state != 'gone' OR (in_tree = 1 AND seen_at > ? AND (table_id IS NOT NULL OR name IN (SELECT pane FROM pane_tags))) ORDER BY name").all(exitedCutoff(db));
  const ptags = db.query<{ pane: string; name: string }, []>("SELECT pt.pane, t.name FROM pane_tags pt JOIN tags t ON t.id = pt.tag_id ORDER BY t.name").all();
  for (const p of panes) p.tags = ptags.filter((r) => r.pane === p.name).map((r) => r.name);
  const view = (t: Table): TableView => ({
    ...t,
    items: items.filter((i) => i.table_id === t.id),
    panes: panes.filter((p) => p.table_id === t.id),
  });
  return {
    tags: db
      .query<TagInfo, []>("SELECT t.name, t.color, t.priority, COUNT(DISTINCT i.id) AS items, (SELECT COUNT(*) FROM pane_tags pt WHERE pt.tag_id = t.id) AS panes FROM tags t LEFT JOIN item_tags it ON it.tag_id = t.id LEFT JOIN live_items i ON i.id = it.item_id AND i.status = 'open' GROUP BY t.id ORDER BY t.name")
      .all(),
    focus: tables.filter((t) => !t.parked && t.name !== INBOX).map(view),
    parked: tables.filter((t) => t.parked).map(view),
    inbox: view(tables.find((t) => t.name === INBOX)!),
    untagged: panes.filter((p) => p.table_id === null && p.state !== "gone" && !p.tags.length),
    tagPanes: panes.filter((p) => p.tags.length),
    done: db.query<Item, []>("SELECT * FROM live_items WHERE status = 'done' ORDER BY updated_at DESC LIMIT 20").all().map((i) => ({ ...i, needs_you: 0 })), // done is no longer waiting on you
  };
}

/** Durable cache rows (probe results, context sizes): survive restarts; null when missing or older than maxAgeS. */
export function cacheGet<T>(key: string, maxAgeS: number): T | null {
  const db = currentDb();
  const r = db?.query<{ at: number; value: string }, [string]>("SELECT at, value FROM cache WHERE key = ?").get(key);
  return r && Date.now() / 1000 - r.at <= maxAgeS ? (JSON.parse(r.value) as T) : null;
}
export function cachePut(key: string, value: unknown) {
  currentDb()?.run("INSERT INTO cache (key, at, value) VALUES (?, unixepoch(), ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at, value = excluded.value", [key, JSON.stringify(value)]);
}

/** Close a database; if it is the one settings read from, stop reading from it (tests that delete theirs). */
export function closeDb(db: Database) {
  if (currentDb() === db) useDatabase(null);
  db.close();
}

// ---- pane tags (the filter module reads them through filter/index.ts paneFacts) ----

/** A pane's tags: its own (pane tags) plus the tags of the open items it owns or has claimed. */
export function paneTagMap(db: Database): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  const add = (p: string, t: string) => (m.get(p) ?? m.set(p, new Set()).get(p)!).add(t);
  for (const r of db.query<{ pane: string; name: string }, []>("SELECT pt.pane, t.name FROM pane_tags pt JOIN tags t ON t.id = pt.tag_id").all()) add(r.pane, r.name);
  for (const r of db.query<{ pane: string; name: string }, []>(
    `SELECT p.pane, t.name FROM (SELECT id, owner_pane AS pane FROM live_items WHERE status = 'open' AND owner_pane != ''
       UNION SELECT id, claimed_by FROM live_items WHERE status = 'open' AND claimed_by IS NOT NULL AND claimed_by != '') p
     JOIN item_tags it ON it.item_id = p.id JOIN tags t ON t.id = it.tag_id`,
  ).all()) add(r.pane, r.name);
  return m;
}
