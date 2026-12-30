// Board cards (docs/board-layouts.md): every card on the Board is a row here, so the page is stateless: it draws what
// these rows and the viewer's layout say. The built-in cards (Compute, Your moves, Running now, Goals, Spend,
// Schedules, Review, Health, Panes) are seeded as rows; a table card is kept in step with each unparked table and the
// Inbox; and anyone, agents included, adds a generic card (query, metric, note, link, canvas) from the CLI with no
// code, idempotently under a stable --key. Every card added, changed or removed is a ledger row of kind `card`. A card
// is removed by the owner or by whoever added it; a built-in card is never removed (each viewer can hide it).
import { CardRoutes } from "./card-routes";
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, INBOX, type Ctx } from "./store";
import * as ledger from "./decisions";
import { redact } from "./prompt";
import "./public/layout-core.js";

interface Size { w: number; h: number }
interface Kind { kind: string; builtin?: boolean; generic?: boolean; per?: string; title: string; summary: string; at?: { x: number; y: number }; size: Size; min: Size; max: Size; params?: Record<string, string> }
const L = (globalThis as any).LayoutCore as { KINDS: Kind[]; kind: (k: string) => Kind | null; order: <T>(ps: T[]) => T[] };

export interface Card {
  id: number; key: string; kind: string; title: string; source: string; rows: number | null; columns: number | null; template: string;
  text: string; link: string; min: Size; max: Size; x: number; y: number; w: number; h: number;
  audience: string; builtin: boolean; project: string; created_by: string; created_at: number; updated_at: number;
}
interface Row { id: number; key: string; kind: string; title: string; source: string; display: string; link: string; min_w: number; min_h: number; max_w: number; max_h: number; x: number; y: number; w: number; h: number; audience: string; builtin: number; project: string; created_by: string; created_at: number; updated_at: number; removed_at: number | null }

const now = () => Math.floor(Date.now() / 1000);
const TABLE_Y = 25; // table cards start below the built-in cards, four to a row

/** Whose layout and cards a caller reads and writes: the owner (the board page, the owner's terminal), else the pane's own (an allow rule run as the owner too). */
export function userOf(ctx: Ctx): string {
  if (ctx.role === "owner" && !ctx.granted) return "owner";
  const pane = ctx.actor.includes(":") ? ctx.actor.slice(ctx.actor.indexOf(":") + 1) : ctx.actor;
  return `pane:${pane}`;
}

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT '', display TEXT NOT NULL DEFAULT '{}', link TEXT NOT NULL DEFAULT '',
      min_w INTEGER NOT NULL, min_h INTEGER NOT NULL, max_w INTEGER NOT NULL, max_h INTEGER NOT NULL,
      x INTEGER NOT NULL, y INTEGER NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL,
      audience TEXT NOT NULL DEFAULT 'all', builtin INTEGER NOT NULL DEFAULT 0, project TEXT NOT NULL DEFAULT 'board',
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, removed_at INTEGER)`);
  // The built-in cards, seeded once each (a later release that moves a default does not move a seeded row).
  const t = now();
  const seed = db.query("INSERT OR IGNORE INTO cards (key, kind, title, min_w, min_h, max_w, max_h, x, y, w, h, builtin, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'seed', ?, ?)");
  for (const k of L.KINDS) if (k.builtin && !k.per) seed.run(k.kind, k.kind, k.title, k.min.w, k.min.h, k.max.w, k.max.h, k.at!.x, k.at!.y, k.size.w, k.size.h, t, t);
  syncTables(db);
}

/** One table card per unparked table and the Inbox, in rank order below the built-ins; a parked or deleted table's card is set aside (and comes back with it). */
function syncTables(db: Database) {
  const tables = db.query<{ id: number; name: string; rank: number; parked: number }, []>("SELECT id, name, rank, parked FROM tables ORDER BY rank, id").all();
  const shown = [...tables.filter((x) => !x.parked && x.name !== INBOX), ...tables.filter((x) => x.name === INBOX)];
  const want = new Map(shown.map((x, i) => [`table:${x.id}`, { ...x, i }]));
  const have = db.query<{ key: string; title: string; removed_at: number | null }, []>("SELECT key, title, removed_at FROM cards WHERE kind = 'table'").all();
  const k = L.kind("table")!, t = now();
  for (const c of have) {
    const w = want.get(c.key);
    if (!w && c.removed_at == null) db.run("UPDATE cards SET removed_at = ? WHERE key = ?", [t, c.key]);
    if (w && (c.removed_at != null || c.title !== w.name)) db.run("UPDATE cards SET removed_at = NULL, title = ?, updated_at = ? WHERE key = ?", [w.name, t, c.key]);
    want.delete(c.key);
  }
  for (const [key, w] of want)
    db.run("INSERT INTO cards (key, kind, title, source, min_w, min_h, max_w, max_h, x, y, w, h, builtin, created_by, created_at, updated_at) VALUES (?, 'table', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'seed', ?, ?)",
      [key, w.name, String(w.id), k.min.w, k.min.h, k.max.w, k.max.h, (w.i % 4) * 3, TABLE_Y + Math.floor(w.i / 4) * k.size.h, k.size.w, k.size.h, t, t]);
}

function out(r: Row): Card {
  const d = (() => { try { return JSON.parse(r.display) as Record<string, unknown>; } catch { return {}; } })();
  return {
    id: r.id, key: r.key, kind: r.kind, title: r.title, source: r.source, rows: typeof d.rows === "number" ? d.rows : null, columns: typeof d.columns === "number" ? d.columns : null,
    template: typeof d.template === "string" ? d.template : "", text: typeof d.text === "string" ? d.text : "", link: r.link,
    min: { w: r.min_w, h: r.min_h }, max: { w: r.max_w, h: r.max_h }, x: r.x, y: r.y, w: r.w, h: r.h,
    audience: r.audience, builtin: !!r.builtin, project: r.project, created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at,
  };
}

/** The cards a user sees, in default reading order: every card for all, and the ones added for them. */
export function cardsFor(db: Database, user: string): Card[] {
  ensure(db);
  return db.query<Row, [string]>("SELECT * FROM cards WHERE removed_at IS NULL AND (audience = 'all' OR audience = ?) ORDER BY y, x, id").all(user).map(out);
}

/** A card by its id or its key (removed ones only when asked). */
export function cardNamed(db: Database, v: unknown, o: { removed?: boolean } = {}): Card {
  ensure(db);
  const s = String(v ?? "").trim().replace(/^#/, "");
  const r = /^\d+$/.test(s) ? db.query<Row, [number]>("SELECT * FROM cards WHERE id = ?").get(Number(s)) : db.query<Row, [string]>("SELECT * FROM cards WHERE key = ?").get(s);
  if (!r || (r.removed_at != null && !o.removed)) throw new BoardError(`no card "${s}"`, "not_found", "chaos card list");
  return out(r);
}

// ---- writing ----

const bad = (message: string, fix: string): never => { throw new BoardError(message, "invalid", fix); };
function line(v: unknown, name: string, max: number): string {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (s.length > max) bad(`--${name} is ${s.length} chars; at most ${max}`, `shorten --${name}`);
  if (/[\u0000-\u001f\u007f​-‏‪-‮⁠﻿]/.test(s)) bad(`--${name} has control or invisible characters`, `retype --${name} as plain text`);
  if (redact(s) !== s) bad(`--${name} looks like it holds a secret value`, "never put a secret on the board; name it instead");
  return s;
}
function sizeIn(v: unknown, k: Kind): Size | null {
  if (v == null || v === "") return null;
  const m = /^(\d{1,2})\s*[x×]\s*(\d{1,2})$/i.exec(String(v).trim());
  if (!m) bad(`--size is WxH in grid cells, e.g. 4x5; got "${v}"`, `a ${k.kind} card is ${k.min.w}x${k.min.h} to ${k.max.w}x${k.max.h}`);
  const w = Number(m![1]), h = Number(m![2]);
  if (w < k.min.w || w > k.max.w || h < k.min.h || h > k.max.h) bad(`a ${k.kind} card is ${k.min.w}x${k.min.h} to ${k.max.w}x${k.max.h} cells; got ${w}x${h}`, `e.g. --size ${k.size.w}x${k.size.h}`);
  return { w, h };
}
function linkIn(v: unknown): string {
  const s = line(v, "link", 300);
  if (s && !/^\/(?!\/)[^\s]*$/.test(s)) bad(`--link is a path on this board, starting with /; got "${s}"`, "e.g. --link /approvals#ledger or --link /work/board/t/Launch");
  return s;
}
function keyIn(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^[a-z0-9][a-z0-9._:-]{0,63}$/i.test(s) || /^(table:|card-\d)/.test(s) || L.kind(s)?.builtin) bad(`--key is 1 to 64 of a-z 0-9 . _ : - (not a built-in card's key); got "${s}"`, "e.g. --key track:fixes-week-52");
  return s;
}
function audienceIn(db: Database, v: unknown): string {
  const s = String(v ?? "all").trim();
  if (s === "all" || s === "owner") return s;
  const pane = s.replace(/^pane:/, "");
  if (pane && db.query("SELECT 1 FROM panes WHERE name = ?").get(pane)) return `pane:${pane}`;
  throw new BoardError(`--for is all, owner or a pane on the board; got "${s}"`, "invalid", "e.g. --for all (chaos panes lists the panes)");
}
/** A query or metric source, checked by reading it once (so a bad filter fails at add, not on the page). */
function sourceIn(db: Database, kind: string, v: unknown): string {
  const s = line(v, "source", 400);
  if (kind === "query" || kind === "metric") {
    if (!s) bad(`a ${kind} card needs --source`, `e.g. --source '${kind === "query" ? 'ledger link:242 status:"in progress"' : "count ledger status:\"in progress\""}'`);
    parseSource(kind, s);
  }
  return s;
}
const ownsCard = (ctx: Ctx, c: Card) => (ctx.role === "owner" && !ctx.granted) || c.created_by === ctx.actor;

/** The ledger row every card change writes (kind card), attributed to the caller, on the basis they act on. */
export function record(db: Database, ctx: Ctx, a: { title: string; chosen: string; card?: Card; recommended?: unknown; basis?: unknown; evidence?: string; link?: unknown }) {
  return ledger.decide(db, ctx, {
    title: a.title.slice(0, 200), project: a.card?.project ?? "board", kind: "card", status: "applied", chosen: a.chosen.slice(0, 500),
    recommended: a.recommended ?? undefined, basis: a.basis ?? (ctx.role === "owner" && !ctx.granted ? "owner" : "judgment"),
    evidence: a.evidence ?? (a.card ? `card #${a.card.id} key ${a.card.key}` : ""), link: a.link ?? undefined,
  });
}

interface AddIn { kind?: string; title?: string; source?: string; rows?: number; columns?: number; template?: string; text?: string; link?: string; size?: string; key?: string; for?: string; project?: string; recommended?: string; basis?: string; goal?: number; reason?: string }

/** Add a generic card, or update the one under the same --key (idempotent: the same call twice changes nothing). */
export function add(db: Database, ctx: Ctx, a: AddIn) {
  ensure(db);
  const k = L.kind(String(a.kind ?? ""));
  if (!k?.generic) bad(`a card you add is one of ${L.KINDS.filter((x) => x.generic).map((x) => x.kind).join(", ")}; got "${a.kind ?? ""}"`, "chaos card kinds");
  const title = line(a.title, "title", 80) || bad("--title is required", '--title "Fixes this week"');
  const prev = a.key ? db.query<Row, [string]>("SELECT * FROM cards WHERE key = ?").get(keyIn(a.key)) : null;
  if (prev && prev.kind !== k!.kind) bad(`--key ${a.key} is a ${prev.kind} card, not ${k!.kind}`, "pick another key, or chaos card edit it");
  if (prev && prev.removed_at == null && prev.created_by !== ctx.actor && !(ctx.role === "owner" && !ctx.granted)) throw new BoardError(`card ${a.key} is ${prev.created_by}'s`, "forbidden", "pick another --key");
  const size = sizeIn(a.size, k!) ?? (prev ? { w: prev.w, h: prev.h } : k!.size);
  const display = JSON.stringify(Object.fromEntries(Object.entries({ rows: a.rows, columns: a.columns, template: a.template ? line(a.template, "template", 200) : undefined, text: a.text != null ? String(a.text).slice(0, 4000) : undefined }).filter(([, v]) => v != null && v !== "")));
  if (a.text != null && redact(String(a.text)) !== String(a.text)) bad("--text looks like it holds a secret value", "never put a secret on the board");
  if (a.rows != null && (a.rows < 1 || a.rows > 20)) bad("--rows is 1 to 20", "--rows 5");
  const f = {
    title, source: sourceIn(db, k!.kind, a.source ?? prev?.source), display: a.rows == null && a.columns == null && a.template == null && a.text == null && prev ? prev.display : display,
    link: linkIn(a.link ?? prev?.link), audience: audienceIn(db, a.for ?? prev?.audience), project: line(a.project ?? prev?.project ?? "board", "project", 60) || "board",
  };
  if ((k!.kind === "link" || k!.kind === "canvas") && !f.link) bad(`a ${k!.kind} card needs --link`, "e.g. --link /approvals#ledger");
  const t = now();
  if (prev) {
    const same = prev.removed_at == null && prev.title === f.title && prev.source === f.source && prev.display === f.display && prev.link === f.link && prev.audience === f.audience && prev.w === size.w && prev.h === size.h && prev.project === f.project;
    if (same) return { changed: false, card: out(prev) };
    db.run("UPDATE cards SET title = ?, source = ?, display = ?, link = ?, audience = ?, project = ?, w = ?, h = ?, updated_at = ?, removed_at = NULL WHERE id = ?", [f.title, f.source, f.display, f.link, f.audience, f.project, size.w, size.h, t, prev.id]);
    const c = cardNamed(db, prev.id);
    const row = record(db, ctx, { title: `card: ${prev.removed_at != null ? "added back" : "updated"} "${c.title}" (${c.kind})`, chosen: `${prev.removed_at != null ? "added back" : "updated"} card ${c.key}${a.reason ? `: ${a.reason}` : ""}`, card: c, recommended: a.recommended, basis: a.basis, link: a.goal });
    return { changed: true, card: c, decision: row.id };
  }
  // A new card goes under every card it can see, left-aligned; each viewer's layout packs it in.
  const bottom = db.query<{ b: number | null }, []>("SELECT MAX(y + h) AS b FROM cards WHERE removed_at IS NULL").get()?.b ?? 0;
  const r = db.run("INSERT INTO cards (key, kind, title, source, display, link, min_w, min_h, max_w, max_h, x, y, w, h, audience, builtin, project, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
    [a.key ? keyIn(a.key) : `pending-${t}-${Math.random().toString(36).slice(2, 8)}`, k!.kind, f.title, f.source, f.display, f.link, k!.min.w, k!.min.h, k!.max.w, k!.max.h, bottom, size.w, size.h, f.audience, f.project, ctx.actor, t, t]);
  const id = Number(r.lastInsertRowid);
  if (!a.key) db.run("UPDATE cards SET key = ? WHERE id = ?", [`card-${id}`, id]);
  const c = cardNamed(db, id);
  const row = record(db, ctx, { title: `card: added "${c.title}" (${c.kind})`, chosen: `added ${c.kind} card ${c.key} for ${c.audience}${c.source ? ` over ${c.source}` : ""}${a.reason ? `: ${a.reason}` : ""}`, card: c, recommended: a.recommended, basis: a.basis, link: a.goal });
  return { changed: true, card: c, decision: row.id };
}

export function edit(db: Database, ctx: Ctx, a: AddIn & { card: string }) {
  const c = cardNamed(db, a.card);
  if (c.builtin) {
    // A built-in card's content is the Board's; the owner may still retitle it or change its default size.
    if (!(ctx.role === "owner" && !ctx.granted)) throw new BoardError(`${c.title} is a built-in card: only the owner changes its defaults`, "forbidden", "hide it in your own layout: chaos card hide " + c.key);
    if (a.source != null || a.link != null || a.text != null || a.rows != null) bad("a built-in card takes only --title and --size", `chaos card edit ${c.key} --title "…" --size WxH`);
  } else if (!ownsCard(ctx, c)) throw new BoardError(`card ${c.key} is ${c.created_by}'s: they or the owner change it`, "forbidden", "add your own card: chaos card add …");
  const k = L.kind(c.kind)!;
  const title = a.title != null ? line(a.title, "title", 80) || bad("--title can't be empty", '--title "…"') : c.title;
  const size = sizeIn(a.size, k) ?? { w: c.w, h: c.h };
  const display = JSON.stringify(Object.fromEntries(Object.entries({ rows: a.rows ?? c.rows, columns: a.columns ?? c.columns, template: a.template ?? c.template, text: a.text ?? c.text }).filter(([, v]) => v != null && v !== "")));
  if (a.text != null && redact(String(a.text)) !== String(a.text)) bad("--text looks like it holds a secret value", "never put a secret on the board");
  const source = a.source != null ? sourceIn(db, c.kind, a.source) : c.source;
  const link = a.link != null ? linkIn(a.link) : c.link;
  const audience = a.for != null ? audienceIn(db, a.for) : c.audience;
  const before = JSON.stringify([c.title, c.source, c.link, c.audience, c.w, c.h, c.rows, c.columns, c.template, c.text]);
  db.run("UPDATE cards SET title = ?, source = ?, display = ?, link = ?, audience = ?, w = ?, h = ?, updated_at = ? WHERE id = ?", [title, source, display, link, audience, size.w, size.h, now(), c.id]);
  const n = cardNamed(db, c.id);
  if (JSON.stringify([n.title, n.source, n.link, n.audience, n.w, n.h, n.rows, n.columns, n.template, n.text]) === before) return { changed: false, card: n };
  const row = record(db, ctx, { title: `card: changed "${n.title}" (${n.kind})`, chosen: `changed card ${n.key}${a.reason ? `: ${a.reason}` : ""}`, card: n, recommended: a.recommended, basis: a.basis, link: a.goal });
  return { changed: true, card: n, decision: row.id };
}

export function remove(db: Database, ctx: Ctx, a: { card: string; reason?: string; recommended?: string; basis?: string }) {
  const c = cardNamed(db, a.card);
  if (c.builtin) throw new BoardError(`${c.title} is a built-in card: it can't be removed`, "invalid", `hide it in your own layout: chaos card hide ${c.key}`);
  if (!ownsCard(ctx, c)) throw new BoardError(`card ${c.key} is ${c.created_by}'s: they or the owner remove it`, "forbidden", `hide it in your own layout: chaos card hide ${c.key}`);
  db.run("UPDATE cards SET removed_at = ?, updated_at = ? WHERE id = ?", [now(), now(), c.id]);
  const row = record(db, ctx, { title: `card: removed "${c.title}" (${c.kind})`, chosen: `removed card ${c.key}${a.reason ? `: ${a.reason}` : ""}`, card: c, recommended: a.recommended, basis: a.basis });
  return { removed: c.key, decision: row.id };
}

// ---- what a generic card shows ----

type Source = { from: "items" | "ledger" | "runs" | "asks"; rest: string } | { from: "spend" | "tokens"; since: "24h" | "7d" };
/** `items <filter>`, `ledger <filters>`, `runs [state]`, `asks`; a metric also `count <query source>`, `spend 24h|7d`, `tokens 24h|7d`. */
export function parseSource(kind: string, s: string): { count: boolean; src: Source } {
  let t = s.trim(), count = false;
  if (kind === "metric") {
    const m = /^(spend|tokens)\s+(24h|7d)$/i.exec(t);
    if (m) return { count: false, src: { from: m[1].toLowerCase() as "spend" | "tokens", since: m[2].toLowerCase() as "24h" | "7d" } };
    if (!/^count\s+/i.test(t)) bad(`a metric's --source is count <query source>, spend 24h|7d or tokens 24h|7d; got "${s}"`, `e.g. --source 'count ledger status:"in progress"'`);
    t = t.replace(/^count\s+/i, ""); count = true;
  }
  const m = /^(items|ledger|runs|asks)\b\s*(.*)$/i.exec(t);
  if (!m) bad(`a query's --source starts with items, ledger, runs or asks; got "${s}"`, `e.g. --source 'ledger link:242 status:"in progress"'`);
  const from = m![1].toLowerCase() as "items" | "ledger" | "runs" | "asks";
  if (from === "runs" && m![2] && !["open", "running", "stale", "done", "failed", "all"].includes(m![2].trim())) bad(`runs takes one state: open, running, stale, done, failed or all; got "${m![2]}"`, "e.g. --source 'runs running'");
  if (from === "ledger") ledgerOpts(m![2]);
  return { count, src: { from, rest: m![2].trim() } };
}
/** ledger filters: link:N goal:N status:"in progress" kind:x project:x actor:x since:24h, the rest is text. */
function ledgerOpts(rest: string): ledger.ListOpts {
  const o: ledger.ListOpts = {};
  const words: string[] = [];
  for (const m of rest.matchAll(/(\w+):(?:"([^"]*)"|(\S+))|"([^"]*)"|(\S+)/g)) {
    const [, k, q, v, quoted, word] = m;
    if (!k) { words.push(quoted ?? word); continue; }
    const val = q ?? v;
    if (k === "link" || k === "goal") { const n = Number(String(val).replace(/^#/, "")); if (!Number.isInteger(n)) bad(`${k}: takes an item id; got "${val}"`, `e.g. ${k}:242`); o[k] = n; }
    else if (["status", "kind", "project", "actor", "since", "basis"].includes(k)) (o as any)[k] = val;
    else bad(`a ledger filter is link, goal, status, kind, project, actor, since or basis; got "${k}:"`, `e.g. ledger link:242 status:"in progress"`);
  }
  if (words.length) o.text = words.join(" ");
  return o;
}

export interface CardData { key: string; headline: string; count: number | null; rows: { n: number; text: string; meta: string; href: string | null }[]; more: number; error?: string }

/** What one generic card shows now: its headline, its count and its top rows (query), or its number (metric). */
export async function dataOf(db: Database, c: Card, ctx: Ctx): Promise<CardData> {
  const base = { key: c.key, headline: "", count: null as number | null, rows: [] as CardData["rows"], more: 0 };
  if (c.kind !== "query" && c.kind !== "metric") return base;
  try {
    const { count, src } = parseSource(c.kind, c.source);
    const { call } = await import("./api");
    if (src.from === "spend" || src.from === "tokens") {
      const s = (await call(db, "stats", { by: "item", since: src.since, limit: 1000 }, ctx)) as any;
      const v = src.from === "spend" ? (s?.rows ?? []).reduce((t: number, r: any) => t + (Number(r.spend_usd) || 0), 0) : Number(s?.total?.weighted ?? 0);
      return { ...base, count: v, headline: src.from === "spend" ? `$${v < 10 ? v.toFixed(2) : Math.round(v)}` : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : `${Math.round(v / 1000)}K` };
    }
    let list: CardData["rows"] = [];
    if (src.from === "ledger") {
      list = ledger.list(db, ledgerOpts(src.rest)).map((r, i) => ({ n: i + 1, text: r.title, meta: `${r.shown_status} · ${r.by}${r.links.length ? ` · #${r.links.join(" #")}` : ""}`, href: CardRoutes.row("ledger", { id: r.id }) }));
    } else if (src.from === "items") {
      const r = (await call(db, "search", { query: src.rest || "is:open", limit: 100 }, ctx)) as any;
      list = (r.results ?? []).map((x: any, i: number) => ({ n: i + 1, text: x.title ?? x.name ?? x.heading ?? x.text ?? "", meta: [x.type !== "item" ? x.type : null, x.table, x.status].filter(Boolean).join(" · "), href: x.type === "item" ? CardRoutes.row("item", { id: x.id }) : x.type === "table" ? CardRoutes.row("table", { name: x.name }) : null }));
    } else if (src.from === "runs") {
      const r = (await call(db, "run.list", src.rest ? { state: src.rest } : {}, ctx)) as any;
      list = (r.runs ?? []).map((x: any, i: number) => ({ n: i + 1, text: x.label ?? `run ${x.id}`, meta: [x.state, x.machine].filter(Boolean).join(" · "), href: CardRoutes.row("run", { item: x.items?.[0] ?? null, id: x.id }) }));
    } else {
      const r = (await call(db, "mine", { k: 10 }, ctx)) as any;
      list = (r.entries ?? []).map((x: any, i: number) => ({ n: i + 1, text: x.title, meta: x.ask ?? "", href: x.id ? CardRoutes.row("item", { id: x.id }) : null }));
    }
    const n = c.rows ?? 5;
    if (count) return { ...base, count: list.length, headline: String(list.length) };
    return { ...base, count: list.length, headline: `${list.length} ${src.from === "ledger" ? "row" : src.from === "runs" ? "run" : src.from === "asks" ? "ask" : "item"}${list.length === 1 ? "" : "s"}`, rows: list.slice(0, n), more: Math.max(0, list.length - n) };
  } catch (e) {
    return { ...base, headline: "can't read", error: (e as Error).message.slice(0, 200) };
  }
}

const SIZE_PROP = { type: "string" as const, description: "WxH in grid cells (12 columns, rows of 28 px), e.g. 4x5; each kind has its own min and max (chaos card kinds)" };
const COMMON = {
  title: { type: "string" as const, description: "the card's title, one line" },
  source: { type: "string" as const, description: 'query: items <filter> | ledger <link:N goal:N status:"in progress" kind:x project:x actor:x since:24h> | runs [state] | asks. metric: count <query source> | spend 24h|7d | tokens 24h|7d' },
  rows: { type: "integer" as const, description: "rows a query card shows (default 5, at most 20)" },
  columns: { type: "integer" as const, description: "columns of its rows (display)" },
  template: { type: "string" as const, description: "a row template (display), e.g. \"{text} · {meta}\"" },
  text: { type: "string" as const, description: "a note's markdown, or a link card's line" },
  link: { type: "string" as const, description: "the view it opens (link, canvas: the page it shows): a board path, e.g. /approvals#ledger" },
  size: SIZE_PROP,
  for: { type: "string" as const, description: "who sees it: all (default), owner, or pane:<name>" },
  project: { type: "string" as const, description: "its project on the ledger row (default board)" },
  goal: { type: "integer" as const, description: "the goal or item the ledger row links to" },
  recommended: { type: "string" as const, description: "the path the ledger row records as recommended" },
  basis: { type: "string" as const, description: "the ledger row's basis (default: owner for the owner, agent judgment for an agent)" },
};

export const COMMANDS: Command[] = [
  {
    name: "card.kinds", summary: "The card kinds: the Board's built-in cards (one each, a table card per table) and the generic kinds anyone adds with chaos card add (query, metric, note, link, canvas), each with its params, default size and min and max.",
    props: {},
    run: () => ({ kinds: L.KINDS.map((k) => ({ kind: k.kind, builtin: !!k.builtin, generic: !!k.generic, title: k.title, summary: k.summary, size: `${k.size.w}x${k.size.h}`, min: `${k.min.w}x${k.min.h}`, max: `${k.max.w}x${k.max.h}`, params: k.params ?? {} })) }),
  },
  {
    name: "card.list", summary: "The Board's cards you see (or --all, every card), in default reading order: id, key, kind, title, source, who added it and who sees it.",
    props: { all: { type: "boolean", description: "every card, for every user" } },
    run: (db, a, ctx) => {
      const user = userOf(ctx);
      ensure(db);
      const cards = a.all ? db.query<Row, []>("SELECT * FROM cards WHERE removed_at IS NULL ORDER BY y, x, id").all().map(out) : cardsFor(db, user);
      return { user, cards };
    },
  },
  {
    name: "card.show", summary: "One card: its row, and for a query or metric card what it shows now.",
    props: { card: { type: "string", description: "the card's id or key" } }, required: ["card"], positional: ["card"],
    run: async (db, a, ctx) => { const c = cardNamed(db, a.card); return { card: c, data: await dataOf(db, c, ctx) }; },
  },
  {
    name: "card.add", summary: "Add a card to the Board: a generic kind (query, metric, note, link, canvas; chaos card kinds). With --key the same call again updates it (idempotent). Agents may add cards; each add is a ledger row (kind card). Remove yours when done: chaos card rm <key>.",
    props: { kind: { type: "string", description: "query, metric, note, link or canvas", enum: ["query", "metric", "note", "link", "canvas"] }, ...COMMON, key: { type: "string", description: "a stable key: the same --key again updates the card instead of adding another" } },
    required: ["kind", "title"], positional: ["kind"], write: true,
    run: (db, a, ctx) => add(db, ctx, a),
  },
  {
    name: "card.edit", summary: "Change a card (its creator or the owner; a built-in card: the owner, title and size only). A ledger row (kind card).",
    props: { card: { type: "string", description: "the card's id or key" }, ...COMMON }, required: ["card"], positional: ["card"], write: true,
    run: (db, a, ctx) => edit(db, ctx, a),
  },
  {
    name: "card.rm", summary: "Remove a card from the Board (its creator or the owner; built-in cards are hidden instead). A ledger row (kind card).",
    props: { card: { type: "string", description: "the card's id or key" }, recommended: COMMON.recommended, basis: COMMON.basis }, required: ["card"], positional: ["card"], write: true,
    run: (db, a, ctx) => remove(db, ctx, a),
  },
  {
    name: "card.data", summary: "What the generic cards you see show now (query rows and counts, metric numbers), or one card's.",
    props: { card: { type: "string", description: "one card's id or key (default: every query and metric card you see)" } },
    run: async (db, a, ctx) => {
      const cards = a.card ? [cardNamed(db, a.card)] : cardsFor(db, userOf(ctx)).filter((c) => c.kind === "query" || c.kind === "metric");
      return { cards: await Promise.all(cards.map((c) => dataOf(db, c, ctx))) };
    },
  },
];

/** GET /api/cards/data: the page's query and metric cards, read in one go. */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/cards/data") return null;
  const { UI } = await import("./store");
  const cards = cardsFor(db, userOf(UI)).filter((c) => c.kind === "query" || c.kind === "metric");
  return Response.json({ cards: await Promise.all(cards.map((c) => dataOf(db, c, UI))) }, { headers: { "cache-control": "no-cache" } });
}
