// Board administration for the Settings page and the CLI: who has written (actors), the database
// file (about), backups (VACUUM INTO a folder, restore with a safety backup first), and JSON
// export/import of items, tables, tags and settings (import is a dry run unless apply is true).
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { BoardError, INBOX, logEvent, ops, tagName, tagsOf, type Ctx, type Item } from "./store";
import { setStatus } from "./lifecycle";
import { getSetting, listSettings, setSetting, validateSetting, expand, SCHEMA } from "./settings";
import { DEFAULTS } from "./defaults";
import { PRODUCT } from "./config";
import type { Command } from "./api";
import pkg from "./package.json";

// ---- actors ----

export function actors(db: Database) {
  return db.query<{ actor: string; last_at: number; writes: number }, []>(
    "SELECT actor, MAX(at) AS last_at, COUNT(*) AS writes FROM events GROUP BY actor ORDER BY last_at DESC, actor",
  ).all();
}

// ---- about ----

const fileSize = (f: string) => (existsSync(f) ? statSync(f).size : 0);

/** Theme credits: the id table at the top of THEMES.md. */
function themeCredits() {
  const f = `${import.meta.dir}/THEMES.md`;
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n")
    .map((l) => /^\|\s*`([^`]+)`\s*\|([^|]*)\|([^|]*)\|([^|]*)\|/.exec(l))
    .filter(Boolean)
    .map((m) => ({ id: m![1], name: m![2].trim(), kind: m![3].trim(), origin: m![4].trim() }));
}

// ---- backups ----

export function backupDir(db: Database) {
  const set = getSetting<string | null>(db, "data.backup_dir");
  return set ? expand(set) : `${dirname(db.filename)}/${DEFAULTS.backupDir}`;
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").replace("Z", "");

function vacuumInto(db: Database, prefix: string) {
  const dir = backupDir(db);
  mkdirSync(dir, { recursive: true });
  let file = `${dir}/${prefix}-${stamp()}.db`;
  for (let n = 2; existsSync(file); n++) file = `${dir}/${prefix}-${stamp()}-${n}.db`;
  db.run("VACUUM INTO ?", [file]);
  return { name: basename(file), path: file, size: fileSize(file) };
}

export function listBackups(db: Database) {
  const dir = backupDir(db);
  if (!existsSync(dir)) return { dir, backups: [] };
  const backups = readdirSync(dir).filter((f) => f.endsWith(".db")).map((name) => {
    const st = statSync(`${dir}/${name}`);
    return { name, size: st.size, at: Math.floor(st.mtimeMs / 1000) };
  }).sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  return { dir, backups };
}

const userTables = (d: Database) =>
  d.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
const columns = (d: Database, t: string) => d.query<{ name: string }, []>(`PRAGMA table_info("${t}")`).all().map((c) => c.name);

/** Replace every table's rows with the backup's (columns both sides have). One transaction. */
function copyFrom(db: Database, file: string) {
  const src = new Database(file, { readonly: true });
  try {
    const have = new Set(userTables(src));
    db.transaction(() => {
      db.exec("PRAGMA defer_foreign_keys = ON");
      for (const t of userTables(db)) {
        db.run(`DELETE FROM "${t}"`);
        if (!have.has(t)) continue;
        const theirs = new Set(columns(src, t));
        const cols = columns(db, t).filter((c) => theirs.has(c));
        if (!cols.length) continue;
        const list = cols.map((c) => `"${c}"`).join(", ");
        const ins = db.prepare(`INSERT INTO "${t}" (${list}) VALUES (${cols.map(() => "?").join(", ")})`);
        for (const row of src.query(`SELECT ${list} FROM "${t}"`).values()) ins.run(...(row as any[]));
      }
    })();
  } finally {
    src.close();
  }
}

export function restoreBackup(db: Database, ctx: Ctx, name: string) {
  if (!/^[\w.-]+\.db$/.test(name) || name.includes("..")) throw new BoardError(`bad backup name "${name}"`, "invalid", "pick a name from backup list");
  const file = `${backupDir(db)}/${name}`;
  if (!existsSync(file)) throw new BoardError(`no backup "${name}"`, "not_found", `${PRODUCT.cli} backup list`);
  try {
    const probe = new Database(file, { readonly: true });
    const ok = userTables(probe).includes("items");
    probe.close();
    if (!ok) throw new Error("no items table");
  } catch (e) {
    throw new BoardError(`"${name}" is not a board backup (${(e as Error).message})`, "invalid", "pick another backup");
  }
  const safety = vacuumInto(db, "pre-restore");
  copyFrom(db, file);
  logEvent(db, ctx, {}, `restored from backup ${name} (safety backup ${safety.name})`);
  return { restored: name, safety_backup: safety.name };
}

// ---- export / import ----

const FORMAT = `${PRODUCT.mcp}-export`;

interface ExportItem { key: string | null; title: string; table: string; kind: string; status: string; pinned: boolean; needs_you: boolean; link: string; owner: string; note: string; tags: string[] }
interface Export {
  format: string; version: number; exported_at: string;
  tables: { name: string; parked: boolean; note: string }[];
  tags: { name: string; color: string; priority: number }[];
  items: ExportItem[];
  settings: Record<string, unknown>;
}

export function exportBoard(db: Database): Export {
  const names = new Map(db.query<{ id: number; name: string }, []>("SELECT id, name FROM tables").all().map((t) => [t.id, t.name]));
  return {
    format: FORMAT, version: 1, exported_at: new Date().toISOString(),
    tables: db.query<{ name: string; parked: number; note: string }, []>("SELECT name, parked, note FROM tables ORDER BY parked, rank, id").all()
      .map((t) => ({ name: t.name, parked: !!t.parked, note: t.note })),
    tags: db.query<{ name: string; color: string; priority: number }, []>("SELECT name, color, priority FROM tags ORDER BY name").all(),
    items: db.query<Item, []>("SELECT * FROM live_items WHERE status != 'gone' ORDER BY table_id, pinned DESC, pos, id").all().map((i) => ({
      key: i.key, title: i.title, table: names.get(i.table_id) ?? INBOX, kind: i.kind, status: i.status, pinned: !!i.pinned,
      needs_you: !!i.needs_you, link: i.link, owner: i.owner_pane, note: i.meta, tags: tagsOf(db, i.id),
    })),
    settings: Object.fromEntries(listSettings(db).filter((s) => !s.is_default && !s.ui_only).map((s) => [s.key, s.value])),
  };
}

type Change = { action: "create" | "update"; changes?: string[] };
export interface ImportDiff {
  applied: boolean;
  tables: ({ name: string } & Change)[];
  tags: ({ name: string } & Change)[];
  items: ({ ref: string } & Change)[];
  settings: { key: string; action: "update"; from: unknown; to: unknown }[];
  unchanged: number;
  errors: string[];
}

const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);

/** Compare an export with the board; with apply, write the differences (one transaction, via the store ops). */
export function importBoard(db: Database, ctx: Ctx, data: unknown, apply: boolean): ImportDiff {
  const d = data as Partial<Export>;
  if (!d || typeof d !== "object" || d.format !== FORMAT) throw new BoardError(`not a ${PRODUCT.name} export (format must be "${FORMAT}")`, "invalid", `make one with ${PRODUCT.cli} export`);
  const out: ImportDiff = { applied: false, tables: [], tags: [], items: [], settings: [], unchanged: 0, errors: [] };
  const tableRow = (name: string) => db.query<{ id: number; name: string; parked: number }, [string]>("SELECT id, name, parked FROM tables WHERE name = ?").get(name);
  const willHave = new Set<string>();

  for (const t of Array.isArray(d.tables) ? d.tables : []) {
    const name = str(t?.name).trim();
    if (!name) { out.errors.push("a table has no name"); continue; }
    willHave.add(name.toLowerCase());
    const cur = tableRow(name);
    if (!cur) {
      if (name === INBOX) continue;
      out.tables.push({ name, action: "create" });
      if (apply) ops.tableNew(db, ctx, name, { parked: !!t.parked });
    } else if (cur.name !== INBOX && !!cur.parked !== !!t.parked) {
      out.tables.push({ name, action: "update", changes: [t.parked ? "parked" : "unparked"] });
      if (apply) (t.parked ? ops.tablePark : ops.tableUnpark)(db, ctx, name);
    } else out.unchanged++;
  }

  for (const t of Array.isArray(d.tags) ? d.tags : []) {
    let name: string;
    try { name = tagName(str(t?.name)); } catch (e) { out.errors.push(`tag "${str(t?.name)}": ${(e as Error).message}`); continue; }
    const cur = db.query<{ color: string; priority: number }, [string]>("SELECT color, priority FROM tags WHERE name = ?").get(name);
    const color = str(t.color), priority = Number.isInteger(t.priority) ? t.priority : 0;
    const changes = !cur ? [] : [cur.color !== color ? "color" : "", cur.priority !== priority ? "priority" : ""].filter(Boolean);
    if (cur && !changes.length) { out.unchanged++; continue; }
    out.tags.push(cur ? { name, action: "update", changes } : { name, action: "create" });
    if (!apply) continue;
    if (!cur || changes.includes("color")) ops.tagColor(db, ctx, name, color);
    if (priority !== (cur?.priority ?? 0)) ops.tagPriority(db, ctx, name, priority);
  }

  for (const i of Array.isArray(d.items) ? d.items : []) {
    const title = str(i?.title).trim(), table = str(i?.table, INBOX);
    const ref = i?.key ? `key ${i.key}` : `"${title}" in ${table}`;
    if (!title) { out.errors.push(`item ${ref}: no title`); continue; }
    if (!tableRow(table) && !willHave.has(table.toLowerCase())) { out.errors.push(`item ${ref}: no table "${table}"`); continue; }
    let tags: string[];
    try { tags = (Array.isArray(i.tags) ? i.tags : []).map((t) => tagName(String(t))); } catch (e) { out.errors.push(`item ${ref}: ${(e as Error).message}`); continue; }
    const cur = i.key
      ? db.query<Item, [string]>("SELECT * FROM items WHERE key = ?").get(i.key)
      : db.query<Item, [string, string]>("SELECT i.* FROM items i JOIN tables t ON t.id = i.table_id WHERE i.title = ? AND t.name = ? AND i.key IS NULL").get(title, table);
    const fields = { title, kind: str(i.kind, "task"), link: str(i.link), owner_pane: str(i.owner), meta: str(i.note), needs_you: i.needs_you ? 1 : 0 };
    if (!cur) {
      out.items.push({ ref, action: "create" });
      if (!apply) continue;
      const id = ops.itemAdd(db, ctx, table, title, { ...fields, pinned: i.pinned ? 1 : 0, key: i.key ?? null, source: "import" } as any);
      if (i.status && i.status !== "open") setStatus(db, ctx, id, i.status);
      if (tags.length) ops.itemTag(db, ctx, id, tags, []);
      continue;
    }
    const curTable = db.query<{ name: string }, [number]>("SELECT name FROM tables WHERE id = ?").get(cur.table_id)?.name;
    const have = new Set(tagsOf(db, cur.id));
    const addTags = tags.filter((t) => !have.has(t));
    const changes = [
      ...(Object.keys(fields) as (keyof typeof fields)[]).filter((k) => fields[k] !== cur[k]).map((k) => (k === "meta" ? "note" : k === "owner_pane" ? "owner" : k)),
      curTable !== table ? "table" : "", !!cur.pinned !== !!i.pinned ? "pinned" : "", i.status && cur.status !== i.status ? "status" : "",
      addTags.length ? `tags +${addTags.join(" +")}` : "",
    ].filter(Boolean);
    if (!changes.length) { out.unchanged++; continue; }
    out.items.push({ ref, action: "update", changes });
    if (!apply) continue;
    ops.itemUpdate(db, ctx, cur.id, fields as any);
    if (curTable !== table) ops.itemMove(db, ctx, cur.id, table);
    if (!!cur.pinned !== !!i.pinned) ops.itemPin(db, ctx, cur.id, !!i.pinned);
    if (i.status && cur.status !== i.status) setStatus(db, ctx, cur.id, i.status);
    if (addTags.length) ops.itemTag(db, ctx, cur.id, addTags, []);
  }

  const settings = d.settings && typeof d.settings === "object" && !Array.isArray(d.settings) ? d.settings : {};
  for (const [key, value] of Object.entries(settings)) {
    if (SCHEMA[key]?.uiOnly) continue; // changed only on the Settings page, never by import
    let v: unknown;
    try { v = validateSetting(key, value); } catch (e) { out.errors.push((e as Error).message); continue; }
    const from = getSetting(db, key);
    if (JSON.stringify(from) === JSON.stringify(v)) { out.unchanged++; continue; }
    out.settings.push({ key, action: "update", from, to: v });
    if (apply) setSetting(db, ctx, key, v);
  }

  if (apply && out.errors.length)
    throw new BoardError(`import refused: ${out.errors.length} problem${out.errors.length === 1 ? "" : "s"}: ${out.errors.slice(0, 3).join("; ")}`, "invalid", "fix the file, or run without apply to see the full list");
  out.applied = apply;
  return out;
}

// ---- registry ----

export const COMMANDS: Command[] = [
  {
    name: "about", summary: "Product name, version, database file and size, theme credits, and the MCP registration line (not registered by default).",
    props: {},
    run: async (db) => ({
      name: PRODUCT.name, tagline: PRODUCT.tagline, version: pkg.version,
      db: { path: db.filename, size: fileSize(db.filename) + fileSize(`${db.filename}-wal`) },
      mcp_line: (await import("./mcp")).registerCommand(),
      themes: themeCredits(),
    }),
  },
  {
    name: "actors.list", tool: "actors_list", summary: "Everyone who has written to the board: actor, last write and number of writes (from history).",
    props: {},
    run: (db) => ({ actors: actors(db) }),
  },
  {
    name: "backup.create", summary: "Back up the database (VACUUM INTO) into the backups folder (setting data.backup_dir).",
    props: {}, write: true, noTx: true,
    run: (db, _a, ctx) => {
      const b = vacuumInto(db, "backup");
      logEvent(db, ctx, {}, `backup ${b.name}`);
      return { backup: b };
    },
  },
  {
    name: "backup.list", summary: "Backups in the backups folder, newest first.",
    props: {},
    run: (db) => listBackups(db),
  },
  {
    name: "backup.restore", summary: "Replace the board with a backup. Takes a safety backup first; needs confirm=true.",
    props: { name: { type: "string", description: "backup file name (backup list)" }, confirm: { type: "boolean", description: "true to really replace the board" } },
    required: ["name"], positional: ["name"], write: true, noTx: true,
    run: (db, a, ctx) => {
      if (a.confirm !== true) throw new BoardError("restore replaces the whole board: pass confirm=true", "invalid", `${PRODUCT.cli} backup restore ${a.name} --confirm`);
      return restoreBackup(db, ctx, a.name);
    },
  },
  {
    name: "export", summary: "The board as JSON: tables, tags, items (with tags) and non-default settings.",
    props: {},
    run: (db) => exportBoard(db),
  },
  {
    name: "import.json", summary: "Import an export: upserts tables and tags by name, items by key (else table + title), settings by key. Dry run unless apply=true.",
    props: { data: { type: "string", description: "the export JSON (as text)" }, apply: { type: "boolean", description: "true to write; default is a dry run that returns the diff" } },
    required: ["data"], positional: ["data"], write: true,
    run: (db, a, ctx) => {
      let data: unknown;
      try { data = JSON.parse(a.data); } catch { throw new BoardError("data is not valid JSON", "invalid", `pass the output of ${PRODUCT.cli} export`); }
      return importBoard(db, ctx, data, a.apply === true);
    },
  },
];

export async function handle(): Promise<Response | null> {
  return null;
}
