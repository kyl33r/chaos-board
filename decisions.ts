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

// ---- registries ----

/** The kinds a row can be. An open set: `board decide kind <name> "<what it is>"` adds one (decision_kinds). */
export const KINDS: readonly { kind: string; summary: string }[] = [
  { kind: "decision", summary: "a choice between paths" },
  { kind: "recommendation", summary: "a path an agent recommends, not yet chosen" },
  { kind: "grant", summary: "the owner's grant of autonomy: its scope and exclusions (the owner only)" },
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
];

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
}
export interface Out extends Omit<Row, "links" | "excludes" | "prev" | "hash" | "import_key"> {
  links: number[]; excludes: string[]; current: boolean; shown_status: (typeof SHOWN_STATUSES)[number];
  superseded_by: number | null; by: string; basis_text: string;
}

const FIELDS = ["at", "project", "kind", "title", "recommended", "chosen", "basis", "basis_ref", "grant_id", "actor", "status", "status_why",
  "evidence", "scope", "excludes", "links", "supersedes", "reverses", "import_key"] as const;
type Fields = { [K in (typeof FIELDS)[number]]: Row[K] } & { media?: string };
// A row's attachment hashes join its digest only when it has some, so every row written before them hashes as it did.
const digest = (prev: string, r: Record<string, unknown>) =>
  createHash("sha256").update(`${prev}\n${JSON.stringify([...FIELDS.map((f) => r[f] ?? null), ...(r.media ? [r.media] : [])])}`).digest("hex");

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
  if (!db.query<{ name: string }, []>("PRAGMA table_info(decisions)").all().some((c) => c.name === "media"))
    db.exec("ALTER TABLE decisions ADD COLUMN media TEXT NOT NULL DEFAULT ''");
}
/** Reads create the tables when missing (a fresh board), nothing else. */
const ready = (db: Database) => { if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decisions'").get()) ensure(db); };

function append(db: Database, r: Fields): number {
  ensure(db);
  const write = () => {
    const prev = db.query<{ value: string }, []>("SELECT value FROM decision_meta WHERE key = 'head'").get()?.value ?? "";
    const hash = digest(prev, r);
    const id = Number(db.run(`INSERT INTO decisions (${FIELDS.join(", ")}, media, prev, hash) VALUES (${FIELDS.map(() => "?").join(", ")}, ?, ?, ?)`,
      [...FIELDS.map((f) => r[f] ?? null), r.media ?? "", prev, hash] as any[]).lastInsertRowid);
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

const byOf = (actor: string) => (actor === "cli:owner" || actor === "cli" || actor === "ui" ? "owner" : actor.replace(/^(?:cli|mcp):/, ""));
export const basisText = (b: Basis, ref: string) => (ref ? `${b}:${ref}` : b);

function outOf(r: Row, next: Map<number, Row>): Out {
  const later = next.get(r.id) ?? null;
  const shown = later ? (later.reverses === r.id ? "reversed" : "superseded") : r.status;
  const { prev: _p, hash: _h, import_key: _k, ...rest } = r;
  return { ...rest, links: JSON.parse(r.links), excludes: r.excludes ? r.excludes.split("\n") : [], current: !later, shown_status: shown,
    superseded_by: later?.id ?? null, by: byOf(r.actor), basis_text: basisText(r.basis, r.basis_ref) };
}

export function all(db: Database): Out[] {
  ready(db);
  const rows = db.query<Row, []>("SELECT * FROM decisions ORDER BY id").all();
  const next = new Map(rows.filter((r) => r.supersedes != null).map((r) => [r.supersedes!, r]));
  return rows.map((r) => outOf(r, next));
}

export function get(db: Database, id: number): Out {
  const r = all(db).find((x) => x.id === id);
  if (!r) throw new BoardError(`no decision D${id}`, "not_found", "board decisions --all lists them");
  return r;
}

/** The current grant row with this name, or null. */
export function grantNamed(db: Database, name: string): Out | null {
  return all(db).find((r) => r.kind === "grant" && r.current && r.shown_status !== "reversed" && r.title === name) ?? null;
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
  if (redact(s) !== s) bad(`--${name} looks like it holds a secret value`, "never put a secret on the board; name it instead (board secrets list)");
  return s;
}

function kindOf(db: Database, v: unknown): string {
  const k = String(v ?? "").trim().toLowerCase();
  if (!k) bad("--kind is required", `pass --kind ${KINDS[0].kind} (board decisions kinds lists them)`);
  if (!kinds(db).some((x) => x.kind === k)) bad(`"${k}" isn't a decision kind yet`, `add it: board decide kind ${KIND_RE.test(k) ? k : "<name>"} "<what it is>" (board decisions kinds lists them)`);
  return k;
}

function statusOf(v: unknown, fallback?: Status): Status {
  const s = String(v ?? "").trim().toLowerCase().replace(/[-_]/g, " ");
  if (!s && fallback) return fallback;
  if (s === "superseded") bad("superseded isn't set by hand: a row reads superseded once a later row supersedes it", "board decide supersede <id> …");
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
const ownerOnly = (ctx: Ctx, what: string) => {
  if (!isOwner(ctx)) throw new BoardError(`only the owner, at a terminal, ${what}`, "forbidden", "ask the owner to run it");
};

function linksOf(db: Database, v: unknown): number[] {
  const ids = (Array.isArray(v) ? v : v == null ? [] : String(v).split(",")).map((x) => String(x).trim().replace(/^#/, "")).filter(Boolean);
  const out = new Set<number>();
  for (const x of ids) {
    const id = Number(x);
    if (!Number.isInteger(id) || id <= 0) bad(`--link takes item or goal ids; got "${x}"`, "--link 12,34");
    if (!db.query("SELECT 1 FROM items WHERE id = ?").get(id)) throw new BoardError(`no item #${id}`, "not_found", "board search finds items and goals");
    out.add(id);
  }
  return [...out].sort((a, b) => a - b);
}

/** Resolve the basis to a stored one: a grant must name a current grant row; a standing grant names its rule. */
function basisFor(db: Database, v: unknown): { basis: Basis; basis_ref: string; grant_id: number | null } {
  const { basis, ref } = parseBasis(v);
  const basis_ref = text(ref, "basis", 120);
  if (basis === "grant") {
    if (!basis_ref) bad("a grant basis names the grant", "--basis grant:<name> (board decisions --kind grant lists them)");
    const g = grantNamed(db, basis_ref);
    if (!g) throw new BoardError(`no current grant named "${basis_ref}"`, "not_found", `the owner records it: board decide grant ${basis_ref} --scope "…" --exclude "…; …"`);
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
  why?: unknown; evidence?: unknown; link?: unknown; at?: unknown;
  /** Attachment hashes (media.ts withAttach), never a prop: the files are stored before the row is written. */
  media?: string[];
}

function build(db: Database, ctx: Ctx, a: DecideIn, base?: Out): Fields {
  const kind = a.kind != null ? kindOf(db, a.kind) : base ? base.kind : kindOf(db, a.kind);
  if (kind === "grant" && !base) bad("a grant is recorded with board decide grant <name> --scope … --exclude …", "board decide grant <name> --scope \"…\" --exclude \"…; …\"");
  const status = statusOf(a.status, base?.status ?? (kind === "recommendation" ? "pending owner" : "applied"));
  if (status === "reversed") ownerOnly(ctx, "marks a row reversed");
  const b = a.basis != null ? basisFor(db, a.basis) : base ? { basis: base.basis, basis_ref: base.basis_ref, grant_id: base.grant_id } : basisFor(db, a.basis);
  return {
    at: a.at != null ? atOf(a.at) : nowS(),
    project: text(a.project ?? base?.project, "project", 60, true),
    kind,
    title: text(a.title ?? base?.title, "title", 200, true),
    recommended: text(a.recommended ?? base?.recommended, "recommended", 500),
    chosen: text(a.chosen ?? base?.chosen, "chosen", 500),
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
  };
}

export function decide(db: Database, ctx: Ctx, a: DecideIn): Out {
  return get(db, append(db, build(db, ctx, a)));
}

export function supersede(db: Database, ctx: Ctx, id: number, a: DecideIn): Out {
  const old = get(db, id);
  if (!old.current) throw new BoardError(`D${id} is already ${old.shown_status} by D${old.superseded_by}`, "conflict", `supersede the current row: board decide supersede ${chainHead(db, id)} …`);
  if (old.kind === "grant") ownerOnly(ctx, "changes or revokes a grant");
  if (a.kind === "grant") bad("a row can't become a grant", "board decide grant <name> --scope … --exclude …");
  const row = build(db, ctx, a, old);
  const same = (["project", "kind", "title", "recommended", "chosen", "basis", "basis_ref", "status", "status_why", "evidence", "links"] as const)
    .every((k) => String(row[k]) === String(k === "links" ? JSON.stringify(old.links) : old[k]));
  if (same) bad(`nothing changes D${id}`, "pass what changed: --status, --chosen, --evidence, --why, …");
  return get(db, append(db, row));
}

/** The current row at the end of a supersede chain. */
function chainHead(db: Database, id: number): number {
  let r = get(db, id);
  while (r.superseded_by != null) r = get(db, r.superseded_by);
  return r.id;
}

export function recordGrant(db: Database, ctx: Ctx, a: { name?: unknown; scope?: unknown; exclude?: unknown; evidence?: unknown; project?: unknown }): Out {
  ownerOnly(ctx, "records a grant");
  const name = String(a.name ?? "").trim().toLowerCase();
  if (!KIND_RE.test(name) || name.length > 40) bad(`a grant's name is 1-40 chars of a-z, 0-9 and single - _ . ; got "${a.name ?? ""}"`, "board decide grant full-autonomy --scope …");
  const scope = text(a.scope, "scope", 300, true);
  const excludes = String(a.exclude ?? "").split(/[;\n]/).map((s) => text(s, "exclude", 200)).filter(Boolean);
  const old = grantNamed(db, name);
  return get(db, append(db, {
    at: nowS(), project: text(a.project ?? "all", "project", 60, true), kind: "grant", title: name, recommended: "", chosen: `granted: ${scope}`,
    basis: "owner", basis_ref: "", grant_id: null, actor: ctx.actor, status: "applied", status_why: "", evidence: text(a.evidence, "evidence", 2000),
    scope, excludes: excludes.join("\n"), links: "[]", supersedes: old?.id ?? null, reverses: null, import_key: null,
  }));
}

export function addKind(db: Database, ctx: Ctx, kind: unknown, summary: unknown): { kind: string; summary: string } {
  const k = String(kind ?? "").trim().toLowerCase();
  if (!KIND_RE.test(k) || k.length > 24) bad(`a kind is 1-24 chars of a-z, 0-9 and single - _ . ; got "${kind ?? ""}"`, 'board decide kind media "images, video, audio"');
  if (kinds(db).some((x) => x.kind === k)) throw new BoardError(`"${k}" is already a kind`, "conflict", "board decisions kinds lists them");
  const s = text(summary, "summary", 120, true);
  ensure(db);
  db.run("INSERT INTO decision_kinds (kind, summary, actor, at) VALUES (?, ?, ?, ?)", [k, s, ctx.actor, nowS()]);
  return { kind: k, summary: s };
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
      if (k === "grant") bad("a grant is recorded with board decide grant, not imported", "");
      const pb = parseBasis(basis);
      let b: { basis: Basis; basis_ref: string; grant_id: number | null };
      if (pb.basis === "grant" && !grantNamed(db, pb.ref)) { missingGrants.add(pb.ref); b = { basis: "grant", basis_ref: pb.ref, grant_id: null }; }
      else b = basisFor(db, basis);
      const st = fileStatus(status);
      if (st.status === "reversed") ownerOnly(ctx, "marks a row reversed");
      rows.push({ line, f: {
        at: atOf(date), project: text(project, "project", 60, true), kind: k, title: text(title, "title", 200, true), recommended: text(recommended, "recommended", 500),
        chosen: text(chosen, "chosen", 500), ...b, actor: ctx.actor, status: st.status, status_why: text(st.why, "why", 300), evidence: text(evidence, "evidence", 2000),
        scope: "", excludes: "", links: "[]", supersedes: null, reverses: null, import_key: key,
      } });
    } catch (e) {
      if (e instanceof BoardError) errors.push(`line ${line}: ${e.message}${e.fix && e.code !== "invalid" ? ` (fix: ${e.fix})` : ""}`);
      else throw e;
    }
  });
  if (missingGrants.size) errors.push(...[...missingGrants].map((g) => `no current grant named "${g}": the owner records it first: board decide grant ${g} --scope "…" --exclude "…; …"`));
  if (errors.length) throw new BoardError(`the file has ${errors.length} problem${errors.length === 1 ? "" : "s"}; nothing was imported`, "invalid",
    errors.length === 1 ? errors[0] : "fix each line below and import again (lines already in the ledger are skipped)", { compact: errors.join("\n") });
  const added = dryRun ? [] : rows.map((r) => append(db, r.f));
  return { added, skipped, rows: rows.length };
}

// ---- listing ----

export const SORTS = ["at", "project", "kind", "status"] as const;
export interface ListOpts { project?: string; kind?: string; basis?: string; status?: string; actor?: string; since?: string; sort?: string; all?: boolean; text?: string; grant?: string; link?: number }

export function list(db: Database, o: ListOpts = {}): Out[] {
  const eq = (a: string, b?: string) => !b || a.toLowerCase() === b.trim().toLowerCase();
  if (o.basis && !(BASES as readonly string[]).includes(o.basis)) bad(`--basis is one of ${BASES.join(", ")}`, "--basis grant");
  if (o.status && !(SHOWN_STATUSES as readonly string[]).includes(o.status.replace(/[-_]/g, " "))) bad(`--status is one of ${SHOWN_STATUSES.join(", ")}`, '--status "pending owner"');
  const sort = (o.sort ?? "at").toLowerCase();
  if (!(SORTS as readonly string[]).includes(sort)) bad(`--sort is one of ${SORTS.join(", ")}`, "--sort project");
  const since = o.since ? Math.floor(parseSince(o.since) / 1000) : 0;
  const q = o.text?.trim().toLowerCase();
  const rows = all(db).filter((r) => (o.all || r.current || (o.status && r.shown_status === o.status.replace(/[-_]/g, " ")))
    && eq(r.project, o.project) && eq(r.kind, o.kind) && eq(r.basis, o.basis) && eq(r.shown_status, o.status?.replace(/[-_]/g, " "))
    && (!o.actor || eq(r.by, o.actor) || eq(r.actor, o.actor)) && r.at >= since && (!o.grant || eq(r.basis_ref, o.grant) && r.basis === "grant")
    && (!o.link || r.links.includes(o.link))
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
  const what = r.kind === "grant" ? `scope: ${r.scope}` : r.chosen ? `chose: ${r.chosen}` : r.recommended ? `recommends: ${r.recommended}` : "";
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
    row("Project", r.project), row("Kind", r.kind), row("When", day(r.at)), row("By", r.by),
    row("Recommended", r.recommended), row("Chosen", r.chosen),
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
  return { rows, grants: rows.filter((r) => r.kind === "grant" && r.current), kinds: kinds(db), counts: counts(rows.filter((r) => r.current)), chain: verify(db), bases: BASIS_LABEL };
}

// ---- commands ----

const s = (description: string, e?: readonly string[]) => ({ type: "string" as const, description, ...(e ? { enum: [...e] } : {}) });
const ROW_PROPS = {
  project: s("the project (free text, filterable)"),
  kind: s("the kind of row (board decisions kinds lists them)"),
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
    summary: `Add a row to the decision ledger: what was decided or done, the recommended path, what was chosen, on what basis (${BASIS_FORMS}), its status and evidence. Attributed to the calling pane; append-only (correct with decide supersede).`,
    props: { title: s("what was decided or done"), ...ROW_PROPS }, required: ["title", "project", "kind", "basis"], positional: ["title"],
    run: (db, a, ctx) => { const r = decide(db, ctx, a); return { decision: r, compact: lineOf(r) }; },
  },
  {
    name: "decide.supersede", tool: "decide_supersede", write: true,
    summary: "Correct or move on a row: a new row that supersedes it, with what changed (--status, --chosen, --evidence, …) and the rest carried over. --status reversed is the owner's only.",
    props: { id: { type: "integer", description: "the row (D<id>)" }, title: s("a new title"), ...ROW_PROPS }, required: ["id"], positional: ["id"],
    run: (db, a, ctx) => { const { id, ...rest } = a; const r = supersede(db, ctx, Number(id), rest); return { decision: r, compact: lineOf(r) }; },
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
    name: "decisions", tool: "decisions",
    summary: "The decision ledger: current rows (--all adds superseded ones), filtered by --project, --kind, --basis, --status, --actor, --since, --grant, --link or --text, sorted by --sort at|project|kind|status, with counts per basis. Read-only.",
    props: {
      project: s("only this project"), kind: s("only this kind"), basis: s("only this basis", BASES), status: s("only this status", SHOWN_STATUSES),
      actor: s("only rows by this pane (or owner)"), since: s("30m, 2h, 7d or a date"), sort: s("at (default, newest first), project, kind or status", SORTS),
      all: { type: "boolean", description: "include superseded and reversed rows" }, text: s("only rows whose words contain this"),
      grant: s("only rows that ran under this grant"), link: { type: "integer", description: "only rows linked to this item or goal" },
    },
    run: (db, a) => { const rows = list(db, a); return { decisions: rows, counts: counts(rows), chain: verify(db), compact: listText(rows) }; },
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
  if (url.pathname !== "/api/decisions") return null;
  return Response.json(ledgerView(db));
}
