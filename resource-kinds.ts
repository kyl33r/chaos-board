// `board resources`: one front door for cleaning up a machine's resources (docs/processes.md, "Resources").
// Each kind is a provider behind one interface: candidates (each with the owner's exact command), a request
// that re-audits and freezes the picks, an apply that only the owner runs at a terminal, and history.
//   storage  worktrees, fleetq workspaces and known caches (storage-clean.ts); apply removes worktrees and
//            workspaces, never caches.
//   memory   idle heavy processes no item, run or pane owns; request-only: the plan carries `kill <pid>`
//            lines and the board never kills.
//   cpu      processes holding the CPU that nothing owns; request-only, the same way.
//   gpu      processes holding GPU memory while the GPU sits idle, where the OS shows per-process use to an
//            ordinary user (Linux with an NVIDIA card); elsewhere nothing to list, and it says why.
// A candidate qualifies only when every listed condition holds (an allowlist): nothing qualifies by being
// absent from a list. Requests share one table and one id sequence (resource-requests.ts).
// `board storage …` stays: those commands are the storage provider's own and keep their names.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { exec, type Exec } from "./compute";
import { killable, killLine } from "./memory";
import { buildTree, collect, flatten, tagContext, targets, type HostProcs, type Node } from "./procs";
import { ensureRequests, KINDS, type Kind } from "./resource-requests";
import { getSetting } from "./settings";
import { BoardError, type Ctx } from "./store";
import { storageByHost } from "./storage";
import * as clean from "./storage-clean";

const GB = 1024 ** 3;
const gb = (b: number | null | undefined) => (b == null ? "?" : b >= 100 * GB ? `${Math.round(b / GB)} GB` : b >= GB / 10 ? `${(b / GB).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const nowS = () => Math.floor(Date.now() / 1000);
const here = () => targets()[0].host;
/** The owner typing in their own terminal (actorFor gives cli:owner only to a CLI call from a tty). */
const ownerAtTerminal = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";
export const applyLine = (kind: Kind, id: number) => (kind === "storage" ? clean.applyLine(id) : `board resources ${kind} apply --request ${id}`);

// ---- the process kinds: memory, cpu, gpu ----

/** One machine's processes, read now, each with the items and panes it works for. */
export interface Read { hp: HostProcs; nodes: Node[] }
export type Reader = (db: Database, host: string) => Promise<Read>;
export const readHost = (run: Exec = exec): Reader => async (db, host) => {
  const t = targets().find((x) => x.host.toLowerCase() === host.toLowerCase());
  if (!t) throw new BoardError(`no way to reach ${host}`, "not_found", "this machine, or a host in compute.host_ssh with compute.host_probe set");
  const hp = await collect(t, run);
  if (!hp.reachable) throw new BoardError(`couldn't read the processes on ${host}: ${hp.error}`, "conflict", "try again");
  return { hp, nodes: flatten(buildTree(hp.procs, hp.host, hp.local, tagContext(db))) };
};

export interface ProcRow {
  pid: number; started: number; user: string; exe: string; cmd: string; mem_bytes: number; cpu: number; elapsed_s: number;
  gpu_mem: number | null; pane: string | null; action: "request" | "keep"; why: string[]; line: string | null;
}
interface Rules { heavyMem: number; heavyCpu: number; minS: number }
const rules = (db: Database): Rules => ({
  heavyMem: Number(getSetting(db, "runs.heavy_mem_mb") ?? 2048) * 1024 ** 2,
  heavyCpu: Number(getSetting(db, "runs.heavy_cpu") ?? 80),
  minS: Number(getSetting(db, "runs.heavy_min") ?? 60) * 60,
});
interface ProcKind {
  kind: "memory" | "cpu" | "gpu"; label: string; unit: string;
  /** Which processes the kind looks at at all; the rest aren't listed. */
  consider: (n: Node, r: Rules, gpu: Map<number, number> | null) => boolean;
  /** Why this one stays, beyond the shared reasons; none means it can be asked about. */
  extra: (n: Node, r: Rules, hp: HostProcs) => string[];
  size: (row: ProcRow) => number;
  show: (row: ProcRow) => string;
  /** Said when the kind can't list anything on this machine (no readable GPU, say); null when it can. */
  limit: (hp: HostProcs) => string | null;
}
const mins = (s: number) => (s >= 5400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 60)} min`);
const PROC_KINDS: Record<"memory" | "cpu" | "gpu", ProcKind> = {
  memory: {
    kind: "memory", label: "Memory", unit: "resident memory (RSS)",
    consider: (n, r) => n.mem_bytes >= r.heavyMem,
    extra: (n) => (n.cpu >= 1 ? [`active: ${n.cpu.toFixed(0)}% CPU`] : []),
    size: (x) => x.mem_bytes, show: (x) => gb(x.mem_bytes), limit: () => null,
  },
  cpu: {
    kind: "cpu", label: "CPU", unit: "% of one core",
    consider: (n, r) => n.cpu >= r.heavyCpu,
    extra: () => [],
    size: (x) => x.cpu, show: (x) => `${x.cpu.toFixed(0)}% CPU`, limit: () => null,
  },
  gpu: {
    kind: "gpu", label: "GPU", unit: "GPU memory",
    consider: (n, _r, gpu) => (gpu?.get(n.pid) ?? 0) > 0,
    extra: (_n, _r, hp) => { const busy = (hp.gpu?.devices ?? []).filter((d) => (d.util_pct ?? 0) > 0); return busy.length ? [`the GPU is busy (${busy.map((d) => `${d.util_pct}%`).join(", ")})`] : []; },
    size: (x) => x.gpu_mem ?? 0, show: (x) => `${gb(x.gpu_mem)} GPU memory`,
    limit: (hp) => (hp.gpu?.procs ? null : `${hp.gpu?.note || "no GPU the board can read here"}: no per-process GPU use to list`),
  },
};

function evaluate(db: Database, pk: ProcKind, host: string, { hp, nodes }: Read): ProcRow[] {
  const r = rules(db);
  const gpu = hp.gpu?.procs ? new Map(hp.gpu.procs.map((p) => [p.pid, p.mem])) : null;
  const ssh = Object.entries(CONFIG.hostSsh ?? {}).find(([k]) => k.toLowerCase() === host.toLowerCase())?.[1] ?? null;
  return nodes.filter((n) => pk.consider(n, r, gpu)).map((n): ProcRow => {
    const why: string[] = [];
    if (!killable(n.user, n.cmd)) why.push("a system process");
    if (n.tags.length) why.push(`works for ${n.tags.map((t) => [t.item != null ? `#${t.item}` : null, t.pane].filter(Boolean).join(" ") || t.via).join(", ")}`);
    if (n.elapsed_s < r.minS) why.push(`running ${mins(n.elapsed_s)} (under runs.heavy_min, ${mins(r.minS)})`);
    why.push(...pk.extra(n, r, hp));
    const ok = why.length === 0;
    return { pid: n.pid, started: n.started, user: n.user, exe: n.exe, cmd: n.cmd.slice(0, 160), mem_bytes: n.mem_bytes, cpu: n.cpu, elapsed_s: n.elapsed_s,
      gpu_mem: gpu?.get(n.pid) ?? null, pane: n.tag?.pane ?? n.tags.find((t) => t.pane)?.pane ?? null,
      action: ok ? "request" : "keep", why, line: ok ? killLine(n.pid, hp.local, ssh) : null };
  }).sort((a, b) => pk.size(b) - pk.size(a));
}

async function procCandidates(db: Database, pk: ProcKind, host: string, read: Reader) {
  const rd = await read(db, host);
  const limit = pk.limit(rd.hp);
  const rows = limit ? [] : evaluate(db, pk, host, rd);
  const go = rows.filter((x) => x.action === "request"), kept = rows.filter((x) => x.action === "keep");
  const compact = [
    limit ? `${host}: ${limit}` : `${host}: ${go.length} process${go.length === 1 ? "" : "es"} to ask about${pk.kind === "cpu" ? "" : `, ${gb(go.reduce((s, x) => s + pk.size(x), 0))} (${pk.unit})`}, ${kept.length} kept`,
    ...go.map((x) => `  pid ${x.pid}  ${x.exe}  ${pk.show(x)}  ${mins(x.elapsed_s)}  ${x.user}   ${x.line}`),
    ...(kept.length ? ["", "KEPT", ...kept.map((x) => `  pid ${x.pid}  ${x.exe}  ${pk.show(x)}: ${x.why.join("; ")}`)] : []),
    "", go.length ? `ask the owner: board resources ${pk.kind} request ${host} --pids ${go.map((x) => x.pid).join(",")} --reason "…"  (the board never stops a process; the owner runs the lines)` : "nothing to ask about",
  ].join("\n");
  return { host, kind: pk.kind, unit: pk.unit, candidates: rows, limit, compact };
}

export interface ResourceRequest { id: number; kind: Kind; host: string; by: string; reason: string; at: number; expires_at: number; expired: boolean; state: string; title: string; apply: string; lines: string[] }
const procTitle = (kind: Kind, host: string, rows: ProcRow[]) => {
  const pk = PROC_KINDS[kind as "memory"];
  return `${pk.label} on ${host}: ${rows.length} process${rows.length === 1 ? "" : "es"}${kind === "cpu" ? "" : `, ${gb(rows.reduce((s, x) => s + pk.size(x), 0))}`} (you stop them; the board never does)`;
};
function procOut(row: any, now = nowS()): ResourceRequest {
  const plan = JSON.parse(row.plan) as { rows: ProcRow[] };
  return { id: row.id, kind: row.kind, host: row.host, by: row.by, reason: row.reason, at: row.at, expires_at: row.expires_at, expired: now > row.expires_at,
    state: row.state === "pending" && now > row.expires_at ? "expired" : row.state, title: procTitle(row.kind, row.host, plan.rows), apply: applyLine(row.kind, row.id), lines: plan.rows.map((x) => x.line!) };
}

async function procRequest(db: Database, ctx: Ctx, pk: ProcKind, host: string, a: { pids: number[]; reason: string }, read: Reader, now = nowS()) {
  ensureRequests(db);
  const reason = a.reason.trim();
  if (!reason) throw new BoardError("a request needs a reason", "invalid", `board resources ${pk.kind} request <machine> --pids … --reason "why"`);
  if (!a.pids.length) throw new BoardError("name the processes", "invalid", `--pids 4412,9120 (board resources ${pk.kind} candidates ${host} lists them)`);
  const rows = (await procCandidates(db, pk, host, read)).candidates;
  const picks = rows.filter((x) => x.action === "request" && a.pids.includes(x.pid));
  const refused = a.pids.filter((p) => !picks.some((x) => x.pid === p)).map((p) => { const x = rows.find((y) => y.pid === p); return { pid: p, why: x ? x.why.join("; ") : `not a ${pk.kind} candidate now (gone, or under the line)` }; });
  if (!picks.length) throw new BoardError(`none of those can be asked about now: ${refused.map((x) => `pid ${x.pid}: ${x.why}`).join(" · ")}`, "conflict", `board resources ${pk.kind} candidates ${host}`);
  const key = host.toLowerCase();
  db.run("UPDATE resource_requests SET state = 'superseded' WHERE kind = ? AND host = ? AND state = 'pending'", [pk.kind, key]);
  const id = Number(db.run("INSERT INTO resource_requests (kind, host, by, reason, plan, at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [pk.kind, key, ctx.actor, reason, JSON.stringify({ rows: picks, refused }), now, now + clean.REQUEST_TTL_S]).lastInsertRowid);
  const r = procOut(db.query<any, [number]>("SELECT * FROM resource_requests WHERE id = ?").get(id), now);
  return { request: r, refused, apply: r.apply, compact: [`Request ${id}: ${r.title}. Waiting on the owner; nothing stopped.`,
    ...picks.map((x) => `  pid ${x.pid}  ${x.exe}  ${pk.show(x)}   ${x.line}`), ...refused.map((x) => `  not included: pid ${x.pid}: ${x.why}`),
    "", `the owner, at a terminal: ${r.apply} (checks each pid again and prints the lines to run)`].join("\n") };
}

/** The owner's step for a request-only kind: each pid checked again (same pid, same start time), the lines printed. Nothing is stopped. */
async function procApply(db: Database, ctx: Ctx, pk: ProcKind, id: number, read: Reader, now = nowS()) {
  ensureRequests(db);
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, applies a request", "forbidden", `the owner types: ${applyLine(pk.kind, id)}; agents and the page request only`);
  const row = db.query<any, [number, string]>("SELECT * FROM resource_requests WHERE id = ? AND kind = ?").get(id, pk.kind);
  if (!row) throw new BoardError(`no ${pk.kind} request ${id}`, "not_found", "board needs lists the pending ones");
  if (row.state !== "pending") throw new BoardError(`request ${id} is ${row.state}`, "conflict", `ask again: board resources ${pk.kind} candidates ${row.host}`);
  if (now > row.expires_at) throw new BoardError(`request ${id} expired`, "conflict", `ask again: board resources ${pk.kind} candidates ${row.host}`);
  const plan = JSON.parse(row.plan) as { rows: ProcRow[] };
  const live = new Map((await read(db, row.host)).nodes.map((n) => [n.pid, n]));
  const rows = plan.rows.map((x) => { const n = live.get(x.pid); return { ...x, still: !!n && Math.abs(n.started - x.started) <= 2 }; });
  const still = rows.filter((x) => x.still);
  const result = { still: still.length, gone: rows.length - still.length };
  db.run("UPDATE resource_requests SET state = 'handed', result = ? WHERE id = ?", [JSON.stringify(result), id]);
  return { ...result, lines: still.map((x) => x.line), compact: [`${pk.label} on ${row.host}, request ${id}: ${still.length} still running, ${result.gone} gone. The board stops nothing; run these yourself:`,
    ...still.map((x) => `  ${x.line}    # ${x.exe}, ${pk.show(x)}`), ...rows.filter((x) => !x.still).map((x) => `  pid ${x.pid} ${x.exe}: gone (or the pid now names another process)`)].join("\n") };
}

// ---- requests across kinds ----

/** Every pending request, any kind: Needs You, the Resources page and Settings → Cleanup list them. */
export function pendingRequests(db: Database, now = nowS()): ResourceRequest[] {
  ensureRequests(db);
  const storage = clean.pendingCleans(db, now).map((r): ResourceRequest => ({ id: r.id, kind: "storage", host: r.host, by: r.by, reason: r.reason, at: r.at, expires_at: r.expires_at, expired: r.expired,
    state: r.expired ? "expired" : "pending", title: clean.cleanTitle(r), apply: applyLine("storage", r.id), lines: r.caches.map((c) => c.cmd) }));
  const procs = db.query<any, []>("SELECT * FROM resource_requests WHERE kind != 'storage' AND state = 'pending' ORDER BY id").all().map((r) => procOut(r, now));
  return [...storage, ...procs].sort((a, b) => a.id - b.id);
}
/** The newest request of each kind on each machine, with what came of it: machine → kind → summary. */
export interface LastRequest { id: number; kind: Kind; state: string; at: number; by: string; title: string; note: string | null }
export function lastRequests(db: Database, now = nowS()): Record<string, Partial<Record<Kind, LastRequest>>> {
  ensureRequests(db);
  const out: Record<string, Partial<Record<Kind, LastRequest>>> = {};
  for (const [host, l] of Object.entries(clean.lastCleans(db, now)))
    (out[host] ??= {}).storage = { id: l.id, kind: "storage", state: l.state, at: l.at, by: l.by, title: l.title,
      note: l.state === "applied" ? `${l.removed ?? 0} removed, ${l.freed == null ? "freed not measured" : `${gb(l.freed)} freed (df before and after)`}` : null };
  for (const row of db.query<any, []>("SELECT * FROM resource_requests WHERE id IN (SELECT MAX(id) FROM resource_requests WHERE kind != 'storage' GROUP BY kind, host)").all()) {
    const r = procOut(row, now), res = row.result ? JSON.parse(row.result) : null;
    (out[r.host] ??= {})[r.kind] = { id: r.id, kind: r.kind, state: r.state, at: r.at, by: r.by, title: r.title, note: res ? `${res.still} still running when the owner looked, ${res.gone} gone` : null };
  }
  return out;
}
function history(db: Database, kind: Kind, host: string | null, now = nowS()) {
  ensureRequests(db);
  const rows = db.query<any, [string, string | null, string | null]>("SELECT * FROM resource_requests WHERE kind = ? AND (? IS NULL OR host = lower(?)) ORDER BY id DESC LIMIT 20").all(kind, host, host);
  const list = rows.map((row) => {
    const state = row.state === "pending" && now > row.expires_at ? "expired" : row.state;
    const res = row.result ? JSON.parse(row.result) : null;
    const title = kind === "storage" ? clean.cleanTitle(clean.requestView(row, now)) : procOut(row, now).title;
    const note = !res ? null : kind === "storage" ? `${res.removed} removed, ${res.freed == null ? "freed not measured" : `${gb(res.freed)} freed`}` : `${res.still} still running, ${res.gone} gone`;
    return { id: row.id as number, kind, host: row.host as string, by: row.by as string, reason: row.reason as string, at: row.at as number, state, title, note };
  });
  return { requests: list, compact: list.length ? list.map((r) => `  ${r.id}  ${new Date(r.at * 1000).toISOString().slice(0, 16).replace("T", " ")}  ${r.state.padEnd(10)} ${r.title}${r.note ? ` · ${r.note}` : ""} · ${r.by}: ${r.reason}`).join("\n") : `no ${kind} requests${host ? ` on ${host}` : ""}` };
}

// ---- status ----

async function status(db: Database, host: string, read: Reader) {
  const s = storageByHost(db)[host.toLowerCase()];
  const lines = [host, s?.main ? `  storage  ${gb(s.main.free)} free of ${gb(s.main.total)} (${s.main.free_pct}%), ${s.level}${s.trend.rate_per_h != null ? `, ${s.trend.rate_per_h < 0 ? "−" : "+"}${gb(Math.abs(s.trend.rate_per_h))}/h` : ""}${s.swap ? `; swap ${gb(s.swap.used)} used` : ""}` : "  storage  not read yet"];
  try {
    const rd = await read(db, host);
    const m = rd.hp.mem?.stats, r = rules(db);
    const heavy = rd.nodes.filter((n) => n.mem_bytes >= r.heavyMem).length, hot = rd.nodes.filter((n) => n.cpu >= r.heavyCpu).length;
    const cpu = rd.nodes.reduce((a, n) => a + n.cpu, 0);
    lines.push(`  memory   ${m?.available != null ? `${gb(m.available)} available of ${gb(m.total)}` : "not readable"}${m?.pressure.level ? `, ${m.pressure.level} pressure` : ""}; ${heavy} process${heavy === 1 ? "" : "es"} at or over runs.heavy_mem_mb`);
    lines.push(`  cpu      ${cpu.toFixed(0)}% across processes; ${hot} at or over runs.heavy_cpu`);
    const g = rd.hp.gpu;
    lines.push(`  gpu      ${g && g.devices.length ? g.devices.map((d) => `${d.name}: ${d.util_pct ?? "?"}% busy${d.mem_used != null ? `, ${gb(d.mem_used)} memory in use` : ""}`).join("; ") : "none the board can read"}${g?.procs ? "" : " (no per-process use here)"}`);
  } catch (e) { lines.push(`  memory, cpu, gpu: ${(e as Error).message}`); }
  return lines;
}

// ---- the providers and their commands ----

/** A resource kind: the one interface every provider implements (built in today; a plugin's later). */
export interface Provider {
  kind: Kind; label: string; note: string;
  candidates: (db: Database, a: any, ctx: Ctx) => Promise<unknown>;
  request: (db: Database, a: any, ctx: Ctx) => Promise<unknown>;
  apply: (db: Database, a: any, ctx: Ctx) => Promise<unknown>;
  props: { candidates: Command["props"]; request: Command["props"] };
}
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : String(v ?? "").split(",")).map((s) => s.trim()).filter(Boolean);
const storageCmd = (name: string) => clean.COMMANDS.find((c) => c.name === name)!;
/** How tests (and nothing else) swap the process read. */
let swapped: Reader | null = null;
const reader: Reader = (db, host) => (swapped ?? readHost())(db, host); // resolved per call: compute.ts and this module import each other
export function setReader(r: Reader | null) { swapped = r; }

const machine = { type: "string", description: "the machine (default: this one)" } as const;
export const PROVIDERS: Provider[] = [
  {
    kind: "storage", label: "Storage", note: "worktrees, fleetq workspaces and known caches; apply removes worktrees and workspaces in measured batches, never caches",
    candidates: async (db, a, ctx) => storageCmd("storage.candidates").run(db, a, ctx),
    request: async (db, a, ctx) => storageCmd("storage.clean.request").run(db, a, ctx),
    apply: async (db, a, ctx) => storageCmd("storage.clean").run(db, { request: a.request, apply: true }, ctx),
    props: { candidates: storageCmd("storage.candidates").props, request: storageCmd("storage.clean.request").props },
  },
  ...(["memory", "cpu", "gpu"] as const).map((k): Provider => {
    const pk = PROC_KINDS[k];
    return {
      kind: k, label: pk.label,
      note: { memory: "idle heavy processes no item, run or pane owns; request-only: the board prints `kill <pid>` and never stops anything", cpu: "processes holding the CPU that nothing owns; request-only, like memory", gpu: "processes holding GPU memory while the GPU is idle, where the OS shows per-process use (Linux with NVIDIA); elsewhere none, with why" }[k],
      candidates: (db, a) => procCandidates(db, pk, String(a.machine ?? here()), reader),
      request: (db, a, ctx) => procRequest(db, ctx, pk, String(a.machine ?? here()), { pids: list(a.pids).map(Number).filter(Number.isInteger), reason: String(a.reason ?? "") }, reader),
      apply: (db, a, ctx) => procApply(db, ctx, pk, Number(a.request), reader),
      props: {
        candidates: { machine },
        request: { machine, pids: { type: "array", items: { type: "string" }, description: `the processes by pid, comma-separated (from resources ${k} candidates)` }, reason: { type: "string", description: "why (shown to the owner)" } },
      },
    };
  }),
];

export const COMMANDS: Command[] = [
  {
    name: "resources", tool: "resources",
    summary: "Each machine's resources at a glance (storage, memory, CPU, GPU), from a fresh read. Read-only. `board resources <kind> candidates|request|apply|history` cleans one kind up; `board storage …` still works.",
    props: { machine }, positional: ["machine"],
    run: async (db, a) => {
      const hosts = a.machine ? [String(a.machine)] : targets().map((t) => t.host);
      const lines = (await Promise.all(hosts.map((h) => status(db, h, reader)))).flat();
      return { machines: hosts, compact: [...lines, "", `kinds: ${KINDS.join(", ")} · board resources <kind> candidates <machine>`].join("\n") };
    },
  },
  ...PROVIDERS.flatMap((p): Command[] => [
    { name: `resources.${p.kind}.candidates`, tool: `resources_${p.kind}_candidates`, summary: `${p.label} cleanup candidates on a machine: ${p.note}. Each comes with the owner's exact command, or stays with why. Read-only.`,
      props: p.props.candidates, positional: ["machine"], run: (db, a, ctx) => p.candidates(db, a, ctx) },
    { name: `resources.${p.kind}.request`, tool: `resources_${p.kind}_request`, write: true, noTx: true, summary: `Ask the owner to clean up ${p.label.toLowerCase()} on a machine: the picks are checked again and frozen as one request on Needs You and the Resources page; it expires in 24 h. Removes and stops nothing.`,
      props: p.props.request, required: ["reason"], positional: ["machine"], run: (db, a, ctx) => p.request(db, a, ctx) },
    { name: `resources.${p.kind}.apply`, tool: `resources_${p.kind}_apply`, write: true, noTx: true,
      summary: p.kind === "storage" ? "Apply a storage request (the owner only, typed at a terminal): each worktree and workspace checked again and removed in measured batches. Same as storage clean --apply." : `The owner's step for a ${p.label.toLowerCase()} request (typed at a terminal): each pid checked again (same pid, same start time) and the kill lines printed for the owner to run. The board stops nothing.`,
      props: { request: { type: "integer", description: "the request's number" } }, required: ["request"], run: (db, a, ctx) => p.apply(db, a, ctx) },
    { name: `resources.${p.kind}.history`, tool: `resources_${p.kind}_history`, summary: `The last 20 ${p.label.toLowerCase()} requests (all machines, or one) with their state and what came of them. Read-only.`,
      props: { machine }, positional: ["machine"], run: (db, a) => history(db, p.kind, a.machine ? String(a.machine) : null) },
  ]),
];

export async function handle(): Promise<Response | null> { return null; }
