// Cleanup grants (docs/processes.md, "Cleanup grants"): the owner types one line, at a terminal, that lets
// agents apply clean requests on one machine without asking each time:
//   chaos resources storage grant mini --kinds fleetq-workspaces,fleetq-archives,ci-scratch --older-than 7 --until 2027-01-07
// The grant names a machine, the kinds it covers and the youngest age it covers, and lasts at most 14 days.
// It counts only while its row matches its journal row (the owner's, chain intact) and its scope digest.
// A request is covered only when every row it would remove falls inside the scope; otherwise the whole apply
// is refused with the owner's line. Git worktrees and clones are never covered, and the request's own audit
// already keeps any scratch folder with changes, untracked files or unpushed commits. The grant is also a
// ledger grant row (decisions.ts), so each apply under it is a ledger row with basis grant:<name>.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { append, verify as verifyJournal } from "./perm-journal";
import { redact } from "./prompt";
import { BoardError, type Ctx } from "./store";
import { localDay, nowS } from "./clock";
import * as ledger from "./decisions";
import * as gl from "./grant-ledger";

export const CLEAN_KINDS = ["fleetq-workspaces", "fleetq-archives", "ci-scratch"] as const;
export type CleanKind = (typeof CLEAN_KINDS)[number];
/** The cache classes the board runs with the tool's own command (storage-caches.ts); a grant can name each. */
export const CACHE_KINDS = ["caches:npm", "caches:npx", "caches:pnpm", "caches:yarn", "caches:bun", "caches:uv", "caches:gradle", "caches:homebrew", "caches:go", "caches:pip", "caches:cargo", "caches:docker", "caches:xcode", "caches:simulator"] as const;
const isCacheKind = (k: string) => (CACHE_KINDS as readonly string[]).includes(k);
const MAX_S = 14 * 86_400;

export interface CleanGrant { id: number; host: string; kinds: CleanKind[]; older_than_d: number; until: number; digest: string; name: string; by: string; at: number; journal: number; revoked_at: number | null; revoked_by: string | null; holder: string | null }

export function ensureGrants(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS storage_clean_grants (id INTEGER PRIMARY KEY, host TEXT NOT NULL, kinds TEXT NOT NULL, older_than_d INTEGER NOT NULL,
    until INTEGER NOT NULL, digest TEXT NOT NULL, name TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT)`);
  // The holder a grant is bound to (grant-ledger.ts): a pane, "any", or null for a grant made before holders.
  if (!db.query("SELECT 1 FROM pragma_table_info('storage_clean_grants') WHERE name = 'holder'").get()) db.exec("ALTER TABLE storage_clean_grants ADD COLUMN holder TEXT");
}
const rowOf = (r: any): CleanGrant => ({ ...r, kinds: JSON.parse(r.kinds) });

export const scopeDigest = (host: string, kinds: readonly string[], olderThanD: number) => createHash("sha256").update(`${host.toLowerCase()}\n${[...kinds].sort().join(",")}\n${olderThanD}`).digest("hex");
const grantLine = (g: Pick<CleanGrant, "host" | "kinds" | "older_than_d" | "until" | "digest"> & { holder?: string | null }) =>
  `resources storage grant ${g.host} --kinds ${[...g.kinds].sort().join(",")} --older-than ${g.older_than_d} --until ${new Date(g.until * 1000).toISOString()} --digest ${g.digest.slice(0, 16)}${g.holder ? ` --holder ${g.holder}` : ""}`;
export const ownerGrantLine = (host: string, kinds: readonly string[], olderThanD: number, now = nowS()) =>
  `chaos resources storage grant ${host} --kinds ${[...kinds].sort().join(",")} --older-than ${olderThanD} --until ${localDay((now + 7 * 86_400) * 1000)}`;

const ownerAtTerminal = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";

/** --until as a local date (the end of that day) or a local date and time. */
function parseUntil(s: string, now: number): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(s.trim());
  if (!m) throw new BoardError(`--until is a date like 2027-01-07; got "${s}"`, "invalid", "--until 2027-01-07");
  const t = Math.floor((m[4] ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59)).getTime() / 1000);
  if (t <= now) throw new BoardError(`--until ${s} has passed`, "invalid", "a date in the future");
  if (t - now > MAX_S) throw new BoardError(`--until ${s} is more than 14 days away`, "invalid", "a cleanup grant lasts at most 14 days; grant again when it ends");
  return t;
}

export function grantClean(db: Database, ctx: Ctx, host: string, o: { kinds: string[]; olderThanD: number; until: string; holder?: string }, now = nowS()) {
  ensureGrants(db);
  const h = host.toLowerCase();
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, grants cleanups", "forbidden", `the owner types: ${ownerGrantLine(h, o.kinds.length ? o.kinds : CLEAN_KINDS, o.olderThanD || 7, now)}`);
  const kinds = [...new Set(o.kinds.flatMap((k) => (k === "caches" || k === "caches:*" ? [...CACHE_KINDS] : [k])))].sort() as CleanKind[];
  const bad = kinds.filter((k) => !CLEAN_KINDS.includes(k) && !isCacheKind(k));
  if (!kinds.length || bad.length) throw new BoardError(bad.length ? `not a cleanup kind: ${bad.join(", ")}` : "--kinds names what the grant covers", "invalid", `--kinds ${CLEAN_KINDS.join(",")} or cache classes (${CACHE_KINDS.join(",")}, or caches for all of them); git worktrees are never covered`);
  const cachesOnly = kinds.every(isCacheKind);
  if (!Number.isInteger(o.olderThanD) || o.olderThanD < (cachesOnly ? 0 : 1)) throw new BoardError("--older-than is a whole number of days, at least 1", "invalid", "--older-than 7");
  const until = parseUntil(o.until, now);
  const digest = scopeDigest(h, kinds, o.olderThanD);
  const g = { host: h, kinds, older_than_d: o.olderThanD, until, digest };
  const caller = gl.callerOf(db, ctx);
  const holder = gl.holderFor(caller, o.holder);
  const scope = cachesOnly ? `the board clears ${kinds.join(", ")} on ${h === "all" ? "every machine" : h} with each tool's own command, until ${localDay(until * 1000)}`
    : `agents apply clean requests on ${h} whose every row is ${kinds.join(", ")} idle at least ${o.olderThanD} d, until ${localDay(until * 1000)}`;
  const { id, name } = gl.inTx(db, () => {
    const journal = append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: "", mode: "resources", command: grantLine({ ...g, holder }), class: "resources", decision: "allowed", by: "owner", exit: 0 });
    const id = Number(db.run("INSERT INTO storage_clean_grants (host, kinds, older_than_d, until, digest, name, by, at, journal, holder) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)",
      [h, JSON.stringify(kinds), o.olderThanD, until, digest, ctx.actor, now, journal, holder]).lastInsertRowid);
    const name = `storage-clean-${h}-${id}`.replace(/[^a-z0-9._-]/g, "-").slice(0, 40);
    db.run("UPDATE storage_clean_grants SET name = ? WHERE id = ?", [name, id]);
    ledger.recordGrant(db, ctx, { name, scope, exclude: "git worktrees and clones; scratch folders with tracked changes, untracked files or unpushed commits; anything a process has open; Docker containers and volumes; VS Code extensions, per-app caches and Codex runtimes", project: "chaos-board" });
    gl.record(db, ctx, { event: "grant", source: "storage-clean", ref: id, command: `resources storage grant ${h} --kinds ${kinds.join(",")} --older-than ${o.olderThanD} --until ${o.until} --holder ${holder}`, scope, until, holder }, now, caller);
    return { id, name };
  });
  return { grant: { id, name, holder, ...g }, compact: `cleanup grant ${id} (${name}) for ${holder}: ${scope}. Revoke: chaos storage clean revoke ${id}` };
}

/** The live grant for a machine, or why there is none. With `who`, a grant for another holder doesn't count. */
export function liveCleanGrant(db: Database, host: string, now = nowS(), who?: { pane: string | null; agent_token: string }): { grant: CleanGrant } | { why: string } {
  ensureGrants(db);
  const h = host.toLowerCase();
  // The newest grant that covers a removal kind; a grant of cache classes only is read by liveCacheKinds.
  const r = db.query<any, [string]>("SELECT * FROM storage_clean_grants WHERE host = ? AND revoked_at IS NULL ORDER BY id DESC").all(h).find((x) => (JSON.parse(x.kinds) as string[]).some((k) => !isCacheKind(k)));
  if (!r) return { why: `no cleanup grant for ${h}` };
  const g = rowOf(r);
  if (g.until <= now) return { why: `the cleanup grant for ${h} expired ${localDay(g.until * 1000)}` };
  if (who && !gl.holderCovers(g.holder, null, who)) return { why: `cleanup grant ${g.id} is for ${g.holder}, not ${who.pane ?? "a caller with no pane"}: a grant covers only its holder` };
  if (g.digest !== scopeDigest(g.host, g.kinds, g.older_than_d)) return { why: `cleanup grant ${g.id}'s scope doesn't match its digest: ignored` };
  const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(g.journal);
  if (!j || j.actor !== "cli:owner" || j.command !== redact(grantLine(g))) return { why: `cleanup grant ${g.id} has no matching owner entry in the journal: ignored` };
  const chain = verifyJournal(db);
  if (!chain.ok) return { why: `the review journal's chain is broken (${chain.why}): no grant counts until it's checked` };
  return { grant: g };
}

/** The cache classes live grants let the board clear on this machine: its own grants and those for "all", each checked like a cleanup grant. */
export function liveCacheKinds(db: Database, host: string, now = nowS()): Set<string> {
  ensureGrants(db);
  const out = new Set<string>();
  const rows = db.query<any, [string]>("SELECT * FROM storage_clean_grants WHERE host IN (?, 'all') AND revoked_at IS NULL").all(host.toLowerCase()).map(rowOf);
  if (!rows.length || !verifyJournal(db).ok) return out;
  for (const g of rows) {
    if (g.until <= now || g.digest !== scopeDigest(g.host, g.kinds, g.older_than_d)) continue;
    const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(g.journal);
    if (!j || j.actor !== "cli:owner" || j.command !== redact(grantLine(g))) continue;
    for (const k of g.kinds) if (isCacheKind(k)) out.add(k);
  }
  return out;
}

export function revokeClean(db: Database, ctx: Ctx, id: number, now = nowS()) {
  ensureGrants(db);
  gl.ledgered(db, ctx, () => ({ event: "revoke", source: "storage-clean", ref: id, command: `storage clean revoke ${id}` }), () => {
    const n = db.run("UPDATE storage_clean_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL", [now, ctx.actor, id]).changes;
    if (!n) throw new BoardError(`no live cleanup grant ${id}`, "not_found", "chaos storage clean grants");
  }, now);
  return { revoked: id, compact: `cleanup grant ${id} revoked: the next apply under it is refused` };
}

export function grantsView(db: Database, now = nowS()) {
  ensureGrants(db);
  return db.query<any, []>("SELECT * FROM storage_clean_grants ORDER BY id DESC LIMIT 50").all().map(rowOf).map((g) => {
    const live = liveCleanGrant(db, g.host, now);
    return { ...g, live: "grant" in live && live.grant.id === g.id, why: "why" in live ? live.why : g.revoked_at ? "revoked" : "grant" in live && live.grant.id !== g.id ? "replaced" : "" };
  });
}

/** One row a request would remove, by kind and age, for the coverage check. */
export interface Removal { kind: CleanKind | "worktree"; what: string; age_d: number | null }

/** Rows the grant doesn't cover, each with why. Empty: the grant covers the whole request. */
export function uncovered(g: CleanGrant, rows: Removal[]): { what: string; why: string }[] {
  return rows.flatMap((r) => {
    if (r.kind === "worktree") return [{ what: r.what, why: "a git worktree or clone: a grant never covers one" }];
    if (!g.kinds.includes(r.kind)) return [{ what: r.what, why: `${r.kind} isn't in the grant (${g.kinds.join(", ")})` }];
    if (r.age_d == null || r.age_d < g.older_than_d) return [{ what: r.what, why: `idle ${r.age_d ?? "?"} d, under the grant's ${g.older_than_d} d` }];
    return [];
  });
}
