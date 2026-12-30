// Board layouts (docs/board-layouts.md): each viewer arranges the Board's widgets their own way. The server is
// stateless: a layout is rows in this module's own tables, stored as a diff from the default preset (public/layout-core.js)
// per user and breakpoint. Every save keeps a version (undo, restore); named presets snapshot all three breakpoints and
// can be shared with another user, who reads them and copies one into their own layout. A user writes only their own
// rows: the owner's (the board page, the owner's terminal) or a pane's own.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, UI, type Ctx } from "./store";
import { fromBrowserUi } from "./gate";
import "./public/layout-core.js";

type Diff = Record<string, Record<string, unknown>>;
interface Placement { id: string; x: number; y: number; w: number; h: number; hidden: boolean; settings?: Record<string, unknown> }
const L = (globalThis as any).LayoutCore as {
  BREAKPOINTS: { id: string; label: string; columns: number; max: number }[];
  BP: Record<string, { id: string; label: string; columns: number }>;
  WIDGETS: { id: string; title: string; summary: string }[];
  defaults: (bp: string, base?: Placement[]) => Placement[];
  merge: (defs: Placement[], d: Diff, columns: number) => Placement[];
  check: (input: unknown, bp: string, defs: Placement[]) => { diff: Diff; placements: Placement[] };
  order: (ps: Placement[]) => Placement[];
  changes: (d: Diff) => number;
};
const BPS = L.BREAKPOINTS.map((b) => b.id);
const KEEP_VERSIONS = 100;

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS layouts (user TEXT NOT NULL, breakpoint TEXT NOT NULL, diff TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL, PRIMARY KEY (user, breakpoint));
    CREATE TABLE IF NOT EXISTS layout_versions (id INTEGER PRIMARY KEY, user TEXT NOT NULL, breakpoint TEXT NOT NULL, diff TEXT NOT NULL,
      at INTEGER NOT NULL, actor TEXT NOT NULL, what TEXT NOT NULL, base INTEGER);
    CREATE INDEX IF NOT EXISTS layout_versions_by_user ON layout_versions (user, breakpoint, id);
    CREATE TABLE IF NOT EXISTS layout_presets (id INTEGER PRIMARY KEY, user TEXT NOT NULL, name TEXT NOT NULL, diffs TEXT NOT NULL,
      at INTEGER NOT NULL, UNIQUE (user, name));
    CREATE TABLE IF NOT EXISTS layout_preset_shares (preset_id INTEGER NOT NULL, with_user TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (preset_id, with_user));`);
}

const now = () => Math.floor(Date.now() / 1000);
const parse = (s: string | null | undefined): Diff => { try { const o = JSON.parse(s ?? "{}"); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; } };

/** Whose layout a caller reads and writes: the owner (the board page, the owner's terminal), else the pane's own (an allow rule run as the owner too). */
export function userOf(ctx: Ctx): string {
  if (ctx.role === "owner" && !ctx.granted) return "owner";
  const pane = ctx.actor.includes(":") ? ctx.actor.slice(ctx.actor.indexOf(":") + 1) : ctx.actor;
  return `pane:${pane}`;
}
/** A write names no other user: someone else's layout is theirs to change. */
function own(ctx: Ctx, user?: string): string {
  const me = userOf(ctx);
  if (user && user !== me) throw new BoardError(`a layout is its user's own: you are ${me}, not ${user}`, "forbidden", `drop --user; to give ${user} a layout, save a preset and share it: chaos layout preset share <name> ${user}`);
  return me;
}
function bpOf(v: unknown): string {
  const s = String(v ?? "");
  if (!BPS.includes(s)) throw new BoardError(`breakpoint must be one of ${BPS.join(", ")}; got "${s}"`, "invalid", "e.g. --breakpoint desktop");
  return s;
}
function diffIn(v: unknown): unknown {
  if (typeof v !== "string") return v ?? {};
  try { return JSON.parse(v); } catch { throw new BoardError("the layout must be JSON", "invalid", `e.g. --diff '{"goals":{"y":0},"panes":{"hidden":true}}'`); }
}

const diffOf = (db: Database, user: string, bp: string): { diff: Diff; updated_at: number | null } => {
  const r = db.query<{ diff: string; updated_at: number }, [string, string]>("SELECT diff, updated_at FROM layouts WHERE user = ? AND breakpoint = ?").get(user, bp);
  return { diff: parse(r?.diff), updated_at: r?.updated_at ?? null };
};
/** The defaults a user's breakpoint is folded against: the phone's follow that user's own desktop order. */
function defsFor(db: Database, user: string, bp: string): Placement[] {
  if (L.BP[bp].columns >= 12) return L.defaults(bp);
  const desk = L.merge(L.defaults("desktop"), diffOf(db, user, "desktop").diff, L.BP.desktop.columns);
  return L.defaults(bp, desk);
}

/** One breakpoint of a user's layout, resolved: every widget placed, with what is custom about it. */
export function layoutOf(db: Database, user: string, bp: string) {
  ensure(db);
  const { diff, updated_at } = diffOf(db, user, bp);
  const placements = L.merge(defsFor(db, user, bp), diff, L.BP[bp].columns);
  const titles = new Map(L.WIDGETS.map((w) => [w.id, w.title]));
  return {
    user, breakpoint: bp, columns: L.BP[bp].columns, custom: L.changes(diff) > 0, changes: L.changes(diff), updated_at, diff,
    placements: L.order(placements).map((p) => ({ ...p, title: titles.get(p.id) ?? p.id, changed: !!diff[p.id] })),
  };
}

function write(db: Database, ctx: Ctx, user: string, bp: string, d: Diff, what: string, base: number | null = null) {
  const t = now(), text = JSON.stringify(d);
  if (L.changes(d)) db.run("INSERT INTO layouts (user, breakpoint, diff, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user, breakpoint) DO UPDATE SET diff = excluded.diff, updated_at = excluded.updated_at, updated_by = excluded.updated_by", [user, bp, text, t, ctx.actor]);
  else db.run("DELETE FROM layouts WHERE user = ? AND breakpoint = ?", [user, bp]);
  const v = db.run("INSERT INTO layout_versions (user, breakpoint, diff, at, actor, what, base) VALUES (?, ?, ?, ?, ?, ?, ?)", [user, bp, text, t, ctx.actor, what, base]);
  db.run("DELETE FROM layout_versions WHERE user = ? AND breakpoint = ? AND id <= (SELECT id FROM layout_versions WHERE user = ? AND breakpoint = ? ORDER BY id DESC LIMIT 1 OFFSET ?)", [user, bp, user, bp, KEEP_VERSIONS]);
  return Number(v.lastInsertRowid);
}

export function save(db: Database, ctx: Ctx, a: { breakpoint: string; diff: unknown; user?: string }, what = "save") {
  ensure(db);
  const user = own(ctx, a.user), bp = bpOf(a.breakpoint);
  let d: Diff;
  try { d = L.check(diffIn(a.diff), bp, defsFor(db, user, bp)).diff; } catch (e) { if (e instanceof BoardError) throw e; throw new BoardError((e as Error).message, "invalid", "chaos layout show --json lists the widgets and their places"); }
  const version = write(db, ctx, user, bp, d, what);
  return { version, ...layoutOf(db, user, bp) };
}

export function reset(db: Database, ctx: Ctx, a: { breakpoint?: string; user?: string }) {
  ensure(db);
  const user = own(ctx, a.user);
  const bps = a.breakpoint ? [bpOf(a.breakpoint)] : BPS;
  return { user, reset: bps.filter((bp) => { if (!L.changes(diffOf(db, user, bp).diff)) return false; write(db, ctx, user, bp, {}, "reset"); return true; }) };
}

interface Version { id: number; user: string; breakpoint: string; diff: string; at: number; actor: string; what: string; base: number | null }
export function history(db: Database, user: string, bp: string, limit = 20) {
  ensure(db);
  return db.query<Version, [string, string, number]>("SELECT * FROM layout_versions WHERE user = ? AND breakpoint = ? ORDER BY id DESC LIMIT ?").all(user, bp, limit)
    .map((v, i) => ({ version: v.id, at: v.at, actor: v.actor, what: v.what, changes: L.changes(parse(v.diff)), current: i === 0 }));
}

/** Put a past version back, as a new version (so it can be undone in turn). */
export function restore(db: Database, ctx: Ctx, a: { version: number }) {
  ensure(db);
  const me = userOf(ctx);
  const v = db.query<Version, [number]>("SELECT * FROM layout_versions WHERE id = ?").get(a.version);
  if (!v) throw new BoardError(`no layout version ${a.version}`, "not_found", "chaos layout history lists them");
  if (v.user !== me) throw new BoardError(`version ${a.version} is ${v.user}'s layout, not yours`, "forbidden", "chaos layout history lists your own");
  const d = L.check(parse(v.diff), v.breakpoint, defsFor(db, me, v.breakpoint)).diff;
  return { version: write(db, ctx, me, v.breakpoint, d, `restore v${v.id}`, v.id), ...layoutOf(db, me, v.breakpoint) };
}

/**
 * Undo the last change on a breakpoint: back to the version before it. Undoing again keeps walking back (an undo row
 * remembers which version it went back to); at the start of the history the default is the last step.
 */
export function undo(db: Database, ctx: Ctx, a: { breakpoint: string }) {
  ensure(db);
  const user = userOf(ctx), bp = bpOf(a.breakpoint);
  const cur = db.query<Version, [string, string]>("SELECT * FROM layout_versions WHERE user = ? AND breakpoint = ? ORDER BY id DESC LIMIT 1").get(user, bp);
  if (!cur) throw new BoardError("nothing to undo: this layout has no saved change", "invalid", "chaos layout history");
  const from = cur.what === "undo" && cur.base != null ? cur.base : cur.id;
  const prev = db.query<Version, [string, string, number]>("SELECT * FROM layout_versions WHERE user = ? AND breakpoint = ? AND id < ? ORDER BY id DESC LIMIT 1").get(user, bp, from);
  if (!prev && !L.changes(diffOf(db, user, bp).diff)) throw new BoardError("nothing to undo: this layout is the default", "invalid", "chaos layout history");
  const d = prev ? L.check(parse(prev.diff), bp, defsFor(db, user, bp)).diff : {};
  return { version: write(db, ctx, user, bp, d, "undo", prev?.id ?? 0), went_back_to: prev?.id ?? "default", ...layoutOf(db, user, bp) };
}

// ---- presets ----
interface Preset { id: number; user: string; name: string; diffs: string; at: number }
function nameIn(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s || s.length > 40 || /[\u0000-\u001f\u007f]/.test(s)) throw new BoardError("a preset name is 1 to 40 characters, one line", "invalid", 'e.g. chaos layout preset save "focus mode"');
  return s;
}
/** Who a preset can be shared with: the owner, or a pane the board knows. */
function userIn(db: Database, v: unknown): string {
  const s = String(v ?? "").trim();
  if (s === "owner") return s;
  const pane = s.replace(/^pane:/, "");
  if (pane && db.query("SELECT 1 FROM panes WHERE name = ?").get(pane)) return `pane:${pane}`;
  throw new BoardError(`no user "${s}": the owner, or a pane on the board`, "not_found", "share with: owner, or pane:<name> (chaos panes)");
}
const presetOf = (db: Database, user: string, name: string) => db.query<Preset, [string, string]>("SELECT * FROM layout_presets WHERE user = ? AND name = ?").get(user, name);

export function presetList(db: Database, user: string) {
  ensure(db);
  const shares = db.query<{ with_user: string }, [number]>("SELECT with_user FROM layout_preset_shares WHERE preset_id = ? ORDER BY with_user");
  const mine = db.query<Preset, [string]>("SELECT * FROM layout_presets WHERE user = ? ORDER BY name").all(user)
    .map((p) => ({ name: p.name, from: null as string | null, at: p.at, shared_with: shares.all(p.id).map((s) => s.with_user) }));
  const shared = db.query<Preset & { shared_at: number }, [string]>("SELECT p.*, s.at AS shared_at FROM layout_preset_shares s JOIN layout_presets p ON p.id = s.preset_id WHERE s.with_user = ? ORDER BY p.user, p.name").all(user)
    .map((p) => ({ name: p.name, from: p.user, at: p.shared_at, shared_with: [] as string[] }));
  return [...mine, ...shared];
}

export function presetSave(db: Database, ctx: Ctx, a: { name: string }) {
  ensure(db);
  const user = userOf(ctx), name = nameIn(a.name);
  const diffs = Object.fromEntries(BPS.map((bp) => [bp, diffOf(db, user, bp).diff]));
  db.run("INSERT INTO layout_presets (user, name, diffs, at) VALUES (?, ?, ?, ?) ON CONFLICT (user, name) DO UPDATE SET diffs = excluded.diffs, at = excluded.at", [user, name, JSON.stringify(diffs), now()]);
  return { user, name, changes: Object.fromEntries(BPS.map((bp) => [bp, L.changes(diffs[bp])])) };
}

/** Switch to a preset: your own, or one shared with you (--from its user). Each breakpoint becomes the preset's. */
export function presetUse(db: Database, ctx: Ctx, a: { name: string; from?: string }) {
  ensure(db);
  const user = userOf(ctx), name = nameIn(a.name);
  const p = a.from && a.from !== user
    ? db.query<Preset, [string, string, string]>("SELECT p.* FROM layout_presets p JOIN layout_preset_shares s ON s.preset_id = p.id WHERE p.user = ? AND p.name = ? AND s.with_user = ?").get(a.from, name, user)
    : presetOf(db, user, name);
  if (!p) throw new BoardError(`no preset "${name}"${a.from ? ` shared with you by ${a.from}` : ""}`, "not_found", "chaos layout preset list");
  const diffs = parse(p.diffs) as Record<string, Diff>;
  // Desktop first: the phone's defaults follow the desktop order.
  for (const bp of ["desktop", ...BPS.filter((b) => b !== "desktop")]) {
    const d = L.check(diffs[bp] ?? {}, bp, defsFor(db, user, bp)).diff;
    write(db, ctx, user, bp, d, `preset ${p.user === user ? name : `${name} from ${p.user}`}`);
  }
  return { user, used: name, from: p.user === user ? null : p.user, layouts: BPS.map((bp) => ({ breakpoint: bp, changes: L.changes(diffOf(db, user, bp).diff) })) };
}

export function presetShare(db: Database, ctx: Ctx, a: { name: string; with: string }) {
  ensure(db);
  const user = userOf(ctx), name = nameIn(a.name), to = userIn(db, a.with);
  if (to === user) throw new BoardError("that is you: a preset is already yours", "invalid", "share with another user");
  const p = presetOf(db, user, name);
  if (!p) throw new BoardError(`no preset "${name}" of yours`, "not_found", "chaos layout preset list");
  db.run("INSERT INTO layout_preset_shares (preset_id, with_user, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [p.id, to, now()]);
  return { name, shared_with: to, use: `chaos layout preset use "${name}" --from ${user}` };
}

export function presetDelete(db: Database, ctx: Ctx, a: { name: string }) {
  ensure(db);
  const p = presetOf(db, userOf(ctx), nameIn(a.name));
  if (!p) throw new BoardError(`no preset "${a.name}" of yours`, "not_found", "chaos layout preset list");
  db.run("DELETE FROM layout_preset_shares WHERE preset_id = ?", [p.id]);
  db.run("DELETE FROM layout_presets WHERE id = ?", [p.id]);
  return { deleted: p.name };
}

/** Everything the page reads in one go: every breakpoint resolved, the presets and the catalogue. */
export function pageState(db: Database, user: string) {
  return { user, layouts: Object.fromEntries(BPS.map((bp) => [bp, layoutOf(db, user, bp)])), presets: presetList(db, user), widgets: L.WIDGETS };
}

const BP_PROP = { type: "string" as const, description: "desktop (1440 px and wider), laptop, or phone (under 720 px)", enum: BPS };
const USER_PROP = { type: "string" as const, description: "whose layout: owner, or pane:<name> (default: yours)" };

export const COMMANDS: Command[] = [
  {
    name: "layout.list", summary: "Your Board layouts: each breakpoint (desktop, laptop, phone) custom or default, with how many widgets it changes, and your presets (and those shared with you).",
    props: { user: USER_PROP },
    run: (db, a, ctx) => {
      const user = a.user ?? userOf(ctx);
      return { user, layouts: BPS.map((bp) => { const l = layoutOf(db, user, bp); return { breakpoint: bp, custom: l.custom, changes: l.changes, updated_at: l.updated_at }; }), presets: presetList(db, user) };
    },
  },
  {
    name: "layout.show", summary: "One Board layout resolved: every widget's place (x, y, w, h on the breakpoint's grid), hidden or not, and what is custom. Default breakpoint: desktop.",
    props: { breakpoint: BP_PROP, user: USER_PROP }, positional: ["breakpoint"],
    run: (db, a, ctx) => layoutOf(db, a.user ?? userOf(ctx), bpOf(a.breakpoint ?? "desktop")),
  },
  {
    name: "layout.save", summary: "Save your Board layout for a breakpoint, as a diff from the default preset: {widget: {x, y, w, h, hidden, settings}}. Sizes are clamped to each widget's min and max; a field equal to the default is dropped.",
    props: { breakpoint: BP_PROP, diff: { type: "object", description: 'JSON, e.g. {"goals":{"y":0},"panes":{"hidden":true}}' }, user: USER_PROP },
    required: ["breakpoint", "diff"], positional: ["breakpoint"], write: true,
    run: (db, a, ctx) => save(db, ctx, a),
  },
  {
    name: "layout.reset", summary: "Reset your Board layout to the default preset: one breakpoint, or all three. Kept in the history, so undo brings it back.",
    props: { breakpoint: BP_PROP, user: USER_PROP }, positional: ["breakpoint"], write: true,
    run: (db, a, ctx) => reset(db, ctx, a),
  },
  {
    name: "layout.history", summary: "Your layout's versions on a breakpoint, newest first: when, who, what (save, reset, undo, restore, preset) and how many widgets each changes.",
    props: { breakpoint: BP_PROP, limit: { type: "integer", description: "how many (default 20)" } }, positional: ["breakpoint"],
    run: (db, a, ctx) => ({ user: userOf(ctx), breakpoint: bpOf(a.breakpoint ?? "desktop"), versions: history(db, userOf(ctx), bpOf(a.breakpoint ?? "desktop"), Math.max(1, Math.min(100, a.limit ?? 20))) }),
  },
  {
    name: "layout.undo", summary: "Undo your last layout change on a breakpoint; again to keep going back.",
    props: { breakpoint: BP_PROP }, positional: ["breakpoint"], write: true,
    run: (db, a, ctx) => undo(db, ctx, { breakpoint: a.breakpoint ?? "desktop" }),
  },
  {
    name: "layout.restore", summary: "Put a past version of your layout back (chaos layout history lists them); itself a new version.",
    props: { version: { type: "integer", description: "the version id" } }, required: ["version"], positional: ["version"], write: true,
    run: (db, a, ctx) => restore(db, ctx, a),
  },
  {
    name: "layout.preset.list", summary: "Your layout presets, and presets other users shared with you (with who shared them).",
    props: {},
    run: (db, _a, ctx) => ({ user: userOf(ctx), presets: presetList(db, userOf(ctx)) }),
  },
  {
    name: "layout.preset.save", summary: "Save your current layouts (all three breakpoints) as a named preset; the same name again replaces it.",
    props: { name: { type: "string", description: "1 to 40 characters" } }, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => presetSave(db, ctx, a),
  },
  {
    name: "layout.preset.use", summary: "Switch your layouts to a preset: yours, or one shared with you (--from its user). Undo goes back per breakpoint.",
    props: { name: { type: "string", description: "the preset's name" }, from: { type: "string", description: "who shared it (owner or pane:<name>)" } }, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => presetUse(db, ctx, a),
  },
  {
    name: "layout.preset.share", summary: "Share one of your presets with another user (the owner, or pane:<name>); they see it in their preset list and can switch to it. Their own layout stays theirs.",
    props: { name: { type: "string", description: "your preset's name" }, with: { type: "string", description: "owner, or pane:<name>" } }, required: ["name", "with"], positional: ["name", "with"], write: true,
    run: (db, a, ctx) => presetShare(db, ctx, a),
  },
  {
    name: "layout.preset.delete", summary: "Delete one of your presets (and its shares).",
    props: { name: { type: "string", description: "your preset's name" } }, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => presetDelete(db, ctx, a),
  },
];

/** The layout writes a preview (CHAOS_PREVIEW=1) still takes: they touch only this module's tables. */
export const PREVIEW_WRITES = new Set(COMMANDS.filter((c) => c.write).map((c) => c.name));

/**
 * GET /api/layouts: the viewer's layouts (every breakpoint), presets and the widget catalogue.
 * PUT /api/layouts {breakpoint, diff}: save one breakpoint. The board page is the owner (signed-in viewers later).
 */
export async function handle(db: Database, url: URL, req?: Request): Promise<Response | null> {
  if (url.pathname !== "/api/layouts") return null;
  const ctx: Ctx = req && fromBrowserUi(req) ? { ...UI, browser: true } : UI;
  try {
    if (req?.method === "PUT") {
      const body = (await req.json()) as { breakpoint?: string; diff?: unknown };
      let out: unknown;
      db.transaction(() => { out = save(db, ctx, { breakpoint: String(body.breakpoint ?? ""), diff: body.diff ?? {} }); })();
      return Response.json({ ok: true, result: out });
    }
    if (req && req.method !== "GET" && req.method !== "HEAD") return Response.json({ error: "GET or PUT", code: "invalid" }, { status: 405 });
    ensure(db);
    return Response.json(pageState(db, userOf(ctx)), { headers: { "cache-control": "no-cache" } });
  } catch (e) {
    const be = e instanceof BoardError ? e : null;
    return Response.json({ error: be?.message ?? String(e), code: be?.code ?? "invalid", fix: be?.fix }, { status: be?.code === "forbidden" ? 403 : 400 });
  }
}
