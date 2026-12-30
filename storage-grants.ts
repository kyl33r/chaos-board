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

import { CACHE_KINDS, CLEAN_KINDS, SAFE_STORAGE_KINDS, STORAGE_KINDS, STORAGE_WHERE, resolveKinds } from "./grant-kinds";
import { effectiveUntil, noExpiry, untilFor, untilText } from "./grant-duration";
/** The cache classes a grant names, in words: "every cache class" when it names them all. */
const cacheText = (kinds: readonly string[]) => { const c = kinds.filter((k) => (CACHE_KINDS as readonly string[]).includes(k)); return c.length === CACHE_KINDS.length ? "every cache class" : c.join(", "); };
export { CACHE_KINDS, CLEAN_KINDS };
export type CleanKind = (typeof CLEAN_KINDS)[number];
const isCacheKind = (k: string) => (CACHE_KINDS as readonly string[]).includes(k);

/** How long a row must have been idle before a grant made without --older-than covers it, per kind. */
export const AGE_DEFAULTS: Record<CleanKind, number> = { "fleetq-workspaces": 2, "fleetq-archives": 7, "ci-scratch": 7 };
export interface CleanGrant { id: number; host: string; kinds: CleanKind[]; older_than_d: number; ages: Partial<Record<CleanKind, number>> | null; until: number; digest: string; name: string; by: string; at: number; journal: number; revoked_at: number | null; revoked_by: string | null; holder: string | null }

export function ensureGrants(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS storage_clean_grants (id INTEGER PRIMARY KEY, host TEXT NOT NULL, kinds TEXT NOT NULL, older_than_d INTEGER NOT NULL,
    until INTEGER NOT NULL, digest TEXT NOT NULL, name TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT)`);
  // The holder a grant is bound to (grant-ledger.ts): a pane, "any", or null for a grant made before holders.
  if (!db.query("SELECT 1 FROM pragma_table_info('storage_clean_grants') WHERE name = 'holder'").get()) db.exec("ALTER TABLE storage_clean_grants ADD COLUMN holder TEXT");
  // Per-kind ages (a grant made without --older-than: each kind's default); null for one age for every kind, as before.
  if (!db.query("SELECT 1 FROM pragma_table_info('storage_clean_grants') WHERE name = 'ages'").get()) db.exec("ALTER TABLE storage_clean_grants ADD COLUMN ages TEXT");
}
const rowOf = (r: any): CleanGrant => ({ ...r, kinds: JSON.parse(r.kinds), ages: r.ages ? JSON.parse(r.ages) : null });
const agesText = (a: CleanGrant["ages"]) => (a ? Object.entries(a).sort(([x], [y]) => x.localeCompare(y)).map(([k, d]) => `${k}=${d}`).join(",") : "");

export const scopeDigest = (host: string, kinds: readonly string[], olderThanD: number, ages: CleanGrant["ages"] = null) => createHash("sha256").update(`${host.toLowerCase()}\n${[...kinds].sort().join(",")}\n${olderThanD}${ages ? `\n${agesText(ages)}` : ""}`).digest("hex");
const grantLine = (g: Pick<CleanGrant, "host" | "kinds" | "older_than_d" | "until" | "digest"> & { holder?: string | null; ages?: CleanGrant["ages"] }) =>
  `resources storage grant ${g.host} --kinds ${[...g.kinds].sort().join(",")} --older-than ${g.older_than_d}${g.ages ? ` --ages ${agesText(g.ages)}` : ""} --until ${new Date(g.until * 1000).toISOString()} --digest ${g.digest.slice(0, 16)}${g.holder ? ` --holder ${g.holder}` : ""}`;
export const ownerGrantLine = (host: string, kinds: readonly string[], olderThanD: number, now = nowS()) =>
  `chaos resources storage grant ${host} --kinds ${[...kinds].sort().join(",")} --older-than ${olderThanD} --until ${localDay((now + 7 * 86_400) * 1000)}`;

const ownerAtTerminal = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";


/**
 * A cleanup grant. Without --older-than each removal kind takes its default age (AGE_DEFAULTS: fleetq workspaces 2 days,
 * archives and CI scratch 7); --until is clamped to grants.max_duration (grant-duration.ts), and without it the grant lasts that long.
 */
export function grantClean(db: Database, ctx: Ctx, host: string, o: { kinds: string[]; olderThanD?: number; until?: string; holder?: string }, now = nowS()) {
  ensureGrants(db);
  const h = host.toLowerCase();
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, grants cleanups", "forbidden", `the owner types: chaos grant resources storage ${h} --kinds ${(o.kinds.length ? o.kinds : CLEAN_KINDS).join(",")}${o.olderThanD != null ? ` --older-than ${o.olderThanD}` : ""}`);
  // Aliases (caches:brew, npm, workspaces) resolve to their kind; a typo is refused with the nearest kinds (grant-kinds.ts).
  // No --kinds: every cache class and every removal kind (grant-kinds.ts SAFE_STORAGE_KINDS); git worktrees never.
  const kinds = resolveKinds(STORAGE_KINDS, o.kinds.length ? o.kinds : SAFE_STORAGE_KINDS, STORAGE_WHERE).kinds as CleanKind[];
  const cachesOnly = kinds.every(isCacheKind);
  const removals = kinds.filter((k) => !isCacheKind(k));
  const ages: CleanGrant["ages"] = o.olderThanD == null && removals.length ? Object.fromEntries(removals.map((k) => [k, AGE_DEFAULTS[k]])) : null;
  const older = o.olderThanD ?? (ages ? Math.min(...Object.values(ages) as number[]) : 0);
  if (!Number.isInteger(older) || older < (cachesOnly ? 0 : 1)) throw new BoardError("--older-than is a whole number of days, at least 1", "invalid", "--older-than 7, or leave it out for each kind's default (fleetq workspaces 2 days, archives and CI scratch 7)");
  const until = untilFor(db, "resources.storage", o.until, now);
  const digest = scopeDigest(h, kinds, older, ages);
  const g = { host: h, kinds, older_than_d: older, ages, until, digest };
  const caller = gl.callerOf(db, ctx);
  const holder = gl.holderFor(caller, o.holder);
  const scope = cachesOnly ? `the board clears ${cacheText(kinds)} on ${h === "all" ? "every machine" : h} with each tool's own command, ${noExpiry(until) ? "with no expiry" : `until ${untilText(until)}`}`
    : `agents apply clean requests on ${h === "all" ? "every machine" : h} whose every row is ${ages ? removals.map((k) => `${k} idle at least ${ages[k]} d`).join(", ") : `${removals.join(", ")} idle at least ${older} d`}${kinds.some(isCacheKind) ? `, and the board clears ${cacheText(kinds)}` : ""}, ${noExpiry(until) ? "with no expiry" : `until ${untilText(until)}`}`;
  let row = 0;
  const { id, name } = gl.inTx(db, () => {
    const journal = append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: "", mode: "resources", command: grantLine({ ...g, holder }), class: "resources", decision: "allowed", by: "owner", exit: 0 });
    const id = Number(db.run("INSERT INTO storage_clean_grants (host, kinds, older_than_d, until, digest, name, by, at, journal, holder, ages) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)",
      [h, JSON.stringify(kinds), older, until, digest, ctx.actor, now, journal, holder, ages ? JSON.stringify(ages) : null]).lastInsertRowid);
    const name = `storage-clean-${h}-${id}`.replace(/[^a-z0-9._-]/g, "-").slice(0, 40);
    db.run("UPDATE storage_clean_grants SET name = ? WHERE id = ?", [name, id]);
    ledger.recordGrant(db, ctx, { name, scope: scope.length > 300 ? `${scope.slice(0, 299)}…` : scope, exclude: "git worktrees and clones; scratch folders with tracked changes, untracked files or unpushed commits; anything a process has open; Docker containers and volumes; VS Code extensions, per-app caches and Codex runtimes", project: "chaos-board" });
    row = gl.record(db, ctx, { event: "grant", source: "storage-clean", ref: id, command: `resources storage grant ${h} --kinds ${kinds.join(",")} --older-than ${older}${ages ? ` --ages ${agesText(ages)}` : ""} --until ${untilText(until)} --holder ${holder}`, scope, until, holder }, now, caller).id;
    return { id, name };
  });
  const end = new Date(until * 1000), p2 = (n: number) => String(n).padStart(2, "0");
  const ends = noExpiry(until) ? "with no expiry" : `until ${localDay(until * 1000)} ${p2(end.getHours())}:${p2(end.getMinutes())}${o.until ? "" : " (the maximum, grants.max_duration)"}`;
  return { grant: { id, name, holder, ...g }, row: row, compact: `Granted cleanup ${id} to ${holder === gl.ANY ? "any agent" : holder}: ${scope.replace(/, (until [^,]*|with no expiry)$/, "")}, ${ends}.\nTweak it: chaos grant edit G${row} --kinds +…/-… · --older-than N · --until … · chaos grant revoke G${row}` };
}

/** The live grant for a machine, or why there is none. With `who`, a grant for another holder doesn't count. */
export function liveCleanGrant(db: Database, host: string, now = nowS(), who?: { pane: string | null; agent_token: string }): { grant: CleanGrant } | { why: string } {
  ensureGrants(db);
  const h = host.toLowerCase();
  // The newest grant that covers a removal kind; a grant of cache classes only is read by liveCacheKinds. The
  // machine's own grant first; with none, a grant for "all" stands in (its scope says every machine).
  const removal = (x: string) => db.query<any, [string]>("SELECT * FROM storage_clean_grants WHERE host = ? AND revoked_at IS NULL ORDER BY id DESC").all(x).find((y) => (JSON.parse(y.kinds) as string[]).some((k) => !isCacheKind(k)));
  const r = removal(h) ?? (h === "all" ? undefined : removal("all"));
  if (!r) return { why: `no cleanup grant for ${h}` };
  const g = rowOf(r);
  const end = effectiveUntil(db, "resources.storage", g.at, g.until);
  if (end <= now) return { why: `the cleanup grant for ${h} expired ${localDay(end * 1000)}${end < g.until ? " (grants.max_duration was lowered)" : ""}` };
  if (who && !gl.holderCovers(g.holder, null, who)) return { why: `cleanup grant ${g.id} is for ${g.holder}, not ${who.pane ?? "a caller with no pane"}: a grant covers only its holder` };
  if (g.digest !== scopeDigest(g.host, g.kinds, g.older_than_d, g.ages)) return { why: `cleanup grant ${g.id}'s scope doesn't match its digest: ignored` };
  const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(g.journal);
  if (!j || j.actor !== "cli:owner" || j.command !== redact(grantLine(g))) return { why: `cleanup grant ${g.id} has no matching owner entry in the journal: ignored` };
  const chain = verifyJournal(db);
  if (!chain.ok) return { why: `the review journal's chain is broken (${chain.why}): no grant counts until it's checked` };
  return { grant: g };
}

/** The cache classes live grants let the board clear on this machine: its own grants and those for "all", each checked like a cleanup grant. */
export function liveCacheKinds(db: Database, host: string, now = nowS(), who?: { pane: string | null; agent_token: string }): Set<string> {
  ensureGrants(db);
  const out = new Set<string>();
  const rows = db.query<any, [string]>("SELECT * FROM storage_clean_grants WHERE host IN (?, 'all') AND revoked_at IS NULL").all(host.toLowerCase()).map(rowOf);
  if (!rows.length || !verifyJournal(db).ok) return out;
  for (const g of rows) {
    if (effectiveUntil(db, "resources.storage", g.at, g.until) <= now || g.digest !== scopeDigest(g.host, g.kinds, g.older_than_d, g.ages)) continue;
    if (who && !gl.holderCovers(g.holder, null, who)) continue; // a grant covers only its holder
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
    const live = (require("./rules") as typeof import("./rules")).can<{ grant: CleanGrant | null; why: string | null }>(db, { pane: null, agent_token: "no token" }, { action: "clean", resource: "resources/storage", target: g.host, detail: { anyHolder: true }, now }).hold;
    return { ...g, live: live.grant?.id === g.id, why: live.why ? live.why : g.revoked_at ? "revoked" : live.grant && live.grant.id !== g.id ? "replaced" : "" };
  });
}

/** One row a request would remove, by kind and age, for the coverage check. */
export interface Removal { kind: CleanKind | "worktree"; what: string; age_d: number | null }

/** Rows the grant doesn't cover, each with why. Empty: the grant covers the whole request. */
export function uncovered(g: CleanGrant, rows: Removal[]): { what: string; why: string }[] {
  return rows.flatMap((r) => {
    if (r.kind === "worktree") return [{ what: r.what, why: "a git worktree or clone: a grant never covers one" }];
    if (!g.kinds.includes(r.kind)) return [{ what: r.what, why: `${r.kind} isn't in the grant (${g.kinds.join(", ")})` }];
    const need = g.ages?.[r.kind] ?? g.older_than_d;
    if (r.age_d == null || r.age_d < need) return [{ what: r.what, why: `idle ${r.age_d ?? "?"} d, under the grant's ${need} d` }];
    return [];
  });
}
