// The decision ledger (docs/decisions.md): what was decided, what the recommended path was, what was chosen,
// on what basis, by whom, and what followed. One row per decision, recommendation or action, append-only and
// hash-chained like the review journal (perm-journal.ts): an UPDATE or DELETE trigger refuses edits, and a
// correction is a new row that supersedes the old one. The owner's grants are rows too (kind `grant`, with
// their scope and exclusions), so an action row cites the grant it ran under by name.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Command } from "./api";
import { BoardError, type Ctx } from "./store";
import { redact } from "./prompt";
import { parseSince } from "./perm-journal";
import { localDay, parseNow } from "./clock";
import { getSetting } from "./settings";

// ---- registries ----

/** The kinds a row can be. An open set: `chaos decide kind <name> "<what it is>"` adds one (decision_kinds). */
export const KINDS: readonly { kind: string; summary: string }[] = [
  { kind: "decision", summary: "a choice between paths" },
  { kind: "recommendation", summary: "a path an agent recommends, not yet chosen" },
  { kind: "grant", summary: "a grant: the owner's grant of autonomy (its scope and exclusions), or a permission grant, revoke or expiry the board records itself (grant-ledger.ts)" },
  { kind: "merge", summary: "a merge of a pull or merge request" },
  { kind: "release", summary: "a version cut" },
  { kind: "publish", summary: "a package or page made public" },
  { kind: "run", summary: "a run: an eval, a job, a demo" },
  { kind: "spend", summary: "money spent or capped" },
  { kind: "cleanup", summary: "removing worktrees, branches, files" },
  { kind: "design", summary: "a design or architecture choice" },
  { kind: "policy", summary: "a standing rule for agents" },
  { kind: "rule", summary: "a repo or process rule" },
  { kind: "settings", summary: "a settings change" },
  { kind: "identity", summary: "a login or account choice" },
  { kind: "audit", summary: "an audit or review and its outcome" },
  { kind: "media", summary: "images, video, audio" },
  { kind: "fix", summary: "a fix and how it was chosen" },
  { kind: "ci", summary: "checks and pipelines" },
  { kind: "status", summary: "a status or report format" },
  { kind: "panes", summary: "opening, closing or routing panes" },
  { kind: "kind", summary: "a kind registry change" },
  { kind: "card", summary: "a Board card added, changed, moved or removed (cards.ts)" },
  { kind: "review", summary: "the owner's review of rows: OK, a question, or a link to a goal (review.ts; the owner only)" },
];

/** The kinds that record a choice between paths: a row of one names the recommended path (docs/decisions.md, "Fields"). */
export const DECISION_KINDS: ReadonlySet<string> = new Set(["decision", "recommendation", "design", "policy", "rule", "settings", "spend", "release", "identity"]);
/** Kinds written by their own commands (decide grant, the grant ledger, the owner's review), outside the field rule. */
const OWN_WRITER_KINDS: ReadonlySet<string> = new Set(["grant", "review"]);
/** What an action row (any kind that isn't a decision) records as its recommended path when it names none. */
export const ONLY_PATH = "only path";
/** An action row: one of a kind that records what was done, not a choice between paths. */
export const isAction = (kind: string) => !DECISION_KINDS.has(kind) && !OWN_WRITER_KINDS.has(kind);

/** What a row's state is. `superseded` is never stored: a row a later row supersedes reads that way. */
export const STATUSES = ["applied", "in progress", "pending", "pending owner", "held", "reversed"] as const;
export type Status = (typeof STATUSES)[number];
export const SHOWN_STATUSES = [...STATUSES, "superseded"] as const;

/** On what basis: the owner's own words, a grant the owner gave (named), a standing grant (named), the
 *  recommended default, an agent's own judgment, or a step only the owner can take (recorded, waiting on him). */
export const BASES = ["owner", "grant", "standing", "default", "judgment", "owner-only"] as const;
export type Basis = (typeof BASES)[number];
export const BASIS_LABEL: Record<Basis, string> = {
  owner: "owner's word", grant: "owner's grant", standing: "standing grant", default: "default", judgment: "agent judgment", "owner-only": "owner only",
};
const BASIS_FORMS = 'owner[:"<words>"], grant:<name>, standing:<name>, default, judgment, owner-only[:<what>]';

// ---- rows ----

export interface Row {
  id: number; at: number; project: string; kind: string; title: string; recommended: string; chosen: string;
  basis: Basis; basis_ref: string; grant_id: number | null; actor: string; status: Status; status_why: string;
  evidence: string; scope: string; excludes: string; links: string; supersedes: number | null; reverses: number | null;
  import_key: string | null; prev: string; hash: string;
  /** The sha256 of each attachment (media.ts), comma-separated; empty for a row without any. */
  media: string;
  /** The background agent a row of work belongs to (chaos decide start --agent); empty for a row without one. */
  agent: string;
  /** A permission grant the board recorded itself (grant-ledger.ts), as JSON; empty for every other row. */
  audit: string;
  /** The owner's review this row records (review.ts), as JSON; empty for every other row. */
  review: string;
}
/** What a grant-ledger row records (grant-ledger.ts): what was granted, to whom, by whom, through what. */
export interface Audit {
  event: "grant" | "revoke" | "expire" | "refused" | "review";
  source: string; key: string; command: string; scope: string; until: number | null; cap: number | null; holder: string | null;
  pane: string | null; agent_token: string; harness: string; wrapper: string | null; tty: boolean; class: "owner-terminal" | "owner-page" | "agent-self-grant";
  of: number | null;
}
/** What an owner's review row records (review.ts): the verdict, the rows it covers, and what it made. */
export interface Review { v: "ok" | "question" | "reverse" | "link"; ids: number[]; item?: number; goal?: number; text?: string }
export interface Out extends Omit<Row, "links" | "excludes" | "prev" | "hash" | "import_key" | "audit" | "review"> {
  /** Set on a row the board recorded for a permission grant (grant-ledger.ts); null on every other row. */
  audit: Audit | null;
  /** Set on a row that records the owner's review (review.ts); null on every other row. */
  review: Review | null;
  links: number[]; excludes: string[]; current: boolean; shown_status: (typeof SHOWN_STATUSES)[number];
  superseded_by: number | null; by: string; basis_text: string;
  /** In progress: when this run of in-progress rows began (a supersede that stays in progress keeps it). */
  active_since: number | null;
  /** A row that ends an in-progress run (chaos decide finish): how long it ran, in seconds. */
  ran_s: number | null;
  /** An action row (isAction): the page reads a blank recommended as "action" and a blank chosen from its evidence. */
  action: boolean;
  /** The fields a row should carry and doesn't (missingFields): rows written before the field rule. */
  missing: Field[];
}

const FIELDS = ["at", "project", "kind", "title", "recommended", "chosen", "basis", "basis_ref", "grant_id", "actor", "status", "status_why",
  "evidence", "scope", "excludes", "links", "supersedes", "reverses", "import_key"] as const;
type Fields = { [K in (typeof FIELDS)[number]]: Row[K] } & { media?: string; agent?: string; audit?: string; review?: string };
// A row's attachment hashes, its agent, its grant audit and its review join its digest only when it has them, so every
// row written before them hashes as it did. Each is tagged, so a value can't move between them without breaking the chain.
const digest = (prev: string, r: Record<string, unknown>) =>
  createHash("sha256").update(`${prev}\n${JSON.stringify([...FIELDS.map((f) => r[f] ?? null), ...(r.media ? [r.media] : []), ...(r.agent ? [["agent", r.agent]] : []), ...(r.audit ? [["audit", r.audit]] : []), ...(r.review ? [["review", r.review]] : [])])}`).digest("hex");

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
      recommended TEXT NOT NULL DEFAULT '', chosen TEXT NOT NULL DEFAULT '', basis TEXT NOT NULL, basis_ref TEXT NOT NULL DEFAULT '', grant_id INTEGER,
      actor TEXT NOT NULL, status TEXT NOT NULL, status_why TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '',
      excludes TEXT NOT NULL DEFAULT '', links TEXT NOT NULL DEFAULT '[]', supersedes INTEGER UNIQUE, reverses INTEGER, import_key TEXT UNIQUE,
      prev TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'decisions are append-only: supersede the row instead'); END;
    CREATE TRIGGER IF NOT EXISTS decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'decisions are append-only'); END;
    CREATE TABLE IF NOT EXISTS decision_kinds (kind TEXT PRIMARY KEY, summary TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS decision_kinds_no_update BEFORE UPDATE ON decision_kinds BEGIN SELECT RAISE(ABORT, 'decision kinds are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS decision_kinds_no_delete BEFORE DELETE ON decision_kinds BEGIN SELECT RAISE(ABORT, 'decision kinds are append-only'); END;
    CREATE TABLE IF NOT EXISTS decision_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(decisions)").all().map((c) => c.name);
  if (!cols.includes("media")) db.exec("ALTER TABLE decisions ADD COLUMN media TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("agent")) db.exec("ALTER TABLE decisions ADD COLUMN agent TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("audit")) db.exec("ALTER TABLE decisions ADD COLUMN audit TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("review")) db.exec("ALTER TABLE decisions ADD COLUMN review TEXT NOT NULL DEFAULT ''");
}
/** Reads create the tables (a fresh board) or a column a newer version added, nothing else. */
const ready = (db: Database) => {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decisions'").get() || !db.query("SELECT 1 FROM pragma_table_info('decisions') WHERE name = 'review'").get()) ensure(db);
};

function append(db: Database, r: Fields): number {
  ensure(db);
  const write = () => {
    const prev = db.query<{ value: string }, []>("SELECT value FROM decision_meta WHERE key = 'head'").get()?.value ?? "";
    const hash = digest(prev, r);
    const id = Number(db.run(`INSERT INTO decisions (${FIELDS.join(", ")}, media, agent, audit, review, prev, hash) VALUES (${FIELDS.map(() => "?").join(", ")}, ?, ?, ?, ?, ?, ?)`,
      [...FIELDS.map((f) => r[f] ?? null), r.media ?? "", r.agent ?? "", r.audit ?? "", r.review ?? "", prev, hash] as any[]).lastInsertRowid);
    db.run("INSERT INTO decision_meta (key, value) VALUES ('head', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [hash]);
    return id;
  };
  return db.inTransaction ? write() : db.transaction(write).immediate();
}

/** Walk the chain: ok, or the first row whose hash or link doesn't hold. */
export function verify(db: Database): { ok: true; rows: number } | { ok: false; at: number | null; why: string } {
  ready(db);
  let prev = "", n = 0;
  for (const r of db.query<Row, []>("SELECT * FROM decisions ORDER BY id").iterate()) {
    if (r.prev !== prev) return { ok: false, at: r.id, why: `D${r.id} doesn't follow the row before it (a row removed or inserted)` };
    if (digest(prev, r as any) !== r.hash) return { ok: false, at: r.id, why: `D${r.id} was changed after it was written` };
    prev = r.hash; n++;
  }
  const head = db.query<{ value: string }, []>("SELECT value FROM decision_meta WHERE key = 'head'").get()?.value ?? "";
  if (head !== prev) return { ok: false, at: null, why: "the ledger ends before its recorded head (rows removed from the end)" };
  return { ok: true, rows: n };
}

// ---- reading ----

export const byOf = (actor: string) => (actor === "cli:owner" || actor === "cli" || actor === "ui" ? "owner" : actor.replace(/^(?:cli|mcp):/, ""));
export const basisText = (b: Basis, ref: string) => (ref ? `${b}:${ref}` : b);

export type Field = "recommended" | "chosen";
/** The statuses whose row says what was chosen or done. */
const CHOSEN_STATUSES: ReadonlySet<string> = new Set(["applied", "pending owner"]);
/** Must a row of this kind and status say what was chosen? A recommendation's chosen is the owner's to give. */
const needsChosen = (kind: string, status: string) => CHOSEN_STATUSES.has(status) && kind !== "recommendation" && !OWN_WRITER_KINDS.has(kind);

/** The fields a current row should carry and doesn't: recommended on every row but a grant or review, chosen per needsChosen. */
export function missingFields(r: Pick<Row, "kind" | "status" | "recommended" | "chosen">): Field[] {
  if (OWN_WRITER_KINDS.has(r.kind) || r.status === "reversed") return [];
  return [...(!r.recommended ? ["recommended" as const] : []), ...(!r.chosen && needsChosen(r.kind, r.status) ? ["chosen" as const] : [])];
}

function outOf(r: Row, next: Map<number, Row>, before: Out | null): Out {
  const later = next.get(r.id) ?? null;
  const shown = later ? (later.reverses === r.id ? "reversed" : "superseded") : r.status;
  const { prev: _p, hash: _h, import_key: _k, audit: _a, review: rv, ...rest } = r;
  const wasActive = before?.status === "in progress" ? before.active_since : null;
  return { ...rest, audit: r.audit ? JSON.parse(r.audit) as Audit : null, review: rv ? JSON.parse(rv) as Review : null, agent: r.agent ?? "", links: JSON.parse(r.links), excludes: r.excludes ? r.excludes.split("\n") : [], current: !later, shown_status: shown,
    superseded_by: later?.id ?? null, by: byOf(r.actor), basis_text: basisText(r.basis, r.basis_ref),
    active_since: r.status === "in progress" ? wasActive ?? r.at : null, ran_s: r.status !== "in progress" && wasActive != null ? Math.max(0, r.at - wasActive) : null,
    action: isAction(r.kind), missing: r.audit || r.review ? [] : missingFields(r) };
}

export function all(db: Database): Out[] {
  ready(db);
  const rows = db.query<Row, []>("SELECT * FROM decisions ORDER BY id").all();
  const next = new Map(rows.filter((r) => r.supersedes != null).map((r) => [r.supersedes!, r]));
  const byId = new Map<number, Out>(); // a row supersedes an earlier one, so it is already here
  return rows.map((r) => { const o = outOf(r, next, r.supersedes != null ? byId.get(r.supersedes) ?? null : null); byId.set(r.id, o); return o; });
}

export function get(db: Database, id: number): Out {
  const r = all(db).find((x) => x.id === id);
  if (!r) throw new BoardError(`no decision D${id}`, "not_found", "chaos decisions --all lists them");
  return r;
}

/** A grant of autonomy the owner recorded (decide grant): not a row the grant ledger wrote for a permission grant. */
export const isOwnerGrant = (r: Out) => r.kind === "grant" && !r.audit;

/** The current grant row with this name, or null. */
export function grantNamed(db: Database, name: string): Out | null {
  return all(db).find((r) => isOwnerGrant(r) && r.current && r.shown_status !== "reversed" && r.title === name) ?? null;
}

export function kinds(db: Database): { kind: string; summary: string; builtin: boolean; by?: string }[] {
  ready(db);
  const added = db.query<{ kind: string; summary: string; actor: string }, []>("SELECT kind, summary, actor FROM decision_kinds ORDER BY kind").all();
  return [...KINDS.map((k) => ({ ...k, builtin: true })), ...added.map((k) => ({ kind: k.kind, summary: k.summary, builtin: false, by: byOf(k.actor) }))];
}

// ---- validating ----

const bad = (message: string, fix: string): never => { throw new BoardError(message, "invalid", fix); };
const KIND_RE = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/;

function text(v: unknown, name: string, max: number, required = false): string {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (required && !s) bad(`--${name} is required`, `pass --${name} "…"`);
  if (s.length > max) bad(`--${name} is ${s.length} chars; at most ${max}`, `shorten --${name}`);
  if (/[\u0000-\u001f\u007f​-‏‪-‮⁠﻿]/.test(s)) bad(`--${name} has control or invisible characters`, `retype --${name} as plain text`);
  if (redact(s) !== s) bad(`--${name} looks like it holds a secret value`, "never put a secret on the board; name it instead (chaos secrets list)");
  return s;
}

function kindOf(db: Database, v: unknown): string {
  const k = String(v ?? "").trim().toLowerCase();
  if (!k) bad("--kind is required", `pass --kind ${KINDS[0].kind} (chaos decisions kinds lists them)`);
  if (!kinds(db).some((x) => x.kind === k)) bad(`"${k}" isn't a decision kind yet`, `add it: chaos decide kind ${KIND_RE.test(k) ? k : "<name>"} "<what it is>" (chaos decisions kinds lists them)`);
  return k;
}

function statusOf(v: unknown, fallback?: Status): Status {
  const s = String(v ?? "").trim().toLowerCase().replace(/[-_]/g, " ");
  if (!s && fallback) return fallback;
  if (s === "superseded") bad("superseded isn't set by hand: a row reads superseded once a later row supersedes it", "chaos decide supersede <id> …");
  if (!(STATUSES as readonly string[]).includes(s)) bad(`status is one of ${STATUSES.join(", ")}; got "${v ?? ""}"`, '--status applied (and --why "…" for detail)');
  return s as Status;
}

/** A basis as typed (`grant:full-autonomy`, `owner:"merge the 6"`, `default`) or as written in a ledger file
 *  (`full-autonomy grant`, `owner word (pane)`, `agent judgment`): its class and its name or words. */
export function parseBasis(v: unknown): { basis: Basis; ref: string } {
  const raw = String(v ?? "").trim();
  const s = raw.toLowerCase();
  const rest = (n: number) => raw.slice(n).replace(/^[\s:]+/, "").replace(/^"(.*)"$/, "$1").trim();
  if (!s) return bad("--basis is required: on what basis was this decided or done", `--basis ${BASIS_FORMS}`);
  if (/^owner[- ]only\b/.test(s)) return { basis: "owner-only", ref: rest(10) };
  if (/^(owner )?grant\s*:/.test(s)) return { basis: "grant", ref: rest(s.indexOf(":") + 1) };
  if (/^standing( grant)?\s*:/.test(s)) return { basis: "standing", ref: rest(s.indexOf(":") + 1) };
  const g = /^(\S+) grant$/.exec(s);
  if (g && g[1] !== "owner" && g[1] !== "standing") return { basis: "grant", ref: raw.split(/\s+/)[0] };
  if (s === "default" || s === "recommended") return { basis: "default", ref: "" };
  if (s === "judgment" || s === "agent judgment" || s === "judgement" || s === "agent judgement") return { basis: "judgment", ref: "" };
  if (s === "owner" || s === "owner word") return { basis: "owner", ref: "" };
  if (/^owner word\b/.test(s)) return { basis: "owner", ref: rest(10).replace(/^\((.*)\)$/, "$1") };
  if (/^owner\b/.test(s)) return { basis: "owner", ref: rest(5).replace(/^\((.*)\)$/, "$1") };
  return bad(`"${raw}" isn't a basis`, `--basis ${BASIS_FORMS}`);
}

const isOwner = (ctx: Ctx) => ctx.role === "owner" && !ctx.browser;
/** Who reviews the ledger (review.ts): the owner, at a terminal or on the page; never an agent, nor one running as
 *  the owner through an allow rule. */
export const isReviewer = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted;
const ownerOnly = (ctx: Ctx, what: string) => {
  if (!isOwner(ctx)) throw new BoardError(`only the owner, at a terminal, ${what}`, "forbidden", "ask the owner to run it");
};

function linksOf(db: Database, v: unknown): number[] {
  const ids = (Array.isArray(v) ? v : v == null ? [] : String(v).split(",")).map((x) => String(x).trim().replace(/^#/, "")).filter(Boolean);
  const out = new Set<number>();
  for (const x of ids) {
    const id = Number(x);
    if (!Number.isInteger(id) || id <= 0) bad(`--link takes item or goal ids; got "${x}"`, "--link 12,34");
    if (!db.query("SELECT 1 FROM items WHERE id = ?").get(id)) throw new BoardError(`no item #${id}`, "not_found", "chaos search finds items and goals");
    out.add(id);
  }
  return [...out].sort((a, b) => a - b);
}

/** Resolve the basis to a stored one: a grant must name a current grant row; a standing grant names its rule. */
function basisFor(db: Database, v: unknown): { basis: Basis; basis_ref: string; grant_id: number | null } {
  const { basis, ref } = parseBasis(v);
  const basis_ref = text(ref, "basis", 120);
  if (basis === "grant") {
    if (!basis_ref) bad("a grant basis names the grant", "--basis grant:<name> (chaos decisions --kind grant lists them)");
    const g = grantNamed(db, basis_ref);
    if (!g) throw new BoardError(`no current grant named "${basis_ref}"`, "not_found", `the owner records it: chaos decide grant ${basis_ref} --scope "…" --exclude "…; …"`);
    return { basis, basis_ref, grant_id: g.id };
  }
  if (basis === "standing" && !basis_ref) bad("a standing grant basis names it", "--basis standing:<name of the rule>");
  return { basis, basis_ref, grant_id: null };
}

const nowS = () => Math.floor(Date.now() / 1000);
function atOf(v: unknown): number {
  if (v == null || v === "") return nowS();
  const s = String(v).trim();
  const t = parseNow(s) ?? Date.parse(s); // a date or a time without a zone is local, like every date the board prints
  if (Number.isNaN(t)) bad(`--at takes a date (YYYY-MM-DD) or a time; got "${s}"`, "--at 2026-01-31");
  return Math.floor(t / 1000);
}

// ---- writing ----

export interface DecideIn {
  title?: unknown; project?: unknown; kind?: unknown; recommended?: unknown; chosen?: unknown; basis?: unknown; status?: unknown;
  why?: unknown; evidence?: unknown; link?: unknown; at?: unknown; agent?: unknown;
  /** Attachment hashes (media.ts withAttach), never a prop: the files are stored before the row is written. */
  media?: string[];
}

/** How a row is written: a review (review.ts) rides it, and the owner's reversal from the page is allowed. */
interface WriteOpts { review?: Review }
function build(db: Database, ctx: Ctx, a: DecideIn, base?: Out, w: WriteOpts = {}): Fields {
  const kind = a.kind != null ? kindOf(db, a.kind) : base ? base.kind : kindOf(db, a.kind);
  if (kind === "grant" && !base) bad("a grant is recorded with chaos decide grant <name> --scope … --exclude …", "chaos decide grant <name> --scope \"…\" --exclude \"…; …\"");
  if (kind === "review" && !w.review) bad("a review row is the owner's, written by chaos decide ok, question or link", "chaos decide review lists what waits for a review");
  const status = statusOf(a.status, base?.status ?? (kind === "recommendation" ? "pending owner" : "applied"));
  // The owner reverses a row at a terminal, or from the page through the review's Reverse (review.ts reviewer()).
  if (status === "reversed" && !(w.review?.v === "reverse" && isReviewer(ctx))) ownerOnly(ctx, "marks a row reversed");
  const b = a.basis != null ? basisFor(db, a.basis) : base ? { basis: base.basis, basis_ref: base.basis_ref, grant_id: base.grant_id } : basisFor(db, a.basis);
  const f = fieldsFor(kind, status, text(a.recommended ?? base?.recommended, "recommended", 500), text(a.chosen ?? base?.chosen, "chosen", 500));
  return {
    at: a.at != null ? atOf(a.at) : nowS(),
    project: text(a.project ?? base?.project, "project", 60, true),
    kind,
    title: text(a.title ?? base?.title, "title", 200, true),
    ...f,
    ...b,
    actor: ctx.actor,
    status,
    status_why: text(a.why ?? (a.status == null ? base?.status_why : ""), "why", 300),
    evidence: text(a.evidence ?? base?.evidence, "evidence", 2000),
    scope: base?.scope ?? "",
    excludes: base?.excludes.join("\n") ?? "",
    links: JSON.stringify(a.link != null ? linksOf(db, a.link) : base?.links ?? []),
    supersedes: base?.id ?? null,
    reverses: base && status === "reversed" ? base.id : null,
    import_key: null,
    media: Array.isArray(a.media) ? a.media.filter((x) => /^[0-9a-f]{64}$/.test(x)).join(",") : "",
    agent: text(a.agent ?? base?.agent, "agent", 60),
    review: w.review ? JSON.stringify(w.review) : "",
  };
}

/**
 * The field rule, at write time (docs/decisions.md, "Fields"): a row applied or pending the owner says what was
 * chosen or done; a decision kind names the recommended path; an action row that names none records ONLY_PATH. A
 * reversal (the owner's call on a row as it stands) and the rows grants and reviews write are outside it.
 */
function fieldsFor(kind: string, status: Status, recommended: string, chosen: string): { recommended: string; chosen: string } {
  if (status === "reversed" || OWN_WRITER_KINDS.has(kind)) return { recommended, chosen };
  if (!chosen && needsChosen(kind, status))
    bad(`a row that is ${status} says what was chosen or done: --chosen is required`, `pass --chosen "<what was done, e.g. merged !123 at 1a2b3c4d>"${status === "pending owner" ? ' (or "waits on the owner: …")' : ""}`);
  if (!recommended && DECISION_KINDS.has(kind))
    bad(`a ${kind} row names the recommended path: --recommended is required`, `pass --recommended "<the path you recommended>" (an action with no alternative is a kind such as run, merge or publish, where it defaults to "${ONLY_PATH}")`);
  return { recommended: recommended || ONLY_PATH, chosen };
}

/** The line a write adds when it filled recommended with ONLY_PATH itself, so the caller sees it. */
function defaultedNote(db: Database, a: DecideIn, r: Out): string {
  if (r.recommended !== ONLY_PATH || String(a.recommended ?? "").trim()) return "";
  if (r.supersedes != null && get(db, r.supersedes).recommended === ONLY_PATH) return "";
  return `\nrecommended: "${ONLY_PATH}" (an action row with no --recommended; pass --recommended "…" to name the path)`;
}

export function decide(db: Database, ctx: Ctx, a: DecideIn): Out {
  return get(db, append(db, build(db, ctx, a)));
}

export function supersede(db: Database, ctx: Ctx, id: number, a: DecideIn, w: WriteOpts = {}): Out {
  const old = get(db, id);
  if (!old.current) throw new BoardError(`D${id} is already ${old.shown_status} by D${old.superseded_by}`, "conflict", `supersede the current row: chaos decide supersede ${chainHead(db, id)} …`);
  if (old.audit) throw new BoardError(`D${id} is the grant ledger's record of a permission change: it is never changed`, "forbidden", "revoke the grant itself: chaos grants revoke <D id>");
  if (old.kind === "grant") ownerOnly(ctx, "changes or revokes a grant");
  if (old.review && !w.review) bad(`D${id} is the owner's review: it is never changed`, "review again: chaos decide ok <id>");
  if (a.kind === "grant") bad("a row can't become a grant", "chaos decide grant <name> --scope … --exclude …");
  const row = build(db, ctx, a, old, w);
  const same = (["project", "kind", "title", "recommended", "chosen", "basis", "basis_ref", "status", "status_why", "evidence", "links", "agent"] as const)
    .every((k) => String(row[k]) === String(k === "links" ? JSON.stringify(old.links) : old[k]));
  if (same) bad(`nothing changes D${id}`, "pass what changed: --status, --chosen, --evidence, --why, …");
  if (old.kind !== "grant") return get(db, append(db, row));
  // A change to the owner's grant of autonomy widens or narrows what agents may do: its grant-ledger row lands with it.
  const gl = require("./grant-ledger") as typeof import("./grant-ledger");
  return gl.inTx(db, () => {
    const out = get(db, append(db, row));
    gl.record(db, ctx, row.status === "reversed" ? { event: "revoke", source: "ledger", ref: old.title, command: `decide supersede ${id} --status reversed (grant ${old.title}, D${out.id})` }
      : { event: "grant", source: "ledger", ref: old.title, command: `decide supersede ${id} (grant ${old.title}, D${out.id})`, scope: out.scope });
    return out;
  });
}

/** The current row at the end of a supersede chain. */
function chainHead(db: Database, id: number): number {
  let r = get(db, id);
  while (r.superseded_by != null) r = get(db, r.superseded_by);
  return r.id;
}

// ---- agent activity: a run of work as a row in progress, finished by a row that supersedes it ----

/** The agent a title names before its colon ("board-build: ship the strip"), when no --agent is given. */
const agentOfTitle = (title: unknown) => /^([\w][\w.-]{0,39}):\s/.exec(String(title ?? "").trim())?.[1] ?? "";

/** Open a row of work: status in progress, attributed to the calling pane, with the agent doing it. */
export function start(db: Database, ctx: Ctx, a: DecideIn): Out {
  if (a.status != null && statusOf(a.status) !== "in progress") bad("a started row is in progress; its end is chaos decide finish", "chaos decide finish <id> --status applied");
  return decide(db, ctx, { ...a, kind: a.kind ?? "run", basis: a.basis ?? "judgment", status: "in progress", agent: a.agent ?? agentOfTitle(a.title) });
}

/** Close a row in progress: a supersede with the status it ended in, and how long it ran. */
export function finish(db: Database, ctx: Ctx, id: number, a: DecideIn): Out {
  const old = get(db, id);
  if (old.current && old.shown_status !== "in progress")
    throw new BoardError(`D${id} isn't in progress (it's ${old.shown_status})`, "conflict", `move it on with chaos decide supersede ${id} …`);
  if (a.status == null || a.status === "") bad("--status says how it ended", '--status applied (or "pending owner", held)');
  if (statusOf(a.status) === "in progress") bad("a finished row isn't in progress", "to add evidence while it runs: chaos decide supersede <id> --evidence …");
  return supersede(db, ctx, id, a);
}

/** The hours after which a row still in progress reads as stale (setting ledger.active_stale_h). */
export const staleHours = (db: Database): number => { try { return Number(getSetting(db, "ledger.active_stale_h")) || 6; } catch { return 6; } };

/** Current rows in progress, oldest first: who, on what, for how long, and whether it has gone stale. */
export function active(db: Database, now = nowS()) {
  const staleS = staleHours(db) * 3600;
  return all(db).filter((r) => r.current && r.shown_status === "in progress").map((r) => {
    const age_s = Math.max(0, now - (r.active_since ?? r.at));
    return { ...r, agent: r.agent || agentOfTitle(r.title), age_s, stale: age_s >= staleS }; // a plain "name: task" row names its agent too
  }).sort((a, b) => b.age_s - a.age_s || a.id - b.id);
}
export type Active = ReturnType<typeof active>[number];

/** 45s, 12m, 3h 10m, 2d 4h. */
export function spanText(s: number): string {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) { const m = Math.floor((s % 3600) / 60); return `${Math.floor(s / 3600)}h${m ? ` ${m}m` : ""}`; }
  const h = Math.floor((s % 86400) / 3600);
  return `${Math.floor(s / 86400)}d${h ? ` ${h}h` : ""}`;
}

export function activeText(rows: Active[], staleH: number): string {
  if (!rows.length) return "no rows in progress";
  const stale = rows.filter((r) => r.stale).length;
  return [...rows.map((r) => `D${String(r.id).padEnd(4)} ${spanText(r.age_s).padEnd(7)} ${clip(r.project, 14).padEnd(14)} ${clip(r.agent || r.by, 18).padEnd(18)} ${clip(r.title, 60)}${r.agent && r.by !== r.agent ? ` | ${r.by}` : ""}${r.stale ? " | STALE" : ""}`),
    "", `${rows.length} in progress${stale ? ` · ${stale} stale (over ${staleH}h): finish each with chaos decide finish <id> --status …` : ""}`].join("\n");
}

export function recordGrant(db: Database, ctx: Ctx, a: { name?: unknown; scope?: unknown; exclude?: unknown; evidence?: unknown; project?: unknown }): Out {
  ownerOnly(ctx, "records a grant");
  const name = String(a.name ?? "").trim().toLowerCase();
  if (!KIND_RE.test(name) || name.length > 40) bad(`a grant's name is 1-40 chars of a-z, 0-9 and single - _ . ; got "${a.name ?? ""}"`, "chaos decide grant full-autonomy --scope …");
  const scope = text(a.scope, "scope", 300, true);
  const excludes = String(a.exclude ?? "").split(/[;\n]/).map((s) => text(s, "exclude", 200)).filter(Boolean);
  const old = grantNamed(db, name);
  const gl = require("./grant-ledger") as typeof import("./grant-ledger");
  return gl.inTx(db, () => {
    const row = get(db, append(db, {
      at: nowS(), project: text(a.project ?? "all", "project", 60, true), kind: "grant", title: name, recommended: "", chosen: `granted: ${scope}`,
      basis: "owner", basis_ref: "", grant_id: null, actor: ctx.actor, status: "applied", status_why: "", evidence: text(a.evidence, "evidence", 2000),
      scope, excludes: excludes.join("\n"), links: "[]", supersedes: old?.id ?? null, reverses: null, import_key: null,
    }));
    gl.record(db, ctx, { event: "grant", source: "ledger", ref: name, command: `decide grant ${name} --scope "${scope}"${excludes.length ? ` --exclude "${excludes.join("; ")}"` : ""} (D${row.id})`, scope: `${row.project === "all" ? "every project" : row.project}: ${scope}`, holder: row.project === "all" ? "any agent" : `agents on ${row.project}` });
    return row;
  });
}

/**
 * The grant ledger's write (grant-ledger.ts): one kind `grant` row for a permission granted, revoked, expired or
 * refused, with what and who in its audit. Inside the caller's transaction, so the grant and its row land together
 * or neither does. No setting or grant turns it off: the caller never asks one.
 */
export function appendAudit(db: Database, f: { actor: string; title: string; chosen: string; basis: Basis; basis_ref: string; status_why: string; evidence: string; audit: Audit }, at = nowS()): Out {
  const clean = (v: string, max: number) => redact(String(v ?? "")).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  const audit = { ...f.audit, command: clean(f.audit.command, 400), scope: clean(f.audit.scope, 300) };
  return get(db, append(db, {
    at, project: "all", kind: "grant", title: clean(f.title, 200), recommended: "", chosen: clean(f.chosen, 500), basis: f.basis, basis_ref: clean(f.basis_ref, 120), grant_id: null,
    actor: f.actor, status: "applied", status_why: clean(f.status_why, 300), evidence: clean(f.evidence, 2000), scope: audit.scope, excludes: "", links: "[]",
    supersedes: null, reverses: null, import_key: null, audit: JSON.stringify(audit),
  }));
}

/** Every row the grant ledger wrote, oldest first, each with its audit. */
export function auditRows(db: Database): (Out & { audit: Audit })[] {
  ready(db);
  const rows = db.query<Row, []>("SELECT * FROM decisions WHERE audit != '' ORDER BY id").all();
  return rows.map((r) => outOf(r, new Map(), null) as Out & { audit: Audit });
}

/** The owner's review row (review.ts): kind review, basis owner, its verdict in `review`. */
export function appendReview(db: Database, ctx: Ctx, f: { project: string; title: string; chosen: string; evidence?: string; links?: number[]; review: Review }): Out {
  if (!isReviewer(ctx)) throw new BoardError("only the owner reviews the ledger", "forbidden", "the owner reviews on Approvals → Ledger → Review, or types chaos decide ok <id>");
  return get(db, append(db, {
    at: nowS(), project: text(f.project, "project", 60, true), kind: "review", title: text(f.title, "title", 200, true), recommended: "", chosen: text(f.chosen, "chosen", 500),
    basis: "owner", basis_ref: "", grant_id: null, actor: ctx.actor, status: "applied", status_why: "", evidence: text(f.evidence, "evidence", 2000), scope: "", excludes: "",
    links: JSON.stringify(f.links ?? []), supersedes: null, reverses: null, import_key: null, review: JSON.stringify(f.review),
  }));
}

export function addKind(db: Database, ctx: Ctx, kind: unknown, summary: unknown): { kind: string; summary: string } {
  const k = String(kind ?? "").trim().toLowerCase();
  if (!KIND_RE.test(k) || k.length > 24) bad(`a kind is 1-24 chars of a-z, 0-9 and single - _ . ; got "${kind ?? ""}"`, 'chaos decide kind media "images, video, audio"');
  if (kinds(db).some((x) => x.kind === k)) throw new BoardError(`"${k}" is already a kind`, "conflict", "chaos decisions kinds lists them");
  const s = text(summary, "summary", 120, true);
  ensure(db);
  db.run("INSERT INTO decision_kinds (kind, summary, actor, at) VALUES (?, ?, ?, ?)", [k, s, ctx.actor, nowS()]);
  return { kind: k, summary: s };
}

// ---- backfilling the fields rows were written without ----

/** The reason every backfill row carries: the row it supersedes was written before the field rule. */
export const BACKFILL_WHY = "backfill: field not recorded at write time";
const SHA = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
/** The commit an evidence line lands on: the far end of a range (a..b), else its first sha. */
const shaIn = (evidence: string) => /\b([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})\b/.exec(evidence)?.[2] ?? SHA.exec(evidence)?.[0] ?? "";

/** What an action row did, read from its title (less the agent before its colon) and the sha its evidence lands on. */
export function proposeChosen(r: Pick<Out, "title" | "evidence">): string {
  const action = r.title.trim().replace(/^[\w][\w.-]{0,39}:\s+/, "");
  const sha = SHA.test(action) ? "" : shaIn(r.evidence);
  if (!sha) return clip(action, 500);
  const m = /^(.*?)(\s+\([^()]*\))$/.exec(action); // "merged !123 (the fix)" → "merged !123 at 1a2b3c4d (the fix)"
  return clip(m ? `${m[1]} at ${sha}${m[2]}` : `${action} at ${sha}`, 500);
}

export interface Backfill { id: number; kind: string; title: string; chosen: string; recommended: string; skip: string | null; row: number | null }

/**
 * The current rows that say neither what was chosen nor (for a decision kind) the recommended path, and what a
 * backfill writes for each: a supersede row with chosen read from the row (proposeChosen), recommended ONLY_PATH
 * for an action row, and BACKFILL_WHY. It only adds rows; a decision row without its recommended path is skipped,
 * since nothing in the row says what was recommended. The owner or the master.
 */
export function backfillFields(db: Database, ctx: Ctx, apply: boolean): Backfill[] {
  if (!isOwner(ctx) && ctx.role !== "master") throw new BoardError("only the owner or the master backfills ledger fields", "forbidden", "ask the master to run it");
  const out: Backfill[] = all(db).filter((r) => r.current && r.missing.includes("chosen")).map((r) => {
    const skip = !r.recommended && DECISION_KINDS.has(r.kind) ? `a ${r.kind} row: its recommended path isn't in the row; the pane that wrote it supersedes it` : null;
    return { id: r.id, kind: r.kind, title: r.title, chosen: proposeChosen(r), recommended: r.recommended || ONLY_PATH, skip, row: null };
  });
  if (!apply) return out;
  const write = () => { for (const b of out.filter((x) => !x.skip)) {
    const old = get(db, b.id);
    b.row = supersede(db, ctx, b.id, { chosen: b.chosen, recommended: b.recommended, why: clip(old.status_why ? `${old.status_why}; ${BACKFILL_WHY}` : BACKFILL_WHY, 300) }).id;
  } };
  db.inTransaction ? write() : db.transaction(write).immediate();
  return out;
}

export function backfillText(rows: Backfill[], applied: boolean): string {
  if (!rows.length) return "every current row carries its fields: nothing to backfill";
  const todo = rows.filter((b) => !b.skip), skipped = rows.length - todo.length;
  return [...rows.map((b) => b.skip ? `D${b.id} skipped: ${b.skip}` : `D${b.id}${b.row ? ` → D${b.row}` : ""}  chosen "${clip(b.chosen, 90)}" · recommended "${b.recommended}"`), "",
    applied ? `backfilled ${todo.length} (each a supersede row: ${BACKFILL_WHY})${skipped ? `, ${skipped} skipped` : ""}`
      : `${todo.length} to backfill${skipped ? `, ${skipped} skipped` : ""}; write them: chaos decide backfill-fields --apply`].join("\n");
}

// ---- importing a ledger file ----

export const TSV_COLUMNS = ["date", "project", "kind", "title", "recommended", "chosen", "basis", "status", "evidence"] as const;

/** A ledger file's status, leniently: the longest known status it starts with, and the rest as its why. */
function fileStatus(v: string): { status: Status; why: string } {
  const s = v.trim().toLowerCase().replace(/[-_]/g, " ");
  const hit = [...STATUSES].sort((a, b) => b.length - a.length).find((x) => s === x || s.startsWith(`${x} `));
  if (!hit) bad(`status "${v}" isn't one of ${STATUSES.join(", ")}`, "fix the status column");
  return { status: hit as Status, why: s.slice(hit!.length).trim() };
}

export interface ImportOut { added: number[]; skipped: { line: number; id: number; key: string }[]; rows: number }
export function importTsv(db: Database, ctx: Ctx, body: string, dryRun = false): ImportOut {
  if (!isOwner(ctx) && ctx.role !== "master") throw new BoardError("only the owner or the master imports a ledger file", "forbidden", "ask the owner to run it");
  const lines = body.replace(/\r/g, "").split("\n");
  const head = (lines.shift() ?? "").split("\t").map((s) => s.trim().toLowerCase());
  if (TSV_COLUMNS.some((c, i) => head[i] !== c)) bad(`the first line must be the columns: ${TSV_COLUMNS.join(", ")} (tab-separated)`, "fix the header line");
  ready(db);
  const errors: string[] = [], missingGrants = new Set<string>(), rows: { line: number; f: Fields }[] = [], skipped: ImportOut["skipped"] = [];
  const seen = new Set<string>();
  lines.forEach((l, i) => {
    const line = i + 2;
    if (!l.trim()) return;
    const c = l.split("\t");
    if (c.length !== TSV_COLUMNS.length) { errors.push(`line ${line}: ${c.length} columns, want ${TSV_COLUMNS.length}`); return; }
    const [date, project, kind, title, recommended, chosen, basis, status, evidence] = c.map((s) => s.trim());
    try {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) bad(`date "${date}" isn't YYYY-MM-DD`, "");
      const key = `${date}|${project}|${title}`;
      if (seen.has(key)) bad(`the same date, project and title as an earlier line`, "");
      seen.add(key);
      const had = db.query<{ id: number }, [string]>("SELECT id FROM decisions WHERE import_key = ?").get(key);
      if (had) { skipped.push({ line, id: had.id, key }); return; }
      const k = kindOf(db, kind);
      if (k === "grant") bad("a grant is recorded with chaos decide grant, not imported", "");
      const pb = parseBasis(basis);
      let b: { basis: Basis; basis_ref: string; grant_id: number | null };
      if (pb.basis === "grant" && !grantNamed(db, pb.ref)) { missingGrants.add(pb.ref); b = { basis: "grant", basis_ref: pb.ref, grant_id: null }; }
      else b = basisFor(db, basis);
      const st = fileStatus(status);
      if (st.status === "reversed") ownerOnly(ctx, "marks a row reversed");
      const fl = fieldsFor(k, st.status, text(recommended, "recommended", 500), text(chosen, "chosen", 500));
      rows.push({ line, f: {
        at: atOf(date), project: text(project, "project", 60, true), kind: k, title: text(title, "title", 200, true), ...fl, ...b, actor: ctx.actor, status: st.status, status_why: text(st.why, "why", 300), evidence: text(evidence, "evidence", 2000),
        scope: "", excludes: "", links: "[]", supersedes: null, reverses: null, import_key: key,
      } });
    } catch (e) {
      if (e instanceof BoardError) errors.push(`line ${line}: ${e.message}${e.fix && e.code !== "invalid" ? ` (fix: ${e.fix})` : ""}`);
      else throw e;
    }
  });
  if (missingGrants.size) errors.push(...[...missingGrants].map((g) => `no current grant named "${g}": the owner records it first: chaos decide grant ${g} --scope "…" --exclude "…; …"`));
  if (errors.length) throw new BoardError(`the file has ${errors.length} problem${errors.length === 1 ? "" : "s"}; nothing was imported`, "invalid",
    errors.length === 1 ? errors[0] : "fix each line below and import again (lines already in the ledger are skipped)", { compact: errors.join("\n") });
  const added = dryRun ? [] : rows.map((r) => append(db, r.f));
  return { added, skipped, rows: rows.length };
}

// ---- listing ----

export const SORTS = ["at", "project", "kind", "status"] as const;
export interface ListOpts { project?: string; kind?: string; basis?: string; status?: string; actor?: string; since?: string; sort?: string; all?: boolean; text?: string; grant?: string; link?: number; active?: boolean; goal?: number }

/** The owner's review module, loaded when a read needs it (it reads this one). */
const reviewMod = () => require("./review") as typeof import("./review");

export function list(db: Database, o: ListOpts = {}): Out[] {
  const eq = (a: string, b?: string) => !b || a.toLowerCase() === b.trim().toLowerCase();
  if (o.basis && !(BASES as readonly string[]).includes(o.basis)) bad(`--basis is one of ${BASES.join(", ")}`, "--basis grant");
  if (o.status && !(SHOWN_STATUSES as readonly string[]).includes(o.status.replace(/[-_]/g, " "))) bad(`--status is one of ${SHOWN_STATUSES.join(", ")}`, '--status "pending owner"');
  const sort = (o.sort ?? "at").toLowerCase();
  if (!(SORTS as readonly string[]).includes(sort)) bad(`--sort is one of ${SORTS.join(", ")}`, "--sort project");
  const since = o.since ? Math.floor(parseSince(o.since) / 1000) : 0;
  const q = o.text?.trim().toLowerCase();
  const every = all(db);
  // --goal: the rows that belong to the goal (review.ts goalsOf: linked, auto, by run, by project).
  if (o.goal != null && !db.query("SELECT 1 FROM items WHERE id = ? AND kind = 'goal'").get(o.goal)) throw new BoardError(`#${o.goal} isn't a goal`, "not_found", "chaos goals lists them");
  const inGoal = o.goal != null ? reviewMod().goalsOf(db, every).of : null;
  // The owner's review rows (review.ts) show only when asked for: --kind review.
  const rows = every.filter((r) => (r.kind !== "review" || eq(r.kind, o.kind) && !!o.kind) && (!inGoal || (inGoal.get(r.id) ?? []).some((x) => x.goal === o.goal))
    && (o.all || r.current || (o.status && r.shown_status === o.status.replace(/[-_]/g, " ")))
    && eq(r.project, o.project) && eq(r.kind, o.kind) && eq(r.basis, o.basis) && eq(r.shown_status, o.status?.replace(/[-_]/g, " "))
    && (!o.actor || eq(r.by, o.actor) || eq(r.actor, o.actor)) && r.at >= since && (!o.grant || eq(r.basis_ref, o.grant) && r.basis === "grant")
    && (!o.link || r.links.includes(o.link)) && (!o.active || (r.current && r.shown_status === "in progress"))
    && (!q || [r.title, r.recommended, r.chosen, r.evidence, r.basis_ref, r.status_why].some((s) => s.toLowerCase().includes(q))));
  const key = (r: Out) => (sort === "at" ? "" : sort === "status" ? String(SHOWN_STATUSES.indexOf(r.shown_status)).padStart(2, "0") : (r as any)[sort].toLowerCase());
  return rows.sort((a, b) => key(a).localeCompare(key(b)) || (sort === "at" ? b.at - a.at : 0) || b.id - a.id);
}

/** How much ran on each basis, and how much waits on the owner, over the given rows. */
export function counts(rows: Out[]) {
  const basis = Object.fromEntries(BASES.map((b) => [b, rows.filter((r) => r.basis === b).length])) as Record<Basis, number>;
  const status = Object.fromEntries(SHOWN_STATUSES.map((s) => [s, rows.filter((r) => r.shown_status === s).length]));
  return { total: rows.length, basis, status, pending_owner: status["pending owner"] ?? 0 };
}

const day = (s: number) => localDay(s * 1000);
const clip = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);
export function lineOf(r: Out): string {
  const what = r.audit ? `${r.audit.class}${r.audit.holder ? `, for ${r.audit.holder}` : ""}` : r.kind === "grant" ? `scope: ${r.scope}` : r.chosen ? `chose: ${r.chosen}` : r.recommended ? `recommends: ${r.recommended}` : "";
  return `D${String(r.id).padEnd(4)} ${day(r.at)} ${clip(r.project, 14).padEnd(14)} ${clip(r.kind, 10).padEnd(10)} ${clip(r.shown_status, 13).padEnd(13)} ${clip(r.title, 60)}${what ? ` | ${clip(what, 50)}` : ""} | ${r.basis_text} | ${r.by}`;
}
export function listText(rows: Out[]): string {
  if (!rows.length) return "no decisions match";
  const c = counts(rows);
  const tally = BASES.filter((b) => c.basis[b]).map((b) => `${BASIS_LABEL[b]} ${c.basis[b]}`).join(" · ");
  return [...rows.map(lineOf), "", `${c.total} row${c.total === 1 ? "" : "s"}: ${tally}${c.pending_owner ? ` · ${c.pending_owner} pending owner` : ""}`].join("\n");
}
export function detailText(db: Database, r: Out): string {
  const row = (k: string, v: string | null | undefined) => (v ? `${k.padEnd(12)} ${v}` : null);
  const g = r.grant_id ? get(db, r.grant_id) : null;
  return [
    `D${r.id} ${r.title}`,
    row("Status", `${r.shown_status}${r.status_why ? ` (${r.status_why})` : ""}${r.superseded_by ? ` by D${r.superseded_by}` : ""}`),
    row("Project", r.project), row("Kind", r.kind), row("When", day(r.at)), row("By", r.by), row("Agent", r.agent),
    row("Running", r.current && r.active_since != null ? `for ${spanText(Math.max(0, nowS() - r.active_since))}` : null), row("Ran", r.ran_s != null ? spanText(r.ran_s) : null),
    row("Recommended", r.recommended || (r.missing.includes("recommended") ? "not recorded" : "")), row("Chosen", r.chosen || (r.missing.includes("chosen") ? "not recorded" : "")),
    row("Basis", `${BASIS_LABEL[r.basis]}${r.basis_ref ? `: ${r.basis_ref}` : ""}${g ? ` (D${g.id})` : ""}`),
    row("Scope", r.scope), row("Excludes", r.excludes.join("; ")),
    row("Evidence", r.evidence), row("Links", r.links.map((x) => `#${x}`).join(" ")),
    row("Supersedes", r.supersedes ? `D${r.supersedes}` : null),
  ].filter(Boolean).join("\n");
}

// ---- the owner's queue: rows waiting on him feed Needs and Next 3 (needs.ts) ----

export function pendingOwner(db: Database): Out[] {
  try { return all(db).filter((r) => r.current && r.shown_status === "pending owner"); } catch { return []; }
}

/** What the Ledger page reads: every row (history too), the grants, the kinds, the chain. */
export function ledgerView(db: Database) {
  const rows = all(db);
  return { rows, grants: rows.filter((r) => isOwnerGrant(r) && r.current), kinds: kinds(db), counts: counts(rows.filter((r) => r.current && r.kind !== "review")), chain: verify(db), bases: BASIS_LABEL,
    active: active(db), stale_h: staleHours(db), review: reviewMod().reviewFacts(db, rows) };
}

// ---- commands ----

const s = (description: string, e?: readonly string[]) => ({ type: "string" as const, description, ...(e ? { enum: [...e] } : {}) });
const ROW_PROPS = {
  project: s("the project (free text, filterable)"),
  kind: s("the kind of row (chaos decisions kinds lists them)"),
  recommended: s("the recommended path"),
  chosen: s("what was chosen or done"),
  basis: s(`on what basis: ${BASIS_FORMS}`),
  status: s(`one of ${STATUSES.join(", ")} (default applied; a recommendation: pending owner)`),
  why: s("a short word on the status (what it waits on)"),
  evidence: s("links, shas, item ids"),
  link: { type: "array" as const, items: { type: "string" as const }, description: "item or goal ids it belongs to: --link 12,34" },
  at: s("when (YYYY-MM-DD or a time; default now)"),
};

export const COMMANDS: Command[] = [
  {
    name: "decide", tool: "decide", write: true,
    summary: `Add a row to the decision ledger: what was decided or done, the recommended path, what was chosen, on what basis (${BASIS_FORMS}), its status and evidence. A row applied or pending the owner needs --chosen; a decision kind (${[...DECISION_KINDS].join(", ")}) needs --recommended, and an action row without one records "${ONLY_PATH}". Attributed to the calling pane; append-only (correct with decide supersede).`,
    props: { title: s("what was decided or done"), ...ROW_PROPS }, required: ["title", "project", "kind", "basis"], positional: ["title"],
    run: (db, a, ctx) => { const r = decide(db, ctx, a); return { decision: r, compact: `${lineOf(r)}${defaultedNote(db, a, r)}` }; },
  },
  {
    name: "decide.supersede", tool: "decide_supersede", write: true,
    summary: "Correct or move on a row: a new row that supersedes it, with what changed (--status, --chosen, --evidence, …) and the rest carried over. --status reversed is the owner's only.",
    props: { id: { type: "integer", description: "the row (D<id>)" }, title: s("a new title"), ...ROW_PROPS }, required: ["id"], positional: ["id"],
    run: (db, a, ctx) => { const { id, ...rest } = a; const r = supersede(db, ctx, Number(id), rest); return { decision: r, compact: `${lineOf(r)}${defaultedNote(db, rest, r)}` }; },
  },
  {
    name: "decide.start", tool: "decide_start", write: true,
    summary: "Open a row of work for a background agent: status in progress, attributed to the calling pane, with the agent (--agent, or the title's word before its colon). Prints its id; end it with decide finish. Kind defaults to run, basis to judgment.",
    props: { title: s("what the agent is doing"), agent: s("the agent's name (default: the title's word before a colon)"), project: ROW_PROPS.project, kind: ROW_PROPS.kind, basis: ROW_PROPS.basis,
      recommended: ROW_PROPS.recommended, why: ROW_PROPS.why, evidence: ROW_PROPS.evidence, link: ROW_PROPS.link, status: s("in progress, the only status a started row has (its end is decide finish)") },
    required: ["title", "project"], positional: ["title"],
    run: (db, a, ctx) => { const r = start(db, ctx, a); return { decision: r, id: r.id, compact: `D${r.id}  in progress  ${r.project}  ${r.title} | ${r.agent ? `agent ${r.agent}, ` : ""}pane ${r.by}${defaultedNote(db, a, r)}\nfinish it: chaos decide finish ${r.id} --status applied --chosen "…" --evidence "…"` }; },
  },
  {
    name: "decide.finish", tool: "decide_finish", write: true,
    summary: "End a row in progress: a row that supersedes it with how it ended (--status applied, pending owner or held), what was done, the evidence, and how long it ran.",
    props: { id: { type: "integer", description: "the row in progress (D<id>)" }, status: s("how it ended: applied, pending owner, held (reversed: the owner's only)"),
      recommended: ROW_PROPS.recommended, chosen: ROW_PROPS.chosen, why: ROW_PROPS.why, evidence: ROW_PROPS.evidence, link: ROW_PROPS.link },
    required: ["id", "status"], positional: ["id"],
    run: (db, a, ctx) => {
      const { id, ...rest } = a;
      const r = finish(db, ctx, Number(id), rest);
      return { decision: r, ran_s: r.ran_s, compact: `${lineOf(r)}${defaultedNote(db, rest, r)}${r.ran_s != null ? `\nran ${spanText(r.ran_s)} (D${r.supersedes} → D${r.id})` : ""}` };
    },
  },
  {
    name: "decide.grant", tool: "decide_grant", write: true,
    summary: "Record a grant the owner gives (the owner only, at a terminal): its name, scope and exclusions, so action rows cite it with --basis grant:<name>. Recording the same name again supersedes the old grant.",
    props: { name: s("the grant's name, e.g. full-autonomy"), scope: s("what it covers"), exclude: s("what it doesn't cover, separated by ;"), project: s("the project it covers (default all)"), evidence: s("where the owner said it") },
    required: ["name", "scope"], positional: ["name"],
    run: (db, a, ctx) => { const r = recordGrant(db, ctx, a); return { decision: r, compact: detailText(db, r) }; },
  },
  {
    name: "decide.kind", tool: "decide_kind", write: true,
    summary: "Add a kind of ledger row (an open set): its name and what it is.",
    props: { kind: s("the kind, 1-24 chars of a-z 0-9 - _ ."), summary: s("what a row of this kind is") }, required: ["kind", "summary"], positional: ["kind", "summary"],
    run: (db, a, ctx) => addKind(db, ctx, a.kind, a.summary),
  },
  {
    name: "decide.import", tool: "decide_import", write: true,
    summary: `Import a ledger file (the owner or the master): tab-separated, columns ${TSV_COLUMNS.join(", ")}. Every line is checked first and nothing is written if one fails; a line already imported (same date, project and title) is skipped, so importing twice adds nothing.`,
    props: { file: s("the .tsv file's path"), dry_run: { type: "boolean", description: "check only; write nothing" } }, required: ["file"], positional: ["file"],
    run: async (db, a, ctx) => {
      const f = Bun.file(String(a.file));
      if (!(await f.exists())) throw new BoardError(`no file at ${a.file}`, "not_found", "pass the path of the .tsv file");
      const r = importTsv(db, ctx, await f.text(), !!a.dry_run);
      return { ...r, compact: `${a.dry_run ? `checked ${r.rows} new` : `added ${r.added.length}`}, skipped ${r.skipped.length} already in the ledger` };
    },
  },
  {
    name: "decide.backfill-fields", tool: "decide_backfill_fields", write: true,
    summary: `Backfill the fields rows were written without (the owner or the master): each current row applied or pending the owner with no chosen gets a supersede row with chosen read from its title and evidence, recommended "${ONLY_PATH}" for an action row, and the reason "${BACKFILL_WHY}". Only adds rows; --dry-run (the default) lists them, --apply writes them.`,
    props: { dry_run: { type: "boolean", description: "list what it would write (the default)" }, apply: { type: "boolean", description: "write the supersede rows" } },
    run: (db, a, ctx) => {
      if (a.apply && a.dry_run) bad("--dry-run and --apply together", "pass one: --dry-run lists, --apply writes");
      const rows = backfillFields(db, ctx, !!a.apply);
      return { rows, applied: !!a.apply, compact: backfillText(rows, !!a.apply) };
    },
  },
  {
    name: "decisions", tool: "decisions",
    summary: "The decision ledger: current rows (--all adds superseded ones), filtered by --project, --kind, --basis, --status, --actor, --since, --grant, --link or --text, sorted by --sort at|project|kind|status, with counts per basis. Read-only.",
    props: {
      project: s("only this project"), kind: s("only this kind"), basis: s("only this basis", BASES), status: s("only this status", SHOWN_STATUSES),
      actor: s("only rows by this pane (or owner)"), since: s("30m, 2h, 7d or a date"), sort: s("at (default, newest first), project, kind or status", SORTS),
      all: { type: "boolean", description: "include superseded and reversed rows" }, text: s("only rows whose words contain this"),
      grant: s("only rows that ran under this grant"), link: { type: "integer", description: "only rows linked to this item or goal" },
      goal: { type: "integer", description: "only rows that belong to this goal: linked to it or an item under it, auto (evidence names its items or their MRs), in a run already in it, or by project (a domain goal)" },
      active: { type: "boolean", description: "only rows in progress (background agents at work), oldest first, with their age and a stale mark" },
    },
    run: (db, a) => {
      if (a.active) {
        const kept = new Set(list(db, a).map((r) => r.id)), rows = active(db).filter((r) => kept.has(r.id));
        return { decisions: rows, stale_h: staleHours(db), compact: activeText(rows, staleHours(db)) };
      }
      const rows = list(db, a);
      if (a.goal == null) return { decisions: rows, counts: counts(rows), chain: verify(db), compact: listText(rows) };
      const of = reviewMod().goalsOf(db, all(db)).of, how = (r: Out) => (of.get(r.id) ?? []).find((x) => x.goal === Number(a.goal))?.how ?? "link";
      const mark: Record<string, string> = { link: "", auto: " [auto]", run: " [run]", project: " [by project]" };
      return { decisions: rows.map((r) => ({ ...r, goal_how: how(r) })), counts: counts(rows), chain: verify(db),
        compact: listText(rows).split("\n").map((l, i) => (i < rows.length ? `${l}${mark[how(rows[i])]}` : l)).join("\n") };
    },
  },
  {
    name: "decisions.kinds", tool: "decisions_kinds", summary: "The kinds a ledger row can be (built in, and those added with decide kind). Read-only.", props: {},
    run: (db) => { const k = kinds(db); return { kinds: k, compact: k.map((x) => `${x.kind.padEnd(16)} ${x.summary}${x.builtin ? "" : ` (added by ${x.by})`}`).join("\n") }; },
  },
  {
    name: "decision", tool: "decision", summary: "One ledger row in full: recommended, chosen, basis (and the grant it cites), status, evidence, links, and what superseded it. Read-only.",
    props: { id: { type: "integer", description: "the row (D<id>)" } }, required: ["id"], positional: ["id"],
    run: (db, a) => { const r = get(db, Number(a.id)); return { decision: r, compact: detailText(db, r) }; },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/decisions/active") { const rows = active(db); return Response.json({ rows, stale_h: staleHours(db), count: rows.length, stale: rows.filter((r) => r.stale).length }); }
  if (url.pathname !== "/api/decisions") return null;
  return Response.json(ledgerView(db));
}
