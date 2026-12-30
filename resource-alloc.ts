// Allocating a machine's resources to fleet agents (docs/processes.md, "Resources: allocation").
// Each machine has a capacity per kind (memory, storage, CPU, GPU), a reserve kept for the host, and a
// ceiling (capacity minus reserve, or the owner's own). An allocation is a lease: a holder (an agent pane or
// an item), a machine, a kind, an amount and an expiry, with who granted it. An agent's allocate is a
// request, numbered with every other request; the owner grants it at a terminal, or a standing grant the
// owner made there covers it (exact holder, machine and kind; capped; expiring; bound to its journal row,
// as ops grants are). Nothing over-commits: a request over the headroom is refused. Release is the holder's
// or the owner's; leases end on their own at expiry.
// The allocations are a ledger: they bound what the board grants, not what a process uses. fleetq enforces
// per-job memory and slots for the jobs it runs; an allocation isn't passed to it yet (the fleetq plugin).
import type { Database } from "bun:sqlite";
import type { HostOut } from "./compute";
import { append, verify as verifyJournal } from "./perm-journal";
import { redact } from "./prompt";
import { ensureRequests, type Kind } from "./resource-requests";
import { getSetting } from "./settings";
import { BoardError, type Ctx } from "./store";
import { storageByHost } from "./storage";
import { gpuByHost, memoryByHost } from "./procs";
import { localStamp, nowS } from "./clock";
import * as gl from "./grant-ledger";
import { can } from "./rules";

const GB = 1024 ** 3;
export type Unit = "bytes" | "cores" | "devices";
export const UNIT: Record<Kind, Unit> = { memory: "bytes", storage: "bytes", cpu: "cores", gpu: "devices" };
export const fmt = (kind: Kind, v: number | null | undefined) => (v == null ? "?" : UNIT[kind] === "bytes" ? (v >= 100 * GB ? `${Math.round(v / GB)} GB` : `${(v / GB).toFixed(1)} GB`) : `${Math.round(v * 10) / 10} ${UNIT[kind] === "cores" ? "cores" : v === 1 ? "GPU" : "GPUs"}`);
const ownerAtTerminal = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";
const paneOf = (ctx: Ctx) => (/^(?:cli|mcp):(.+)$/.exec(ctx.actor)?.[1] ?? null);

const ready = new WeakSet<Database>();
export function ensureAlloc(db: Database) {
  // A refused first call rolls its transaction back, tables included: trust the schema, not a cache.
  if (ready.has(db) && db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resource_grants'").get()) return;
  ensureRequests(db);
  db.exec(`CREATE TABLE IF NOT EXISTS resource_allocations (id INTEGER PRIMARY KEY, request_id INTEGER, holder TEXT NOT NULL, machine TEXT NOT NULL, kind TEXT NOT NULL,
      amount REAL NOT NULL, unit TEXT NOT NULL, granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      released_at INTEGER, released_by TEXT, state TEXT NOT NULL DEFAULT 'active', enforced_by TEXT NOT NULL DEFAULT 'none');
    CREATE INDEX IF NOT EXISTS resource_allocations_live ON resource_allocations (machine, kind, state);
    CREATE TABLE IF NOT EXISTS resource_grants (id INTEGER PRIMARY KEY, holder TEXT NOT NULL, machine TEXT NOT NULL, kind TEXT NOT NULL, max_amount REAL NOT NULL,
      until INTEGER NOT NULL, granted_by TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT);`);
  ready.add(db);
}
/** Leases past their expiry end on their own (on every read). */
function expire(db: Database, now = nowS()) {
  ensureAlloc(db);
  db.run("UPDATE resource_allocations SET state = 'expired', released_at = expires_at WHERE state = 'active' AND expires_at <= ?", [now]);
}

// ---- amounts ----

const SIZE = /^(\d+(?:\.\d+)?)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB|K|M|G|T)?$/i;
const MUL: Record<string, number> = { b: 1, k: 1024, kb: 1024, kib: 1024, m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2, g: GB, gb: GB, gib: GB, t: 1024 ** 4, tb: 1024 ** 4, tib: 1024 ** 4 };
/** "8GiB", "512M", "2" (cores), "25%" (of a capacity). */
export function parseAmount(kind: Kind, s: string, capacity: number | null = null): number {
  const t = String(s).trim();
  const pct = /^(\d+(?:\.\d+)?)%$/.exec(t);
  if (pct) { if (capacity == null) throw new BoardError(`${t} of an unknown capacity`, "invalid", "give an absolute amount"); return (Number(pct[1]) / 100) * capacity; }
  if (UNIT[kind] !== "bytes") { const v = Number(t); if (!Number.isFinite(v) || v < 0) throw new BoardError(`"${t}" isn't a number of ${UNIT[kind]}`, "invalid", kind === "cpu" ? "--amount 4 (cores)" : "--amount 1 (GPUs)"); return v; }
  const m = SIZE.exec(t);
  if (!m) throw new BoardError(`"${t}" isn't a size`, "invalid", "--amount 8GiB (or 512MiB, 2TB)");
  return Number(m[1]) * (m[2] ? MUL[m[2].toLowerCase()] : 1);
}

// ---- capacity ----

/** What the board knows of a machine, from the probes it already runs. */
export interface Facts { memory_total: number | null; memory_available: number | null; cores: number | null; disk_total: number | null; disk_free: number | null; gpus: number | null; swap_used: number | null; swap_total: number | null; pressure: string | null; fleetq_cap: number | null; fleetq_reserved: number | null }
export function factsFrom(db: Database, hosts: HostOut[]): Record<string, Facts> {
  const st = storageByHost(db), mem = memoryByHost(), gp = gpuByHost();
  return Object.fromEntries(hosts.map((h) => {
    const k = h.name.toLowerCase(), s = st[k], m = mem[k]?.stats, g = gp[k];
    return [k, { memory_total: h.memory.physical_bytes ?? m?.total ?? null, memory_available: h.memory.available_bytes ?? m?.available ?? null, cores: h.load.cores, disk_total: s?.main?.total ?? null, disk_free: s?.main?.free ?? null,
      gpus: g ? g.devices.length : null, swap_used: s?.swap?.used ?? null, swap_total: s?.swap?.total ?? null, pressure: m?.pressure.level ?? h.memory.pressure ?? null,
      fleetq_cap: h.role === "runner" ? h.memory.cap_bytes : null, fleetq_reserved: h.role === "runner" ? h.memory.reserved_bytes : null } satisfies Facts];
  }));
}

export interface Alloc { id: number; request_id: number | null; holder: string; machine: string; kind: Kind; amount: number; unit: Unit; granted_by: string; granted_at: number; expires_at: number; released_at: number | null; released_by: string | null; state: string; enforced_by: string }
export interface Capacity {
  machine: string; kind: Kind; unit: Unit;
  capacity: number | null; reserve: number; ceiling: number | null; allocated: number; headroom: number | null;
  /** Measured now, beside the ledger: free disk, available memory, swap and pressure. */
  measured: string | null;
  holders: { id: number; holder: string; amount: number; expires_at: number; granted_by: string }[];
  waiting: { id: number; holder: string; amount: number; by: string }[];
  enforced: string; note: string;
}
const RESERVE_DEFAULT: Record<Kind, string> = { memory: "25%", storage: "15%", cpu: "2", gpu: "0" };
function capOf(kind: Kind, f: Facts | undefined): number | null {
  if (!f) return null;
  return kind === "memory" ? f.memory_total : kind === "storage" ? f.disk_total : kind === "cpu" ? f.cores : f.gpus;
}
export function capacity(db: Database, facts: Record<string, Facts>, machine: string, kind: Kind, now = nowS()): Capacity {
  expire(db, now);
  const key = machine.toLowerCase(), f = facts[key];
  const cap = capOf(kind, f);
  const reserves = (getSetting(db, "resources.reserve") as Record<string, string>) ?? {};
  const ceilings = (getSetting(db, "resources.ceiling") as Record<string, string>) ?? {};
  const reserve = cap == null ? 0 : Math.min(cap, parseAmount(kind, reserves[kind] ?? RESERVE_DEFAULT[kind], cap));
  const own = ceilings[`${key}.${kind}`];
  let ceiling = own != null ? parseAmount(kind, own, cap) : cap == null ? null : cap - reserve;
  // Disk already used by everything else is gone: storage's ceiling is free space less the reserve.
  if (kind === "storage" && f?.disk_free != null && ceiling != null) ceiling = Math.min(ceiling, Math.max(0, f.disk_free - reserve));
  const live = db.query<Alloc, [string, string]>("SELECT * FROM resource_allocations WHERE machine = ? AND kind = ? AND state = 'active' ORDER BY id").all(key, kind);
  const allocated = live.reduce((s, a) => s + a.amount, 0);
  const waiting = db.query<{ id: number; plan: string; by: string }, [string, string]>("SELECT id, plan, by FROM resource_requests WHERE verb = 'allocate' AND host = ? AND kind = ? AND state = 'pending' AND expires_at > unixepoch() ORDER BY id").all(key, kind)
    .map((r) => { const p = JSON.parse(r.plan); return { id: r.id, holder: p.holder, amount: p.amount, by: r.by }; });
  const measured = !f ? null : kind === "memory" ? [f.memory_available != null ? `${fmt("memory", f.memory_available)} available now` : null, f.swap_total ? `swap or pagefile ${fmt("memory", f.swap_used)} of ${fmt("memory", f.swap_total)}` : null, f.pressure ? `${f.pressure} pressure` : null, f.fleetq_cap != null ? `fleetq memory_cap ${fmt("memory", f.fleetq_cap)}, ${fmt("memory", f.fleetq_reserved ?? 0)} reserved by its jobs` : null].filter(Boolean).join(" · ") || null
    : kind === "storage" ? (f.disk_free != null ? `${fmt("storage", f.disk_free)} free on the main disk now` : null) : null;
  return {
    machine: key, kind, unit: UNIT[kind], capacity: cap, reserve, ceiling, allocated, headroom: ceiling == null ? null : Math.max(0, ceiling - allocated), measured,
    holders: live.map((a) => ({ id: a.id, holder: a.holder, amount: a.amount, expires_at: a.expires_at, granted_by: a.granted_by })), waiting,
    enforced: kind === "memory" && f?.fleetq_cap != null ? "fleetq enforces per-job memory for the jobs it runs; this allocation isn't passed to it yet" : "not enforced: a ledger of what the owner granted",
    note: cap == null ? `the board hasn't read ${kind} on ${machine} yet` : kind === "gpu" ? "counted as whole GPUs (an integrated GPU counts as one, shared)" : kind === "storage" ? (f?.disk_free != null && f.disk_free <= reserve ? `free disk (${fmt("storage", f.disk_free)}) is already under the reserve (${fmt("storage", reserve)}): nothing to allocate until space is freed or resources.reserve is lowered` : "ceiling: free disk now less the reserve; allocations count as not yet written") : "",
  };
}

// ---- grants: standing, exact, capped, expiring ----

export interface Grant { id: number; holder: string; machine: string; kind: Kind; max_amount: number; until: number; granted_by: string; at: number; journal: number; revoked_at: number | null; revoked_by: string | null }
const grantLine = (g: Pick<Grant, "holder" | "machine" | "kind" | "max_amount" | "until">) => `resources ${g.kind} grant ${g.machine} --holder ${g.holder} --max ${g.max_amount} --until ${new Date(g.until * 1000).toISOString()}`;
export function grant(db: Database, ctx: Ctx, kind: Kind, machine: string, o: { holder: string; max: string; until?: string }, now = nowS()) {
  ensureAlloc(db);
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, makes a standing grant", "forbidden", `the owner types: chaos resources ${kind} grant ${machine} --holder … --max … --until YYYY-MM-DD`);
  const holder = o.holder.trim();
  if (!holder) throw new BoardError("a grant names one holder", "invalid", "--holder <pane> or --holder #<item>");
  const until = (require("./grant-duration") as typeof import("./grant-duration")).untilFor(db, `resources.${kind}`, o.until, now);
  const max = parseAmount(kind, o.max);
  const g = { holder, machine: machine.toLowerCase(), kind, max_amount: max, until };
  const id = gl.inTx(db, () => {
    const journal = append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: "", mode: "resources", command: grantLine(g), class: "resources", decision: "allowed", by: "owner", exit: 0 });
    const n = Number(db.run("INSERT INTO resource_grants (holder, machine, kind, max_amount, until, granted_by, at, journal) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [holder, g.machine, kind, max, until, ctx.actor, now, journal]).lastInsertRowid);
    gl.record(db, ctx, { event: "grant", source: "resource", ref: n, command: `resources ${kind} grant ${g.machine} --holder ${holder} --max ${o.max} --until ${o.until}`, scope: `allocate up to ${fmt(kind, max)} of ${kind} on ${g.machine}`, until, holder }, now);
    return n;
  });
  return { grant: { id, ...g }, compact: `standing grant ${id}: ${holder} may allocate up to ${fmt(kind, max)} of ${kind} on ${g.machine} until ${localStamp(until * 1000)} without asking` };
}
/** A grant counts only while live, unrevoked, and bound to the owner's journal row with the chain intact. */
export function liveGrant(db: Database, holder: string, machine: string, kind: Kind, now: number): Grant | null {
  const g = db.query<Grant, [string, string, string, number]>("SELECT * FROM resource_grants WHERE holder = ? AND machine = ? AND kind = ? AND revoked_at IS NULL AND until > ? ORDER BY id DESC LIMIT 1").get(holder, machine, kind, now);
  if (!g || (require("./grant-duration") as typeof import("./grant-duration")).effectiveUntil(db, `resources.${kind}`, g.at, g.until) <= now) return null;
  const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(g.journal);
  if (!j || j.actor !== "cli:owner" || j.command !== redact(grantLine(g))) return null;
  return verifyJournal(db).ok ? g : null;
}
/** What a holder has allocated of a kind on a machine now (the part of a standing grant it has used). */
export const heldUnder = (db: Database, holder: string, machine: string, kind: Kind) =>
  db.query<{ s: number | null }, [string, string, string]>("SELECT SUM(amount) AS s FROM resource_allocations WHERE holder = ? AND machine = ? AND kind = ? AND state = 'active'").get(holder, machine, kind)!.s ?? 0;
export function revokeGrant(db: Database, ctx: Ctx, id: number, now = nowS()) {
  ensureAlloc(db);
  const g = db.query<Grant, [number]>("SELECT * FROM resource_grants WHERE id = ?").get(id);
  if (!g) throw new BoardError(`no grant ${id}`, "not_found", "chaos resources <kind> allocations lists the grants");
  gl.ledgered(db, ctx, (n: number) => (n ? { event: "revoke", source: "resource", ref: id, command: `resources ${g.kind} revoke ${id}`, holder: g.holder } : null),
    () => db.run("UPDATE resource_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL", [now, ctx.actor, id]).changes, now);
  return { revoked: id, compact: `grant ${id} revoked: ${g.holder}'s allocations under it stay until released or expired` };
}

// ---- allocate, apply, release ----

export interface AllocRequest { id: number; kind: Kind; host: string; holder: string; amount: number; hours: number; by: string; reason: string; at: number; expires_at: number; expired: boolean; state: string; title: string; apply: string }
export const allocApplyLine = (kind: Kind, id: number) => `chaos resources ${kind} apply --request ${id}`;
export function allocRequestView(row: any, now = nowS()): AllocRequest {
  const p = JSON.parse(row.plan);
  return { id: row.id, kind: row.kind, host: row.host, holder: p.holder, amount: p.amount, hours: p.hours, by: row.by, reason: row.reason, at: row.at, expires_at: row.expires_at, expired: now > row.expires_at,
    state: row.state === "pending" && now > row.expires_at ? "expired" : row.state, title: `Allocate ${fmt(row.kind, p.amount)} of ${row.kind} on ${row.host} to ${p.holder} for ${p.hours} h`, apply: allocApplyLine(row.kind, row.id) };
}
const REQUEST_TTL_S = 86_400;
function lease(db: Database, o: { request: number | null; holder: string; machine: string; kind: Kind; amount: number; by: string; until: number; now: number }) {
  return Number(db.run("INSERT INTO resource_allocations (request_id, holder, machine, kind, amount, unit, granted_by, granted_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [o.request, o.holder, o.machine, o.kind, o.amount, UNIT[o.kind], o.by, o.now, o.until]).lastInsertRowid);
}

export function allocate(db: Database, ctx: Ctx, facts: Record<string, Facts>, kind: Kind, machine: string, a: { amount: string; holder?: string; hours?: number; reason: string }, now = nowS()) {
  ensureAlloc(db);
  const key = machine.toLowerCase();
  const reason = a.reason.trim();
  if (!reason) throw new BoardError("an allocation needs a reason", "invalid", `chaos resources ${kind} allocate ${machine} --amount … --reason "why"`);
  const holder = (a.holder ?? paneOf(ctx) ?? "").trim();
  if (!holder) throw new BoardError("name who holds it", "invalid", "--for <pane> or --for #<item>");
  const maxH = Number(getSetting(db, "resources.max_lease_h") ?? 336);
  const hours = a.hours ?? Number(getSetting(db, "resources.default_lease_h") ?? 24);
  if (!(hours > 0) || hours > maxH) throw new BoardError(`a lease is 1 to ${maxH} hours`, "invalid", "--hours 24 (resources.max_lease_h)");
  const c = capacity(db, facts, key, kind, now);
  const amount = parseAmount(kind, a.amount, c.capacity);
  if (!(amount > 0)) throw new BoardError("allocate more than nothing", "invalid", "--amount 8GiB");
  if (c.headroom == null) throw new BoardError(c.note, "conflict", "wait for the probe, or set resources.ceiling for it");
  if (amount > c.headroom) throw new BoardError(`only ${fmt(kind, c.headroom)} of ${kind} is free on ${key} (ceiling ${fmt(kind, c.ceiling)}, ${fmt(kind, c.allocated)} allocated): no over-commit`, "conflict", `ask for less, or release one: chaos resources ${kind} allocations ${key}`);
  const plan = JSON.stringify({ holder, amount, hours });
  const d = can<{ grant: Grant | null; held: number }>(db, { pane: holder, agent_token: "" }, { action: "allocate", resource: `resources/${kind}`, target: key, detail: { holder, amount }, now });
  const g = d.hold.grant;
  if (g && d.outcome === "allow") {
    const id = Number(db.run("INSERT INTO resource_requests (kind, verb, host, by, reason, plan, at, expires_at, state) VALUES (?, 'allocate', ?, ?, ?, ?, ?, ?, 'applied')", [kind, key, ctx.actor, reason, plan, now, now]).lastInsertRowid);
    const until = Math.min(now + hours * 3600, g.until);
    const alloc = lease(db, { request: id, holder, machine: key, kind, amount, by: `grant ${g.id}`, until, now });
    return { allocated: alloc, request: id, compact: `allocation ${alloc}: ${fmt(kind, amount)} of ${kind} on ${key} for ${holder} until ${localStamp(until * 1000)} (under standing grant ${g.id}; request ${id})` };
  }
  db.run("UPDATE resource_requests SET state = 'superseded' WHERE verb = 'allocate' AND kind = ? AND host = ? AND state = 'pending' AND plan LIKE ?", [kind, key, `{"holder":${JSON.stringify(holder)},%`]);
  const id = Number(db.run("INSERT INTO resource_requests (kind, verb, host, by, reason, plan, at, expires_at) VALUES (?, 'allocate', ?, ?, ?, ?, ?, ?)", [kind, key, ctx.actor, reason, plan, now, now + REQUEST_TTL_S]).lastInsertRowid);
  const r = allocRequestView(db.query("SELECT * FROM resource_requests WHERE id = ?").get(id), now);
  return { request: r, apply: r.apply, compact: `Request ${id}: ${r.title}. Waiting on the owner${g ? ` (over standing grant ${g.id}'s ${fmt(kind, g.max_amount)})` : ""}; nothing allocated.\nthe owner, at a terminal: ${r.apply}` };
}

export function applyAllocate(db: Database, ctx: Ctx, facts: Record<string, Facts>, kind: Kind, id: number, now = nowS()) {
  ensureAlloc(db);
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, grants an allocation", "forbidden", `the owner types: ${allocApplyLine(kind, id)}; agents and the page request only`);
  const row = db.query<any, [number, string]>("SELECT * FROM resource_requests WHERE id = ? AND kind = ? AND verb = 'allocate'").get(id, kind);
  if (!row) throw new BoardError(`no ${kind} allocation request ${id}`, "not_found", "chaos needs lists the pending ones");
  if (row.state !== "pending") throw new BoardError(`request ${id} is ${row.state}`, "conflict", "ask again");
  if (now > row.expires_at) throw new BoardError(`request ${id} expired`, "conflict", "ask again");
  const r = allocRequestView(row, now);
  const c = capacity(db, facts, r.host, kind, now);
  if (c.headroom == null || r.amount > c.headroom) throw new BoardError(`only ${fmt(kind, c.headroom)} of ${kind} is free on ${r.host} now: no over-commit`, "conflict", `release one first: chaos resources ${kind} allocations ${r.host}`);
  const until = now + r.hours * 3600;
  const alloc = lease(db, { request: id, holder: r.holder, machine: r.host, kind, amount: r.amount, by: ctx.actor, until, now });
  db.run("UPDATE resource_requests SET state = 'applied', result = ? WHERE id = ?", [JSON.stringify({ allocation: alloc }), id]);
  return { allocated: alloc, compact: `allocation ${alloc}: ${fmt(kind, r.amount)} of ${kind} on ${r.host} for ${r.holder} until ${localStamp(until * 1000)} (request ${id}); ${c.enforced}` };
}

export function release(db: Database, ctx: Ctx, id: number, now = nowS()) {
  expire(db, now);
  const a = db.query<Alloc, [number]>("SELECT * FROM resource_allocations WHERE id = ?").get(id);
  if (!a) throw new BoardError(`no allocation ${id}`, "not_found", "chaos resources <kind> allocations");
  if (a.state !== "active") throw new BoardError(`allocation ${id} is ${a.state}`, "conflict", "nothing to release");
  if (ctx.role !== "owner" && paneOf(ctx) !== a.holder) throw new BoardError(`allocation ${id} is ${a.holder}'s: only its holder or the owner releases it`, "forbidden", "ask the owner");
  db.run("UPDATE resource_allocations SET state = 'released', released_at = ?, released_by = ? WHERE id = ?", [now, ctx.actor, id]);
  return { released: id, compact: `allocation ${id} released: ${fmt(a.kind, a.amount)} of ${a.kind} on ${a.machine} is free again` };
}

export function allocations(db: Database, kind: Kind | null, machine: string | null, holder: string | null, now = nowS()) {
  expire(db, now);
  const rows = db.query<Alloc, [string | null, string | null, string | null, string | null, string | null, string | null]>(
    "SELECT * FROM resource_allocations WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR machine = lower(?)) AND (? IS NULL OR holder = ?) AND (state = 'active' OR released_at > unixepoch() - 86400) ORDER BY state, id DESC").all(kind, kind, machine, machine, holder, holder);
  const grants = db.query<Grant, [string | null, string | null, string | null, string | null, number]>("SELECT * FROM resource_grants WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR machine = lower(?)) AND revoked_at IS NULL AND until > ? ORDER BY id").all(kind, kind, machine, machine, now);
  const day = (t: number) => localStamp(t * 1000);
  return { allocations: rows, grants, compact: [
    ...(rows.length ? rows.map((a) => `  ${a.id}  ${a.state.padEnd(8)} ${a.holder}  ${fmt(a.kind, a.amount)} ${a.kind} on ${a.machine}  ${a.state === "active" ? `until ${day(a.expires_at)}` : `ended ${day(a.released_at!)}`}  (${a.granted_by})`) : ["  no allocations"]),
    ...(grants.length ? ["", "standing grants:", ...grants.map((g) => `  grant ${g.id}: ${g.holder} up to ${fmt(g.kind, g.max_amount)} of ${g.kind} on ${g.machine} until ${day(g.until)}`)] : []),
  ].join("\n") };
}

export function capacityText(c: Capacity): string {
  const day = (t: number) => localStamp(t * 1000).slice(5);
  return [`${c.machine} ${c.kind}: ${c.capacity == null ? "not read yet" : `capacity ${fmt(c.kind, c.capacity)}, reserve ${fmt(c.kind, c.reserve)}, ceiling ${fmt(c.kind, c.ceiling)}, allocated ${fmt(c.kind, c.allocated)}, free ${fmt(c.kind, c.headroom)}`}`,
    ...(c.measured ? [`  now: ${c.measured}`] : []),
    ...c.holders.map((h) => `  ${h.holder}  ${fmt(c.kind, h.amount)} until ${day(h.expires_at)}  (allocation ${h.id}, ${h.granted_by})`),
    ...c.waiting.map((w) => `  waiting: ${w.holder} asks ${fmt(c.kind, w.amount)} (request ${w.id})`),
    `  ${c.enforced}${c.note ? `; ${c.note}` : ""}`].join("\n");
}
