// `chaos resources`: allocating and releasing a machine's resources for fleet agents (docs/processes.md,
// "Resources: allocation"). Each kind (storage, memory, CPU, GPU) is a provider behind one interface:
// capacity and headroom from the probes the board already runs, and allocations as leases
// (resource-alloc.ts). Storage also keeps its cleanup (candidates, request, apply, history), the request
// to free disk; `chaos storage …` still works. Requests of every kind and verb share one numbering, and
// granting or applying is the owner's, typed at a terminal.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { snapshot, type HostOut } from "./compute";
import { allocApplyLine, allocate, allocations, allocRequestView, applyAllocate, capacity, capacityText, factsFrom, fmt, grant, release, revokeGrant, type Facts } from "./resource-alloc";
import { ensureRequests, KINDS, type Kind } from "./resource-requests";
import { BoardError, type Ctx } from "./store";
import * as clean from "./storage-clean";
import { CLEAN_KINDS, grantClean } from "./storage-grants";
import { localStamp } from "./clock";

const GB = 1024 ** 3;
const gb = (b: number | null | undefined) => (b == null ? "?" : b >= 100 * GB ? `${Math.round(b / GB)} GB` : `${(b / GB).toFixed(1)} GB`);
const nowS = () => Math.floor(Date.now() / 1000);

/** What the board knows of each machine: a fresh compute snapshot (tests swap it). */
type FactsReader = (db: Database) => Promise<{ facts: Record<string, Facts>; machines: string[] }>;
const readFacts: FactsReader = async (db) => { const s = await snapshot(); return { facts: factsFrom(db, s.hosts as HostOut[]), machines: s.hosts.map((h) => h.name) }; };
let swapped: FactsReader | null = null;
export function setFactsReader(r: FactsReader | null) { swapped = r; }
const facts = (db: Database) => (swapped ?? readFacts)(db);
const machineOf = (a: any, machines: string[]) => {
  const m = a.machine ? String(a.machine) : machines[0];
  if (!m) throw new BoardError("no machine", "not_found", "chaos resources lists them");
  return m;
};

// ---- requests across kinds ----

export interface ResourceRequest { id: number; kind: Kind; verb: "clean" | "allocate"; host: string; by: string; reason: string; at: number; expires_at: number; expired: boolean; state: string; title: string; apply: string; lines: string[] }
export const applyLine = (kind: Kind, id: number, verb: "clean" | "allocate") => (verb === "clean" ? clean.applyLine(id) : allocApplyLine(kind, id));
/** Every pending request, any kind or verb: Approvals, the Resources page and Settings → Cleanup list them. */
export function pendingRequests(db: Database, now = nowS()): ResourceRequest[] {
  ensureRequests(db);
  const cleans = clean.pendingCleans(db, now).map((r): ResourceRequest => ({ id: r.id, kind: "storage", verb: "clean", host: r.host, by: r.by, reason: r.reason, at: r.at, expires_at: r.expires_at, expired: r.expired,
    state: r.expired ? "expired" : "pending", title: clean.cleanTitle(r), apply: clean.applyLine(r.id), lines: r.caches.map((c) => c.cmd) }));
  const allocs = db.query<any, []>("SELECT * FROM resource_requests WHERE verb = 'allocate' AND state = 'pending' ORDER BY id").all().map((row): ResourceRequest => {
    const r = allocRequestView(row, now);
    return { id: r.id, kind: r.kind, verb: "allocate", host: r.host, by: r.by, reason: r.reason, at: r.at, expires_at: r.expires_at, expired: r.expired, state: r.state, title: r.title, apply: r.apply, lines: [] };
  });
  return [...cleans, ...allocs].sort((a, b) => a.id - b.id);
}
/** The newest storage cleanup on each machine and what it freed (the Resources page's storage view). */
export interface LastRequest { id: number; kind: Kind; state: string; at: number; by: string; title: string; note: string | null }
export function lastRequests(db: Database, now = nowS()): Record<string, Partial<Record<Kind, LastRequest>>> {
  const out: Record<string, Partial<Record<Kind, LastRequest>>> = {};
  for (const [host, l] of Object.entries(clean.lastCleans(db, now)))
    out[host] = { storage: { id: l.id, kind: "storage", state: l.state, at: l.at, by: l.by, title: l.title,
      note: l.state === "applied" ? `${l.removed ?? 0} removed, ${l.freed == null ? "freed not measured" : `${gb(l.freed)} freed (df before and after)`}` : null } };
  return out;
}

// ---- commands ----

const machine = { type: "string", description: "the machine (default: the first one)" } as const;
const kindLabel: Record<Kind, string> = { storage: "Storage", memory: "Memory", cpu: "CPU", gpu: "GPU" };
const amountHelp: Record<Kind, string> = { storage: "a size: 50GiB", memory: "a size: 8GiB (or 25%)", cpu: "cores: 4", gpu: "whole GPUs: 1" };
const storageCmd = (name: string) => clean.COMMANDS.find((c) => c.name === name)!;

function allocCommands(k: Kind): Command[] {
  const L = kindLabel[k], l = L.toLowerCase();
  return [
    { name: `resources.${k}.capacity`, tool: `resources_${k}_capacity`, summary: `${L} on each machine (or one): capacity, the host's reserve (resources.reserve), the ceiling, what is allocated and to whom, what is free, and who is waiting. Read-only.`,
      props: { machine }, positional: ["machine"],
      run: async (db, a) => { const f = await facts(db); const ms = a.machine ? [String(a.machine)] : f.machines; const cs = ms.map((m) => capacity(db, f.facts, m, k)); return { capacity: cs, compact: cs.map(capacityText).join("\n\n") }; } },
    { name: `resources.${k}.headroom`, tool: `resources_${k}_headroom`, summary: `How much ${l} is free to allocate on each machine (or one): one line each. Read-only.`,
      props: { machine }, positional: ["machine"],
      run: async (db, a) => { const f = await facts(db); const ms = a.machine ? [String(a.machine)] : f.machines; const cs = ms.map((m) => capacity(db, f.facts, m, k));
        return { headroom: cs.map((c) => ({ machine: c.machine, free: c.headroom, ceiling: c.ceiling, allocated: c.allocated })), compact: cs.map((c) => `${c.machine.padEnd(16)} ${fmt(k, c.headroom)} free of ${fmt(k, c.ceiling)} (${fmt(k, c.allocated)} allocated${c.waiting.length ? `, ${c.waiting.length} waiting` : ""})`).join("\n") }; } },
    { name: `resources.${k}.allocations`, tool: `resources_${k}_allocations`, summary: `Who holds ${l} where: live allocations (and the last day's ended ones) and standing grants, by machine or holder. Read-only.`,
      props: { machine, holder: { type: "string", description: "one holder (a pane, or #item)" } }, positional: ["machine"],
      run: (db, a) => allocations(db, k, a.machine ? String(a.machine) : null, a.holder ? String(a.holder) : null) },
    { name: `resources.${k}.allocate`, tool: `resources_${k}_allocate`, write: true, summary: `Ask for ${l} on a machine for a holder (default: the calling pane) for --hours (default resources.default_lease_h, 24). Granted at once under the owner's standing grant for that holder, machine and kind; otherwise a request the owner applies at a terminal. Refused over the headroom: no over-commit.`,
      props: { machine, amount: { type: "string", description: amountHelp[k] }, for: { type: "string", description: "who holds it: a pane, or #item (default: the calling pane)" }, hours: { type: "integer", description: "the lease, in hours (at most resources.max_lease_h)" }, reason: { type: "string", description: "why (shown to the owner)" } },
      required: ["amount", "reason"], positional: ["machine"],
      run: async (db, a, ctx) => { const f = await facts(db); return allocate(db, ctx, f.facts, k, machineOf(a, f.machines), { amount: String(a.amount), holder: a.for ? String(a.for) : undefined, hours: a.hours as number | undefined, reason: String(a.reason ?? "") }); } },
    { name: `resources.${k}.apply`, tool: `resources_${k}_apply`, write: true, noTx: true,
      summary: k === "storage" ? "Apply a storage request (the owner only, typed at a terminal): an allocation request grants the lease; a cleanup request removes the worktrees and workspaces in measured batches (same as storage clean --apply)." : `Grant a ${l} allocation request (the owner only, typed at a terminal), checked against the headroom again.`,
      props: { request: { type: "array", items: { type: "string" }, description: "the request's number, or several (4 5, or 4,5): each applied in order, one refused doesn't stop the rest" } }, required: ["request"], positional: ["request"],
      run: async (db, a, ctx) => {
        ensureRequests(db);
        const ids = clean.requestIds(a.request);
        const one = async (id: number) => {
          const row = db.query<{ verb: string; kind: string }, [number]>("SELECT verb, kind FROM resource_requests WHERE id = ?").get(id);
          if (!row || row.kind !== k) throw new BoardError(`no ${l} request ${id}`, "not_found", "chaos needs lists the pending ones");
          if (row.verb === "clean") return clean.apply(db, ctx, id) as Promise<any>;
          return applyAllocate(db, ctx, (await facts(db)).facts, k, id) as any;
        };
        if (ids.length === 1) return one(ids[0]);
        const results: { id: number; ok: boolean; line: string }[] = [];
        for (const id of ids) {
          try { const r = await one(id); results.push({ id, ok: true, line: `request ${id}: ${String(r?.compact ?? "applied").split("\n")[0]}` }); }
          catch (e) { results.push({ id, ok: false, line: `request ${id}: not applied: ${(e as Error).message}` }); }
        }
        const total = `${results.filter((x) => x.ok).length} of ${ids.length} applied`;
        return { results, total, compact: [...results.map((x) => x.line), total].join("\n") };
      } },
    { name: `resources.${k}.grant`, tool: `resources_${k}_grant`, write: true, summary: `A standing grant (the owner only, typed at a terminal): one holder may allocate up to --max of ${l} on one machine without asking, until --until (clamped to grants.max_duration, the default). Bound to its journal row; anyone can revoke it.${k === "storage" ? ` With --kinds (${CLEAN_KINDS.join(", ")}) and --older-than N instead: a cleanup grant, letting agents apply clean requests on that machine whose every row is of those kinds and idle N days (git worktrees never); chaos storage clean grants lists them.` : ""}`,
      props: { machine, holder: { type: "string", description: "the one holder it covers" }, max: { type: "string", description: amountHelp[k] }, until: { type: "string", description: "YYYY-MM-DD, a duration (14d, 3mo) or none; clamped to grants.max_duration, which it defaults to" },
        ...(k === "storage" ? { kinds: { type: "array", items: { type: "string" }, description: `a cleanup grant: the kinds it covers, comma-separated (${CLEAN_KINDS.join(", ")})` }, older_than: { type: "integer", description: "a cleanup grant: the youngest age it covers, in days (default per kind: fleetq workspaces 2, archives and CI scratch 7)" } } : {}) },
      required: k === "storage" ? [] : ["holder", "max"], positional: ["machine"],
      run: async (db, a, ctx) => {
        const f = await facts(db);
        // storage with --kinds, or with no --max: a cleanup grant (no --kinds: every safe kind, grant-kinds.ts).
        if (k === "storage" && (a.kinds != null || a.max == null)) return grantClean(db, ctx, machineOf(a, f.machines), { kinds: a.kinds == null ? [] : (Array.isArray(a.kinds) ? a.kinds : String(a.kinds).split(",")).map((x: unknown) => String(x).trim()).filter(Boolean), olderThanD: a.older_than == null ? undefined : Number(a.older_than), until: a.until == null ? undefined : String(a.until), holder: a.holder != null ? String(a.holder) : undefined });
        if (a.holder == null || a.max == null) throw new BoardError("a standing grant needs --holder and --max", "invalid", `chaos resources ${k} grant <machine> --holder <pane> --max <amount> --until YYYY-MM-DD${k === "storage" ? `; a cleanup grant: --kinds ${CLEAN_KINDS.join(",")} --older-than 7 --until YYYY-MM-DD` : ""}`);
        return grant(db, ctx, k, machineOf(a, f.machines), { holder: String(a.holder), max: String(a.max), until: a.until == null ? undefined : String(a.until) });
      } },
    { name: `resources.${k}.revoke`, tool: `resources_${k}_revoke`, write: true, summary: "Revoke a standing grant (anyone): no new allocations under it; the live ones stay until released or expired.",
      props: { grant: { type: "integer", description: "the grant's number" } }, required: ["grant"], positional: ["grant"], run: (db, a, ctx) => revokeGrant(db, ctx, Number(a.grant)) },
    { name: `resources.${k}.release`, tool: `resources_${k}_release`, write: true, summary: `Release a ${l} allocation (its holder or the owner): free at once.`,
      props: { allocation: { type: "integer", description: "the allocation's number" } }, required: ["allocation"], positional: ["allocation"], run: (db, a, ctx) => release(db, ctx, Number(a.allocation)) },
  ];
}

export const COMMANDS: Command[] = [
  {
    name: "resources", tool: "resources",
    summary: "Each machine's resources for allocation: per kind (storage, memory, CPU, GPU) the capacity, the host's reserve, what is allocated and what is free. Read-only. `chaos resources <kind> capacity|headroom|allocations|allocate|apply|grant|revoke|release`; storage also has candidates|request|history (freeing disk); `chaos storage …` still works.",
    props: { machine }, positional: ["machine"],
    run: async (db, a) => {
      const f = await facts(db);
      const ms = a.machine ? [String(a.machine)] : f.machines;
      const rows = ms.map((m) => ({ machine: m, kinds: KINDS.map((k) => capacity(db, f.facts, m, k)) }));
      const line = (k: Kind, c: ReturnType<typeof capacity>) => `  ${k.padEnd(8)} ${c.capacity == null ? "not read yet" : `${fmt(k, c.headroom)} free of ${fmt(k, c.ceiling)} (capacity ${fmt(k, c.capacity)}, reserve ${fmt(k, c.reserve)}, allocated ${fmt(k, c.allocated)})`}${c.measured ? ` · ${c.measured}` : ""}`;
      return { machines: rows, compact: rows.map((r) => [r.machine, ...r.kinds.map((c) => line(c.kind, c))].join("\n")).join("\n\n") };
    },
  },
  ...KINDS.flatMap(allocCommands),
  { ...storageCmd("storage.candidates"), name: "resources.storage.candidates", tool: "resources_storage_candidates" },
  { ...storageCmd("storage.clean.request"), name: "resources.storage.request", tool: "resources_storage_request" },
  {
    name: "resources.storage.history", tool: "resources_storage_history", summary: "The last 20 storage requests (cleanups and allocation requests) with their state and what came of them. Read-only.",
    props: { machine }, positional: ["machine"],
    run: (db, a) => {
      ensureRequests(db);
      const host = a.machine ? String(a.machine) : null;
      const rows = db.query<any, [string | null, string | null]>("SELECT * FROM resource_requests WHERE kind = 'storage' AND (? IS NULL OR host = lower(?)) ORDER BY id DESC LIMIT 20").all(host, host);
      const list = rows.map((row) => {
        const title = row.verb === "clean" ? clean.cleanTitle(clean.requestView(row, nowS())) : allocRequestView(row).title;
        const res = row.result ? JSON.parse(row.result) : null;
        const state = row.state === "pending" && nowS() > row.expires_at ? "expired" : row.state;
        return { id: row.id as number, verb: row.verb as string, host: row.host as string, by: row.by as string, reason: row.reason as string, at: row.at as number, state, title,
          note: !res ? null : row.verb === "clean" ? `${res.removed} removed, ${res.freed == null ? "freed not measured" : `${gb(res.freed)} freed`}` : `allocation ${res.allocation}` };
      });
      return { requests: list, compact: list.length ? list.map((r) => `  ${r.id}  ${localStamp(r.at * 1000)}  ${r.state.padEnd(10)} ${r.title}${r.note ? ` · ${r.note}` : ""} · ${r.by}: ${r.reason}`).join("\n") : "no storage requests" };
    },
  },
];

export async function handle(): Promise<Response | null> { return null; }
export type { Ctx };
