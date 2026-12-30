// secrets page: server side. COMMANDS join the registry (CLI, MCP and /api/op); handle() serves /api/secrets*.
// An inventory of where dev credentials live: metadata only. Every field is refused if it looks like a
// value, so the table can't end up holding one. Status comes from user-entered dates and status, plus
// cached probes of this machine (secrets-probe.ts).
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, logEvent, type Ctx } from "./store";
import { callerOf } from "./http-gate";
import { redact } from "./prompt";
import { isLocal, localNames, parseCheck, probe, spawnRunner, CHECK_FORMS, type Runner } from "./secrets-probe";

export const KINDS = ["api-key", "oauth-login", "npm-token", "ssh-key", "repo-secret", "keychain-item"] as const;
export const STATUSES = ["ok", "expiring", "expired", "unknown"] as const;
type Status = (typeof STATUSES)[number];

/** Probes of one secret run at most this often. */
export const CHECK_TTL = 3600;
/** Expiring when the expiry date is this many days away or fewer. */
export const EXPIRING_DAYS = 14;

// ---- table ----

// Runs every time (cheap): a WeakSet guard would be fooled when the first call's transaction rolls back.
function ensure(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS secrets (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      kind TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      machine TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL DEFAULT '',
      expires TEXT NOT NULL DEFAULT '',
      last_rotated TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'unknown',
      used_by TEXT NOT NULL DEFAULT '',
      fix_command TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      check_spec TEXT NOT NULL DEFAULT '',
      pane TEXT NOT NULL DEFAULT '',
      doc TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS secret_checks (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      at INTEGER NOT NULL,
      ok INTEGER,
      detail TEXT NOT NULL DEFAULT ''
    );
  `);
}

interface Row {
  name: string; kind: string; purpose: string; location: string; machine: string; owner: string; scope: string;
  created: string; expires: string; last_rotated: string; status: Status; used_by: string; fix_command: string;
  notes: string; check_spec: string; pane: string; doc: string; created_at: number; updated_at: number;
}
interface CheckRow { name: string; at: number; ok: number | null; detail: string }

// Input field → column. "check" is stored as check_spec.
const FIELDS = {
  kind: "kind", purpose: "purpose", location: "location", machine: "machine", owner: "owner", scope: "scope",
  created: "created", expires: "expires", last_rotated: "last_rotated", status: "status", used_by: "used_by",
  fix_command: "fix_command", notes: "notes", check: "check_spec", pane: "pane", doc: "doc",
} as const;
type Field = keyof typeof FIELDS;

// ---- refusing values ----

const PREFIXES = [
  "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "gldt-", "glptt-", "glrt-", "glsoat-", "glcbt-",
  "npm_", "sk-", "sk_live_", "sk_test_", "rk_live_", "rk_test_", "pk_live_", "xoxa-", "xoxb-", "xoxp-", "xoxr-", "xoxs-",
  "xapp-", "AKIA", "ASIA", "AIza", "ya29.", "hf_", "dop_v1_", "shpat_", "shpss_", "SG.", "eyJ", "AAAAC3NzaC1", "AAAAB3NzaC1", "AAAAE2VjZHNh",
];
const PREFIX_RE = new RegExp(`(?:^|[^A-Za-z0-9])(?:${PREFIXES.map((p) => p.replace(/[.+]/g, "\\$&")).join("|")})([A-Za-z0-9_\\-.=+/]{10,})`, "g");
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
// "=" then a 16+ character token that isn't a path (/ ~) or a variable reference ($).
const ASSIGN_RE = /=\s*["']?(?![\/~$])[^\s"'=]{16,}/;

function entropy(s: string) {
  const n = new Map<string, number>();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  let h = 0;
  for (const k of n.values()) h -= (k / s.length) * Math.log2(k / s.length);
  return h;
}
const flips = (s: string, a: RegExp, b: RegExp) => [...s].slice(1).filter((c, i) => (a.test(c) && b.test(s[i])) || (b.test(c) && a.test(s[i]))).length;

/** In mixed-case text, single lowercase letters between capitals plus capital pairs: high in random text, ~0 in CamelCase words. */
const caseNoise = (s: string) => (/[a-z]/.test(s) && /[A-Z]/.test(s) ? (s.match(/(?<=[A-Z])[a-z](?=[A-Z])/g) ?? []).length + (s.match(/[A-Z](?=[A-Z])/g) ?? []).length : 0);
/** Letter/digit switches plus case noise: words, names, versions and ENV_NAMES score low; key material scores high. */
const noise = (s: string) => flips(s, /\d/, /[A-Za-z]/) + caseNoise(s);

/** A 20+ character run that reads like random key material rather than words, names or paths. */
export function highEntropy(run: string): boolean {
  if (run.length < 20) return false;
  if (run.split(/[-_\/+]/).some((p) => p.length >= 16 && noise(p) >= 4)) return true;
  const n = noise(run);
  return n >= 4 && n / run.length >= 0.2 && entropy(run) >= 3.5;
}

/** Why a string looks like a secret value, or null. The reason never quotes the string. */
export function valueReason(s: string): string | null {
  if (/-----BEGIN [A-Z ]*-----/.test(s)) return "it contains a PEM block";
  for (const m of s.matchAll(PREFIX_RE)) if (/\d/.test(m[1]) || (/[a-z]/.test(m[1]) && /[A-Z]/.test(m[1]))) return "it starts like a known token prefix";
  if (redact(s) !== s) return "it matches a credential pattern";
  if (ASSIGN_RE.test(s)) return 'it has "=" followed by a long token';
  if (UUID_RE.test(s)) return "it contains an id-shaped value (UUID)";
  for (const run of s.match(/[A-Za-z0-9+\/_-]{20,}/g) ?? []) if (highEntropy(run)) return "it contains a high-entropy run of 20+ characters";
  return null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s: string) => DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/** Check one secret's input; throws BoardError "invalid". */
export function checkInput(a: Record<string, unknown>) {
  for (const [k, v] of Object.entries(a)) {
    if (typeof v !== "string" || k === "reason") continue;
    const why = valueReason(v);
    if (why) throw new BoardError(`refused ${k}: ${why}. This inventory holds metadata only, never a secret value`, "invalid", `store where the value lives instead (a path, keychain item, store or variable name), e.g. --${k.replace(/_/g, "-")} "keychain item <name>"`);
  }
  if (typeof a.name === "string" && (!a.name.trim() || a.name.length > 80)) throw new BoardError("name must be 1–80 characters", "invalid", 'a short stable name, e.g. "ci-publish-token"');
  for (const k of ["created", "expires", "last_rotated"] as const)
    if (typeof a[k] === "string" && a[k] && !validDate(a[k] as string)) throw new BoardError(`${k} must be a date YYYY-MM-DD, got "${a[k]}"`, "invalid", `e.g. --${k.replace(/_/g, "-")} 2027-01-31, or "" to clear`);
  if (typeof a.check === "string") parseCheck(a.check);
}

// ---- status ----

const SEVERITY: Record<Status, number> = { unknown: 0, ok: 1, expiring: 2, expired: 3 };
const localDate = (t: number) => {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * The status shown: the worst of the expiry date (expired if past, expiring within 14 days), the
 * status set by hand, and this machine's check (failed = expired). Unknown when none of them says anything.
 */
export function effectiveStatus(r: { status: string; expires: string }, check: { ok: boolean | null; detail: string } | null, today: string): { status: Status; why: string } {
  const c: { status: Status; why: string }[] = [];
  if (r.expires && validDate(r.expires)) {
    const left = days(today, r.expires);
    if (left < 0) c.push({ status: "expired", why: `expired on ${r.expires}` });
    else if (left <= EXPIRING_DAYS) c.push({ status: "expiring", why: left === 0 ? "expires today" : `expires ${r.expires} (in ${left} day${left === 1 ? "" : "s"})` });
  }
  if (r.status && r.status !== "unknown") c.push({ status: r.status as Status, why: `set to ${r.status} by hand` });
  if (check?.ok === true) c.push({ status: "ok", why: check.detail });
  if (check?.ok === false) c.push({ status: "expired", why: `check failed: ${check.detail}` });
  if (!c.length) return { status: "unknown", why: check?.detail ?? "no expiry date, check or status set" };
  return c.reduce((a, b) => (SEVERITY[b.status] > SEVERITY[a.status] ? b : a));
}

// ---- reads ----

function rowOut(r: Row, chk: CheckRow | undefined, today: string) {
  const spec = r.check_spec;
  const result = !spec ? null
    : !isLocal(r.machine) ? { ok: null, detail: "unknown: remote machine, not probed", at: null }
    : chk ? { ok: chk.ok === null ? null : !!chk.ok, detail: chk.detail, at: chk.at }
    : { ok: null, detail: "not checked yet", at: null };
  const eff = effectiveStatus(r, result, today);
  return {
    name: r.name, kind: r.kind, status: eff.status, why: eff.why, status_set: r.status,
    purpose: r.purpose, location: r.location, machine: r.machine, owner: r.owner, scope: r.scope,
    created: r.created, expires: r.expires, last_rotated: r.last_rotated, used_by: r.used_by,
    fix_command: r.fix_command, notes: r.notes, check: spec, check_result: result, pane: r.pane, doc: r.doc,
    updated_at: r.updated_at,
  };
}
export type SecretOut = ReturnType<typeof rowOut>;

const ORDER: Record<Status, number> = { expired: 0, expiring: 1, unknown: 2, ok: 3 };

export function listSecrets(db: Database, f: { machine?: string; status?: string; kind?: string } = {}, now = Date.now() / 1000) {
  ensure(db);
  const checks = new Map(db.query<CheckRow, []>("SELECT * FROM secret_checks").all().map((c) => [c.name.toLowerCase(), c]));
  const today = localDate(now);
  const rows = db.query<Row, []>("SELECT * FROM secrets ORDER BY machine COLLATE NOCASE, name COLLATE NOCASE").all()
    .map((r) => rowOut(r, checks.get(r.name.toLowerCase()), today))
    .filter((r) => (!f.machine || r.machine.toLowerCase() === f.machine.toLowerCase()) && (!f.status || r.status === f.status) && (!f.kind || r.kind === f.kind))
    .sort((a, b) => ORDER[a.status] - ORDER[b.status]);
  const at = Math.max(0, ...[...checks.values()].map((c) => c.at));
  return { secrets: rows, local_machines: localNames(), checked_at: at || null };
}

function getRow(db: Database, name: string): Row {
  ensure(db);
  const r = db.query<Row, [string]>("SELECT * FROM secrets WHERE name = ?").get(name);
  if (!r) throw new BoardError(`no secret "${name}"`, "not_found", "chaos secret list; or add it with chaos secret add <name> --kind …");
  return r;
}

export function showSecret(db: Database, name: string, now = Date.now() / 1000) {
  const r = getRow(db, name);
  const chk = db.query<CheckRow, [string]>("SELECT * FROM secret_checks WHERE name = ?").get(r.name) ?? undefined;
  return rowOut(r, chk, localDate(now));
}

// ---- writes ----

function fieldsOf(a: Record<string, unknown>) {
  const out: Partial<Record<Field, string>> = {};
  for (const k of Object.keys(FIELDS) as Field[]) if (typeof a[k] === "string") out[k] = (a[k] as string).trim();
  return out;
}

function update(db: Database, ctx: Ctx, cur: Row, f: Partial<Record<Field, string>>) {
  const changed = (Object.keys(f) as Field[]).filter((k) => f[k] !== cur[FIELDS[k]]);
  if (!changed.length) return [];
  db.run(`UPDATE secrets SET ${changed.map((k) => `${FIELDS[k]} = ?`).join(", ")}, updated_at = unixepoch() WHERE name = ?`, [...changed.map((k) => f[k]!), cur.name]);
  if (changed.includes("check") || changed.includes("machine")) db.run("DELETE FROM secret_checks WHERE name = ?", [cur.name]);
  logEvent(db, ctx, {}, `secret "${cur.name}" edited ${changed.join(", ")}`);
  return changed;
}

/** Upsert on name. */
export function addSecret(db: Database, ctx: Ctx, a: Record<string, unknown>) {
  ensure(db);
  checkInput(a);
  const name = String(a.name).trim();
  const f = fieldsOf(a);
  const cur = db.query<Row, [string]>("SELECT * FROM secrets WHERE name = ?").get(name);
  if (cur) return { created: false, changed: update(db, ctx, cur, f), secret: showSecret(db, cur.name) };
  if (!f.kind) throw new BoardError("a new secret needs a kind", "invalid", `--kind ${KINDS.join(" | ")}`);
  const cols = Object.keys(f) as Field[];
  db.run(`INSERT INTO secrets (name${cols.map((k) => `, ${FIELDS[k]}`).join("")}) VALUES (?${", ?".repeat(cols.length)})`, [name, ...cols.map((k) => f[k]!)]);
  logEvent(db, ctx, {}, `secret "${name}" added (${f.kind}${f.machine ? ` on ${f.machine}` : ""})`);
  return { created: true, changed: [], secret: showSecret(db, name) };
}

export function updateSecret(db: Database, ctx: Ctx, a: Record<string, unknown>) {
  checkInput(a);
  const cur = getRow(db, String(a.name));
  return { changed: update(db, ctx, cur, fieldsOf(a)), secret: showSecret(db, cur.name) };
}

/**
 * Probe this machine's secrets that have a check spec. A secret probed within the last hour keeps its
 * cached result; remote machines are never probed.
 */
export async function checkSecrets(db: Database, ctx: Ctx, opts: { name?: string; now?: number; run?: Runner } = {}) {
  ensure(db);
  const now = Math.floor(opts.now ?? Date.now() / 1000);
  const rows = opts.name ? [getRow(db, opts.name)] : db.query<Row, []>("SELECT * FROM secrets WHERE check_spec != ''").all();
  const memo = new Map();
  const out = { probed: [] as string[], fresh: [] as string[], remote: [] as string[], no_check: [] as string[] };
  for (const r of rows) {
    const spec = parseCheck(r.check_spec);
    if (!spec) { out.no_check.push(r.name); continue; }
    if (!isLocal(r.machine)) { out.remote.push(r.name); continue; }
    const cached = db.query<CheckRow, [string]>("SELECT * FROM secret_checks WHERE name = ?").get(r.name);
    if (cached && now - cached.at < CHECK_TTL) { out.fresh.push(r.name); continue; }
    const res = await probe(spec, opts.run ?? spawnRunner, memo);
    db.run("INSERT INTO secret_checks (name, at, ok, detail) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at, ok = excluded.ok, detail = excluded.detail",
      [r.name, now, res.ok === null ? null : res.ok ? 1 : 0, res.detail]);
    out.probed.push(r.name);
  }
  if (out.probed.length) logEvent(db, ctx, {}, `secrets checked: ${out.probed.join(", ")}`);
  return out;
}

// ---- commands ----

type Prop = Command["props"][string];
const s = (description: string, e?: readonly string[]): Prop => ({ type: "string", description, ...(e ? { enum: [...e] } : {}) });
const PROPS: Record<string, Prop> = {
  name: s("stable name of the secret (add upserts on it)"),
  kind: s("kind of credential", KINDS),
  purpose: s("what it is for"),
  location: s("where the value lives: a path, keychain item, store or variable name; never the value"),
  machine: s('machine or store holding it (this machine: its hostname or a name in secrets.local_names; others are never probed)'),
  owner: s("owning account name"),
  scope: s("scope, repo or org it grants"),
  created: s("date created, YYYY-MM-DD"),
  expires: s("expiry date, YYYY-MM-DD (expiring within 14 days, expired after)"),
  last_rotated: s("date last rotated, YYYY-MM-DD"),
  status: s("status set by hand (the shown status also weighs dates and checks)", STATUSES),
  used_by: s("tools, jobs or repos that use it"),
  fix_command: s("command that renews or repairs it (copied by the UI, never run)"),
  notes: s("free-text notes (no values)"),
  check: s(`how to probe it on this machine: ${CHECK_FORMS}`),
  pane: s("pane the Open button jumps to"),
  doc: s("doc (relative to the data dir) the Open button opens when there is no pane"),
  reason: s("why (stored in history)"),
};

export const COMMANDS: Command[] = [
  {
    name: "secret.add", tool: "board_secret_add",
    summary: "Add a secret's metadata (where it lives, owner, dates, check), or update it if the name exists. Values are refused.",
    props: PROPS, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => addSecret(db, ctx, a),
  },
  {
    name: "secret.update", tool: "board_secret_update", summary: "Edit fields of an existing secret by name. Values are refused.",
    props: PROPS, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => updateSecret(db, ctx, a),
  },
  {
    name: "secret.list", tool: "board_secret_list", summary: "Secrets inventory, expired and expiring first, with shown status, why, and the cached check.",
    props: { machine: s("only this machine"), status: s("only this shown status", STATUSES), kind: s("only this kind", KINDS) },
    run: (db, a) => listSecrets(db, a),
  },
  {
    name: "secret.show", tool: "board_secret_show", summary: "One secret's metadata, shown status and why, and its cached check.",
    props: { name: PROPS.name }, required: ["name"], positional: ["name"],
    run: (db, a) => showSecret(db, a.name),
  },
  {
    name: "secret.check", tool: "board_secret_check",
    summary: "Probe this machine's secrets (keychain item exists, gh/glab logged in, ssh-agent key, path exists). Each secret at most hourly; remote machines are not probed.",
    props: { name: s("only this secret") }, positional: ["name"],
    run: (db, a, ctx) => checkSecrets(db, ctx, { name: a.name }),
  },
];

// ---- HTTP ----

export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/secrets" && !p.startsWith("/api/secrets/")) return null;
  try {
    if (p === "/api/secrets" && req.method === "GET") return Response.json(listSecrets(db));
    if (p === "/api/secrets/check" && req.method === "POST") {
      const a = (await req.json().catch(() => ({}))) as { name?: string };
      return Response.json({ ok: true, ...(await checkSecrets(db, callerOf(db, req).ctx, { name: a.name || undefined })) });
    }
    if (p === "/api/secrets/copy" && req.method === "POST") {
      const a = (await req.json()) as { name: string };
      const fix = getRow(db, a.name).fix_command;
      if (!fix) return Response.json({ error: "no fix command" }, { status: 400 });
      const cp = Bun.spawn(["/usr/bin/pbcopy"], { stdin: "pipe" });
      cp.stdin.write(fix);
      cp.stdin.end();
      return (await cp.exited) === 0 ? Response.json({ ok: true }) : Response.json({ error: "pbcopy failed" }, { status: 500 });
    }
  } catch (e) {
    return Response.json({ error: e instanceof BoardError ? e.message : String(e) }, { status: 400 });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}
