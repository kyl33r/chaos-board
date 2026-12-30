// The grant model (docs/grants.md): every grant the board holds, in one shape, whichever store keeps it. A grant has a
// domain (resources, identity, perms, ops, secrets, approvals, plugins, network, ledger), a resource path inside it
// (resources/storage, identity/github/alt, perms/external, ops/deploy-docs), a target (a machine, an account, a
// repository, a pane, or all), a scope (kinds, commands, a cap, a holder), an end, who made it (the owner at a
// terminal, the owner on the page, or an agent granting itself), a state, and its grant-ledger rows.
//
// Each store keeps its own table and its own integrity checks (journal row, digest, chain): this file reads them
// into the one shape, and rules.ts decides over the same stores. A grant's id is G<n>, its grant-ledger row, so one id
// names it everywhere (`chaos grant show G42`, `chaos grant revoke G42`, "covered by grant G42"). A grant made before
// the ledger has no row and keeps its store's id (ops:3).
import type { Database } from "bun:sqlite";
import { nowS } from "./clock";
import { PRODUCT } from "./config";
import { holderOf } from "./perms";
import { effectiveUntil, noExpiry, untilText } from "./grant-duration";

const B = PRODUCT.cli;

export const DOMAINS = ["resources", "identity", "perms", "ops", "secrets", "approvals", "plugins", "network", "ledger"] as const;
export type Domain = (typeof DOMAINS)[number];

export type CreatedBy = "owner-terminal" | "owner-page" | "agent-self-grant" | "owner (before the ledger)";
export type State = "live" | "revoked" | "expired";

export interface Grant {
  id: string;
  domain: Domain;
  resource: string;
  target: string;
  scope: { kinds: string[]; commands: string[]; cap: string | null; holder: string | null; text: string };
  until: number | null;
  until_text: string;
  created_by: CreatedBy;
  state: State;
  /** What it lets happen, in a few words. */
  title: string;
  /** The store and its id for the grant (ops 3, storage-clean 12, external x1a2). */
  source: string; ref: string;
  /** The grant-ledger rows about it, oldest first (its grant, a replace, its revoke or expiry). */
  ledger: number[];
  at: number | null; by: string;
  revoke: string | null;
  /** The owner's line that grants it again for another 7 days (the same scope); null for a grant with no end. */
  extend: string | null;
  note: string | null;
  /** The grant line's words and flags (chaos grant …) that make this grant again: what `chaos grant edit` changes. Null: not editable that way. */
  params: { words: string[]; flags: Record<string, string | string[]> } | null;
}

/** An approval rule: what an agent is denied, or must ask the owner for, before any grant is read. */
export interface Rule { id: string; resource: "perms/board" | "perms/external"; decision: "deny" | "ask" | "allow"; pattern: string; holder: string | null; until: string | null; rm: string }

const hasTable = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const day = (s: number) => untilText(s);
const json = (s: unknown): string[] => { try { const v = JSON.parse(String(s)); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
const q = (s: string) => (/^[\w.:/@-]+$/.test(s) ? s : JSON.stringify(s));
const week = (now: number) => day(now + 7 * 86_400);

interface LedgerInfo { rows: number[]; grant: number | null; class: CreatedBy | null }
/** Every grant-ledger row by its key (<source>:<ref>). */
function ledgerIndex(db: Database): Map<string, LedgerInfo> {
  const m = new Map<string, LedgerInfo>();
  if (!hasTable(db, "decisions")) return m;
  let rows: { id: number; audit: string }[] = [];
  try { rows = db.query<{ id: number; audit: string }, []>("SELECT id, audit FROM decisions WHERE audit != '' ORDER BY id").all(); } catch { return m; }
  for (const r of rows) {
    let a: { key?: string; event?: string; class?: CreatedBy };
    try { a = JSON.parse(r.audit); } catch { continue; }
    if (!a.key) continue;
    const e = m.get(a.key) ?? m.set(a.key, { rows: [], grant: null, class: null }).get(a.key)!;
    e.rows.push(r.id);
    if (a.event === "grant") { e.grant = r.id; e.class = a.class ?? null; }
  }
  return m;
}

type Base = Omit<Grant, "id" | "ledger" | "created_by" | "state" | "until_text" | "params"> & { state?: State; params?: Grant["params"] };

/** The grants.max_duration path a resource reads (resources/storage → resources.storage, ops/x → ops). */
export const durationPath = (resource: string) => {
  const [d, r] = resource.split("/");
  return d === "resources" ? `resources.${r}` : d === "perms" ? `perms.${r}` : d;
};

function finish(db: Database, idx: Map<string, LedgerInfo>, g0: Base, now: number): Grant {
  const l = idx.get(`${g0.source}:${g0.ref}`);
  const id = l?.grant ? `G${l.grant}` : `${g0.source}:${g0.ref}`;
  // The end it has now: sooner than its own when grants.max_duration was lowered since it was made.
  let g = g0;
  if (g0.until != null && g0.source !== "external") {
    const eff = effectiveUntil(db, durationPath(g0.resource), g0.at, g0.until);
    if (eff < g0.until) g = { ...g0, until: eff, note: [g0.note, `shortened by grants.max_duration (was ${untilText(g0.until)})`].filter(Boolean).join(" · ") };
  }
  const state = g.state ?? (g.until != null && g.until <= now ? "expired" : "live");
  return { ...g, params: g.params ?? null, id, ledger: l?.rows ?? [], created_by: l?.class ?? "owner (before the ledger)", state, until_text: g.until == null ? "until revoked" : untilText(g.until),
    revoke: state !== "live" ? null : g.revoke && l?.grant && ["ops", "identity", "approval", "storage-clean", "resource", "plugin", "perms", "external", "network"].includes(g.source) ? `${B} grant revoke G${l.grant}` : g.revoke };
}

// ---- the stores ----

function ops(db: Database, now: number): Base[] {
  if (!hasTable(db, "ops_grants")) return [];
  return db.query<any, [number]>("SELECT * FROM ops_grants WHERE revoked_at IS NULL AND until > ? ORDER BY until, id").all(now).map((g) => ({
    domain: "ops", resource: `ops/${g.op}`, target: g.holder ?? "any", title: `run op ${g.op}`, source: "ops", ref: String(g.id),
    scope: { kinds: [], commands: [`${B} ops run ${g.op}`], cap: g.cap_usd != null ? `$${g.cap_usd} ($${g.used_usd} used)` : null, holder: g.holder ?? "any", text: g.cap_usd != null ? `cap $${g.cap_usd}, $${g.used_usd} used` : "no cost cap" },
    until: g.until, at: g.at, by: g.by, revoke: `${B} ops revoke ${g.op}`, note: null,
    params: { words: ["ops", g.op], flags: { ...(g.cap_usd != null ? { cap: String(g.cap_usd) } : {}), ...(g.holder ? { holder: g.holder } : {}) } },
    extend: `${B} grant ops ${g.op} --until ${week(now)}${g.cap_usd != null ? ` --cap ${g.cap_usd}` : ""}${g.holder ? ` --holder ${q(g.holder)}` : ""}` }));
}

/** Kinds in words: "every cache class" stands for all of them. */
function kindsText(kinds: string[]): string {
  const { CACHE_KINDS } = require("./grant-kinds") as typeof import("./grant-kinds");
  const all = CACHE_KINDS.every((k) => kinds.includes(k));
  return [...(all ? ["every cache class"] : []), ...kinds.filter((k) => !all || !k.startsWith("caches:"))].join(", ");
}

function storageClean(db: Database, now: number): Base[] {
  if (!hasTable(db, "storage_clean_grants")) return [];
  const holder = !!db.query("SELECT 1 FROM pragma_table_info('storage_clean_grants') WHERE name = 'holder'").get();
  return db.query<any, [number]>("SELECT * FROM storage_clean_grants WHERE until > ? AND revoked_at IS NULL ORDER BY until, id").all(now).map((g) => {
    const kinds = json(g.kinds), h = holder ? g.holder : null;
    return { domain: "resources" as const, resource: "resources/storage", target: g.host, title: `clean ${kindsText(kinds)} on ${g.host === "all" ? "every machine" : g.host}`, source: "storage-clean", ref: String(g.id),
      scope: { kinds, commands: [], cap: null, holder: h ?? "any", text: [kindsText(kinds), g.ages ? `idle at least ${Object.entries(JSON.parse(g.ages)).map(([k, d]) => `${d} d (${k})`).join(", ")}` : kinds.some((k) => !k.startsWith("caches:")) ? `idle at least ${g.older_than_d} d` : null].filter(Boolean).join(" · ") },
      until: Number(g.until), at: Number(g.at), by: String(g.by), revoke: `${B} storage clean revoke ${g.id}`, note: null,
      params: { words: ["resources", "storage", g.host], flags: { kinds: kinds.join(","), ...(!g.ages && kinds.some((k) => !k.startsWith("caches:")) ? { older_than: String(g.older_than_d) } : {}), ...(h ? { holder: h } : {}) } },
      extend: `${B} grant resources storage ${g.host} --kinds ${kinds.join(",")}${kinds.some((k) => !k.startsWith("caches:")) && !g.ages ? ` --older-than ${g.older_than_d}` : ""}${h ? ` --holder ${q(h)}` : ""}` };
  });
}

const amount = (kind: string, v: number) => (require("./resource-alloc") as typeof import("./resource-alloc")).fmt(kind as Parameters<typeof import("./resource-alloc").fmt>[0], v);

function resource(db: Database, now: number): Base[] {
  if (!hasTable(db, "resource_grants")) return [];
  return db.query<any, [number]>("SELECT * FROM resource_grants WHERE revoked_at IS NULL AND until > ? ORDER BY until, id").all(now).map((g) => ({
    domain: "resources", resource: `resources/${g.kind}`, target: g.machine, title: `allocate ${g.kind} on ${g.machine}`, source: "resource", ref: String(g.id),
    scope: { kinds: [], commands: [], cap: `up to ${amount(g.kind, g.max_amount)}`, holder: g.holder, text: `up to ${amount(g.kind, g.max_amount)}` },
    until: g.until, at: g.at, by: g.granted_by, revoke: `${B} resources ${g.kind} revoke ${g.id}`, note: null,
    params: { words: ["resources", g.kind, g.machine], flags: { holder: g.holder, max: String(g.max_amount) } },
    extend: `${B} grant resources ${g.kind} ${g.machine} --holder ${q(g.holder)} --max ${g.max_amount} --until ${week(now)}` }));
}

function identity(db: Database, now: number): Base[] {
  if (!hasTable(db, "identity_grants")) return [];
  return db.query<any, [number]>("SELECT * FROM identity_grants WHERE revoked_at IS NULL AND until > ? ORDER BY until, id").all(now).map((g) => {
    const sc = json(g.scope), [prov, ...rest] = String(g.identity).split("/");
    return { domain: "identity" as const, resource: `identity/${g.identity}`, target: g.holder, title: `run as ${g.identity}`, source: "identity", ref: String(g.id),
      scope: { kinds: [], commands: sc, cap: null, holder: g.holder, text: sc.length ? sc.join(", ") : "any command" },
      until: g.until, at: g.at, by: g.granted_by, revoke: `${B} identity revoke ${g.id}`, note: null,
      params: { words: ["identity", g.identity], flags: { holder: g.holder, ...(sc.length ? { scope: sc } : {}) } },
      extend: `${B} grant identity ${prov} ${rest.join("/") || prov} --holder ${q(g.holder)}${sc.map((s) => ` --scope ${q(s)}`).join("")} --until ${week(now)}` };
  });
}

function approvals(db: Database, now: number): Base[] {
  if (!hasTable(db, "owner_approvals")) return [];
  const { liveApprovals } = require("./owner-approvals") as typeof import("./owner-approvals");
  return liveApprovals(db, now).map((a) => ({
    domain: "approvals", resource: `approvals/${a.pane}`, target: a.pane, title: a.what, source: "approval", ref: String(a.id),
    scope: { kinds: [], commands: [a.what], cap: null, holder: a.pane, text: `${a.uses - a.used} of ${a.uses} use${a.uses === 1 ? "" : "s"} left · ${a.by === "cli:owner" ? "approved at the terminal" : `approved by ${a.by}`}` },
    until: a.until, at: a.at, by: a.by, revoke: `${B} approval revoke ${a.id}`, note: a.quote != null ? `relayed by ${a.relayed_by}: "${a.quote}"` : null,
    params: { words: ["approvals", a.pane], flags: { what: a.what, uses: String(a.uses - a.used) } },
    extend: `${B} grant approvals ${q(a.pane)} --what ${JSON.stringify(a.what)} --until 24h` }));
}

function plugins(db: Database, now: number): Base[] {
  if (!hasTable(db, "plugin_grants")) return [];
  return db.query<any, [number]>("SELECT * FROM plugin_grants WHERE revoked_at IS NULL AND until > ? ORDER BY until, id").all(now).map((g) => {
    const perms = String(g.permissions).split(",").filter(Boolean);
    return { domain: "plugins" as const, resource: `plugins/${g.plugin}`, target: g.plugin, title: `${g.plugin} may ${perms.join(", ")}`, source: "plugin", ref: String(g.id),
      scope: { kinds: perms, commands: [], cap: null, holder: `plugin ${g.plugin}`, text: perms.join(", ") },
      until: g.until, at: g.at, by: g.granted_by, revoke: `${B} plugin revoke ${g.id}`, note: null, params: { words: ["plugins", g.plugin, ...perms], flags: {} }, extend: `${B} grant plugins ${g.plugin} ${perms.join(" ")} --expires 30d` };
  });
}

/** Tailnet devices allowed to open the board (network.ts): node ID → owner or viewer, until disallowed. */
function network(db: Database): Base[] {
  if (!hasTable(db, "settings")) return [];
  const { allowed } = require("./network") as typeof import("./network");
  const { auditRows } = require("./decisions") as typeof import("./decisions");
  const named = new Map<string, { holder: string | null; scope: string; at: number; by: string }>();
  for (const r of auditRows(db)) if (r.audit.source === "network" && r.audit.event === "grant") named.set(r.audit.key, { holder: r.audit.holder, scope: r.audit.scope, at: r.at, by: r.by });
  return Object.entries(allowed(db)).map(([id, role]) => {
    const l = named.get(`network:${id}`), holder = l?.holder ?? `device ${id}`;
    return { domain: "network" as const, resource: "network/device", target: id, title: `${holder} opens the board as ${role}`, source: "network", ref: id,
      scope: { kinds: [role], commands: [], cap: null, holder, text: l?.scope ?? `${id} as ${role}` },
      until: null, at: l?.at ?? null, by: l?.by ?? "owner", revoke: `${B} network remove ${id}`, note: null,
      params: { words: ["network", "device", id], flags: { as: role } }, extend: null };
  });
}

function secrets(db: Database): Base[] {
  if (!hasTable(db, "secret_allow")) return [];
  return db.query<{ name: string; argv: string; added_at: number }, []>("SELECT name, argv, added_at FROM secret_allow ORDER BY name, added_at").all().map((r) => {
    const argv = json(r.argv);
    return { domain: "secrets" as const, resource: `secrets/${r.name}`, target: "all", title: `${argv.join(" ")} may use ${r.name}`, source: "secrets", ref: `${r.name}:${argv.join(" ")}`,
      scope: { kinds: [], commands: [argv.join(" ")], cap: null, holder: "any", text: `through ${B} secrets run` },
      until: null, at: r.added_at, by: "owner", revoke: `${B} secrets disallow ${r.name} -- ${argv.join(" ")}`, note: null, extend: null };
  });
}

function permsRules(db: Database, now: number): { grants: Base[]; rules: Rule[] } {
  const { loadRules } = require("./perms") as typeof import("./perms");
  let l: ReturnType<typeof loadRules>;
  try { l = loadRules(db); } catch { return { grants: [], rules: [] }; }
  const today = day(now), note = l.trusted ? null : `ignored: the rules file changed outside the board (${B} perms accept)`;
  const grants: Base[] = [], rules: Rule[] = [];
  for (const p of l.file.allow) {
    const h = holderOf(p);
    grants.push({ domain: "perms", resource: "perms/board", target: h.holder ?? "any", title: `${B} ${h.pattern}`, source: "perms", ref: `allow:${p}`,
      scope: { kinds: [], commands: [h.pattern], cap: null, holder: h.holder ?? "any", text: `an agent runs "${h.pattern}" as the owner` },
      until: null, at: null, by: "owner", revoke: `${B} perms rm ${p}`, note, extend: null });
  }
  for (const d of ["deny", "ask"] as const) for (const p of l.file[d]) rules.push({ id: `${d}:${p}`, resource: "perms/board", decision: d, pattern: p, holder: holderOf(p).holder, until: null, rm: `${B} perms rm ${p}` });
  for (const r of l.file.external) {
    if (r.decision !== "allow") { rules.push({ id: r.id, resource: "perms/external", decision: r.decision, pattern: r.argv.join(" "), holder: r.holder ?? null, until: r.until ?? null, rm: `${B} perms rm --external ${r.id}` }); continue; }
    if (!r.until || r.until < today) continue;
    const end = Math.floor(new Date(`${r.until}T23:59:59`).getTime() / 1000);
    const flags = [r.class ? `--class ${r.class}` : null, r.repo ? `--repo ${q(r.repo)}` : null, r.remote ? `--remote ${r.remote}` : null, r.branch ? `--branch ${r.branch}` : null, r.capability ? `--capability ${r.capability}` : null, r.holder ? `--holder ${q(r.holder)}` : null].filter(Boolean).join(" ");
    grants.push({ domain: "perms", resource: "perms/external", target: r.repo ?? "all", title: r.argv.join(" "), source: "external", ref: r.id,
      scope: { kinds: r.class ? [r.class] : [], commands: [r.argv.join(" ")], cap: null, holder: r.holder ?? "any", text: [r.class ?? "write", r.repo ? `repo ${r.repo}` : null, r.remote ? `remote ${r.remote}` : null, r.branch ? `branch ${r.branch}` : null, r.capability ? `capability ${r.capability}` : null].filter(Boolean).join(" · ") },
      until: Number.isFinite(end) ? end : null, at: r.added_at ? Math.floor(new Date(`${r.added_at}T00:00:00`).getTime() / 1000) || null : null, by: "owner",
      revoke: `${B} perms rm --external ${r.id}`, note,
      params: { words: ["perms", "external", r.argv.join(" ")], flags: Object.fromEntries((["class", "repo", "remote", "branch", "capability", "holder"] as const).filter((k) => r[k]).map((k) => [k, String(r[k])])) }, extend: `${B} grant perms external ${JSON.stringify(r.argv.join(" "))}${flags ? ` ${flags}` : ""} --until 7d` });
  }
  return { grants, rules };
}

function ledgerGrants(db: Database): Base[] {
  if (!hasTable(db, "decisions")) return [];
  const { all, isOwnerGrant } = require("./decisions") as typeof import("./decisions");
  // A cleanup grant also names a ledger grant (so the applies under it cite grant:<name>); it is listed once, as itself.
  const store = new Set(hasTable(db, "storage_clean_grants") ? db.query<{ name: string }, []>("SELECT name FROM storage_clean_grants").all().map((r) => r.name) : []);
  return all(db).filter((r) => isOwnerGrant(r) && r.current && r.shown_status !== "reversed" && !store.has(r.title)).map((r) => ({
    domain: "ledger", resource: `ledger/${r.project}`, target: r.project, title: r.title, source: "ledger", ref: `D${r.id}`,
    scope: { kinds: [], commands: [], cap: null, holder: r.project === "all" ? "any" : `agents on ${r.project}`, text: [r.scope, r.excludes.length ? `not: ${r.excludes.join("; ")}` : null].filter(Boolean).join(" · ") },
    until: null, at: r.at, by: r.by, revoke: `${B} decide supersede ${r.id} --status reversed`, note: null, extend: null }));
}

const ORDER = (g: Grant) => DOMAINS.indexOf(g.domain);

export interface ListOpts { domain?: string; resource?: string; holder?: string; created_by?: string; all?: boolean; no_expiry?: boolean }

/** Every grant in force (with all: the ended ones the ledger still names too), grouped by domain, soonest end first. */
export function grants(db: Database, o: ListOpts = {}, now = nowS()): Grant[] {
  const idx = ledgerIndex(db);
  const p = permsRules(db, now);
  const live = [...ops(db, now), ...storageClean(db, now), ...resource(db, now), ...identity(db, now), ...approvals(db, now), ...plugins(db, now), ...network(db), ...secrets(db), ...p.grants, ...ledgerGrants(db)].map((g) => finish(db, idx, g, now));
  let rows = o.all ? live : live.filter((g) => g.state === "live");
  if (o.all) {
    const seen = new Set(live.map((g) => g.id));
    const { grantViews } = require("./grant-ledger") as typeof import("./grant-ledger");
    for (const v of grantViews(db, { class: "all" }, now)) {
      if (v.state === "live" || seen.has(`G${v.id}`)) continue;
      const d = DOMAIN_OF[v.source];
      if (!d) continue;
      rows.push({ id: `G${v.id}`, domain: d[0], resource: d[1], target: v.holder ?? "any", title: v.command, source: v.source, ref: "", scope: { kinds: [], commands: [], cap: v.cap != null ? `$${v.cap}` : null, holder: v.holder, text: v.scope },
        until: v.until, until_text: v.until == null ? "until revoked" : day(v.until), created_by: v.class, state: v.state, ledger: [v.id, ...(v.ended_by ? [v.ended_by] : [])], at: v.at, by: v.pane ?? "", revoke: null, extend: null, note: null, params: null });
    }
    rows = [...rows];
  }
  const hit = (g: Grant) => (!o.domain || g.domain === o.domain) && (!o.resource || g.resource === o.resource || g.resource.startsWith(`${o.resource}/`))
    && (!o.holder || covers(g, o.holder)) && (!o.created_by || g.created_by === o.created_by) && (!o.no_expiry || g.until == null || noExpiry(g.until));
  return rows.filter(hit).sort((a, b) => ORDER(a) - ORDER(b) || (a.state === "live" ? 0 : 1) - (b.state === "live" ? 0 : 1) || (a.until ?? Infinity) - (b.until ?? Infinity));
}

/** A store's source → its domain and resource, for ledger rows of grants that have ended. */
const DOMAIN_OF: Record<string, [Domain, string]> = {
  ops: ["ops", "ops"], "storage-clean": ["resources", "resources/storage"], resource: ["resources", "resources"], identity: ["identity", "identity"], approval: ["approvals", "approvals"],
  plugin: ["plugins", "plugins"], network: ["network", "network/device"], secrets: ["secrets", "secrets"], perms: ["perms", "perms/board"], external: ["perms", "perms/external"],
};

/** Does this grant cover that pane? A grant for any agent covers every pane. */
export const covers = (g: Pick<Grant, "scope" | "domain">, pane: string) => {
  const h = g.scope.holder;
  return !h || h === "any" || h === pane || (g.domain === "ledger" && (h === "any" || h.startsWith("agents on ")));
};

/** One grant by its id (G42, ops:3, or a bare number for G<n>). */
export function grantById(db: Database, id: string, now = nowS()): Grant | null {
  const want = /^\d+$/.test(id) ? `G${id}` : /^g\d+$/i.test(id) ? id.toUpperCase() : id;
  return grants(db, { all: true }, now).find((g) => g.id === want) ?? null;
}

/** The approval rules: every deny and ask the owner set, which a grant never overrides. */
export const rules = (db: Database, now = nowS()): Rule[] => permsRules(db, now).rules;

/** What a pane can do: the grants that cover it, by domain, and the rules that stop it. */
export function whatCan(db: Database, pane: string, now = nowS()) {
  const gs = grants(db, { holder: pane }, now).filter((g) => g.state === "live");
  const rs = rules(db, now).filter((r) => !r.holder || r.holder === pane);
  return { pane, grants: gs, rules: rs, by_domain: Object.fromEntries(DOMAINS.map((d) => [d, gs.filter((g) => g.domain === d).length]).filter(([, n]) => n)) };
}

// ---- text ----

export function grantLine(g: Grant): string {
  return `${g.id.padEnd(9)} ${g.resource.padEnd(22)} ${g.target.padEnd(12)} ${g.until_text.padEnd(13)} ${g.title}${g.scope.holder && g.scope.holder !== "any" ? ` (for ${g.scope.holder})` : ""}${g.state !== "live" ? ` · ${g.state}` : ""}${g.created_by === "agent-self-grant" ? " · self-grant" : ""}${g.note ? ` · ${g.note}` : ""}`;
}

export function listText(rows: Grant[], rs: Rule[] = []): string {
  if (!rows.length && !rs.length) return `No grant in force. Grant one: ${B} grant <domain> <resource…> <target> [--kinds …] [--until …] (${B} grant kinds lists them)`;
  const out: string[] = [];
  for (const d of DOMAINS) {
    const g = rows.filter((x) => x.domain === d);
    if (g.length) out.push(`${d} (${g.length})`, ...g.map((x) => `  ${grantLine(x)}`));
  }
  if (rs.length) out.push(`rules (${rs.length}): deny and ask come before any grant`, ...rs.map((r) => `  ${r.decision.padEnd(5)} ${r.resource.padEnd(15)} ${r.pattern}${r.holder ? ` (for ${r.holder})` : ""}${r.until ? ` until ${r.until}` : ""}`));
  return out.join("\n");
}

export function showText(g: Grant): string {
  return [
    `${g.id}: ${g.title}`,
    `Domain:     ${g.domain}`,
    `Resource:   ${g.resource}`,
    `Target:     ${g.target}`,
    `Holder:     ${g.scope.holder ?? "any"}`,
    `Scope:      ${g.scope.text || "-"}`,
    ...(g.scope.kinds.length ? [`Kinds:      ${g.scope.kinds.join(", ")}`] : []),
    ...(g.scope.cap ? [`Cap:        ${g.scope.cap}`] : []),
    `Until:      ${g.until_text}`,
    `Made by:    ${g.created_by}${g.by ? ` (${g.by})` : ""}`,
    `State:      ${g.state}`,
    `Ledger:     ${g.ledger.length ? g.ledger.map((n) => `D${n}`).join(", ") : "no rows (made before the ledger)"}`,
    ...(g.note ? [`Note:       ${g.note}`] : []),
    ...(g.revoke ? [`Revoke:     ${g.revoke}`] : []),
    ...(g.extend && g.state === "live" ? [`Extend:     ${g.extend}`] : []),
  ].join("\n");
}
