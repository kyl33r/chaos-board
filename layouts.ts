// Board layouts (docs/board-layouts.md): where each viewer puts the Board's cards (cards.ts). The server is stateless: a
// layout is rows in this module's tables, stored per user and breakpoint as a diff from the cards' default places
// (public/layout-core.js). The page saves as you go; every save keeps a version (undo, restore) in this module's own
// table, not in the ledger, since a layout is the viewer's display state. Named presets snapshot all three breakpoints
// and can be shared with another user, who copies one into their own layout. A user writes only their own layout. The
// CLI's card move, resize, hide and unhide edit the caller's layout too, and are ledger rows (kind card).
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, UI, type Ctx } from "./store";
import { callerOf } from "./http-gate";
import { cardNamed, cardsFor, record, userOf, handle as cardsHandle, COMMANDS as CARD_COMMANDS, type Card } from "./cards";
import "./public/layout-core.js";

export { userOf };
type Diff = Record<string, Record<string, unknown>>;
interface Placement { id: string; x: number; y: number; w: number; h: number; hidden: boolean; min?: { w: number; h: number }; max?: { w: number; h: number }; settings?: Record<string, unknown> }
const L = (globalThis as any).LayoutCore as {
  BREAKPOINTS: { id: string; label: string; columns: number; max: number }[];
  BP: Record<string, { id: string; label: string; columns: number }>;
  defaults: (bp: string, cards: Card[], base?: Placement[]) => Placement[];
  merge: (defs: Placement[], d: Diff, columns: number) => Placement[];
  check: (input: unknown, bp: string, defs: Placement[]) => { diff: Diff; placements: Placement[] };
  fromPlacements: (list: unknown, bp: string, defs: Placement[]) => { diff: Diff; placements: Placement[] };
  move: (ps: Placement[], key: string, to: { before?: string; x?: number; y?: number }, columns: number) => Placement[];
  diff: (defs: Placement[], ps: Placement[]) => Diff;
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
function jsonIn(v: unknown, what: string): unknown {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { throw new BoardError(`${what} must be JSON`, "invalid", `e.g. --diff '{"goals":{"y":0},"panes":{"hidden":true}}'`); }
}
const invalid = (e: unknown) => (e instanceof BoardError ? e : new BoardError((e as Error).message, "invalid", "chaos layout show --json lists the cards and their places"));

const diffOf = (db: Database, user: string, bp: string): { diff: Diff; updated_at: number | null } => {
  const r = db.query<{ diff: string; updated_at: number }, [string, string]>("SELECT diff, updated_at FROM layouts WHERE user = ? AND breakpoint = ?").get(user, bp);
  return { diff: parse(r?.diff), updated_at: r?.updated_at ?? null };
};
/** The defaults a user's breakpoint is folded against: the cards they see at their default places; the phone's follow that user's own desktop order. */
function defsFor(db: Database, user: string, bp: string, cards = cardsFor(db, user)): Placement[] {
  ensure(db);
  if (L.BP[bp].columns >= 12) return L.defaults(bp, cards);
  const desk = L.merge(L.defaults("desktop", cards), diffOf(db, user, "desktop").diff, L.BP.desktop.columns);
  return L.defaults(bp, cards, desk);
}

/** One breakpoint of a user's layout, resolved: every card they see placed, with what is custom about it. */
export function layoutOf(db: Database, user: string, bp: string) {
  ensure(db);
  const cards = cardsFor(db, user);
  const { diff, updated_at } = diffOf(db, user, bp);
  const placements = L.merge(defsFor(db, user, bp, cards), diff, L.BP[bp].columns);
  const byKey = new Map(cards.map((c) => [c.key, c]));
  const live = Object.keys(diff).filter((k) => byKey.has(k)).length;
  return {
    user, breakpoint: bp, columns: L.BP[bp].columns, custom: live > 0, changes: live, updated_at, diff,
    placements: L.order(placements).map((p) => ({ ...p, title: byKey.get(p.id)?.title ?? p.id, kind: byKey.get(p.id)?.kind ?? "", changed: !!diff[p.id] })),
  };
}

function write(db: Database, ctx: Ctx, user: string, bp: string, d: Diff, what: string, base: number | null = null) {
  ensure(db);
  const t = now(), text = JSON.stringify(d);
  if (L.changes(d)) db.run("INSERT INTO layouts (user, breakpoint, diff, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user, breakpoint) DO UPDATE SET diff = excluded.diff, updated_at = excluded.updated_at, updated_by = excluded.updated_by", [user, bp, text, t, ctx.actor]);
  else db.run("DELETE FROM layouts WHERE user = ? AND breakpoint = ?", [user, bp]);
  const v = db.run("INSERT INTO layout_versions (user, breakpoint, diff, at, actor, what, base) VALUES (?, ?, ?, ?, ?, ?, ?)", [user, bp, text, t, ctx.actor, what, base]);
  db.run("DELETE FROM layout_versions WHERE user = ? AND breakpoint = ? AND id <= (SELECT id FROM layout_versions WHERE user = ? AND breakpoint = ? ORDER BY id DESC LIMIT 1 OFFSET ?)", [user, bp, user, bp, KEEP_VERSIONS]);
  return Number(v.lastInsertRowid);
}

/**
 * Save a breakpoint: a diff ({key: {x, y, w, h, hidden}}), or the whole layout as the page's grid has it
 * (`placements`: [{id, x, y, w, h, hidden}]). An unchanged layout writes no version.
 */
export function save(db: Database, ctx: Ctx, a: { breakpoint: string; diff?: unknown; placements?: unknown; user?: string }, what = "save") {
  ensure(db);
  const user = own(ctx, a.user), bp = bpOf(a.breakpoint);
  const defs = defsFor(db, user, bp);
  let d: Diff;
  try { d = a.placements != null ? L.fromPlacements(jsonIn(a.placements, "placements"), bp, defs).diff : L.check(jsonIn(a.diff ?? {}, "the layout"), bp, defs).diff; } catch (e) { throw invalid(e); }
  const same = JSON.stringify(d) === JSON.stringify(diffOf(db, user, bp).diff);
  const version = same ? null : write(db, ctx, user, bp, d, what);
  return { version, saved: !same, ...layoutOf(db, user, bp) };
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

/** A stored diff checked against the cards as they are now: a card since removed drops out. */
function current(db: Database, user: string, bp: string, d: Diff): Diff {
  const defs = defsFor(db, user, bp);
  const keys = new Set(defs.map((p) => p.id));
  return L.check(Object.fromEntries(Object.entries(d).filter(([k]) => keys.has(k))), bp, defs).diff;
}

/** Put a past version back, as a new version (so it can be undone in turn). */
export function restore(db: Database, ctx: Ctx, a: { version: number }) {
  ensure(db);
  const me = userOf(ctx);
  const v = db.query<Version, [number]>("SELECT * FROM layout_versions WHERE id = ?").get(a.version);
  if (!v) throw new BoardError(`no layout version ${a.version}`, "not_found", "chaos layout history lists them");
  if (v.user !== me) throw new BoardError(`version ${a.version} is ${v.user}'s layout, not yours`, "forbidden", "chaos layout history lists your own");
  return { version: write(db, ctx, me, v.breakpoint, current(db, me, v.breakpoint, parse(v.diff)), `restore v${v.id}`, v.id), ...layoutOf(db, me, v.breakpoint) };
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
  const d = prev ? current(db, user, bp, parse(prev.diff)) : {};
  return { version: write(db, ctx, user, bp, d, "undo", prev?.id ?? 0), went_back_to: prev?.id ?? "default", ...layoutOf(db, user, bp) };
}

// ---- the CLI's card placement verbs: the caller's own layout, each a ledger row ----

function place(db: Database, ctx: Ctx, a: { card: string; breakpoint?: string }, change: (ps: Placement[], c: Card, cols: number) => Placement[], said: (c: Card, bp: string) => string) {
  const user = userOf(ctx), bp = bpOf(a.breakpoint ?? "desktop"), c = cardNamed(db, a.card);
  const cards = cardsFor(db, user);
  if (!cards.some((x) => x.key === c.key)) throw new BoardError(`card ${c.key} isn't on your Board (it is for ${c.audience})`, "not_found", "chaos card list");
  const defs = defsFor(db, user, bp, cards);
  let d: Diff;
  try { d = L.check(L.diff(defs, change(L.merge(defs, diffOf(db, user, bp).diff, L.BP[bp].columns), c, L.BP[bp].columns)), bp, defs).diff; } catch (e) { throw invalid(e); }
  const version = write(db, ctx, user, bp, d, said(c, bp));
  const row = record(db, ctx, { title: `card: ${said(c, bp)}`, chosen: `${said(c, bp)} in ${user}'s ${bp} layout`, card: c });
  return { version, decision: row.id, ...layoutOf(db, user, bp) };
}
function cellIn(v: unknown): { x: number; y: number } {
  const m = /^(\d{1,2})\s*,\s*(\d{1,3})$/.exec(String(v ?? "").trim());
  if (!m) throw new BoardError(`--to is x,y in grid cells (x from 0 to 11); got "${v}"`, "invalid", "e.g. --to 0,0 (top left)");
  return { x: Number(m[1]), y: Number(m[2]) };
}
function sizeIn(v: unknown): { w: number; h: number } {
  const m = /^(\d{1,2})\s*[x×]\s*(\d{1,2})$/i.exec(String(v ?? "").trim());
  if (!m) throw new BoardError(`the size is WxH in grid cells, e.g. 4x5; got "${v}"`, "invalid", "chaos card kinds gives each kind's min and max");
  return { w: Number(m[1]), h: Number(m[2]) };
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
  for (const bp of ["desktop", ...BPS.filter((b) => b !== "desktop")]) write(db, ctx, user, bp, current(db, user, bp, diffs[bp] ?? {}), `preset ${p.user === user ? name : `${name} from ${p.user}`}`);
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

/** Everything the page reads in one go: the cards the viewer sees, every breakpoint resolved, and the presets. */
export function pageState(db: Database, user: string) {
  ensure(db);
  return { user, cards: cardsFor(db, user), layouts: Object.fromEntries(BPS.map((bp) => [bp, layoutOf(db, user, bp)])), presets: presetList(db, user) };
}

const BP_PROP = { type: "string" as const, description: "desktop (1440 px and wider), laptop, or phone (under 720 px); default desktop", enum: BPS };
const USER_PROP = { type: "string" as const, description: "whose layout: owner, or pane:<name> (default: yours)" };
const CARD_PROP = { type: "string" as const, description: "the card's id or key (chaos card list)" };

export const COMMANDS: Command[] = [
  ...CARD_COMMANDS,
  {
    name: "card.move", summary: "Move a card in your Board layout: --before <card> (it takes that card's place and the rest make room) or --to x,y (grid cells). A ledger row (kind card).",
    props: { card: CARD_PROP, before: { type: "string", description: "the card it goes before (id or key)" }, to: { type: "string", description: "x,y in grid cells, x from 0 to 11, e.g. 0,0" }, breakpoint: BP_PROP },
    required: ["card"], positional: ["card"], write: true,
    run: (db, a, ctx) => {
      if (!a.before === !a.to) throw new BoardError("card move takes --before <card> or --to x,y", "invalid", "e.g. chaos card move goals --before compute");
      const target = a.before ? cardNamed(db, a.before) : null;
      return place(db, ctx, a, (ps, c, cols) => L.move(ps, c.key, target ? { before: target.key } : cellIn(a.to), cols), (c, bp) => target ? `moved "${c.title}" before "${target.title}" (${bp})` : `moved "${c.title}" to ${a.to} (${bp})`);
    },
  },
  {
    name: "card.resize", summary: "Resize a card in your Board layout to WxH grid cells (within its kind's min and max). A ledger row (kind card).",
    props: { card: CARD_PROP, size: { type: "string", description: "WxH in grid cells, e.g. 6x5" }, breakpoint: BP_PROP },
    required: ["card", "size"], positional: ["card", "size"], write: true,
    run: (db, a, ctx) => {
      const s = sizeIn(a.size);
      return place(db, ctx, a, (ps, c, cols) => { const me = ps.find((p) => p.id === c.key)!; return L.move(ps.map((p) => (p.id === c.key ? { ...p, w: s.w, h: s.h } : p)), c.key, { x: me.x, y: me.y }, cols); }, (c, bp) => `resized "${c.title}" to ${a.size} (${bp})`);
    },
  },
  {
    name: "card.hide", summary: "Hide a card in your Board layout (it stays in the catalogue; chaos card unhide brings it back). A ledger row (kind card).",
    props: { card: CARD_PROP, breakpoint: BP_PROP }, required: ["card"], positional: ["card"], write: true,
    run: (db, a, ctx) => place(db, ctx, a, (ps, c) => ps.map((p) => (p.id === c.key ? { ...p, hidden: true } : p)), (c, bp) => `hid "${c.title}" (${bp})`),
  },
  {
    name: "card.unhide", summary: "Show a hidden card again in your Board layout, at its last place. A ledger row (kind card).",
    props: { card: CARD_PROP, breakpoint: BP_PROP }, required: ["card"], positional: ["card"], write: true,
    run: (db, a, ctx) => place(db, ctx, a, (ps, c, cols) => { const me = ps.find((p) => p.id === c.key)!; return L.move(ps, c.key, { x: me.x, y: me.y }, cols); }, (c, bp) => `showed "${c.title}" again (${bp})`),
  },
  {
    name: "layout.list", summary: "Your Board layouts: each breakpoint (desktop, laptop, phone) custom or default, with how many cards it places differently, and your presets (and those shared with you).",
    props: { user: USER_PROP },
    run: (db, a, ctx) => {
      const user = a.user ?? userOf(ctx);
      return { user, layouts: BPS.map((bp) => { const l = layoutOf(db, user, bp); return { breakpoint: bp, custom: l.custom, changes: l.changes, updated_at: l.updated_at }; }), presets: presetList(db, user) };
    },
  },
  {
    name: "layout.show", summary: "One Board layout resolved: every card's place (x, y, w, h on the breakpoint's grid), hidden or not, and what is custom.",
    props: { breakpoint: BP_PROP, user: USER_PROP }, positional: ["breakpoint"],
    run: (db, a, ctx) => layoutOf(db, a.user ?? userOf(ctx), bpOf(a.breakpoint ?? "desktop")),
  },
  {
    name: "layout.save", summary: "Save your Board layout for a breakpoint: a diff from the cards' default places, {card key: {x, y, w, h, hidden, settings}}, or the whole layout as placements [{id, x, y, w, h, hidden}]. Sizes are clamped to each card's min and max; places are packed; a field equal to the default is dropped. The page saves this way as you drag.",
    props: { breakpoint: BP_PROP, diff: { type: "object", description: 'JSON, e.g. {"goals":{"y":0},"panes":{"hidden":true}}' }, placements: { type: "string", description: "JSON list of {id, x, y, w, h, hidden}: the whole layout (instead of --diff)" }, user: USER_PROP },
    required: ["breakpoint"], positional: ["breakpoint"], write: true,
    run: (db, a, ctx) => save(db, ctx, a),
  },
  {
    name: "layout.reset", summary: "Reset your Board layout to the cards' default places: one breakpoint, or all three. Kept in the history, so undo brings it back.",
    props: { breakpoint: BP_PROP, user: USER_PROP }, positional: ["breakpoint"], write: true,
    run: (db, a, ctx) => reset(db, ctx, a),
  },
  {
    name: "layout.history", summary: "Your layout's versions on a breakpoint, newest first: when, who, what (save, reset, undo, restore, preset, a card move) and how many cards each places differently.",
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

/** The writes a preview (CHAOS_PREVIEW=1) still takes: cards and layouts, which touch only their own tables and the copy's ledger. */
export const PREVIEW_WRITES = new Set(COMMANDS.filter((c) => c.write).map((c) => c.name));

/**
 * GET /api/layouts: the viewer's cards, layouts (every breakpoint) and presets. GET /api/cards/data: what their query
 * and metric cards show (cards.ts).
 * PUT /api/layouts {breakpoint, placements | diff}: save one breakpoint (the page's autosave). The board page is the owner.
 */
export async function handle(db: Database, url: URL, req?: Request): Promise<Response | null> {
  if (url.pathname === "/api/cards/data") return cardsHandle(db, url);
  if (url.pathname !== "/api/layouts") return null;
  // http-gate.ts: the owner's page saves and reads the owner's layouts; any other caller is an unknown HTTP agent, with its own.
  const ctx: Ctx = req ? callerOf(db, req).ctx : UI;
  try {
    if (req?.method === "PUT") {
      const body = (await req.json()) as { breakpoint?: string; diff?: unknown; placements?: unknown };
      let out: unknown;
      db.transaction(() => { out = save(db, ctx, { breakpoint: String(body.breakpoint ?? ""), diff: body.diff, placements: body.placements }); })();
      return Response.json({ ok: true, result: out });
    }
    if (req && req.method !== "GET" && req.method !== "HEAD") return Response.json({ error: "GET or PUT", code: "invalid" }, { status: 405 });
    return Response.json(pageState(db, userOf(ctx)), { headers: { "cache-control": "no-cache" } });
  } catch (e) {
    const be = e instanceof BoardError ? e : null;
    return Response.json({ error: be?.message ?? String(e), code: be?.code ?? "invalid", fix: be?.fix }, { status: be?.code === "forbidden" ? 403 : 400 });
  }
}
