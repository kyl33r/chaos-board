// Plugins (docs/plugins.md): an out-of-process tool the board reads through a versioned contract, holding only
// the permissions the owner granted at a terminal. fleetq is the first: an executor (contract executor/v1)
// whose jobs and queues light up the Jobs and Fleet pages. tailscale is the second: a network (contract
// network/v1, network.ts) whose devices show on Fleet and whose whois answers say which device a tailnet request
// came from. The board carries both manifests. A grant names exact permissions, expires, and binds to the
// manifest's digest and the binary's digest: a new binary or a changed manifest drops it. Ungranted or absent
// means no data from the plugin, never an error. No general framework: a plugin is a manifest in BUILTIN until a
// third tenant exists.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import type { Command } from "./api";
import { append, verify as verifyJournal } from "./perm-journal";
import { redact } from "./prompt";
import { PRODUCT } from "./config";
import { BoardError, type Ctx } from "./store";
import * as gl from "./grant-ledger";

export interface Manifest { id: string; version: string; builtin: boolean; binary: string; contracts: string[]; capabilities: string[]; permissions: string[] }
/** The manifests the board carries itself (fleetq has none of its own yet). */
export const BUILTIN: Record<string, Manifest> = {
  fleetq: { id: "fleetq", version: "1", builtin: true, binary: "fleetq", contracts: ["executor/v1"], capabilities: ["executor.read"], permissions: ["jobs.read", "queues.read"] },
  tailscale: { id: "tailscale", version: "1", builtin: true, binary: "tailscale", contracts: ["network/v1"], capabilities: ["network.read"], permissions: ["devices.read", "peers.whois"] },
};
/** The contracts this board speaks. */
export const SPEAKS = ["executor/v1", "network/v1"];
/**
 * The Needs You row per plugin (kept out of the manifest, whose digest a grant binds to): what the grant is for, and
 * whether the row shows now. fleetq's shows whenever fleetq is installed; tailscale's only once a device is allowed
 * (network.ts), since serving the tailnet is opt-in.
 */
const NEEDS: Record<string, { why: string; wanted: (db: Database) => boolean }> = {
  fleetq: { why: "so Jobs and Fleet show its queue", wanted: () => true },
  tailscale: { why: "so the allowed tailnet devices can open the board", wanted: (db) => (require("./network") as typeof import("./network")).allowCount(db) > 0 },
};

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
export const manifestDigest = (m: Manifest) => sha(JSON.stringify(m, Object.keys(m).sort()));

export interface Found { path: string; digest: string; version: string | null }
const found = new Map<string, { key: string; f: Found }>();
/** Where a plugin's binary is, its digest and its version; null when it isn't installed. Cached per file size and mtime. */
function locate(binary: string): Found | null {
  const p = Bun.which(binary);
  if (!p) return null;
  try {
    const real = realpathSync(p), st = statSync(real), key = `${real}:${st.size}:${st.mtimeMs}`;
    const c = found.get(binary);
    if (c?.key === key) return c.f;
    const r = Bun.spawnSync([p, "--version"], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
    const version = /\d+\.\d+(?:\.\d+)?/.exec(r.stdout.toString())?.[0] ?? null;
    const f = { path: real, digest: sha(readFileSync(real)), version };
    found.set(binary, { key, f });
    return f;
  } catch { return null; }
}
/** Swapped by tests (a fixture binary) and nothing else. */
export const deps = { locate };

const nowS = () => Math.floor(Date.now() / 1000);
const ownerAtTerminal = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";
const ready = new WeakSet<Database>();
function ensure(db: Database) {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS plugin_grants (id INTEGER PRIMARY KEY, plugin TEXT NOT NULL, permissions TEXT NOT NULL, manifest_digest TEXT NOT NULL,
    binary_digest TEXT NOT NULL, until INTEGER NOT NULL, granted_by TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT)`);
  ready.add(db);
}

export interface Grant { id: number; plugin: string; permissions: string; manifest_digest: string; binary_digest: string; until: number; granted_by: string; at: number; journal: number; revoked_at: number | null; revoked_by: string | null }
const grantLine = (g: Pick<Grant, "plugin" | "permissions" | "until" | "manifest_digest" | "binary_digest">) =>
  `plugin grant ${g.plugin} ${g.permissions} --until ${new Date(g.until * 1000).toISOString()} manifest ${g.manifest_digest.slice(0, 16)} binary ${g.binary_digest.slice(0, 16)}`;
export const grantHint = (m: Manifest) => `${PRODUCT.cli} plugin grant ${m.id} ${m.permissions.join(" ")}`;
const DEFAULT_DAYS = 30;

function manifest(id: string): Manifest {
  const m = BUILTIN[id];
  if (!m) throw new BoardError(`no plugin ${id}`, "not_found", `known plugins: ${Object.keys(BUILTIN).join(", ")}`);
  return m;
}

export function grant(db: Database, ctx: Ctx, id: string, perms: string[], expires = `${DEFAULT_DAYS}d`, now = nowS()) {
  ensure(db);
  const m = manifest(id);
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, grants a plugin", "forbidden", `the owner types: ${grantHint(m)}`);
  const want = [...new Set(perms.flatMap((p) => p.split(/[\s,]+/)).map((p) => p.trim()).filter(Boolean))].sort();
  if (!want.length) throw new BoardError("name the permissions to grant", "invalid", grantHint(m));
  const extra = want.filter((p) => !m.permissions.includes(p));
  if (extra.length) throw new BoardError(`${id} doesn't ask for ${extra.join(", ")}`, "invalid", `it asks for: ${m.permissions.join(" ")}`);
  const gd = require("./grant-duration") as typeof import("./grant-duration");
  if (gd.parseDuration(expires) === undefined) throw new BoardError(`--expires ${expires}: a duration (30d, 3mo) or none`, "invalid", `--expires ${DEFAULT_DAYS}d`);
  const until = gd.untilFor(db, "plugins", expires, now);
  const f = deps.locate(m.binary);
  if (!f) throw new BoardError(`${m.binary} isn't installed here`, "not_found", `install ${m.binary}, then grant`);
  const g = { plugin: id, permissions: want.join(","), until, manifest_digest: manifestDigest(m), binary_digest: f.digest };
  const gid = gl.inTx(db, () => {
    const journal = append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: "", mode: "plugins", command: grantLine(g), class: "plugins", decision: "allowed", by: "owner", exit: 0 });
    const n = Number(db.run("INSERT INTO plugin_grants (plugin, permissions, manifest_digest, binary_digest, until, granted_by, at, journal) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, g.permissions, g.manifest_digest, g.binary_digest, g.until, ctx.actor, now, journal]).lastInsertRowid);
    gl.record(db, ctx, { event: "grant", source: "plugin", ref: n, command: `plugin grant ${id} ${want.join(" ")} --expires ${expires}`, scope: `${id} may ${want.join(", ")}`, until: g.until, holder: `plugin ${id}` }, now);
    return n;
  });
  chain.delete(db);
  return { grant: { id: gid, ...g }, compact: `grant ${gid}: ${id} may ${want.join(", ")} until ${day(g.until)} (bound to ${m.binary} ${f.version ?? f.digest.slice(0, 8)})` };
}

export function revoke(db: Database, ctx: Ctx, id: number, now = nowS()) {
  ensure(db);
  const g = db.query<Grant, [number]>("SELECT * FROM plugin_grants WHERE id = ?").get(id);
  if (!g) throw new BoardError(`no plugin grant ${id}`, "not_found", `${PRODUCT.cli} plugin grants lists them`);
  gl.ledgered(db, ctx, (n: number) => (n ? { event: "revoke", source: "plugin", ref: id, command: `plugin revoke ${id} (${g.plugin})`, holder: `plugin ${g.plugin}` } : null),
    () => db.run("UPDATE plugin_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL", [now, ctx.actor, id]).changes, now);
  chain.delete(db);
  return { revoked: id, compact: `grant ${id} revoked: ${g.plugin} gets no more reads` };
}

/** Why a grant doesn't count now, or null when it does. */
function whyNot(db: Database, g: Grant, m: Manifest, f: Found | null, now: number, chainOk: boolean): string | null {
  if (g.revoked_at) return "revoked";
  if ((require("./grant-duration") as typeof import("./grant-duration")).effectiveUntil(db, "plugins", g.at, g.until) <= now) return "expired";
  if (g.manifest_digest !== manifestDigest(m)) return "the manifest changed";
  if (!f) return `${m.binary} isn't installed`;
  if (g.binary_digest !== f.digest) return `${m.binary} changed since the grant`;
  const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(g.journal);
  if (!j || j.actor !== "cli:owner" || j.command !== redact(grantLine(g))) return "its journal row doesn't match";
  if (!chainOk) return "the journal chain is broken";
  return null;
}

function grants(db: Database, id: string, now: number) {
  ensure(db);
  const m = manifest(id), f = deps.locate(m.binary), chainOk = chainIntact(db);
  return db.query<Grant, [string]>("SELECT * FROM plugin_grants WHERE plugin = ? ORDER BY id DESC").all(id)
    .map((g) => ({ ...g, why_not: whyNot(db, g, m, f, now, chainOk) }));
}

const CHAIN_MS = 15_000;
const chain = new WeakMap<Database, { at: number; ok: boolean }>();
/** The journal chain check walks every row, so its answer is kept 15 s; a grant or revoke asks again. */
function chainIntact(db: Database, now = Date.now()) {
  const c = chain.get(db);
  if (c && now - c.at < CHAIN_MS) return c.ok;
  const ok = verifyJournal(db).ok;
  chain.set(db, { at: now, ok });
  return ok;
}
/** The permissions a plugin holds now (live grants only). */
export function held(db: Database, id: string, now = Date.now()): Set<string> {
  return new Set(grants(db, id, Math.floor(now / 1000)).filter((g) => !g.why_not).flatMap((g) => g.permissions.split(",")));
}
export const may = (db: Database, id: string, perm: string, now = Date.now()) => (require("./rules") as typeof import("./rules")).can(db, { pane: null, agent_token: "" }, { action: perm, resource: `plugins/${id}`, detail: { nowMs: now } }).outcome === "allow";

const day = (s: number) => new Date(s * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

export interface Strip { id: string; found: boolean; version: string | null; contract_ok: boolean; granted: string[]; until: number | null; line: string | null; text: string | null }
/** The one-line plugin strip the Jobs and Fleet pages show; text null when the plugin isn't installed. */
export function strip(db: Database, id: string, now = nowS()): Strip {
  const m = manifest(id), f = deps.locate(m.binary);
  const live = f ? grants(db, id, now).filter((g) => !g.why_not) : [];
  const granted = [...new Set(live.flatMap((g) => g.permissions.split(",")))].sort();
  const until = live.length ? Math.max(...live.map((g) => g.until)) : null;
  const contract_ok = m.contracts.some((c) => SPEAKS.includes(c));
  const missing = m.permissions.filter((p) => !granted.includes(p));
  const line = f && missing.length ? `${PRODUCT.cli} plugin grant ${id} ${missing.join(" ")}` : null;
  const text = !f ? null : !granted.length ? `${id} found, not granted · ${line}`
    : `${id} ${f.version ?? ""} · ${m.contracts[0]} ${contract_ok ? "✓" : "✗"} · granted until ${day(until!)}${missing.length ? ` · not granted: ${missing.join(", ")}` : ""}`.replace("  ", " ");
  return { id, found: !!f, version: f?.version ?? null, contract_ok, granted, until, line, text };
}

/** Each plugin, for `chaos plugin list`: found, version, contract match, grants. */
export function list(db: Database, now = nowS()) {
  return Object.values(BUILTIN).map((m) => {
    const f = deps.locate(m.binary), s = strip(db, m.id, now);
    return { id: m.id, builtin: m.builtin, path: f?.path ?? null, version: f?.version ?? null, contracts: m.contracts, contract_ok: s.contract_ok,
      capabilities: m.capabilities, permissions: m.permissions, granted: s.granted, until: s.until, grant_line: s.line };
  });
}

/** The Needs You row while a plugin is installed but not fully granted (sources.ts writes it). */
export function needsRows(db: Database) {
  return Object.values(BUILTIN).flatMap((m) => {
    const s = strip(db, m.id), n = NEEDS[m.id];
    if (!s.found || !n?.wanted(db)) return [];
    return [{ key: `plugin:${m.id}:grant`, title: `Grant ${m.id} its reads ${n.why}`, kind: "needs-you" as const, link: "/fleet",
      needs_you: 1, meta: s.line ?? "granted", done: !s.line, source: `auto:plugin:${m.id}` }];
  });
}

const P = { plugin: { type: "string", description: "the plugin id (fleetq, tailscale)" } } as const;
export const COMMANDS: Command[] = [
  { name: "plugin.list", summary: "The plugins the board knows: whether each is installed, its version, its contract and whether the board speaks it, what it asks for and what the owner granted. Read-only.",
    props: {}, run: (db) => { const ps = list(db); return { plugins: ps, compact: ps.map((p) => `${p.id} ${p.path ? (p.version ?? "?") : "not installed"} · ${p.contracts.join(",")} ${p.contract_ok ? "✓" : "✗"} · granted: ${p.granted.join(", ") || "none"}${p.grant_line ? ` · ${p.grant_line}` : ""}`).join("\n") }; } },
  { name: "plugin.grant", write: true, summary: "Grant a plugin exact permissions (the owner only, typed at a terminal), for --expires (default 30d; a duration or none, clamped to grants.max_duration). Bound to the plugin's manifest and binary: a new binary drops it.",
    props: { ...P, permissions: { type: "string", description: "the permissions, space or comma separated (jobs.read queues.read; devices.read peers.whois)" }, expires: { type: "string", description: "how long: 30d, 3mo or none (default 30d; clamped to grants.max_duration)" } },
    required: ["plugin", "permissions"], positional: ["plugin", "permissions"], run: (db, a, ctx) => grant(db, ctx, a.plugin, String(a.permissions).split(/\s+/), a.expires ?? `${DEFAULT_DAYS}d`) },
  { name: "plugin.grants", summary: "Every plugin grant, newest first, and why each one no longer counts (expired, revoked, binary changed). Read-only.",
    props: { plugin: { ...P.plugin, description: "only this plugin" } },
    run: (db, a) => { const gs = Object.keys(BUILTIN).filter((id) => !a.plugin || id === a.plugin).flatMap((id) => grants(db, id, nowS())); return { grants: gs, compact: gs.map((g) => `${g.id} ${g.plugin} ${g.permissions} until ${day(g.until)} · ${g.why_not ?? "live"}`).join("\n") || "no plugin grants" }; } },
  { name: "plugin.revoke", write: true, summary: "Revoke a plugin grant. Anyone may; the plugin's reads stop at once.",
    props: { grant: { type: "integer", description: "the grant's number" } }, required: ["grant"], positional: ["grant"], run: (db, a, ctx) => revoke(db, ctx, Number(a.grant)) },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/plugins") return null;
  return Response.json({ plugins: list(db) });
}
