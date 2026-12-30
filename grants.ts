// Grants (docs/permissions.md, "The Approvals page", Grants lane): every standing permission the owner gave that
// is still in force, in one list, each with when it ends and the exact line that revokes it. One read over the
// stores that hold them: ops grants (ops.ts), external allow rules with an expiry (perms-external.ts), identity
// grants (identities.ts), resource allocation grants (resource-alloc.ts), the ledger's grant rows (decisions.ts)
// and, when the board has those tables, cleanup grants (storage_clean_grants) and owner approvals (owner_approvals). Read-only: a table the board never
// made is skipped, never created. Revoking stays each store's own command.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { localDay, nowS } from "./clock";
import { PRODUCT } from "./config";

export const GRANT_SOURCES = ["ops", "external", "identity", "resource", "ledger", "storage-clean", "approval", "network"] as const;
export type GrantSource = (typeof GRANT_SOURCES)[number];

export interface GrantRow {
  source: GrantSource;
  id: string; // the id the revoke line takes (an op name, a rule id, a grant number, D<n> for the ledger)
  title: string; // what it lets happen, in a few words
  holder: string | null; // who may use it (a pane, an item, any agent)
  scope: string;
  project?: string; // a ledger grant's project ("all": every project), so the project scope can narrow the lane
  until: number | null; // epoch seconds; null: until revoked
  until_text: string; // "2027-01-09", or "until revoked"
  by: string;
  at: number | null;
  revoke: string; // the exact line that revokes it
  note: string | null; // why it may not count right now (e.g. the allowlist changed outside the board)
}

const hasTable = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const hasColumn = (db: Database, table: string, col: string) => !!db.query(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(col);
const day = (s: number) => (require("./grant-duration") as typeof import("./grant-duration")).untilText(s);
const B = PRODUCT.cli;
const json = (s: unknown): string[] => { try { const v = JSON.parse(String(s)); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

function opsGrants(db: Database, now: number): GrantRow[] {
  if (!hasTable(db, "ops_grants")) return [];
  return db.query<{ id: number; op: string; until: number; cap_usd: number | null; used_usd: number; by: string; at: number }, [number]>(
    "SELECT id, op, until, cap_usd, used_usd, by, at FROM ops_grants WHERE revoked_at IS NULL AND until > ? ORDER BY until, id").all(now)
    .map((g) => ({ source: "ops", id: g.op, title: `run op ${g.op}`, holder: "any agent", scope: g.cap_usd != null ? `cap ${g.cap_usd} USD, ${g.used_usd} used` : "no cost cap",
      until: g.until, until_text: day(g.until), by: g.by, at: g.at, revoke: `${B} ops revoke ${g.op}`, note: null }));
}

function externalGrants(db: Database, now: number): GrantRow[] {
  const { loadRules } = require("./perms") as typeof import("./perms");
  let l: ReturnType<typeof loadRules>;
  try { l = loadRules(db); } catch { return []; }
  const today = day(now);
  return l.file.external.filter((r) => r.decision === "allow" && r.until && r.until >= today).map((r) => {
    const end = new Date(`${r.until}T23:59:59`).getTime();
    return { source: "external" as const, id: r.id, title: r.argv.join(" "), holder: "any agent",
      scope: [r.class ?? "write", r.repo ? `repo ${r.repo}` : null, r.remote ? `remote ${r.remote}` : null, r.branch ? `branch ${r.branch}` : null, r.capability ? `capability ${r.capability}` : null].filter(Boolean).join(" · "),
      until: Number.isFinite(end) ? Math.floor(end / 1000) : null, until_text: r.until!, by: "owner", at: r.added_at ? Math.floor(new Date(`${r.added_at}T00:00:00`).getTime() / 1000) || null : null,
      revoke: `${B} perms rm --external ${r.id}`, note: l.trusted ? null : "ignored: the allowlist changed outside the board (chaos perms accept)" };
  });
}

function identityGrants(db: Database, now: number): GrantRow[] {
  if (!hasTable(db, "identity_grants")) return [];
  return db.query<{ id: number; identity: string; holder: string; scope: string; until: number; granted_by: string; at: number }, [number]>(
    "SELECT id, identity, holder, scope, until, granted_by, at FROM identity_grants WHERE revoked_at IS NULL AND until > ? ORDER BY until, id").all(now)
    .map((g) => { const sc = json(g.scope); return { source: "identity" as const, id: String(g.id), title: `run as ${g.identity}`, holder: g.holder,
      scope: sc.length ? sc.join(", ") : "any command", until: g.until, until_text: day(g.until), by: g.granted_by, at: g.at, revoke: `${B} identity revoke ${g.id}`, note: null }; });
}

function resourceGrants(db: Database, now: number): GrantRow[] {
  if (!hasTable(db, "resource_grants")) return [];
  return db.query<{ id: number; holder: string; machine: string; kind: string; max_amount: number; until: number; granted_by: string; at: number }, [number]>(
    "SELECT id, holder, machine, kind, max_amount, until, granted_by, at FROM resource_grants WHERE revoked_at IS NULL AND until > ? ORDER BY until, id").all(now)
    .map((g) => ({ source: "resource", id: String(g.id), title: `allocate ${g.kind} on ${g.machine}`, holder: g.holder, scope: `up to ${g.max_amount}`,
      until: g.until, until_text: day(g.until), by: g.granted_by, at: g.at, revoke: `${B} resources ${g.kind} revoke ${g.id}`, note: null }));
}

function ledgerGrants(db: Database): GrantRow[] {
  if (!hasTable(db, "decisions")) return [];
  const { all, isOwnerGrant } = require("./decisions") as typeof import("./decisions");
  return all(db).filter((r) => isOwnerGrant(r) && r.current && r.shown_status !== "reversed").map((r) => ({
    source: "ledger", id: `D${r.id}`, title: r.title, project: r.project, holder: r.project === "all" ? "any agent" : `agents on ${r.project}`,
    scope: [r.scope, r.excludes.length ? `not: ${r.excludes.join("; ")}` : null].filter(Boolean).join(" · "),
    until: null, until_text: "until revoked", by: r.by, at: r.at, revoke: `${B} decide supersede ${r.id} --status reversed`, note: null }));
}

/** Cleanup grants: a table another part of the board may add. Read only when it exists, column by column. */
function cleanGrants(db: Database, now: number): GrantRow[] {
  if (!hasTable(db, "storage_clean_grants") || !hasColumn(db, "storage_clean_grants", "until")) return [];
  const revoked = hasColumn(db, "storage_clean_grants", "revoked_at") ? "AND revoked_at IS NULL" : "";
  return db.query<Record<string, any>, [number]>(`SELECT * FROM storage_clean_grants WHERE until > ? ${revoked} ORDER BY until, id`).all(now).map((g) => {
    const kinds = json(g.kinds);
    return { source: "storage-clean" as const, id: String(g.id), title: `apply clean requests${g.host ? ` on ${g.host}` : ""}`, holder: "any agent",
      scope: [kinds.length ? kinds.join(", ") : null, g.older_than_d != null ? `idle at least ${g.older_than_d} d` : null].filter(Boolean).join(" · "),
      until: Number(g.until), until_text: day(Number(g.until)), by: String(g.by ?? g.granted_by ?? "owner"), at: g.at != null ? Number(g.at) : null,
      revoke: `${B} storage clean revoke ${g.id}`, note: null };
  });
}

/** Owner approvals (owner-approvals.ts): one exact action for one pane, with uses left. Skipped when the table isn't there. */
function ownerApprovals(db: Database, now: number): GrantRow[] {
  if (!hasTable(db, "owner_approvals")) return [];
  const { liveApprovals } = require("./owner-approvals") as typeof import("./owner-approvals");
  return liveApprovals(db, now).map((a) => ({ source: "approval" as const, id: `A${a.id}`, title: a.what, holder: a.pane,
    scope: `${a.uses - a.used} of ${a.uses} use${a.uses === 1 ? "" : "s"} left · ${a.by === "cli:owner" ? "approved at the terminal" : `approved by ${a.by}`}`,
    until: a.until, until_text: day(a.until), by: a.by, at: a.at, revoke: `${B} approval revoke ${a.id}`,
    note: a.quote != null ? `relayed by ${a.relayed_by}: "${a.quote}"` : null }));
}

/** Tailnet devices allowed to open the board (network.ts), each with the scope its ledger row recorded. Until revoked. */
function networkGrants(db: Database): GrantRow[] {
  if (!hasTable(db, "settings")) return [];
  const { allowed } = require("./network") as typeof import("./network");
  const devices = Object.entries(allowed(db));
  if (!devices.length) return [];
  const { auditRows } = require("./decisions") as typeof import("./decisions");
  const last = new Map<string, { scope: string; by: string; at: number; holder: string | null }>();
  for (const r of auditRows(db)) if (r.audit.source === "network" && r.audit.event === "grant") last.set(r.audit.key, { scope: r.audit.scope, by: r.by, at: r.at, holder: r.audit.holder });
  return devices.map(([id, role]) => {
    const l = last.get(`network:${id}`);
    return { source: "network" as const, id, title: `open the board as ${role} from the tailnet`, holder: l?.holder ?? `device ${id}`, scope: l?.scope ?? `${id} as ${role}`,
      until: null, until_text: "until revoked", by: l?.by ?? "owner", at: l?.at ?? null, revoke: `${B} network remove ${id}`, note: null };
  });
}

/** Every grant in force now, soonest to end first (a ledger grant, which has no end, last). */
export function grantsList(db: Database, now = nowS()): GrantRow[] {
  const rows = [...opsGrants(db, now), ...externalGrants(db, now), ...identityGrants(db, now), ...resourceGrants(db, now), ...cleanGrants(db, now), ...ownerApprovals(db, now), ...networkGrants(db), ...ledgerGrants(db)];
  return rows.sort((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity) || GRANT_SOURCES.indexOf(a.source) - GRANT_SOURCES.indexOf(b.source));
}

export function grantsText(rows: GrantRow[]): string {
  if (!rows.length) return "No grant in force.";
  return rows.map((g) => `${g.source.padEnd(13)} ${g.id.padEnd(8)} ${g.until_text.padEnd(13)} ${g.title}${g.holder ? ` (${g.holder})` : ""}${g.note ? ` · ${g.note}` : ""}\n${" ".repeat(14)}revoke: ${g.revoke}`).join("\n");
}

export const COMMANDS: Command[] = [
  {
    name: "grants", tool: "grants",
    summary: "Every grant in force: ops grants, external allow rules with an expiry, identity grants, resource allocation grants, cleanup grants, tailnet devices allowed onto the board and the ledger's grant rows, each with when it ends and the exact line that revokes it. Read-only; --source keeps one kind.",
    props: { source: { type: "string", description: `only this kind: ${GRANT_SOURCES.join(", ")}`, enum: [...GRANT_SOURCES] } },
    run: (db, a) => {
      const rows = grantsList(db).filter((g) => !a.source || g.source === a.source);
      return { grants: rows, total: rows.length, compact: grantsText(rows) };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/grants") return null;
  const rows = grantsList(db);
  return Response.json({ grants: rows, total: rows.length }, { headers: { "cache-control": "no-cache" } });
}
