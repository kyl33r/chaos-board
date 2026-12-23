// Runs (docs/runs.md): one record of the work running on each machine, whatever started it. A pane or a
// launcher submits its own (`board run start|beat|end`, `board run exec -- <cmd>`, POST /api/runs/*), and
// adapters feed the same table: fleetq's running jobs (source fleetq) and long-running processes tagged to an
// item (source process). The Compute page's counters read this table only. A running run with no heartbeat
// for runs.stale_min minutes reads as stale. A heavy process (CPU and age over the thresholds) with no tag
// and no run is listed as untracked.
import type { Database } from "bun:sqlite";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { hostname } from "node:os";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { redactArgs } from "./procs";
import { killable, killLine } from "./memory";
import { getSetting } from "./settings";
import { BoardError, type Ctx } from "./store";
import { freeAt } from "./storage";

export const SOURCES = ["pane", "fleetq", "process"] as const;
export type Source = (typeof SOURCES)[number];
export type State = "running" | "done" | "failed" | "stale";

export interface Run {
  id: number; source: Source; ext: string | null; machine: string; pid: number | null;
  label: string; pane: string | null;
  item: number | null; // the primary item
  items: number[]; // every item it works for, the primary first (stored: item, and the rest in `also`)
  started_at: number; last_beat: number; ended_at: number | null; // epoch seconds
  state: State; exit_code: number | null; note: string;
  /** The machine's main-disk free space at the start and at the end (or now), from the storage samples; delta = end - start. */
  disk?: { start: number | null; end: number | null; delta: number | null };
}

/** What an adapter saw running in one pass: keyed by `ext` within its source. */
export interface Seen { ext: string; machine: string; pid: number | null; label: string; items: number[]; pane: string | null; started_at: number }

export interface MachineRuns {
  machine: string; running: number; stale: number;
  longest: { id: number; label: string; item: number | null; age_s: number } | null;
  heavy: number; untracked: number; // processes over the CPU and age thresholds; those with no tag and no run
}

export interface Heavy {
  machine: string; pid: number; exe: string; cmd: string; cpu: number; elapsed_s: number; user?: string;
  fleetq?: boolean; // runs as (or under) a fleetq job: queued, load-limited, watched, its workspace tracked
  cwd?: string | null; pane?: string | null;
}

export const here = () => hostname().split(".")[0];
const now = () => Math.floor(Date.now() / 1000);

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, source TEXT NOT NULL, ext TEXT, machine TEXT NOT NULL, pid INTEGER,
    label TEXT NOT NULL, item INTEGER, pane TEXT,
    started_at INTEGER NOT NULL, last_beat INTEGER NOT NULL, ended_at INTEGER,
    state TEXT NOT NULL DEFAULT 'running', exit_code INTEGER, note TEXT NOT NULL DEFAULT '',
    UNIQUE (source, ext));
    CREATE INDEX IF NOT EXISTS runs_open ON runs (state, machine);`);
  if (!db.query<{ name: string }, []>("PRAGMA table_info(runs)").all().some((c) => c.name === "also")) db.exec("ALTER TABLE runs ADD COLUMN also TEXT NOT NULL DEFAULT '[]'");
}
const alsoOf = (items: number[]) => JSON.stringify(items.slice(1));

const staleAfter = (db: Database) => Number(getSetting(db, "runs.stale_min") ?? 10) * 60;

/** A stored row as the board shows it: a running run past the heartbeat limit reads as stale. */
function shape({ also, ...r }: any, t: number, staleS: number): Run {
  const rest: number[] = (() => { try { return JSON.parse(also ?? "[]"); } catch { return []; } })();
  return { ...r, items: r.item == null ? [] : [r.item, ...rest.filter((i) => i !== r.item)], state: r.state === "running" && t - r.last_beat > staleS ? "stale" : r.state };
}

/** A run that filled (or freed) the disk shows it: free space at its start and its end, from storage samples. */
function withDisk(db: Database, r: Run, t: number): Run {
  const start = freeAt(db, r.machine, r.started_at), end = freeAt(db, r.machine, r.ended_at ?? t);
  return start == null && end == null ? r : { ...r, disk: { start, end, delta: start != null && end != null ? end - start : null } };
}

/** A command line as stored: redacted the way the process view redacts one, and capped. */
export function cleanLabel(s: string): string {
  return redactArgs(s.replace(/[\x00-\x1f\x7f]/g, " ")).slice(0, 200).trim() || "(no label)";
}

/** The items a pane is working on: every open item it claimed (running first), else the open item it owns that changed last. */
export function paneItems(db: Database, pane: string): number[] {
  const claimed = db.query<{ id: number }, [string]>(
    "SELECT id FROM live_items WHERE status = 'open' AND kind != 'goal' AND claimed_by = ? ORDER BY (run_state = 'running') DESC, updated_at DESC LIMIT 8").all(pane).map((r) => r.id);
  if (claimed.length) return claimed;
  const owned = db.query<{ id: number }, [string]>(
    "SELECT id FROM live_items WHERE status = 'open' AND kind != 'goal' AND owner_pane = ? ORDER BY (run_state = 'running') DESC, updated_at DESC LIMIT 1").get(pane);
  return owned ? [owned.id] : [];
}

const paneOf = (ctx: Ctx) => (ctx.role === "agent" ? ctx.actor.replace(/^[a-z]+:/, "") : null);

export function get(db: Database, id: number, t = now()): Run {
  ensure(db);
  const r = db.query("SELECT * FROM runs WHERE id = ?").get(id);
  if (!r) throw new BoardError(`no run #${id}`, "not_found", "list them: board run list");
  return shape(r, t, staleAfter(db));
}

/** Item ids from a flag: a number, or several separated by commas or spaces. */
export const itemIds = (v: unknown): number[] => (v == null || v === "" ? [] : String(v).split(/[\s,]+/).filter(Boolean).map(Number));

export function start(db: Database, ctx: Ctx, a: { label: string; item?: number | null; also?: number[]; machine?: string | null; pid?: number | null; pane?: string | null; note?: string | null }, t = now()): Run {
  ensure(db);
  const pane = a.pane ?? paneOf(ctx);
  const named = [...new Set([...(a.item != null ? [a.item] : []), ...(a.also ?? [])])];
  for (const i of named) if (!Number.isInteger(i) || !db.query("SELECT 1 FROM live_items WHERE id = ?").get(i)) throw new BoardError(`no item #${i}`, "not_found", "find the id: board search <words>");
  const items = named.length ? named : pane ? paneItems(db, pane) : [];
  const r = db.run("INSERT INTO runs (source, machine, pid, label, item, also, pane, started_at, last_beat, note) VALUES ('pane', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [a.machine || here(), a.pid ?? null, cleanLabel(a.label), items[0] ?? null, alsoOf(items), pane, t, t, a.note ? cleanLabel(a.note) : ""]);
  return get(db, Number(r.lastInsertRowid), t);
}

export function beat(db: Database, id: number, t = now()): Run {
  const r = get(db, id, t);
  if (r.ended_at != null) throw new BoardError(`run #${id} has ended (${r.state})`, "conflict", "start a new one: board run start");
  db.run("UPDATE runs SET last_beat = ? WHERE id = ?", [t, id]);
  return get(db, id, t);
}

export function end(db: Database, ctx: Ctx, id: number, a: { state: string; note?: string | null; exit?: number | null }, t = now()): Run {
  const r = get(db, id, t);
  if (a.state !== "done" && a.state !== "failed") throw new BoardError(`state is done or failed, not ${a.state}`, "invalid", "board run end <id> --state done");
  if (r.source !== "pane" && ctx.role !== "owner") throw new BoardError(`run #${id} comes from ${r.source}; it ends when that does`, "forbidden", "the owner can end it by hand");
  if (r.ended_at != null) return r; // ending twice is a no-op
  db.run("UPDATE runs SET state = ?, ended_at = ?, last_beat = ?, exit_code = ?, note = CASE WHEN ? = '' THEN note ELSE ? END WHERE id = ?",
    [a.state, t, t, a.exit ?? null, a.note ? cleanLabel(a.note) : "", a.note ? cleanLabel(a.note) : "", id]);
  return get(db, id, t);
}

export function list(db: Database, f: { state?: string; machine?: string; item?: number; limit?: number } = {}, t = now()): Run[] {
  ensure(db);
  const staleS = staleAfter(db);
  const want = f.state ?? "open";
  const rows = db.query<any, [number]>("SELECT * FROM runs WHERE ended_at IS NULL OR ended_at > ? ORDER BY ended_at IS NOT NULL, started_at DESC").all(t - 86_400 * 7).map((r) => shape(r, t, staleS));
  // The disk delta (two storage_samples lookups) only for the runs returned: every goal's summary asks for the
  // running runs, and working it out for all of the last week's runs made /api/goals do ~17k lookups a call.
  return rows.filter((r) => (want === "all" || (want === "open" ? r.ended_at == null : r.state === want))
    && (!f.machine || r.machine.toLowerCase() === f.machine.toLowerCase()) && (f.item == null || r.items.includes(f.item))).slice(0, f.limit ?? 500).map((r) => withDisk(db, r, t));
}

/**
 * One adapter pass: each seen run is inserted or heartbeated (its item and label refreshed); a running run
 * of that source on a machine the adapter could read, and not seen, has ended. Machines it couldn't read
 * are left alone, so their runs go stale rather than done.
 */
export function upsert(db: Database, source: Exclude<Source, "pane">, seen: Seen[], read: string[], t = now()) {
  ensure(db);
  const ins = db.prepare("INSERT INTO runs (source, ext, machine, pid, label, item, also, pane, started_at, last_beat) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source, ext) DO UPDATE SET last_beat = excluded.last_beat, label = excluded.label, item = COALESCE(excluded.item, runs.item), also = CASE WHEN excluded.item IS NULL THEN runs.also ELSE excluded.also END, pane = COALESCE(excluded.pane, runs.pane), pid = excluded.pid WHERE runs.ended_at IS NULL");
  const keys = new Set(seen.map((s) => s.ext));
  db.transaction(() => {
    for (const s of seen) ins.run(source, s.ext, s.machine, s.pid, cleanLabel(s.label), s.items[0] ?? null, alsoOf(s.items), s.pane, s.started_at, t);
    const lower = new Set(read.map((m) => m.toLowerCase()));
    for (const r of db.query<{ id: number; ext: string; machine: string }, [string]>("SELECT id, ext, machine FROM runs WHERE source = ? AND ended_at IS NULL").all(source))
      if (!keys.has(r.ext) && lower.has(r.machine.toLowerCase())) db.run("UPDATE runs SET state = 'done', ended_at = ?, note = ? WHERE id = ?", [t, `no longer in ${source === "fleetq" ? "fleetq's running jobs" : "the process list"}`, r.id]);
  })();
}

/** Pane runs that named a pid: heartbeated while that pid is alive on a machine read this pass. */
export function beatPids(db: Database, alive: Map<string, Set<number>>, t = now()) {
  ensure(db);
  for (const r of db.query<{ id: number; machine: string; pid: number }, []>("SELECT id, machine, pid FROM runs WHERE source = 'pane' AND ended_at IS NULL AND pid IS NOT NULL").all()) {
    const pids = [...alive].find(([m]) => m.toLowerCase() === r.machine.toLowerCase())?.[1];
    if (pids?.has(r.pid)) db.run("UPDATE runs SET last_beat = ? WHERE id = ?", [t, r.id]);
  }
}

// ---- adapters (pure: the raw source in, Seen rows out) ----

/** fleetq's running jobs (as procs.tagContext reads them) as runs. */
export function fromFleetq(jobs: { host: string; started_s: number; pane: string | null; label: string | null; id: string }[], itemsOf: (pane: string) => number[]): Seen[] {
  return jobs.map((j) => ({ ext: j.id, machine: j.host, pid: null, label: `fleetq job ${j.id}${j.label ? ` ${j.label}` : ""}`, items: j.pane ? itemsOf(j.pane) : [], pane: j.pane, started_at: j.started_s }));
}

type ProcTag = { item: number | null; source: string; pane: string | null };
interface ProcNode { pid: number; started: number; elapsed_s: number; cpu: number; exe: string; cmd: string; user?: string; cwd?: string | null; tag: ProcTag | null; tags: ProcTag[]; children: ProcNode[] }

/** Long-running processes with their own explicit or path tags to items, as runs with all those items (fleetq and pane tags have their own record). */
export function fromProcesses(hosts: { host: string; roots: ProcNode[] }[], minAgeS: number, skip: Set<string>): Seen[] {
  const out: Seen[] = [];
  const walk = (host: string, ns: ProcNode[]) => { for (const n of ns) {
    const own = n.tags.filter((t) => t.item != null && (t.source === "explicit" || t.source === "path"));
    if (own.length && n.elapsed_s >= minAgeS && !skip.has(`${host.toLowerCase()}:${n.pid}`))
      out.push({ ext: `${host}:${n.pid}:${n.started}`, machine: host, pid: n.pid, label: n.cmd || n.exe, items: own.map((t) => t.item!), pane: n.tag?.pane ?? null, started_at: n.started });
    walk(host, n.children);
  } };
  for (const h of hosts) walk(h.host, h.roots);
  return out;
}

/** Processes over the CPU and age thresholds, and whether each has a tag or sits under a run's pid. */
export function heavy(hosts: { host: string; roots: ProcNode[] }[], runs: Run[], cpu: number, ageS: number): (Heavy & { tracked: boolean })[] {
  const out: (Heavy & { tracked: boolean })[] = [];
  for (const h of hosts) {
    const open = runs.filter((r) => r.ended_at == null && r.pid != null && r.machine.toLowerCase() === h.host.toLowerCase());
    const runPids = new Set(open.map((r) => r.pid!)), fleetqPids = new Set(open.filter((r) => r.source === "fleetq").map((r) => r.pid!));
    const walk = (ns: ProcNode[], underRun: boolean, underFleetq: boolean) => { for (const n of ns) {
      const covered = underRun || runPids.has(n.pid);
      const fq = underFleetq || fleetqPids.has(n.pid) || /(^|\/)fleetq/i.test(n.exe);
      if (n.cpu >= cpu && n.elapsed_s >= ageS) out.push({ machine: h.host, pid: n.pid, exe: n.exe, cmd: n.cmd.slice(0, 160), cpu: n.cpu, elapsed_s: n.elapsed_s, user: n.user, tracked: covered || n.tag?.item != null, fleetq: fq, cwd: n.cwd ?? null, pane: n.tag?.pane ?? n.tags.find((t) => t.pane)?.pane ?? null });
      walk(n.children, covered, fq);
    } };
    walk(h.roots, false, false);
  }
  return out;
}

/** Agents and apps are sessions, not jobs: a heavy one isn't asked to go through fleetq. */
const NOT_A_JOB = /^(claude|codex|opencode|cmux|Cursor|Code|Electron|Google Chrome|Safari|Finder|WindowServer|ssh-agent)$/;
/**
 * Heavy work that doesn't go through fleetq, so it has none of fleetq's queueing, load limits, stall and
 * timeout handling, workspace tracking or owner pane: raw ssh, a local test run, a long git search. Each
 * carries the line that resubmits it through fleetq (text only; the board never runs it).
 */
export function notViaFleetq(list: Heavy[]): (Heavy & { resubmit: string })[] {
  // An app bundle (a path through /Applications or an .app) is an app, whatever its process is called.
  return list.filter((x) => !x.fleetq && killable(x.user, x.cmd) && !NOT_A_JOB.test(x.exe) && !/(^|\s)\/(System\/)?Applications\/|\.app\/Contents\//.test(x.cmd))
    .map((x) => ({ ...x, resubmit: `${x.cwd ? `cd ${x.cwd} && ` : ""}fleetq submit --label pane=${x.pane ?? "<pane>"} -- ${x.cmd}` }));
}

/** The counters per machine, from the run record (and the heavy list): never from fleetq. */
export function machines(runs: Run[], heavyList: (Heavy & { tracked: boolean })[], names: string[], t = now()): MachineRuns[] {
  const keys = new Map<string, string>();
  for (const n of [...names, ...runs.map((r) => r.machine), ...heavyList.map((x) => x.machine)]) if (!keys.has(n.toLowerCase())) keys.set(n.toLowerCase(), n);
  return [...keys].map(([k, machine]) => {
    const open = runs.filter((r) => r.ended_at == null && r.machine.toLowerCase() === k);
    const live = open.filter((r) => r.state === "running");
    const old = [...live].sort((a, b) => a.started_at - b.started_at)[0];
    const hv = heavyList.filter((x) => x.machine.toLowerCase() === k);
    return { machine, running: live.length, stale: open.length - live.length, longest: old ? { id: old.id, label: old.label, item: old.item, age_s: t - old.started_at } : null, heavy: hv.length, untracked: hv.filter((x) => !x.tracked).length };
  });
}

// ---- the latest pass (procs.ts calls adapt after each process read) ----

let lastHeavy: (Heavy & { tracked: boolean })[] = [];
let lastNames: string[] = [];
export const heavyNow = () => lastHeavy;

export function adapt(db: Database, p: { hosts: { host: string; reachable: boolean; roots: ProcNode[] }[]; jobs: Parameters<typeof fromFleetq>[0]; jobsOk: boolean }, t = now()) {
  ensure(db);
  const read = p.hosts.filter((h) => h.reachable);
  if (p.jobsOk) upsert(db, "fleetq", fromFleetq(p.jobs, (pane) => paneItems(db, pane)), [...new Set([...p.jobs.map((j) => j.host), ...read.map((h) => h.host)])], t);
  const alive = new Map<string, Set<number>>();
  for (const h of read) { const s = new Set<number>(); const walk = (ns: ProcNode[]) => { for (const n of ns) { s.add(n.pid); walk(n.children); } }; walk(h.roots); alive.set(h.host, s); }
  beatPids(db, alive, t);
  const paneRuns = list(db, {}, t).filter((r) => r.source === "pane" && r.pid != null).map((r) => `${r.machine.toLowerCase()}:${r.pid}`);
  upsert(db, "process", fromProcesses(read, Number(getSetting(db, "runs.process_min_s") ?? 300), new Set(paneRuns)), read.map((h) => h.host), t);
  lastHeavy = heavy(read, list(db, {}, t), Number(getSetting(db, "runs.heavy_cpu") ?? 80), Number(getSetting(db, "runs.heavy_min") ?? 60) * 60);
  lastNames = p.hosts.map((h) => h.host);
}

/** Open runs per item (Board rows show the count). */
export function countsByItem(db: Database): Record<number, number> {
  const out: Record<number, number> = {};
  for (const r of list(db)) if (r.state === "running") for (const i of r.items) out[i] = (out[i] ?? 0) + 1;
  return out;
}

export function summary(db: Database, f: Parameters<typeof list>[1] = {}) {
  const t = now();
  const runs = list(db, f, t);
  const open = f.state && f.state !== "open" ? list(db, {}, t) : runs;
  // Each untracked heavy process carries the line the owner can run to stop it (text only: the board never runs it).
  const sshOf = (m: string) => Object.entries(CONFIG.hostSsh).find(([k]) => k.toLowerCase() === m.toLowerCase())?.[1] ?? null;
  const untracked = lastHeavy.filter((x) => !x.tracked).map((x) => {
    const local = x.machine.toLowerCase() === here().toLowerCase();
    return killable(x.user, x.cmd) && (local || sshOf(x.machine)) ? { ...x, kill: killLine(x.pid, local, sshOf(x.machine)) } : x;
  });
  return { at: t, stale_after_s: staleAfter(db), runs, machines: machines(open, lastHeavy, lastNames, t), untracked, not_via_fleetq: notViaFleetq(lastHeavy) };
}

// ---- the launcher token (POST /api/runs/*) ----

const tokenFile = () => `${CONFIG.dataDir}/run-token`;
/** The token a launcher on this machine sends as x-chaos-run-token: made once, mode 0600. */
export function ensureToken() {
  const f = tokenFile();
  try {
    if (existsSync(f)) return;
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
    chmodSync(f, 0o600);
  } catch (e) { console.error(`runs: no launcher token (${(e as Error).message}); POST /api/runs/* refuses until it exists`); }
}
function tokenOk(req: Request) {
  const got = req.headers.get("x-chaos-run-token") ?? "";
  if (!got || !existsSync(tokenFile())) return false;
  const want = readFileSync(tokenFile(), "utf8").trim();
  return got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

// ---- commands and routes ----

const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
const ID = { id: { type: "integer", description: "the run id" } };

export const COMMANDS: Command[] = [
  {
    name: "run.start", tool: "run_start", write: true,
    summary: "Record a run you started (any launcher: a shell, nohup, a script, an eval): returns its id. Heartbeat it with run.beat, end it with run.end. The label is stored redacted. A run can serve several items: item is the primary, also the rest. No item: the pane's current ones.",
    props: { label: { type: "string", description: "what it is (a short command summary)" }, item: { type: "integer", description: "the board item it works for (the primary)" }, also: { type: "string", description: "more items it works for, comma-separated (e.g. 166,172)" }, machine: { type: "string", description: "default: this machine" }, pid: { type: "integer", description: "its process id (then it heartbeats itself while that pid lives)" }, pane: { type: "string", description: "default: yours" }, note: { type: "string", description: "e.g. a cost or token budget" } },
    required: ["label"], positional: ["label"],
    run: (db, a, ctx) => ({ run: start(db, ctx, { label: String(a.label), item: num(a.item), also: itemIds(a.also), machine: a.machine ?? null, pid: num(a.pid), pane: a.pane ?? null, note: a.note ?? null }) }),
  },
  {
    name: "run.beat", tool: "run_beat", write: true, summary: "Heartbeat a run (no beat for runs.stale_min minutes reads as stale).",
    props: ID, required: ["id"], positional: ["id"],
    run: (db, a) => ({ run: beat(db, Number(a.id)) }),
  },
  {
    name: "run.end", tool: "run_end", write: true, summary: "End a run: done or failed, with an optional note (cost, tokens, result) and exit code.",
    props: { ...ID, state: { type: "string", enum: ["done", "failed"], description: "done or failed" }, note: { type: "string", description: "e.g. cost or tokens" }, exit: { type: "integer", description: "the exit code" } },
    required: ["id", "state"], positional: ["id"],
    run: (db, a, ctx) => ({ run: end(db, ctx, Number(a.id), { state: String(a.state), note: a.note ?? null, exit: num(a.exit) }) }),
  },
  {
    name: "run.list", tool: "run_list", summary: "The run record: open runs (running and stale) by default, with per-machine counters (running, stale, longest, heavy and untracked heavy processes). Never read from fleetq.",
    props: { state: { type: "string", enum: ["open", "running", "stale", "done", "failed", "all"], description: "default open" }, machine: { type: "string", description: "only this machine" }, item: { type: "integer", description: "only this item" } },
    run: (db, a) => summary(db, { state: a.state, machine: a.machine, item: num(a.item) ?? undefined }),
  },
];

export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  if (url.pathname === "/api/runs" && req.method === "GET") return Response.json(summary(db, { item: num(url.searchParams.get("item")) ?? undefined }));
  const m = /^\/api\/runs\/(start|beat|end)$/.exec(url.pathname);
  if (!m) return null;
  if (req.method !== "POST") return Response.json({ ok: false, error: "POST" }, { status: 405 });
  if (!tokenOk(req)) return Response.json({ ok: false, error: "send this machine's run token as x-chaos-run-token (data.dir/run-token)" }, { status: 401 });
  try {
    const b = (await req.json().catch(() => ({}))) as Record<string, any>;
    const ctx: Ctx = { actor: `launcher:${String(b.pane ?? "http").slice(0, 40)}`, role: "agent" };
    const run = m[1] === "start" ? start(db, ctx, { label: String(b.label ?? ""), item: num(b.item), also: Array.isArray(b.also) ? b.also.map(Number) : itemIds(b.also), machine: b.machine ?? null, pid: num(b.pid), pane: b.pane ?? null, note: b.note ?? null })
      : m[1] === "beat" ? beat(db, Number(b.id)) : end(db, ctx, Number(b.id), { state: String(b.state), note: b.note ?? null, exit: num(b.exit) });
    return Response.json({ ok: true, run });
  } catch (e) {
    const err = e as BoardError;
    return Response.json({ ok: false, error: err.message, fix: err.fix ?? "" }, { status: err.code === "not_found" ? 404 : 400 });
  }
}
