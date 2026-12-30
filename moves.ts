// Your moves (docs/your-moves.md): every thing only the owner can do, as one numbered list at the top of Focus. An ask
// is a record: the exact text to type or the button to press, where (here in chat, a terminal, a board button), what it
// unblocks (words, linked items, a goal and the goal step it moves), its cost class, who filed it, and a done-detector
// the board checks on every read. Agents file asks (`chaos ask add`); the owner closes them, or the detector does.
//
// The order is stored, never worked out again behind the owner's back: a new ask is placed once, by how many things it
// unblocks and then its age, and keeps its place until someone moves it (`chaos ask move`, ledgered). Its number is its
// place among the open asks, so closing #2 makes #3 the new #2; "after #3" names a dependency by that number.
//
// The board's other owner queues (Approvals Decide, ledger rows pending the owner, approval requests: the Next 3 rows,
// next.ts) are filed here by themselves (source "needs"), each closing when its row leaves the queue. Asks with the
// same action ("merge" of PRs and MRs) fold into one row listing them. Every change is one row of the append-only
// ask ledger (ask_events): filed, placed, moved, closed by whom, and why.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, item, logEvent, type Ctx } from "./store";
import { redact } from "./prompt";
import { nextList } from "./next";
import { mergedRefs } from "./resolved";
import { all as ledgerRows } from "./decisions";
import { getSetting } from "./settings";
import { transition } from "./lifecycle";
import { PRODUCT } from "./config";

const B = PRODUCT.cli;
export const WHERES = ["chat", "terminal", "board"] as const;
export const COSTS = ["free", "paid", "irreversible", "credential"] as const;
export type Where = (typeof WHERES)[number];
export type Cost = (typeof COSTS)[number];
export const COST_WORD: Record<Cost, string> = { free: "$0", paid: "paid", irreversible: "irreversible", credential: "credential" };
const COST_RANK: Record<Cost, number> = { free: 0, paid: 1, credential: 2, irreversible: 3 };
export const WHERE_WORD: Record<Where, string> = { chat: "say it here", terminal: "terminal", board: "board" };

export interface Ask {
  id: number; title: string; text: string; where_: Where; op: string; op_args: string; unblocks: string; unblocks_n: number;
  links: string; goal_id: number | null; step_id: number | null; closes_step: number; cost: Cost; cap: string; detector: string;
  fold: string; after_id: number | null; rank: number; source: string; source_key: string | null; by: string; created_at: number;
  status: "open" | "done" | "dropped"; closed_at: number | null; closed_by: string | null; closed_why: string | null;
  /** WHY, in plain words: what this decision is and what happens after the owner makes it (who acts, what runs, what it costs). */
  why: string;
  /** Docs and launch packs it cites (paths), as JSON; more are found in its text and why. */
  docs: string;
  state: string; state_why: string; approval_id: number | null;
  filer_pane: string; filer_session: string; filer_surface: string; filer_kind: string; delivery: string;
}

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS asks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, where_ TEXT NOT NULL,
      op TEXT NOT NULL DEFAULT '', op_args TEXT NOT NULL DEFAULT '{}', unblocks TEXT NOT NULL DEFAULT '', unblocks_n INTEGER NOT NULL DEFAULT 0,
      links TEXT NOT NULL DEFAULT '[]', goal_id INTEGER, step_id INTEGER, closes_step INTEGER NOT NULL DEFAULT 0, cost TEXT NOT NULL DEFAULT 'free',
      cap TEXT NOT NULL DEFAULT '', detector TEXT NOT NULL DEFAULT 'manual', fold TEXT NOT NULL DEFAULT '', after_id INTEGER, rank REAL NOT NULL,
      source TEXT NOT NULL DEFAULT 'agent', source_key TEXT UNIQUE, by TEXT NOT NULL, created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', closed_at INTEGER, closed_by TEXT, closed_why TEXT);
    CREATE INDEX IF NOT EXISTS asks_open ON asks (status, rank);
    CREATE TABLE IF NOT EXISTS ask_events (id INTEGER PRIMARY KEY, ask_id INTEGER NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}');
    CREATE TRIGGER IF NOT EXISTS ask_events_no_update BEFORE UPDATE ON ask_events BEGIN SELECT RAISE(ABORT, 'the ask ledger is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS ask_events_no_delete BEFORE DELETE ON ask_events BEGIN SELECT RAISE(ABORT, 'the ask ledger is append-only'); END;`);
  const cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(asks)").all().map((c) => c.name));
  if (!cols.has("why")) db.exec("ALTER TABLE asks ADD COLUMN why TEXT NOT NULL DEFAULT ''");
  if (!cols.has("docs")) db.exec("ALTER TABLE asks ADD COLUMN docs TEXT NOT NULL DEFAULT '[]'");
  // The owner's answer on the page (move-actions.ts): approved (waiting for the agent), held, rejected, or a question asked.
  if (!cols.has("state")) db.exec("ALTER TABLE asks ADD COLUMN state TEXT NOT NULL DEFAULT ''");
  if (!cols.has("state_why")) db.exec("ALTER TABLE asks ADD COLUMN state_why TEXT NOT NULL DEFAULT ''");
  if (!cols.has("approval_id")) db.exec("ALTER TABLE asks ADD COLUMN approval_id INTEGER");
  // Who filed it, so the owner's decision reaches them (move-brief.ts): the pane, its Claude session, its cmux surface, and
  // whether it is the master; and the last delivery (to, at, status), as JSON.
  for (const c of ["filer_pane", "filer_session", "filer_surface", "filer_kind"]) if (!cols.has(c)) db.exec(`ALTER TABLE asks ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  if (!cols.has("delivery")) db.exec("ALTER TABLE asks ADD COLUMN delivery TEXT NOT NULL DEFAULT ''");
}
const ready = (db: Database) => { if (!db.query("SELECT 1 FROM pragma_table_info('asks') WHERE name = 'delivery'").get()) ensure(db); };

/**
 * Who files a move: the calling pane (its session and surface from the panes table), the master when the caller is the
 * master, the owner at a terminal or the page; for a row the board files itself, the pane that owns it (`pane`).
 */
/** Is this pane the master's (cmux.master_session, else cmux.master_surface: the rule api.ts's callerOf reads)? */
export function isMasterPane(db: Database, name: string): boolean {
  const p = db.query<{ session_id: string | null; surface: string | null }, [string]>("SELECT session_id, surface FROM panes WHERE name = ?").get(name);
  if (!p) return false;
  const { CONFIG } = require("./config") as typeof import("./config");
  const ms = (require("./jump") as typeof import("./jump")).masterSurface();
  return (!!CONFIG.masterSession && p.session_id === CONFIG.masterSession) || (!!ms && p.surface === ms);
}
/** The pane that created an item (its first event's actor), or null. */
export function creatorOf(db: Database, item: number): string | null {
  const e = db.query<{ actor: string }, [number]>("SELECT actor FROM events WHERE item_id = ? ORDER BY id LIMIT 1").get(item);
  return e && /^(?:cli|mcp):/.test(e.actor) && e.actor !== "cli:owner" ? e.actor.replace(/^(?:cli|mcp):/, "") : null;
}

export function filerOf(db: Database, ctx: Ctx, pane?: string | null): { pane: string; session: string; surface: string; kind: string } {
  const name = pane ?? (ctx.actor.startsWith("cli:") || ctx.actor.startsWith("mcp:") ? ctx.actor.replace(/^(?:cli|mcp):/, "") : "");
  if (!name || name === "owner" || ctx.actor === "ui" && !pane) return { pane: "", session: "", surface: "", kind: pane === undefined && ctx.role === "owner" ? "owner" : "board" };
  const p = db.query<{ session_id: string | null; surface: string | null }, [string]>("SELECT session_id, surface FROM panes WHERE name = ?").get(name);
  const kind = (!pane && ctx.role === "master") || isMasterPane(db, name) ? "master" : "agent";
  return { pane: name, session: (pane ? p?.session_id : ctx.session ?? p?.session_id) ?? "", surface: p?.surface ?? "", kind };
}

/**
 * What the owner can do with a move on the page (move-actions.ts): approve (an agent acts on his word: a merge, a ship, a
 * go), approve with a cap (a paid run), or terminal (publishing, logins, secrets, credentials and every line typed at the
 * owner's own terminal: never approved from the page, shown as a script to run).
 */
export type MoveType = "approve" | "paid" | "terminal";
const TERMINAL_ONLY = /\b(publish|login|log in|logout|secrets?|token|password|passkey|keychain|identity grant|settings set|perms?|grant)\b/i;
export function moveType(a: Pick<Ask, "cost" | "where_" | "text" | "title">): MoveType {
  if (a.cost === "credential" || a.where_ === "terminal" || TERMINAL_ONLY.test(`${a.text} ${a.title}`)) return "terminal";
  return a.cost === "paid" ? "paid" : "approve";
}

const nowS = () => Math.floor(Date.now() / 1000);
function ledger(db: Database, id: number, actor: string, kind: string, data: Record<string, unknown> = {}, at = nowS()) {
  db.run("INSERT INTO ask_events (ask_id, at, actor, kind, data) VALUES (?, ?, ?, ?, ?)", [id, at, actor, kind, JSON.stringify(data)]);
}
export const by = (actor: string) => (actor === "cli:owner" || actor === "cli" || actor === "ui" ? "owner" : actor === "board:moves" ? "board" : actor.replace(/^(?:cli|mcp):/, ""));

// ---- validating ----

const bad = (message: string, fix: string): never => { throw new BoardError(message, "invalid", fix); };
function text(v: unknown, name: string, max: number, required = false): string {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (required && !s) bad(`${name} is required`, `${B} ask add "<exact text to type>" --where terminal --unblocks "…"`);
  if (s.length > max) bad(`${name} is ${s.length} chars; at most ${max}`, `shorten ${name}`);
  if (/[\u0000-\u001f\u007f​-‏‪-‮⁠﻿]/.test(s)) bad(`${name} has control or invisible characters`, `retype ${name} as plain text`);
  if (redact(s) !== s) bad(`${name} looks like it holds a secret value`, "never put a secret on the board; name it instead (chaos secrets list)");
  return s;
}
/** WHY: plain words over a few lines (line breaks kept), no secrets. */
function longText(v: unknown, name: string, max: number): string {
  const s = String(v ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (s.length > max) bad(`${name} is ${s.length} chars; at most ${max}`, `shorten ${name}`);
  if (/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/.test(s)) bad(`${name} has control or invisible characters`, `retype ${name} as plain text`);
  if (redact(s) !== s) bad(`${name} looks like it holds a secret value`, "never put a secret on the board; name it instead (chaos secrets list)");
  return s;
}
const docList = (v: unknown) => [...new Set((Array.isArray(v) ? v : v == null || v === "" ? [] : String(v).split(",")).map((x) => text(x, "--doc", 300)).filter(Boolean))];

function ids(db: Database, v: unknown): number[] {
  const xs = (Array.isArray(v) ? v : v == null ? [] : String(v).split(",")).map((x) => String(x).trim().replace(/^#/, "")).filter(Boolean);
  return [...new Set(xs.map((x) => {
    const n = Number(x);
    if (!Number.isInteger(n) || n <= 0) bad(`--link takes item ids; got "${x}"`, "--link 12,34");
    item(db, n);
    return n;
  }))];
}

/**
 * A done-detector, checked on every read: manual (the owner closes it); item:<id> (that item closes); merged:<refs>
 * (a merge row in the ledger names every ref: app!123,web#45); ledger:<kind>[:<words>] (a row of that kind lands
 * after the ask, its text holding the words); approval:<request> (that approval request is no longer pending);
 * setting:<key>=<value> (the setting reads that value). source:<key> is the board's own, for the asks it files.
 */
export function parseDetector(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s || s === "manual") return "manual";
  const fix = "--done-when manual | item:<id> | merged:<repo>!<n>,<repo>#<n> | ledger:<kind>[:<words>] | approval:<request id> | setting:<key>=<value>";
  if (/^item:#?\d+$/.test(s)) return s.replace("#", "");
  if (/^merged:\S+$/.test(s) && s.slice(7).split(",").every((t) => /^[\w./-]*[#!]\d+$/.test(t))) return s;
  if (/^ledger:[a-z0-9._-]+(:.+)?$/.test(s)) return s;
  if (/^approval:\d+$/.test(s)) return s;
  if (/^setting:[\w.-]+=.*$/.test(s)) return s;
  return bad(`"${s}" isn't a done-detector`, fix);
}

/** The action several asks share, so they fold into one row: a merge of named PRs or MRs ("merge app !123"). */
export function foldOf(title: string, text: string): string {
  for (const t of [title, text]) if (/^(?:say\s+["“])?\s*merges?\b/i.test(t) && /[#!]\d{2,}/.test(t)) return "merge";
  return "";
}

// ---- the order ----

const openAsks = (db: Database) => db.query<Ask, []>("SELECT * FROM asks WHERE status = 'open' ORDER BY rank, id").all();

/**
 * The stored rank that puts an ask at place `at` (1-based) among the open asks, or, with no place, before the first
 * that unblocks fewer things (so among equals the older stays first). Ranks are sparse: nothing else moves.
 */
function rankFor(db: Database, unblocks_n: number, at?: number | null, except?: number): number {
  const xs = openAsks(db).filter((a) => a.id !== except);
  let i = at != null ? Math.max(0, Math.min(xs.length, Math.floor(at) - 1)) : xs.findIndex((a) => a.unblocks_n < unblocks_n);
  if (i < 0) i = xs.length;
  const before = xs[i - 1]?.rank, after = xs[i]?.rank;
  return before == null ? (after == null ? 1 : after - 1) : after == null ? before + 1 : (before + after) / 2;
}

// ---- writing ----

export interface AddIn {
  text?: unknown; title?: unknown; where?: unknown; op?: unknown; args?: unknown; unblocks?: unknown; count?: unknown; link?: unknown;
  goal?: unknown; step?: unknown; closes_step?: unknown; cost?: unknown; cap?: unknown; done_when?: unknown; fold?: unknown; after?: unknown; at?: unknown;
  /** The board item this ask is (a needs-you item): the ask takes its place in the owner queue, filed or not yet. */
  item?: unknown;
  why?: unknown; doc?: unknown;
}
/** A title's "3/12 " order prefix: the order is the ask's rank now, so the label drops it. */
export const unprefixed = (t: string) => t.replace(/^\s*\d+\s*\/\s*\d+\s*[:.)-]?\s+/, "");

export function add(db: Database, ctx: Ctx, a: AddIn, filed?: { source: string; key: string; created_at: number; pane?: string | null }): { id: number; place: number; updated?: boolean } {
  ensure(db);
  const own = a.item == null || a.item === "" ? null : item(db, Number(String(a.item).replace(/^#/, "")));
  const t = text(a.text, "the text", 500, true);
  const title = unprefixed(text(a.title, "--title", 200) || (own ? own.title : "") || t);
  const where = String(a.where ?? (a.op ? "board" : /^(chaos|om|om-\w+|git|gh|bun|npm)\b/.test(t) ? "terminal" : "chat")) as Where;
  if (!WHERES.includes(where)) bad(`--where is one of ${WHERES.join(", ")}; got "${where}"`, "--where terminal");
  const op = text(a.op, "--op", 60);
  if (op && !/^[a-z][a-z0-9.-]*$/.test(op)) bad(`--op names a board op; got "${op}"`, `--op decide.ok (${B} ops lists them)`);
  const args = a.args == null || a.args === "" ? "{}" : typeof a.args === "string" ? a.args : JSON.stringify(a.args);
  try { if (typeof JSON.parse(args) !== "object") throw 0; } catch { bad("--args is a JSON object", `--args '{"id":12}'`); }
  const cost = String(a.cost ?? "free") as Cost;
  if (!COSTS.includes(cost)) bad(`--cost is one of ${COSTS.join(", ")}; got "${cost}"`, "--cost paid --cap '$10'");
  const cap = text(a.cap, "--cap", 40);
  if (cost === "paid" && !cap) bad("a paid ask names its cap", "--cost paid --cap '$10'");
  const links = [...new Set([...(own ? [own.id] : []), ...ids(db, a.link)])];
  const goal = a.goal == null || a.goal === "" ? null : Number(String(a.goal).replace(/^#/, ""));
  if (goal != null && item(db, goal).kind !== "goal") bad(`#${goal} is not a goal`, `${B} goals lists them`);
  const step = a.step == null || a.step === "" ? null : Number(String(a.step).replace(/^#/, ""));
  let goalId = goal;
  if (step != null) {
    item(db, step);
    const gs = db.query<{ goal_id: number }, [number]>("SELECT goal_id FROM goal_links WHERE item_id = ? ORDER BY created_at").all(step).map((r) => r.goal_id);
    if (!gs.length) bad(`#${step} is not a step of any goal`, `${B} goal link <goal> ${step} makes it one`);
    if (goalId != null && !gs.includes(goalId)) bad(`#${step} is not a step of goal #${goalId}`, `--goal ${gs[0]}`);
    goalId ??= gs[0];
  }
  const after = a.after == null || a.after === "" ? null : Number(String(a.after).replace(/^#/, ""));
  if (after != null && !db.query("SELECT 1 FROM asks WHERE id = ?").get(after)) throw new BoardError(`no ask ${after}`, "not_found", `${B} ask list --all`);
  const key = filed?.key ?? (own ? `needs:${own.id}` : null);
  const detector = filed ? `source:${filed.key}` : own && (a.done_when == null || a.done_when === "") ? `source:${key}` : parseDetector(a.done_when);
  const unblocks = text(a.unblocks, "--unblocks", 300);
  const count = a.count == null ? links.length + (step != null && !links.includes(step) ? 1 : 0) : Math.max(0, Math.floor(Number(a.count)) || 0);
  const fold = a.fold == null ? foldOf(title, t) : String(a.fold).trim().toLowerCase() === "none" ? "" : text(a.fold, "--fold", 40).toLowerCase();
  const created_at = filed?.created_at ?? (own ? own.created_at : nowS());
  const why = longText(a.why, "--why", 4000), docs = JSON.stringify(docList(a.doc));
  // The item's ask exists already (the board filed it from the queue, or an agent filed it): this fills it in, in place.
  const was = key ? db.query<Ask, [string]>("SELECT * FROM asks WHERE source_key = ?").get(key) : null;
  if (was && !filed) {
    if (was.status !== "open") throw new BoardError(`ask ${was.id} for #${own!.id} is ${was.status}`, "conflict", `${B} ask show ${was.id}`);
    const from = placeOf(db, was.id);
    db.run(`UPDATE asks SET title = ?, text = ?, where_ = ?, op = ?, op_args = ?, unblocks = ?, unblocks_n = ?, links = ?, goal_id = ?, step_id = ?, closes_step = ?,
        cost = ?, cap = ?, detector = ?, fold = ?, after_id = ?, why = CASE WHEN ? = '' THEN why ELSE ? END, docs = CASE WHEN ? = '[]' THEN docs ELSE ? END WHERE id = ?`,
      [title, t, where, op, args, unblocks, count, JSON.stringify(links), goalId, step, a.closes_step ? 1 : 0, cost, cap, detector, fold, after, why, why, docs, docs, was.id]);
    if (a.at != null) db.run("UPDATE asks SET rank = ? WHERE id = ?", [rankFor(db, count, Number(a.at), was.id), was.id]);
    const place = placeOf(db, was.id);
    ledger(db, was.id, ctx.actor, "edited", { text: t, where, cost, cap, detector, ...(place !== from ? { from, place } : { place }) });
    logEvent(db, ctx, {}, `ask ${was.id} filled in${place !== from ? `, #${from} → #${place}` : ""}: ${title}`);
    return { id: was.id, place, updated: true };
  }
  const rank = rankFor(db, count, a.at == null ? null : Number(a.at));
  const id = Number(db.run(`INSERT INTO asks (title, text, where_, op, op_args, unblocks, unblocks_n, links, goal_id, step_id, closes_step, cost, cap, detector, fold, after_id, rank, source, source_key, by, created_at, why, docs)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [title, t, where, op, args, unblocks, count, JSON.stringify(links), goalId, step, a.closes_step ? 1 : 0, cost, cap, detector, fold, after, rank,
      filed?.source ?? "agent", key, by(ctx.actor), created_at, why, docs]).lastInsertRowid);
  const fl = filerOf(db, ctx, filed ? filed.pane ?? null : undefined);
  db.run("UPDATE asks SET filer_pane = ?, filer_session = ?, filer_surface = ?, filer_kind = ? WHERE id = ?", [fl.pane, fl.session, fl.surface, fl.kind, id]);
  const place = placeOf(db, id);
  ledger(db, id, ctx.actor, filed ? "filed" : "added", { text: t, where, cost, cap, detector, place, unblocks_n: count, ...(goalId ? { goal: goalId } : {}), ...(step ? { step } : {}) });
  if (!filed) logEvent(db, ctx, {}, `ask ${id} filed at #${place}: ${title}`);
  return { id, place };
}

/** An open ask's place (1-based) among the open asks, before folding. */
const placeOf = (db: Database, id: number) => openAsks(db).findIndex((a) => a.id === id) + 1;

export function get(db: Database, id: number): Ask {
  ready(db);
  const a = db.query<Ask, [number]>("SELECT * FROM asks WHERE id = ?").get(id);
  if (!a) throw new BoardError(`no ask ${id}`, "not_found", `${B} ask list --all lists them`);
  return a;
}

/** The owner closes an ask (or the master, on the owner's word); an agent files and reports, never closes. */
function closer(ctx: Ctx, what: string) {
  if (ctx.role !== "owner" && ctx.role !== "master")
    throw new BoardError(`only the owner ${what} an ask`, "forbidden", "say what you did on your item (chaos item report); the owner closes the ask, or its done-detector does");
}

function close(db: Database, ctx: Ctx, a: Ask, status: "done" | "dropped", why: string, actor = ctx.actor) {
  db.run("UPDATE asks SET status = ?, closed_at = ?, closed_by = ?, closed_why = ? WHERE id = ?", [status, nowS(), by(actor), why, a.id]);
  ledger(db, a.id, actor, status, { why });
  // A move that finishes its goal step closes that step too, with the move as its evidence.
  if (status === "done" && a.closes_step && a.step_id != null) {
    const s = db.query<{ status: string }, [number]>("SELECT status FROM items WHERE id = ?").get(a.step_id);
    if (s?.status === "open") transition(db, ctx, a.step_id, "done", `your move: ${a.title}${why ? ` (${why})` : ""}`, actor === ctx.actor ? undefined : `your move done: ${a.title} (${why})`);
  }
}

export function done(db: Database, ctx: Ctx, id: number, why = "") {
  closer(ctx, "closes");
  const a = get(db, id);
  if (a.status !== "open") return { id, changed: false, status: a.status };
  close(db, ctx, a, "done", text(why, "--why", 300));
  logEvent(db, ctx, {}, `ask ${id} done: ${a.title}`);
  return { id, changed: true, status: "done" };
}

export function drop(db: Database, ctx: Ctx, id: number, why = "") {
  closer(ctx, "drops");
  const a = get(db, id);
  if (a.status !== "open") return { id, changed: false, status: a.status };
  close(db, ctx, a, "dropped", text(why, "--why", 300));
  logEvent(db, ctx, {}, `ask ${id} dropped: ${a.title}`);
  return { id, changed: true, status: "dropped" };
}

/**
 * Edit an open ask: its why (in plain words), docs, text, title, where, unblocks, links, cost and cap, detector, goal step
 * or dependency. Only the fields given change; each change is one ledger row naming the fields. Agents may edit (they
 * file and explain); its place changes only through ask move.
 */
export function edit(db: Database, ctx: Ctx, id: number, a: AddIn & { closes_step?: unknown }) {
  const cur = get(db, id);
  if (cur.status !== "open") throw new BoardError(`ask ${id} is ${cur.status}`, "conflict", `${B} ask show ${id}`);
  const set: Record<string, unknown> = {};
  if (a.why != null) set.why = longText(a.why, "--why", 4000);
  if (a.doc != null) set.docs = JSON.stringify(docList(a.doc));
  if (a.text != null) set.text = text(a.text, "the text", 500, true);
  if (a.title != null) set.title = unprefixed(text(a.title, "--title", 200)) || cur.title;
  if (a.where != null) { if (!WHERES.includes(String(a.where) as Where)) bad(`--where is one of ${WHERES.join(", ")}`, "--where terminal"); set.where_ = String(a.where); }
  if (a.op != null) set.op = text(a.op, "--op", 60);
  if (a.args != null) set.op_args = typeof a.args === "string" ? a.args : JSON.stringify(a.args);
  if (a.unblocks != null) set.unblocks = text(a.unblocks, "--unblocks", 300);
  if (a.count != null) set.unblocks_n = Math.max(0, Math.floor(Number(a.count)) || 0);
  if (a.link != null) set.links = JSON.stringify(ids(db, a.link));
  if (a.cost != null) { if (!COSTS.includes(String(a.cost) as Cost)) bad(`--cost is one of ${COSTS.join(", ")}`, "--cost paid --cap '$10'"); set.cost = String(a.cost); }
  if (a.cap != null) set.cap = text(a.cap, "--cap", 40);
  if ((set.cost ?? cur.cost) === "paid" && !(set.cap ?? cur.cap)) bad("a paid ask names its cap", "--cap '$10'");
  if (a.done_when != null) set.detector = parseDetector(a.done_when);
  if (a.closes_step != null) set.closes_step = a.closes_step ? 1 : 0;
  if (a.goal != null) { const g = Number(String(a.goal).replace(/^#/, "")); if (item(db, g).kind !== "goal") bad(`#${g} is not a goal`, `${B} goals lists them`); set.goal_id = g; }
  if (a.step != null) {
    const st = Number(String(a.step).replace(/^#/, "")); item(db, st);
    const gs = db.query<{ goal_id: number }, [number]>("SELECT goal_id FROM goal_links WHERE item_id = ? ORDER BY created_at").all(st).map((r) => r.goal_id);
    if (!gs.length) bad(`#${st} is not a step of any goal`, `${B} goal link <goal> ${st} makes it one`);
    set.step_id = st; if (!gs.includes(Number(set.goal_id ?? cur.goal_id))) set.goal_id = gs[0];
  }
  if (a.after != null) { const x = Number(String(a.after).replace(/^#/, "")); if (!db.query("SELECT 1 FROM asks WHERE id = ?").get(x)) throw new BoardError(`no ask ${x}`, "not_found", `${B} ask list --all`); set.after_id = x; }
  const keys = Object.keys(set).filter((k) => String(set[k]) !== String((cur as any)[k]));
  if (!keys.length) return { id, changed: false, fields: [] };
  db.run(`UPDATE asks SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => set[k] as any), id]);
  const named = keys.map((k) => (k === "where_" ? "where" : k === "op_args" ? "args" : k === "unblocks_n" ? "count" : k === "step_id" ? "step" : k === "goal_id" ? "goal" : k === "after_id" ? "after" : k));
  ledger(db, id, ctx.actor, "edited", { fields: named, ...Object.fromEntries(keys.filter((k) => k !== "why").map((k) => [k, set[k]])), ...(set.why != null ? { why: String(set.why).slice(0, 120) } : {}) });
  logEvent(db, ctx, {}, `ask ${id} edited (${named.join(", ")}): ${cur.title}`);
  return { id, changed: true, fields: named };
}

/** Move an open ask to place `to` among the open asks; the others keep their order. */
export function move(db: Database, ctx: Ctx, id: number, to: number) {
  const a = get(db, id);
  if (a.status !== "open") throw new BoardError(`ask ${id} is ${a.status}`, "conflict", `${B} ask list`);
  if (!Number.isInteger(to) || to < 1) bad(`the number is from 1; got ${to}`, `${B} ask move ${id} 1`);
  // Numbers count a fold once: number `to` is the place of the first ask in that row.
  const nOf = () => numbered(db).moves.find((r) => r.ids.includes(id))?.n ?? 0;
  const from = nOf(), rows = numbered(db).moves.filter((r) => !r.ids.includes(id));
  if (to === from) return { id, from, to, changed: false };
  const target = rows[to - 1]?.ids[0];
  const place = target == null ? openAsks(db).length : placeOf(db, target) - (placeOf(db, target) > placeOf(db, id) ? 1 : 0);
  db.run("UPDATE asks SET rank = ? WHERE id = ?", [rankFor(db, a.unblocks_n, place, id), id]);
  const now = nOf();
  ledger(db, id, ctx.actor, "moved", { from, to: now });
  logEvent(db, ctx, {}, `ask ${id} moved: #${from} → #${now}`);
  return { id, from, to: now, changed: true };
}

// ---- the board's own asks, and the detectors ----

const quoteLine = (s: string) => s.replace(/\s+/g, " ").trim();
/** The cost class of a line the board files: a paid run with its cap, a login or a secret, something that can't be taken back. */
function costOf(line: string): { cost: Cost; cap: string } {
  const paid = /\bpaid run\b.*?\bcap \$(\d+(?:\.\d+)?)/i.exec(line);
  if (paid) return { cost: "paid", cap: `$${paid[1]}` };
  if (/\b(login|log in|token|secret|password|identity|credential|passkey)\b/i.test(line)) return { cost: "credential", cap: "" };
  if (/\b(publish|release|delete|purge|force|rm -rf|drop table)\b/i.test(line)) return { cost: "irreversible", cap: "" };
  return { cost: "free", cap: "" };
}

/**
 * File the owner queues' rows as asks (each once, by its key), and close every open ask whose detector fired. Runs on
 * every read of the list, in one transaction; it writes only when something changed.
 */
export function sync(db: Database, now = nowS()) {
  ensure(db);
  const sys: Ctx = { actor: "board:moves", role: "import" };
  db.transaction(() => {
    const fs = nextList(db, { n: 0, now });
    const seen = new Map<string, { row: (typeof fs)[number]["next"][number]; goal: number | null }>();
    for (const f of fs) for (const r of f.next) if (!seen.has(r.key)) seen.set(r.key, { row: r, goal: f.goal });
    // File each owner row not filed yet (an FYI isn't a move); oldest and most-waited-on first, so each lands in its place.
    const filed = new Set(db.query<{ source_key: string }, []>("SELECT source_key FROM asks WHERE source_key IS NOT NULL").all().map((r) => r.source_key));
    // A batch the master numbered in its titles ("3/12 …") keeps that order.
    const seq = (t: string) => { const m = /^\s*(\d+)\s*\/\s*(\d+)\b/.exec(t); return m ? [Number(m[2]), Number(m[1])] : null; };
    const fresh = [...seen.values()].filter(({ row }) => row.kind !== "fyi" && !row.resolved && !filed.has(`needs:${row.key}`))
      .sort((a, b) => { const x = seq(a.row.title), y = seq(b.row.title); return x && y && x[0] === y[0] ? x[1] - y[1] : b.row.unblocks_n - a.row.unblocks_n || a.row.created_at - b.row.created_at; });
    const stepGoal = db.query<{ goal_id: number }, [number]>("SELECT goal_id FROM goal_links WHERE item_id = ? ORDER BY created_at LIMIT 1");
    const batch = new Map<number, number>(); // a numbered batch's total → its last ask filed, so the next lands right after it
    for (const { row, goal } of fresh) {
      const line = unprefixed(quoteLine(row.line || row.ask || row.title));
      const sq = seq(row.title), prev = sq ? batch.get(sq[0]) : undefined;
      const where: Where = row.kind === "decide" ? "board" : /^say\b/i.test(line) ? "chat" : "terminal";
      const step = row.id != null && stepGoal.get(row.id) ? row.id : null;
      const r = add(db, sys, {
        text: line, title: unprefixed(quoteLine(row.title)), where, unblocks: row.unblocks ?? "", count: Math.max(1, row.unblocks_n), link: row.id != null ? [row.id] : [],
        goal: step != null ? stepGoal.get(step)!.goal_id : goal, step, ...costOf(`${row.title} ${line}`), at: prev != null ? placeOf(db, prev) + 1 : null,
      }, { source: "needs", key: `needs:${row.key}`, created_at: row.created_at, pane: row.pane ?? (row.id != null ? creatorOf(db, row.id) : null) });
      if (sq) batch.set(sq[0], r.id);
    }
    // Moves the board filed before it kept their filer: the pane that created the item they came from.
    for (const a of db.query<{ id: number; links: string }, []>("SELECT id, links FROM asks WHERE status = 'open' AND source = 'needs' AND filer_pane = '' AND filer_kind = ''").all()) {
      const item = (JSON.parse(a.links || "[]") as number[])[0];
      const fl = filerOf(db, sys, item != null ? creatorOf(db, item) : null);
      db.run("UPDATE asks SET filer_pane = ?, filer_session = ?, filer_surface = ?, filer_kind = ? WHERE id = ?", [fl.pane, fl.session, fl.surface, fl.kind || "board", a.id]);
    }
    // Detectors.
    let ledgerCache: ReturnType<typeof ledgerRows> | null = null;
    const ledgerNow = () => (ledgerCache ??= (() => { try { return ledgerRows(db); } catch { return []; } })());
    for (const a of openAsks(db)) {
      const why = fired(db, a, seen, ledgerNow);
      if (why) close(db, sys, a, "done", why);
    }
  })();
}

/** Why an ask's detector fired, or null while it hasn't. */
function fired(db: Database, a: Ask, seen: Map<string, { row: { resolved: unknown } }>, ledgerNow: () => ReturnType<typeof ledgerRows>): string | null {
  const d = a.detector, arg = d.slice(d.indexOf(":") + 1);
  if (d.startsWith("source:")) {
    const r = seen.get(arg.replace(/^needs:/, ""));
    return !r ? "it left the owner's queue" : r.row.resolved ? "resolved elsewhere" : null;
  }
  if (d.startsWith("item:")) {
    const i = db.query<{ status: string; archived_at: number | null; trashed_at: number | null }, [number]>("SELECT status, archived_at, trashed_at FROM items WHERE id = ?").get(Number(arg));
    return !i ? `#${arg} is gone` : i.status !== "open" ? `#${arg} is ${i.status}` : i.trashed_at || i.archived_at ? `#${arg} is put away` : null;
  }
  if (d.startsWith("merged:")) {
    const rs = mergedRefs(db, arg);
    return rs.length && rs.every((r) => r.row != null) ? `merged: ${rs.map((r) => `${r.ref} (D${r.row})`).join(", ")}` : null;
  }
  if (d.startsWith("ledger:")) {
    const [kind, ...w] = arg.split(":"), words = w.join(":").toLowerCase().trim();
    const hit = ledgerNow().find((r) => r.kind === kind && r.at >= a.created_at && r.status !== "pending owner" && r.status !== "in progress"
      && (!words || `${r.title} ${r.chosen} ${r.evidence}`.toLowerCase().includes(words)));
    return hit ? `D${hit.id}: ${hit.title}` : null;
  }
  if (d.startsWith("approval:")) {
    const has = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'").get();
    const q = has ? db.query<{ state: string }, [number]>("SELECT state FROM approval_requests WHERE id = ?").get(Number(arg)) : null;
    return q && q.state !== "pending" ? `approval request ${arg} ${q.state}` : null;
  }
  if (d.startsWith("setting:")) {
    const [key, ...v] = arg.split("="), want = v.join("=");
    try { return String(getSetting(db, key)) === want ? `${key} is ${want}` : null; } catch { return null; }
  }
  return null;
}

// ---- reading ----

/** Asks of one action filed within this many seconds of each other are one batch, and fold together. */
export const FOLD_WINDOW_S = 3600;

export interface MoveRow {
  /** Its number: its place among the open moves, a fold counting once. */
  n: number; ids: number[]; title: string; text: string; where: Where; where_word: string; op: string; op_args: Record<string, unknown>;
  unblocks: string; unblocks_n: number; links: number[]; goal: number | null; goal_title: string | null; step: number | null; step_n: number | null;
  closes_step: boolean; cost: Cost; cost_word: string; cap: string; detector: string; after: number | null; by: string; source: string; age_s: number;
  /** A fold: the asks it holds, each with its own text, in order. */
  fold: string; members: { id: number; title: string; text: string; detector: string; age_s: number }[];
  /** What the owner can do with it (moveType), and what he did: approved (waiting for the agent), held, rejected, asked. */
  type: MoveType; state: string; state_why: string; approval_id: number | null;
  /** Who filed it (pane, master) and the last delivery of the owner's decision to them: { to, at, status, note }. */
  filer: { pane: string; kind: string }; delivery: { to: string | null; at: number; status: string; note: string } | null;
}

/** The open moves, numbered 1..N in their stored order, folds counted once; with a goal, only that goal's (numbers kept). */
export function list(db: Database, o: { goal?: number | null; now?: number } = {}): { moves: MoveRow[]; total: number; done_today: number } {
  sync(db, o.now);
  return numbered(db, o);
}

/** The open asks as numbered rows (no filing, no detectors): list's body, and how ask move reads a number. */
export function numbered(db: Database, o: { goal?: number | null; now?: number } = {}): { moves: MoveRow[]; total: number; done_today: number } {
  ready(db);
  const now = o.now ?? nowS();
  const asks = openAsks(db);
  const titles = new Map(db.query<{ id: number; title: string }, []>("SELECT id, title FROM items WHERE kind = 'goal'").all().map((g) => [g.id, g.title]));
  // A step's number in its goal: its place in the declared order among the goal's live steps (views.ts numbers them the same way).
  const stepN = new Map<string, number>();
  for (const r of db.query<{ goal_id: number; item_id: number }, []>("SELECT l.goal_id, l.item_id FROM goal_links l JOIN live_items i ON i.id = l.item_id WHERE i.status != 'dismissed' ORDER BY l.goal_id, l.seq, l.created_at, i.id").all()) {
    const k = `${r.goal_id}`; stepN.set(k, (stepN.get(k) ?? 0) + 1); stepN.set(`${r.goal_id}:${r.item_id}`, stepN.get(k)!);
  }
  // A fold joins asks of one action that belong together: the same goal, or filed within FOLD_WINDOW_S of the fold's
  // first ask (one batch). An older, unrelated ask of the same action stays its own numbered move.
  const rows: MoveRow[] = [], rowOf = new Map<number, MoveRow>(), folds = new Map<string, { row: MoveRow; goal: number | null; at: number }[]>();
  const together = (x: { goal: number | null; at: number }, a: Ask) => (x.goal != null && x.goal === a.goal_id) || Math.abs(x.at - a.created_at) <= FOLD_WINDOW_S;
  for (const a of asks) {
    const links: number[] = JSON.parse(a.links);
    const member = { id: a.id, title: a.title, text: a.text, detector: a.detector, age_s: Math.max(0, now - a.created_at) };
    const f = a.fold ? folds.get(a.fold)?.find((x) => together(x, a))?.row : undefined;
    if (f) {
      f.ids.push(a.id); f.members.push(member); f.unblocks_n += a.unblocks_n; f.age_s = Math.max(f.age_s, member.age_s);
      f.links = [...new Set([...f.links, ...links])];
      if (COST_RANK[a.cost] > COST_RANK[f.cost]) Object.assign(f, { cost: a.cost, cost_word: COST_WORD[a.cost] });
      if (f.goal !== a.goal_id) Object.assign(f, { goal: null, goal_title: null, step: null, step_n: null });
      f.title = `${a.fold[0].toUpperCase()}${a.fold.slice(1)} ×${f.members.length}`;
      rowOf.set(a.id, f);
      continue;
    }
    const row: MoveRow = {
      n: rows.length + 1, ids: [a.id], title: a.title, text: a.text, where: a.where_, where_word: WHERE_WORD[a.where_] ?? a.where_, op: a.op, op_args: JSON.parse(a.op_args || "{}"),
      unblocks: a.unblocks, unblocks_n: a.unblocks_n, links, goal: a.goal_id, goal_title: a.goal_id != null ? titles.get(a.goal_id) ?? null : null,
      step: a.step_id, step_n: a.goal_id != null && a.step_id != null ? stepN.get(`${a.goal_id}:${a.step_id}`) ?? null : null, closes_step: !!a.closes_step,
      cost: a.cost, cost_word: COST_WORD[a.cost] ?? a.cost, cap: a.cap, detector: a.detector, after: null, by: by(a.by), source: a.source,
      age_s: member.age_s, fold: a.fold, members: [member],
      type: moveType(a), state: a.state ?? "", state_why: a.state_why ?? "", approval_id: a.approval_id ?? null,
      filer: { pane: a.filer_pane ?? "", kind: a.filer_kind ?? "" }, delivery: a.delivery ? JSON.parse(a.delivery) : null,
    };
    if (a.fold) (folds.get(a.fold) ?? folds.set(a.fold, []).get(a.fold)!).push({ row, goal: a.goal_id, at: a.created_at });
    rows.push(row); rowOf.set(a.id, row);
  }
  // "after #k": the number of the row holding the ask it waits on, while that ask is open.
  for (const a of asks) if (a.after_id != null) { const r = rowOf.get(a.id), dep = rowOf.get(a.after_id); if (r && dep && dep !== r && r.ids[0] === a.id) r.after = dep.n; }
  for (const r of rows) if (r.members.length === 1) r.members = [];
  const goal = o.goal ?? null;
  const goalSteps = goal != null ? new Set(db.query<{ item_id: number }, [number]>("SELECT item_id FROM goal_links WHERE goal_id = ?").all(goal).map((r) => r.item_id)) : null;
  const shown = goal == null ? rows : rows.filter((r) => r.goal === goal || r.links.some((x) => goalSteps!.has(x)) || (r.step != null && goalSteps!.has(r.step)));
  const day = now - 86_400;
  const done_today = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM asks WHERE status = 'done' AND closed_at >= ?").get(day)?.n ?? 0;
  return { moves: shown, total: shown.length, done_today };
}

const ago = (s: number) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))}m` : s < 129_600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86_400)}d`);
/** The CLI's text: one numbered line per move, then its exact text. */
export function listText(r: ReturnType<typeof list>): string {
  if (!r.moves.length) return `Your moves: none${r.done_today ? ` (${r.done_today} done today)` : ""}`;
  const out = [`Your moves: ${r.total}${r.done_today ? ` (${r.done_today} done today)` : ""}`];
  for (const m of r.moves) {
    const cost = m.cost === "paid" && m.cap ? `paid ≤ ${m.cap}` : m.cost_word;
    const facts = [m.where_word, cost, m.unblocks_n ? `unblocks ${m.unblocks_n}` : null, m.goal != null ? `goal #${m.goal}${m.step_n ? ` step ${m.step_n}` : ""}` : null, m.after ? `after #${m.after}` : null, ago(m.age_s), `ask ${m.ids.join(",")}`].filter(Boolean).join(" · ");
    out.push(`${String(m.n).padStart(2)}. ${m.title}`, `    ${facts}`);
    if (m.members.length) m.members.forEach((x, i) => out.push(`    ${String.fromCharCode(97 + i)}) ${x.text}  (ask ${x.id})`));
    else if (m.text !== m.title) out.push(`    ${m.text}`);
    if (m.unblocks) out.push(`    unblocks: ${m.unblocks}`);
  }
  return out.join("\n");
}

export function show(db: Database, id: number) {
  const a = get(db, id);
  const events = db.query<{ at: number; actor: string; kind: string; data: string }, [number]>("SELECT at, actor, kind, data FROM ask_events WHERE ask_id = ? ORDER BY id").all(id)
    .map((e) => ({ at: e.at, by: by(e.actor), kind: e.kind, ...JSON.parse(e.data) }));
  return { ask: { ...a, where: a.where_, links: JSON.parse(a.links), op_args: JSON.parse(a.op_args || "{}"), place: a.status === "open" ? placeOf(db, id) : null }, events };
}

// ---- commands ----

const reason = { type: "string" as const, description: "why (stored in history)" };
export const COMMANDS: Command[] = [
  {
    name: "ask.add", tool: "ask_add", write: true,
    summary: `File a move only the owner can make (it shows numbered under Your moves, top of Focus): the exact text to type or click, where (chat: say it to the master here; terminal; board: a board button, --op), what it unblocks, its cost class and a done-detector. Placed once by how many things it unblocks, then age; it keeps that place until moved. Agents file; the owner closes. e.g. ${B} ask add "${B} identity grant github/acct --holder master --scope gh" --where terminal --cost credential --unblocks "13 PRs" --link 12 --done-when ledger:grant:github/acct`,
    props: {
      text: { type: "string", description: "the exact text to type or button to press, one line" },
      item: { type: "integer", description: "the needs-you item this ask is: fills in the ask the board filed for it (or files it), never a second one" },
      why: { type: "string", description: "what this decision is and what happens after it, in plain words" },
      doc: { type: "array", items: { type: "string" }, description: "docs it rests on: paths, comma-separated" },
      title: { type: "string", description: "a short label (default: the text)" },
      where: { type: "string", description: "chat (say it to the master here), terminal, or board (a board button)", enum: [...WHERES] },
      op: { type: "string", description: "with --where board: the board op its button runs (chaos ops lists them)" },
      args: { type: "object", description: "the op's arguments, JSON" },
      unblocks: { type: "string", description: "what it unblocks, in words" },
      count: { type: "integer", description: "how many things it unblocks (default: the linked items and step)" },
      link: { type: "array", items: { type: "string" }, description: "item ids it unblocks, comma-separated" },
      goal: { type: "integer", description: "the goal it moves" },
      step: { type: "integer", description: "the goal step it unblocks (sets the goal)" },
      closes_step: { type: "boolean", description: "finishing the move finishes that step (its evidence: the move)" },
      cost: { type: "string", description: "free ($0), paid (with --cap), irreversible, or credential", enum: [...COSTS] },
      cap: { type: "string", description: "the spend cap of a paid move, e.g. $10" },
      done_when: { type: "string", description: "manual (default), item:<id>, merged:<repo>!<n>,…, ledger:<kind>[:<words>], approval:<request id>, setting:<key>=<value>" },
      fold: { type: "string", description: "fold it with other asks of this action (default: merges of named PRs fold as merge; none: never)" },
      after: { type: "integer", description: "the ask it waits on (shown as after #n)" },
      at: { type: "integer", description: "its place, from 1 (default: by what it unblocks, then age)" },
      reason,
    },
    required: ["text"], positional: ["text"],
    run: (db, a, ctx) => { const r = add(db, ctx, a); return { ...r, compact: `ask ${r.id} ${r.updated ? "filled in" : "filed"} at place ${r.place}\nlist: ${B} ask list` }; },
  },
  {
    name: "ask.edit", tool: "ask_edit", write: true,
    summary: `Edit an open move: --why (plain words: what this decision is, and what happens after the owner makes it: who acts next, what runs, what it costs), --doc (docs and launch packs it rests on), or any field ask add takes. Only the fields given change; each edit is ledgered. Agents fill WHY when they file. e.g. ${B} ask edit 7 --why "Grants the master's gh login for 7 days, so the fleetq PRs can merge; nothing runs until a merge word."`,
    props: {
      id: { type: "integer", description: "the ask id" },
      why: { type: "string", description: "what this decision is and what happens after it, in plain words (line breaks kept)" },
      doc: { type: "array", items: { type: "string" }, description: "docs it rests on: paths, comma-separated (replaces the list)" },
      text: { type: "string", description: "the exact text to type or button to press" },
      title: { type: "string", description: "a short label" },
      where: { type: "string", description: "chat, terminal or board", enum: [...WHERES] },
      op: { type: "string", description: "the board op its button runs" },
      args: { type: "object", description: "the op's arguments, JSON" },
      unblocks: { type: "string", description: "what it unblocks, in words" },
      count: { type: "integer", description: "how many things it unblocks" },
      link: { type: "array", items: { type: "string" }, description: "item ids it unblocks (replaces the list)" },
      goal: { type: "integer", description: "the goal it moves" },
      step: { type: "integer", description: "the goal step it unblocks" },
      closes_step: { type: "boolean", description: "finishing the move finishes that step" },
      cost: { type: "string", description: "free, paid, irreversible or credential", enum: [...COSTS] },
      cap: { type: "string", description: "the spend cap of a paid move" },
      done_when: { type: "string", description: "its done-detector (as ask add)" },
      after: { type: "integer", description: "the ask it waits on" },
      reason,
    },
    required: ["id"], positional: ["id"],
    run: (db, a, ctx) => edit(db, ctx, a.id, a),
  },
  {
    name: "ask.list", tool: "ask_list",
    summary: "Your moves: every open move only the owner can make, numbered in their stored order (a fold of same-action asks counts once), each with its exact text, where, cost, what it unblocks, its goal step and \"after #n\". Files the owner queues' rows (Decide, ledger rows pending the owner, approval requests) and closes asks whose done-detector fired first. --goal keeps one goal's moves (their numbers kept); --all adds the closed ones.",
    props: { goal: { type: "integer", description: "only the moves of this goal" }, all: { type: "boolean", description: "also the closed asks (done and dropped)" } },
    run: (db, a) => {
      const r = list(db, { goal: a.goal });
      if (!a.all) return { ...r, compact: listText(r) };
      const closed = db.query<Ask, []>("SELECT * FROM asks WHERE status != 'open' ORDER BY closed_at DESC, id DESC LIMIT 200").all()
        .map((x) => ({ id: x.id, title: x.title, status: x.status, closed_at: x.closed_at, closed_by: x.closed_by, why: x.closed_why }));
      return { ...r, closed, compact: `${listText(r)}\n\nClosed:\n${closed.map((x) => `  ask ${x.id} ${x.status} by ${x.closed_by}: ${x.title}${x.why ? ` (${x.why})` : ""}`).join("\n") || "  none"}` };
    },
  },
  {
    name: "ask.done", tool: "ask_done", write: true,
    summary: "The owner marks a move done (its detector usually does this alone). With --closes-step on the ask, its goal step is marked done too. Owner (or master) only.",
    props: { id: { type: "integer", description: "the ask id" }, why: { type: "string", description: "what was done: a sha, a run id" }, reason },
    required: ["id"], positional: ["id", "why"],
    run: (db, a, ctx) => done(db, ctx, a.id, a.why),
  },
  {
    name: "ask.drop", tool: "ask_drop", write: true,
    summary: "The owner drops a move that no longer stands (the ask changed, or won't happen). Owner (or master) only; a filed queue row stays dropped.",
    props: { id: { type: "integer", description: "the ask id" }, why: { type: "string", description: "why it no longer stands" }, reason },
    required: ["id"], positional: ["id", "why"],
    run: (db, a, ctx) => drop(db, ctx, a.id, a.why),
  },
  {
    name: "ask.move", tool: "ask_move", write: true, ownerCall: () => true,
    summary: "Move an open move to another number: ask move 7 1 puts ask 7 first. The others keep their order; the move is ledgered. The owner's call: an agent passes --reason quoting the ask.",
    props: { id: { type: "integer", description: "the ask id" }, to: { type: "integer", description: "its new number, from 1" }, reason },
    required: ["id", "to"], positional: ["id", "to"],
    run: (db, a, ctx) => move(db, ctx, a.id, a.to),
  },
];

/** GET /api/moves[?goal=<id>]: Your moves (the Focus page's strip, and each goal's). */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/moves") return null;
  const g = url.searchParams.get("goal");
  return Response.json(list(db, { goal: g ? Number(g) : null }));
}
