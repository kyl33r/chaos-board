// Processes (docs/processes.md): every process on each machine the board knows (this one, and each host in
// compute.host_ssh), one batched read per host: `ps` for the table and the working directories (lsof on macOS,
// /proc/<pid>/cwd links on Linux). Never a process environment. Each command line is redacted as it is
// parsed (secret-named flag values, key-named assignments, Authorization, tokens), and anything the value-guard still flags
// hides the whole command; the raw text is never kept. The rows become a tree (ppid), noise folds away,
// and each process is tagged to a board item: explicit tags first, then fleetq jobs, a path map and the
// Claude pane that runs it, then inherited from its parent. A poller in the server refreshes every
// procs.poll_s, backs off a host that doesn't answer, and writes the same view as markdown (procs.md_path).
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { exec, hostArgv, reach, RECONNECTED, type Exec } from "./compute";
import { redact } from "./prompt";
import { valueReason } from "./secrets";
import { getSetting } from "./settings";
import { BoardError } from "./store";
import * as probes from "./probes";
import { adapt, heavy, heavyNow, list as runList, notViaFleetq, paneItems, type Heavy, type Run } from "./runs";
import { FOOT_MS, memView, parseFoot, parsePss, parseStats, type MemRaw, type MemView } from "./memory";
import { cacheGet, cachePut } from "./store";
import { GPU_SCRIPT, parseGpu, type GpuRead } from "./gpu";
import * as storage from "./storage";

// ---- shapes ----

export interface Proc {
  pid: number; ppid: number; user: string;
  started: number; // epoch seconds (now − elapsed)
  elapsed_s: number; cpu: number; mem_bytes: number; state: string;
  exe: string; // the executable's base name
  cmd: string; // the command line, redacted
  cwd: string | null; // the working directory, when the host shows it
}
export type TagSource = "explicit" | "fleetq" | "path" | "pane" | "inherited";
/** One item a process works for, and how the board knows: its source and what matched. */
export interface Tag { item: number | null; title: string | null; pane: string | null; source: TagSource; via: string; primary: boolean }
export interface Node extends Proc {
  tags: Tag[]; // every item it works for, the primary first; a process can serve several items
  tag: Tag | null; // tags[0]: the primary
  why?: Why[]; // set on views served by relevance: why this process is shown
  noise: boolean; // folded by default: system processes and short-lived shells with nothing tagged below
  children: Node[];
  total: { count: number; cpu: number; mem_bytes: number }; // this process and everything below it
}
export interface HostProcs {
  host: string; local: boolean; reachable: boolean; error: string | null;
  at: number | null; // when the rows were read (ms)
  procs: Proc[];
  reconnected?: boolean; // the read dropped a stale shared ssh connection and worked on a fresh one
  mem?: MemRaw; // memory categories, PSS and (at most every FOOT_MS on macOS) footprint, from the same read
  gpu?: GpuRead; // what the OS shows an ordinary user of its GPUs (gpu.ts), from the same read
}
export interface HostView extends Omit<HostProcs, "procs" | "mem"> { roots: Node[]; count: number; tagged: number; memory: MemView | null }
/** Why a process counts as relevant to the work: tagged to an item, under an open run, untracked heavy, or a Claude pane's. */
export type Why = "tagged" | "run" | "heavy" | "pane";

// ---- redaction ----

const SECRET_FLAG = /^--?[\w.-]*(token|passw(or)?d|pass|secret|key|auth|credential|cookie|session|bearer)[\w.-]*$/i;
const KEYISH = /(KEY|TOKEN|SECRET|PASS|PASSWORD|AUTH|CRED|COOKIE|SESSION)/i;
const R = "[redacted]";

/** JSON objects in a command line (an inline config can carry an env block with keys) become {…}. */
export function stripJson(s: string): string {
  let out = "", i = 0;
  while (i < s.length) {
    const at = s.indexOf("{", i);
    if (at < 0 || !/^\{\s*"/.test(s.slice(at, at + 4))) { if (at < 0) { out += s.slice(i); break; } out += s.slice(i, at + 1); i = at + 1; continue; }
    let depth = 0, j = at, quoted = false;
    for (; j < s.length; j++) {
      const c = s[j];
      if (quoted) { if (c === "\\") j++; else if (c === '"') quoted = false; continue; }
      if (c === '"') quoted = true; else if (c === "{") depth++; else if (c === "}" && --depth === 0) break;
    }
    out += s.slice(i, at) + "{…}";
    i = j + 1;
  }
  return out;
}

/** One command line with every secret-looking value blanked; a line the value-guard still flags is hidden whole. */
export function redactArgs(args: string): string {
  const words = stripJson(args).split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let next = false, header = false;
  for (const w of words) {
    if (next) { out.push(R); next = false; continue; }
    if (header) { if (w.startsWith("-")) header = false; else { out.push(/^bearer$/i.test(w) || /^basic$/i.test(w) ? w : R); continue; } }
    const flag = /^(--?[\w.-]+)=(.*)$/.exec(w);
    if (flag && SECRET_FLAG.test(flag[1])) { out.push(`${flag[1]}=${R}`); continue; }
    if (SECRET_FLAG.test(w)) { out.push(w); next = true; continue; }
    const env = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w);
    if (env && (KEYISH.test(env[1]) || valueReason(env[2]))) { out.push(`${env[1]}=${R}`); continue; }
    if (/^["']?authorization:?$/i.test(w) || /^["']?authorization:/i.test(w)) { out.push(w.replace(/:.+$/, ":")); header = true; continue; }
    out.push(valueReason(w) ? R : w);
  }
  const s = redact(out.join(" ")).slice(0, 400);
  return valueReason(s) ? "[command hidden: it still looked like it held a secret]" : s;
}

// ---- parsing (one batched read per host) ----

/** Most processes a pass reads the working directory of (lsof, or /proc links): a hard cap on work per pass. */
export const CWD_CAP = 300;
/**
 * The one shell script a host runs: the process table, then working directories, then an end marker (so a
 * read that finished is told apart from one that didn't, whatever the last command's exit code). Working
 * directories are read only for this user's processes outside the system and app bundles, at most CWD_CAP,
 * in one lsof call on macOS or one readlink per pid on Linux. No word splitting, so a zsh login shell runs
 * it the same. Nothing reads an environment. Then memory (#mem: vm_stat and the
 * kernel's pressure level on macOS; /proc/meminfo, PSI and PSS of the 16 biggest processes by RSS on Linux).
 * With `foot`, macOS adds a footprint sample (#foot: one `top` sample, about 4 s), at most every FOOT_MS.
 */
export function script(foot: boolean): string {
  return 'me=$(id -un); t=$(ps -ww -A -o pid=,ppid=,user=,etime=,pcpu=,rss=,state=,args=) || exit 1; echo "#ps"; printf \'%s\\n\' "$t"; echo "#cwd"; ' +
    `p=$(printf '%s\\n' "$t" | awk -v me="$me" '$3 == me && $7 !~ /^Z/ && $8 !~ /^(\\/(System|Applications|Library|usr\\/(libexec|sbin))\\/|\\[)/ { print $1; if (++n >= ${CWD_CAP}) exit }'); ` +
    'if [ -d /proc/self ]; then printf \'%s\\n\' "$p" | while read -r i; do d=$(readlink "/proc/$i/cwd" 2>/dev/null) && echo "$i $d"; done; ' +
    'elif [ -n "$p" ]; then lsof -a -d cwd -p "$(printf \'%s\' "$p" | tr \'\\n\' ,)" -Fpn -n -P 2>/dev/null; fi; ' +
    'echo "#mem"; if [ "$(uname)" = Darwin ]; then vm_stat 2>/dev/null; echo "pressure_level $(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null)"; ' +
    'echo "free_pct $(sysctl -n kern.memorystatus_level 2>/dev/null)"; echo "memsize $(sysctl -n hw.memsize 2>/dev/null)"; ' +
    (foot ? 'echo "#foot"; top -l 1 -o mem -n 16 -stats pid,mem 2>/dev/null; ' : "") +
    'else cat /proc/meminfo 2>/dev/null; [ -r /proc/pressure/memory ] && sed "s/^/psi /" /proc/pressure/memory; ' +
    'printf \'%s\\n\' "$t" | sort -k6 -nr | head -16 | while read -r i _; do v=$(awk \'/^Pss:/ {print $2}\' "/proc/$i/smaps_rollup" 2>/dev/null) && [ -n "$v" ] && echo "pss $i $v"; done; fi; ' +
    GPU_SCRIPT + 'echo "#end"';
}
export const SCRIPT = script(false);

/** ps etime ([[dd-]hh:]mm:ss) in seconds. */
export function etime(s: string): number {
  const [d, rest] = s.includes("-") ? s.split("-") : ["0", s];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(d) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** The script's output: processes (redacted as they are read) with their working directories. */
export function parse(out: string, nowS: number): Proc[] {
  const [psPart, cwdPart = ""] = out.replace(/^#end$[\s\S]*/m, "").replace(/^#mem$[\s\S]*/m, "").split(/^#cwd$/m);
  const cwd = new Map<number, string>();
  let pid = 0;
  for (const l of cwdPart.split("\n")) {
    const lin = /^(\d+) (\/.*)$/.exec(l);
    if (lin) cwd.set(Number(lin[1]), lin[2]);
    else if (l.startsWith("p")) pid = Number(l.slice(1));
    else if (l.startsWith("n/") && pid) cwd.set(pid, l.slice(1));
  }
  const rows: Proc[] = [];
  for (const l of psPart.replace(/^#ps$/m, "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d:-]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
    if (!m) continue;
    const args = m[8].trim();
    const exe = (args.split(/\s+/)[0] ?? "").split("/").pop()!.replace(/^-/, "") || "?";
    const elapsed = etime(m[4]);
    const dir = cwd.get(Number(m[1]));
    rows.push({
      pid: Number(m[1]), ppid: Number(m[2]), user: m[3], started: nowS - elapsed, elapsed_s: elapsed,
      cpu: Number(m[5]), mem_bytes: Number(m[6]) * 1024, state: m[7], exe: valueReason(exe) ? R : exe,
      cmd: redactArgs(args), cwd: dir ? redact(dir) : null,
    });
  }
  return rows;
}

// ---- tags ----

export interface TagRule { host: string | null; pid: number | null; started: number | null; match: string | null; item: number; primary?: boolean; at: number; by: string }
export interface TagContext {
  rules: TagRule[];
  paths: Record<string, number>; // path prefix → item id (procs.path_items)
  panePids: Map<number, string>; // claude pid → pane name (local panes only)
  paneItems: (pane: string) => number[]; // the items a pane is working on, the main one first
  jobs: { host: string; started_s: number; pane: string | null; label: string | null; id: string }[]; // running fleetq jobs
  jobsOk?: boolean; // fleetq answered (its adapter ends runs only then)
  title: (item: number) => string | null;
}

const tagsFile = () => `${CONFIG.dataDir}/proc-tags.json`;
export function loadRules(file = tagsFile()): TagRule[] {
  try { return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).tags ?? []) : []; } catch { return []; }
}
function saveRules(rules: TagRule[], file = tagsFile()) {
  writeAtomic(file, `${JSON.stringify({ tags: rules }, null, 2)}\n`);
}
function writeAtomic(path: string, text: string) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

const FLEETQ_RUNNER = /^fleetq/;
const longestPrefix = (paths: Record<string, number>, dir: string | null) => {
  if (!dir) return null;
  let best: [string, number] | null = null;
  for (const [p, item] of Object.entries(paths)) if ((dir === p || dir.startsWith(p.endsWith("/") ? p : `${p}/`)) && (!best || p.length > best[0].length)) best = [p, item];
  return best;
};

/**
 * A process's own tags (not inherited): every explicit rule that matches it, then its fleetq job's pane
 * items, the path map, the Claude pane's items. One tag per item (the first source wins). The primary is an
 * explicit rule marked primary, else the first. A pane with no item is kept only when nothing names an item.
 */
export function ownTags(p: Proc, parent: Proc | undefined, host: string, local: boolean, c: TagContext): Tag[] {
  const out: Tag[] = [];
  const add = (item: number | null, source: TagSource, via: string, pane: string | null = null, primary = false) => {
    if (item != null && out.some((t) => t.item === item)) return;
    out.push({ item, title: item == null ? null : c.title(item), pane, source, via, primary });
  };
  const paneTags = (pane: string, source: TagSource, via: string) => {
    const items = c.paneItems(pane);
    if (!items.length) add(null, source, via, pane);
    for (const i of items) add(i, source, via, pane);
  };
  for (const r of c.rules) {
    if (r.host && r.host !== host) continue;
    if (r.pid != null && r.pid === p.pid && (r.started == null || Math.abs(r.started - p.started) < 120)) add(r.item, "explicit", `pid ${p.pid}`, null, !!r.primary);
    else if (r.match && r.pid == null && p.cmd.toLowerCase().includes(r.match.toLowerCase())) add(r.item, "explicit", `"${r.match}"`, null, !!r.primary);
  }
  if (parent && FLEETQ_RUNNER.test(parent.exe)) {
    const job = c.jobs.find((j) => j.host === host && Math.abs(j.started_s - p.started) <= 3);
    if (job) { if (job.pane) paneTags(job.pane, "fleetq", `job ${job.id}`); else add(null, "fleetq", `job ${job.id}`); }
  }
  const path = longestPrefix(c.paths, p.cwd);
  if (path) add(path[1], "path", path[0]);
  if (local) {
    const pane = c.panePids.get(p.pid);
    if (pane) paneTags(pane, "pane", `pane ${pane}`);
  }
  const named = out.filter((t) => t.item != null);
  const tags = named.length ? named : out.slice(0, 1);
  const first = Math.max(0, tags.findIndex((t) => t.primary));
  return tags.length ? [tags[first], ...tags.filter((_, i) => i !== first)].map((t, i) => ({ ...t, primary: i === 0 })) : [];
}

// ---- the tree ----

const SYSTEM_USER = (u: string) => u === "root" || u.startsWith("_") || u === "daemon" || u === "nobody";
const SHELL = /^(sh|bash|zsh|dash|fish|login)$/;

/** Processes as a tree (by ppid), each tagged (its own tag, else its nearest tagged ancestor's), with subtree totals. */
export function buildTree(procs: Proc[], host: string, local: boolean, c: TagContext): Node[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const nodes = new Map<number, Node>(procs.map((p) => [p.pid, { ...p, tags: [], tag: null, noise: false, children: [], total: { count: 1, cpu: p.cpu, mem_bytes: p.mem_bytes } }]));
  const roots: Node[] = [];
  for (const n of nodes.values()) {
    const parent = n.ppid !== n.pid ? nodes.get(n.ppid) : undefined;
    if (parent) parent.children.push(n); else roots.push(n);
  }
  const below = new Map<number, boolean>(); // a tagged process at or under this one
  // Its own tags first, then every item its ancestors carry (marked inherited, the original source and pid in
  // `via`): a worker under an eval launched for three items serves all three.
  const visit = (n: Node, from: Tag[]) => {
    const own = ownTags(n, byPid.get(n.ppid), host, local, c);
    const all = [...own, ...from.filter((t) => !own.some((o) => o.item === t.item))];
    const named = all.filter((t) => t.item != null);
    n.tags = (named.length ? named : all.slice(0, 1)).map((t, i) => ({ ...t, primary: i === 0 }));
    n.tag = n.tags[0] ?? null;
    const pass = n.tags.map((t) => (t.source === "inherited" ? t : { ...t, source: "inherited" as const, via: `pid ${n.pid}: ${t.source} ${t.via}` }));
    n.children.sort((x, y) => x.pid - y.pid);
    for (const k of n.children) {
      visit(k, pass);
      n.total.count += k.total.count; n.total.cpu += k.total.cpu; n.total.mem_bytes += k.total.mem_bytes;
    }
    below.set(n.pid, !!n.tag || n.children.some((k) => below.get(k.pid)));
    // init/launchd (pid 0 and 1) always fold, so their children are the roots; other system processes and
    // short-lived shells fold unless something under them is tagged.
    n.noise = n.pid <= 1 || (!below.get(n.pid) && (SYSTEM_USER(n.user) || (SHELL.test(n.exe) && n.elapsed_s < 10 && !n.children.length)));
  };
  roots.sort((x, y) => x.pid - y.pid);
  for (const r of roots) visit(r, []);
  return roots;
}

const walk = (ns: Node[], f: (n: Node) => void) => { for (const n of ns) { f(n); walk(n.children, f); } };
export const flatten = (ns: Node[]) => { const out: Node[] = []; walk(ns, (n) => out.push(n)); return out; };

// ---- collection and the poller ----

export interface Target { host: string; local: boolean; argv: string[]; footArgv?: string[]; diskArgv?: string[] }
/** This machine, then each host in compute.host_ssh (reached with compute.host_probe). */
export function targets(cfg: Pick<typeof CONFIG, "hostProbe" | "hostSsh"> = CONFIG): Target[] {
  const here = hostname().split(".")[0];
  const FOOT = script(true);
  const out: Target[] = [{ host: here, local: true, argv: ["/bin/sh", "-c", SCRIPT], footArgv: ["/bin/sh", "-c", FOOT], diskArgv: ["/bin/sh", "-c", storage.DISK_SCRIPT] }];
  for (const [host, target] of Object.entries(cfg.hostSsh ?? {})) if (cfg.hostProbe?.length) out.push({ host, local: false, argv: hostArgv(cfg.hostProbe, target, SCRIPT), footArgv: hostArgv(cfg.hostProbe, target, FOOT), diskArgv: hostArgv(cfg.hostProbe, target, storage.DISK_SCRIPT) });
  return out;
}

export async function collect(t: Target, run: Exec = exec, now = Date.now(), foot = false): Promise<HostProcs> {
  const { out, reconnected } = await reach(foot && t.footArgv ? t.footArgv : t.argv, t.local ? 10_000 : 15_000, run);
  if (out == null || !out.includes("#ps") || !/^#end$/m.test(out)) return { host: t.host, local: t.local, reachable: false, error: t.local ? "ps failed" : "ssh did not answer", at: null, procs: [] };
  return { host: t.host, local: t.local, reachable: true, error: null, at: now, procs: parse(out, Math.floor(now / 1000)), mem: memRaw(out, now), gpu: parseGpu(out.split(/^#gpu$/m)[1]?.split(/^#end$/m)[0] ?? ""), ...(reconnected ? { reconnected } : {}) };
}

/** The #mem and #foot sections of a read (memory.ts parses them). */
export function memRaw(out: string, now: number): MemRaw {
  const body = out.replace(/^#end$[\s\S]*/m, "");
  const [, memAll = ""] = body.split(/^#mem$/m);
  const mem = memAll.split(/^#gpu$/m)[0];
  const [stats, foot] = mem.split(/^#foot$/m);
  const f = foot == null ? null : parseFoot(foot);
  const pss = parsePss(stats);
  return { stats: parseStats(stats), foot: f && f.size ? Object.fromEntries(f) : null, foot_at: f && f.size ? now : null, pss: pss.size ? Object.fromEntries(pss) : null };
}

/** Seconds until a host is read again: the interval, doubled per miss in a row, at most 10 minutes. */
export const backoff = (pollS: number, misses: number) => Math.min(pollS * 2 ** Math.min(misses, 6), 600);

interface Slot { last: HostProcs | null; misses: number; at: number; footAt?: number; diskAt?: number }
const slots = new Map<string, Slot>();
let timer: ReturnType<typeof setInterval> | null = null;
let watchedAt = 0;
/** A page that shows processes or runs asked for them (the Compute page polls while it's open). */
export const noteWatch = (t = Date.now()): Promise<unknown> => {
  if (t - watchedAt > 10_000) probes.notePage(t); // for the CLI's view of on-demand reads; at most every 10 s
  const woke = t - watchedAt >= WATCH_MS;
  watchedAt = t;
  // A page opened after an idle spell: read now at the page's cadence, so it opens on fresh times.
  return woke && timer && pollDb ? pass(pollDb) : Promise.resolve();
};
let pollDb: Database | null = null, inflight: Promise<unknown> | null = null;
/** The poller's pass, one at a time: a page waking it joins the pass under way instead of reading twice. */
const pass = (db: Database) => (inflight ??= pollOnce(db).catch(() => {}).finally(() => { inflight = null; }));
const WATCH_MS = 60_000;
const CADENCE_WHY = { watched: "page open", "run open": "run active", idle: "idle: no page open, no run" } as const;

/**
 * The read interval now: procs.poll_s while someone is watching (a Compute page asked within a minute) or a
 * run is open, else procs.idle_poll_s (0 = no reads while idle). null: don't read.
 */
export function cadence(db: Database, now = Date.now()): { s: number | null; why: "watched" | "run open" | "idle" } {
  const fast = Number(getSetting(db, "procs.poll_s") ?? 30);
  if (now - watchedAt < WATCH_MS) return { s: fast || null, why: "watched" };
  if (runList(db).some((r) => r.state === "running")) return { s: fast || null, why: "run open" };
  const idle = Number(getSetting(db, "procs.idle_poll_s") ?? 300);
  return { s: idle ? Math.max(idle, fast) : null, why: "idle" };
}

/** One pass: each host whose turn it is is read again; an unreachable one keeps its last error, not stale rows. Nothing else runs when no host was due. */
let lastCadence = "";
export async function pollOnce(db: Database, run: Exec = exec, now = Date.now(), ts = targets()) {
  const c = cadence(db, now);
  const everyS = c.s;
  // The cadence changed (a page opened, the last run ended): every machine's next read moves now.
  if (`${everyS}|${c.why}` !== lastCadence) {
    lastCadence = `${everyS}|${c.why}`;
    probes.reschedule(db, "process", (p) => {
      const s = slots.get(p.host);
      return everyS == null ? { cadence_s: null, why: "paused while idle (procs.idle_poll_s 0)", next_at: null }
        : { cadence_s: everyS, why: s?.misses ? `backing off (${s.misses} missed)` : CADENCE_WHY[c.why], next_at: (s?.at ?? p.at) + backoff(everyS, s?.misses ?? 0) * 1000 };
    });
  }
  if (everyS == null) return false;
  let read = 0;
  await Promise.all(ts.map(async (t) => {
    const s = slots.get(t.host) ?? { last: null, misses: 0, at: 0 };
    if (now < s.at + backoff(everyS, s.misses) * 1000) return;
    read++;
    // Footprint (macOS) costs a `top` sample: at most every procs.footprint_s (0: never); between, the last one is kept.
    const footS = Number(getSetting(db, "procs.footprint_s") ?? 0);
    const foot = footS > 0 && now - (s.footAt ?? -Infinity) >= footS * 1000;
    const prev = s.last?.mem;
    const r = await collect(t, run, now, foot);
    if (foot && r.reachable) s.footAt = now;
    if (r.mem && !r.mem.foot && prev?.foot) r.mem = { ...r.mem, foot: prev.foot, foot_at: prev.foot_at };
    // Disks (storage.ts): a second, cheap read at most every storage.probe_s; folder scans never run here.
    if (r.reachable && t.diskArgv && storage.probeDue(db, s.diskAt, now)) {
      s.diskAt = now;
      const d = await storage.probe(db, t.host, t.diskArgv, t.local, run, now).catch(() => null);
      if (d) storage.scanIfDue(db, t.host, d, now);
    }
    s.misses = r.reachable ? 0 : s.misses + 1;
    s.last = r;
    s.at = now;
    slots.set(t.host, s);
    probes.record({ kind: "process", host: t.host, at: now, ok: r.reachable, error: r.error, cadence_s: everyS, why: (s.misses ? `backing off (${s.misses} missed)` : CADENCE_WHY[c.why]) + (r.reconnected ? `; ${RECONNECTED}` : ""), next_at: now + backoff(everyS, s.misses) * 1000 }, db);
  }));
  if (read) afterPass(db);
  return read > 0;
}

export function startPoller(db: Database) {
  if (timer || getSetting(db, "procs.poll_s") === 0) return;
  pollDb = db;
  const tick = () => pass(db);
  tick();
  timer = setInterval(tick, 5_000); // each host keeps its own schedule; this only checks whose turn it is
}
export function stopPoller() { if (timer) clearInterval(timer); timer = null; pollDb = null; slots.clear(); counts = {}; views = null; version = 0; watchedAt = 0; lastCadence = ""; }

/** The current rows per host: the poller's, or a fresh read when it isn't running (the CLI). */
async function current(db: Database, run: Exec = exec): Promise<HostProcs[]> {
  const ts = targets();
  if (timer && ts.every((t) => slots.get(t.host)?.last)) return ts.map((t) => slots.get(t.host)!.last!);
  return Promise.all(ts.map((t) => collect(t, run)));
}

// ---- the board's side ----

export function tagContext(db: Database, rules = loadRules()): TagContext {
  const panes = db.query<{ name: string; pid: number | null }, []>("SELECT name, pid FROM panes WHERE state != 'gone' AND pid IS NOT NULL").all();
  const title = db.query<{ title: string }, [number]>("SELECT title FROM live_items WHERE id = ?");

  let jobs: TagContext["jobs"] = [], jobsOk = false;
  try {
    const r = Bun.spawnSync(["fleetq", "--json", "jobs"], { stdout: "pipe", stderr: "ignore" });
    const q = JSON.parse(r.stdout.toString() || "{}");
    jobsOk = r.exitCode === 0 && Array.isArray(q.jobs);
    probes.record({ kind: "fleetq", host: probes.here(), at: Date.now(), ok: jobsOk, error: jobsOk ? null : "fleetq --json jobs failed", cadence_s: 5, why: "each Compute page poll", next_at: null }, db);
    jobs = (q.jobs ?? []).map((x: any) => x.job ?? x).filter((j: any) => j.state === "running" && j.started_at_ms).map((j: any) => {
      const labels: string[] = j.labels ?? [];
      return { host: j.host, started_s: Math.floor(j.started_at_ms / 1000), id: String(j.id).slice(0, 8), pane: labels.find((l) => l.startsWith("pane="))?.slice(5) ?? null, label: labels.join(",") || null };
    });
  } catch {}
  return {
    rules,
    paths: Object.fromEntries(Object.entries((getSetting(db, "procs.path_items") as Record<string, string>) ?? {}).map(([k, v]) => [k, Number(v)]).filter(([, v]) => Number.isInteger(v))),
    panePids: new Map(panes.map((p) => [p.pid!, p.name])),
    paneItems: (pane) => paneItems(db, pane),
    jobs, jobsOk,
    title: (item) => title.get(item)?.title ?? null,
  };
}

export function view(db: Database, hosts: HostProcs[], c = tagContext(db)): HostView[] {
  const runs = runList(db);
  const footS = Number(getSetting(db, "procs.footprint_s") ?? 0);
  const o = { k: TOP_K, heavyBytes: Number(getSetting(db, "runs.heavy_mem_mb") ?? 2048) * 1024 ** 2, footMaxAgeMs: 2 * (footS || FOOT_MS / 1000) * 1000 };
  return hosts.map(({ procs, mem, ...h }) => {
    const roots = buildTree(procs, h.host, h.local, c);
    const all = flatten(roots);
    const memory = mem && h.reachable ? memView({ host: h.host, roots, ...mem }, runs, o) : null;
    return { ...h, roots, count: all.length, tagged: all.filter((n) => n.tag?.item != null).length, memory };
  });
}

/** Rows in each host's top-k tables, CPU (compute.ts) and memory alike. */
export const TOP_K = 8;
/** Each machine's memory from the poller's last pass, kept across processes (the CLI reads it from the cache). */
export function memoryByHost(): Record<string, MemView> {
  if (views) return Object.fromEntries(views.filter((v) => v.memory).map((v) => [v.host.toLowerCase(), v.memory!]));
  return cacheGet<Record<string, MemView>>("procs:memory", 3600) ?? {};
}

/** One configured service (compute.services) as found on one machine: how many processes match, their CPU and memory, the oldest's age. */
export interface ServiceHit { name: string; expected: boolean; count: number; cpu: number; mem_bytes: number; elapsed_s: number | null; pids: number[] }
/** What the poller knows of a machine beyond memory and GPU: is it reachable, how many processes, which services run. */
export interface MachineProcs { host: string; local: boolean; reachable: boolean; error: string | null; at: number | null; processes: number; services: ServiceHit[] }

/** Split "name@m1,m2" into the service name and the machines it is expected on (lower case). */
export function serviceSpec(label: string): { name: string; on: string[] } {
  const at = label.lastIndexOf("@");
  return at > 0 ? { name: label.slice(0, at).trim(), on: label.slice(at + 1).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean) } : { name: label.trim(), on: [] };
}

/** Each host's services from its process tree: a service shows where it runs, and where it is expected (then down when nothing matches). Pure. */
export function machineProcs(vs: Pick<HostView, "host" | "local" | "reachable" | "error" | "at" | "roots">[], specs: { label: string; pattern: string }[]): MachineProcs[] {
  const compiled = specs.flatMap((x) => { try { return [{ ...serviceSpec(x.label), re: new RegExp(x.pattern) }]; } catch { return []; } });
  return vs.map((v) => {
    const all = v.reachable ? flatten(v.roots) : [];
    const services = compiled.flatMap((c): ServiceHit[] => {
      const ns = all.filter((n) => c.re.test(n.cmd));
      const expected = c.on.includes(v.host.toLowerCase());
      if (!ns.length && !expected) return [];
      return [{ name: c.name, expected, count: ns.length, cpu: ns.reduce((a, n) => a + n.cpu, 0), mem_bytes: ns.reduce((a, n) => a + n.mem_bytes, 0), elapsed_s: ns.length ? Math.max(...ns.map((n) => n.elapsed_s)) : null, pids: ns.map((n) => n.pid).slice(0, 8) }];
    });
    return { host: v.host, local: v.local, reachable: v.reachable, error: v.error, at: v.at, processes: all.length, services };
  });
}
/** Each machine the poller reads, by lower-case name (the CLI reads it from the cache). */
export function machinesByHost(): Record<string, MachineProcs> {
  if (views) return Object.fromEntries(machineProcs(views, CONFIG.services ?? []).map((m) => [m.host.toLowerCase(), m]));
  return cacheGet<Record<string, MachineProcs>>("procs:machines", 3600) ?? {};
}

/** The pane a process on a machine belongs to, from the poller's last pass (null when unknown). */
export function paneOfPid(host: string, pid: number): string | null {
  const v = views?.find((x) => x.host.toLowerCase() === host.toLowerCase());
  if (!v) return null;
  const n = flatten(v.roots).find((x) => x.pid === pid);
  return n ? (n.tag?.pane ?? n.tags.find((t) => t.pane)?.pane ?? null) : null;
}

/** Each machine's GPU read from the poller's last pass, by lower-case name (the CLI reads it from the cache). */
export function gpuByHost(): Record<string, GpuRead> {
  if (views) return Object.fromEntries(views.filter((v) => v.gpu).map((v) => [v.host.toLowerCase(), v.gpu!]));
  return cacheGet<Record<string, GpuRead>>("procs:gpu", 3600) ?? {};
}

/** Running processes per item, from the poller's last pass (Board rows show the count). */
let counts: Record<number, number> = {};
/** The poller's last views and a counter that moves when they change (the page's ETag). */
let views: HostView[] | null = null, version = 0;
export const countsByItem = () => counts;

// ---- relevance: what the work needs to see ----

/**
 * The owner's items: open needs-you items, open items no pane owns, and items carrying a procs.my_tags tag
 * (or one of its phases, `<tag>-p<N>`). The page's "my items" scope.
 */
export function myItems(db: Database): Set<number> {
  const tags = ((getSetting(db, "procs.my_tags") as string[] | null) ?? []).filter(Boolean);
  const ids = db.query<{ id: number }, []>("SELECT id FROM live_items WHERE status = 'open' AND kind != 'goal' AND (needs_you = 1 OR COALESCE(owner_pane, '') = '')").all().map((r) => r.id);
  for (const t of tags)
    ids.push(...db.query<{ id: number }, [string, string]>("SELECT i.id FROM live_items i JOIN item_tags it ON it.item_id = i.id JOIN tags g ON g.id = it.tag_id WHERE i.status = 'open' AND (g.name = ? OR g.name LIKE ? || '-p%')").all(t, t).map((r) => r.id));
  return new Set(ids);
}

const inScope = (mine: Set<number> | null, items: (number | null)[]) => mine == null || items.some((i) => i != null && mine.has(i));

/**
 * Each machine's tree cut down to the processes the work needs: tagged to an item in scope (any source,
 * inherited too), under an open run in scope, untracked heavy, or a Claude pane's. A hidden process's
 * relevant children move up to its nearest shown ancestor. `other` counts the hidden ones.
 */
export function relevant(hosts: HostView[], runs: Run[], untracked: Heavy[], mine: Set<number> | null): (HostView & { shown: number; other: number })[] {
  return hosts.map((h) => {
    const key = h.host.toLowerCase();
    const runPids = new Set(runs.filter((r) => r.ended_at == null && r.pid != null && r.machine.toLowerCase() === key && (r.items.length === 0 || inScope(mine, r.items))).map((r) => r.pid!));
    const heavyPids = new Set(untracked.filter((x) => x.machine.toLowerCase() === key).map((x) => x.pid));
    let shown = 0;
    const prune = (n: Node, underRun: boolean): Node[] => {
      const run = underRun || runPids.has(n.pid);
      const why: Why[] = [];
      if (n.tags.some((t) => t.item != null && inScope(mine, [t.item]))) why.push("tagged");
      if (run) why.push("run");
      if (heavyPids.has(n.pid)) why.push("heavy");
      if (n.tags.some((t) => t.pane)) why.push("pane");
      const kids = n.children.flatMap((k) => prune(k, run));
      if (!why.length) return kids;
      shown++;
      return [{ ...n, why, children: kids }];
    };
    const roots = h.reachable ? h.roots.flatMap((r) => prune(r, false)) : [];
    return { ...h, roots, shown, other: h.reachable ? h.count - shown : 0 };
  });
}

/** One item across the machines: processes (and how many name it primary) and CPU per machine, and its open runs. */
export interface ItemRow {
  item: number; title: string | null; mine: boolean;
  machines: Record<string, { procs: number; primary: number; cpu: number }>;
  procs: number; cpu: number; runs: number;
}

/** The items × machines summary over the full views (every tag counts; CPU is each process's own, so nothing is counted twice). */
export function byItem(hosts: HostView[], runs: Run[], mine: Set<number> | null, title: (i: number) => string | null, mineAll = mine): ItemRow[] {
  const rows = new Map<number, ItemRow>();
  const row = (i: number) => rows.get(i) ?? rows.set(i, { item: i, title: title(i), mine: !!mineAll?.has(i), machines: {}, procs: 0, cpu: 0, runs: 0 }).get(i)!;
  for (const h of hosts) for (const n of flatten(h.roots)) for (const t of n.tags) {
    if (t.item == null || !inScope(mine, [t.item])) continue;
    const r = row(t.item), m = (r.machines[h.host] ??= { procs: 0, primary: 0, cpu: 0 });
    m.procs++; m.cpu += n.cpu; r.procs++; r.cpu += n.cpu;
    if (t.primary) m.primary++;
  }
  for (const run of runs) if (run.ended_at == null) for (const i of run.items) if (inScope(mine, [i])) row(i).runs++;
  return [...rows.values()].sort((a, b) => Number(b.mine) - Number(a.mine) || b.cpu - a.cpu || b.procs - a.procs || a.item - b.item);
}

// ---- markdown (procs.md_path; the same text as `chaos procs --md`) ----

const ago = (s: number) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
const mb = (b: number) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)}G` : `${Math.round(b / 2 ** 20)}M`);
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/`/g, "'");
const chips = (tags: Tag[]) => tags.filter((t) => t.item != null).map((t) => `${t.primary ? "**" : ""}#${t.item}${t.primary ? "**" : ""} (${cell(`${t.source} ${t.via}`)})`).join(", ");

/**
 * Items first: the items × machines matrix, then each item's processes (those tagged to it themselves, with
 * their subtree's totals), then untracked heavy, panes with no item, and a line per machine. Relevant
 * processes only, every item.
 */
export function markdown(views: HostView[], at = Date.now(), untracked: Heavy[] = [], runs: Run[] = [], reads: probes.Probe[] = [], notFleetq: (Heavy & { resubmit: string })[] = []): string {
  const lines = [`# Processes`, "", `Generated ${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC by the board. Commands are redacted. Only processes the work needs: tagged to an item, under an open run, untracked heavy, or a Claude pane's (\`chaos procs --show all\` lists every one). **#N** is a process's primary item.`, ""];
  const items = byItem(views, runs, null, (i) => flatten(views.flatMap((h) => h.roots)).flatMap((n) => n.tags).find((t) => t.item === i)?.title ?? null);
  const hosts = views.map((h) => h.host);
  if (items.length) {
    lines.push("## Items × machines", "", `| item | ${hosts.map(cell).join(" | ")} | runs |`, `| --- | ${hosts.map(() => "---").join(" | ")} | --- |`);
    for (const r of items) lines.push(`| #${r.item} ${cell(r.title ?? "")} | ${hosts.map((m) => r.machines[m]?.procs ?? "·").join(" | ")} | ${r.runs || "·"} |`);
    lines.push("", "## By item", "");
    for (const r of items) {
      const on = Object.keys(r.machines);
      lines.push(`### #${r.item} ${cell(r.title ?? "")}`.trim(), "", `${r.procs} process${r.procs === 1 ? "" : "es"} on ${on.length} machine${on.length === 1 ? "" : "s"}, ${r.cpu.toFixed(1)}% CPU, ${r.runs} open run${r.runs === 1 ? "" : "s"}.`, "");
      const own = views.flatMap((h) => flatten(h.roots).filter((n) => n.tags.some((t) => t.item === r.item && t.source !== "inherited")).map((n) => [h.host, n] as const));
      if (own.length) {
        lines.push("| machine | pid | elapsed | cpu | mem | procs | command | items |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
        for (const [m, n] of own) lines.push(`| ${cell(m)} | ${n.pid} | ${ago(n.elapsed_s)} | ${n.total.cpu.toFixed(1)} | ${mb(n.total.mem_bytes)} | ${n.total.count} | \`${cell(n.cmd.slice(0, 160))}\` | ${chips(n.tags)} |`);
        lines.push("");
      }
    }
  }
  if (untracked.length) {
    lines.push(`## Untracked heavy (${untracked.length})`, "", "Busy for a long time with no run and no tag. Record it (`board run start --item N --machine M --pid P -- <label>`) or tag it (`board proc tag <pid> <item>`).", "", "| machine | pid | elapsed | cpu | command |", "| --- | --- | --- | --- | --- |");
    for (const x of untracked) lines.push(`| ${cell(x.machine)} | ${x.pid} | ${ago(x.elapsed_s)} | ${x.cpu.toFixed(1)} | \`${cell(x.cmd)}\` |`);
    lines.push("");
  }
  if (notFleetq.length) {
    lines.push(`## Not via fleetq (${notFleetq.length})`, "", "Heavy work that skipped fleetq, so it has no queue, load limit, stall or timeout handling, workspace tracking or owner pane. The line resubmits it; the board never runs it.", "", "| machine | pid | elapsed | cpu | resubmit |", "| --- | --- | --- | --- | --- |");
    for (const x of notFleetq) lines.push(`| ${cell(x.machine)} | ${x.pid} | ${ago(x.elapsed_s)} | ${x.cpu.toFixed(1)} | \`${cell(x.resubmit)}\` |`);
    lines.push("");
  }
  const panes = views.flatMap((h) => flatten(h.roots).filter((n) => n.tag?.source === "pane" && n.tag.item == null).map((n) => [h.host, n] as const));
  if (panes.length) {
    lines.push(`## Claude panes with no item (${panes.length})`, "", "| machine | pane | pid | elapsed | procs | cpu |", "| --- | --- | --- | --- | --- | --- |");
    for (const [m, n] of panes) lines.push(`| ${cell(m)} | ${cell(n.tag!.pane ?? "")} | ${n.pid} | ${ago(n.elapsed_s)} | ${n.total.count} | ${n.total.cpu.toFixed(1)} |`);
    lines.push("");
  }
  const rel = relevant(views, runs, untracked, null);
  lines.push("## Machines", "", "| machine | read | processes | shown here | other |", "| --- | --- | --- | --- | --- |");
  for (const h of rel) lines.push(h.reachable
    ? `| ${cell(h.host)}${h.local ? " (this machine)" : ""} | ${h.at ? ago(Math.round((at - h.at) / 1000)) : "?"} ago | ${h.count} | ${h.shown} | ${h.other} |`
    : `| ${cell(h.host)} | **unreachable:** ${cell(h.error ?? "no answer")} | | | |`);
  lines.push("");
  if (reads.length) {
    lines.push("## Probe times", "", `As of ${new Date(at).toTimeString().slice(0, 8)}. The Compute page counts down live.`, "");
    for (const h of [...new Set(reads.map((p) => p.host))]) lines.push(`- **${cell(h)}**: ${reads.filter((p) => p.host === h).map((p) => cell(probes.line(p, at))).join("; ")}`);
    lines.push("");
  }
  return lines.join("\n");
}

export function mdPath(db: Database) {
  const p = String(getSetting(db, "procs.md_path") ?? "PROCESSES.md");
  return p ? (p.startsWith("/") ? p : `${CONFIG.dataDir}/${p}`) : null;
}
/** After a pass: the per-item counts for Board rows, and the markdown file. */
function afterPass(db: Database) {
  const last = [...slots.values()].map((s) => s.last).filter((x): x is HostProcs => !!x);
  if (!last.length) return;
  const c = tagContext(db);
  const vs = view(db, last, c);
  adapt(db, { hosts: vs, jobs: c.jobs, jobsOk: !!c.jobsOk });
  const next: Record<number, number> = {};
  for (const h of vs) for (const n of flatten(h.roots)) for (const t of n.tags) if (t.item != null) next[t.item] = (next[t.item] ?? 0) + 1;
  counts = next;
  views = vs; version++;
  cachePut("procs:memory", memoryByHost());
  cachePut("procs:gpu", gpuByHost());
  cachePut("procs:machines", machinesByHost());
  const path = mdPath(db);
  if (path) writeAtomic(path, markdown(vs, Date.now(), heavyNow().filter((x) => !x.tracked), runList(db), probes.view(db), notViaFleetq(heavyNow())));
}

/** The answer for a page or the CLI: relevant processes (or every one) for my items (or all), and the items × machines summary. */
/** Commands that run several at once by nature: shells, agent sessions, waits, pagers, ssh masters. */
const MANY_OK = /^(-?(\S*\/)?(zsh|bash|sh|fish)( -[il]+)?|(\S*\/)?(claude|login|tmux|sleep|tail|cat|caffeinate)\b.*|ssh: .*\[mux\]|<defunct>)$/;
const AGENT = /(^|\/)(claude|ccd-cli\/\S+)( |$)/;
const DUP_MIN_S = 60;

/**
 * The same command line running more than once on a host (overlapping runs of one job). Only work counts: a
 * process tied to an item (any tag) that has run DUP_MIN_S or more. A re-exec (its parent's command line)
 * counts once; an agent session's own servers (its direct children: MCP servers), shells and waits don't count.
 */
export function duplicates(hosts: HostView[]): { host: string; cmd: string; pids: number[] }[] {
  const out: { host: string; cmd: string; pids: number[] }[] = [];
  for (const h of hosts) {
    const by = new Map<string, number[]>();
    const walk = (n: Node, parentCmd: string | null) => {
      const cmd = n.cmd.trim();
      const work = !n.noise && n.tags.length > 0 && n.elapsed_s >= DUP_MIN_S && !(parentCmd && AGENT.test(parentCmd));
      if (work && cmd && cmd !== parentCmd && !MANY_OK.test(cmd)) by.set(cmd, [...(by.get(cmd) ?? []), n.pid]);
      for (const k of n.children) walk(k, cmd);
    };
    for (const r of h.roots) walk(r, null);
    for (const [cmd, pids] of by) if (pids.length > 1) out.push({ host: h.host, cmd, pids: pids.sort((a, b) => a - b) });
  }
  return out;
}

export function answer(db: Database, hosts: HostView[], o: { show?: string; scope?: string; item?: number | null }) {
  const runs = runList(db);
  const untracked = heavy(hosts.filter((h) => h.reachable), runs, Number(getSetting(db, "runs.heavy_cpu") ?? 80), Number(getSetting(db, "runs.heavy_min") ?? 60) * 60).filter((x) => !x.tracked);
  const all = myItems(db);
  const mine = o.scope === "mine" ? all : null;
  const title = db.query<{ title: string }, [number]>("SELECT title FROM live_items WHERE id = ?");
  const items = byItem(hosts, runs, mine, (i) => title.get(i)?.title ?? null, all);
  const rel = relevant(hosts, runs, untracked, mine);
  const ps = probes.view(db);
  const withProbes = <T extends { host: string }>(h: T) => { const reads = probes.forHost(ps, h.host); return { ...h, ...probes.fields(reads.find((p) => p.kind === "process")), reads }; };
  const out = (o.show === "all" ? hosts.map((h, i) => ({ ...h, shown: h.count, other: 0, relevant: rel[i].shown })) : rel.map((h, i) => ({ ...h, relevant: h.shown, total: hosts[i].count }))).map(withProbes);
  return { show: o.show === "all" ? "all" : "relevant", scope: mine ? "mine" : "all", hosts: out, items, machines: hosts.map((h) => h.host), untracked, duplicates: duplicates(hosts) };
}

// ---- commands and the page's route ----

const ownerOnly = (ctx: { role: string }) => { if (ctx.role !== "owner") throw new BoardError("tagging processes is the owner's", "forbidden", "ask the owner, or add an allow rule: chaos perms"); };

export const COMMANDS: Command[] = [
  {
    name: "procs", tool: "procs",
    summary: "Processes on each machine (this one and compute.host_ssh's), as a tree, each with the board items it works for (explicit tags, fleetq jobs, procs.path_items, the Claude pane, or its parent; a process can serve several, the primary first). By default only what the work needs: tagged to an item, under an open run, untracked heavy, or a Claude pane's. Commands are redacted. md: the same markdown the server writes to procs.md_path.",
    props: {
      host: { type: "string", description: "only this machine" },
      item: { type: "integer", description: "only the processes tagged to this item" },
      show: { type: "string", enum: ["relevant", "all"], description: "relevant (default) or every process" },
      scope: { type: "string", enum: ["all", "mine"], description: "all items (default) or mine: needs-you, unowned, and procs.my_tags" },
      md: { type: "boolean", description: "print markdown instead of JSON" },
      system: { type: "boolean", description: "with --show all, include folded system processes" },
    },
    run: async (db, a) => {
      let hosts = view(db, await current(db));
      if (a.host) hosts = hosts.filter((h) => h.host === a.host);
      const r = answer(db, hosts, { show: a.show, scope: a.scope });
      const nf = notViaFleetq(heavyNow()).filter((x) => !a.host || x.machine === a.host);
      if (a.md) return { markdown: markdown(hosts, Date.now(), r.untracked, runList(db), probes.view(db), nf) };
      const keepNode = (n: Node): Node | null => {
        const kids = n.children.map(keepNode).filter((x): x is Node => !!x);
        const self = (a.system || !n.noise || r.show === "relevant") && (a.item == null || n.tags.some((t) => t.item === a.item));
        return self || kids.length ? { ...n, children: kids } : null;
      };
      const warnings = [
        ...r.untracked.map((x) => `untracked heavy: ${x.machine} pid ${x.pid} ${x.exe} at ${x.cpu.toFixed(0)}% CPU for ${ago(x.elapsed_s)}, with no run or tag (board run start --item N --machine ${x.machine} --pid ${x.pid} -- <label>)`),
        ...nf.map((x) => `not via fleetq: ${x.machine} pid ${x.pid} ${x.exe} at ${x.cpu.toFixed(0)}% CPU for ${ago(x.elapsed_s)}: no queue, load limit, timeout or workspace tracking (resubmit: ${x.resubmit})`),
        ...r.duplicates.map((d) => `duplicate command: ${d.host} runs it ${d.pids.length} times (pids ${d.pids.join(", ")}): ${d.cmd.slice(0, 160)}`),
      ];
      return { ...(warnings.length ? { warnings } : {}), not_via_fleetq: nf, duplicates: r.duplicates, show: r.show, scope: r.scope, items: r.items, hosts: r.hosts.map((h) => ({ ...h, roots: h.roots.map(keepNode).filter(Boolean) })) };
    },
  },
  {
    name: "proc.tag", tool: "proc_tag",
    summary: "Tag a process (by pid) or every process whose redacted command contains some text to a board item; children inherit it. A process can carry several items: tagging it to another item adds one, and primary makes this one its main item. A pid tag lasts while that process lives.",
    props: {
      target: { type: "string", description: "a pid, or text the command contains (e.g. a run's directory name)" },
      item: { type: "integer", description: "the board item" },
      primary: { type: "boolean", description: "make this item the process's primary one" },
      host: { type: "string", description: "the machine (default: any for text, this one for a pid)" },
    },
    required: ["target", "item"], positional: ["target", "item"], write: true,
    run: async (db, a, ctx) => {
      ownerOnly(ctx);
      if (!db.query("SELECT 1 FROM live_items WHERE id = ?").get(a.item)) throw new BoardError(`no item #${a.item}`, "not_found", "find the id with: chaos search <words>");
      const target = String(a.target).trim();
      if (valueReason(target)) throw new BoardError("that text looks like a secret", "invalid", "tag by pid, or by a plain part of the command");
      const isPid = /^\d+$/.test(target);
      const host = a.host ?? (isPid ? hostname().split(".")[0] : null);
      let started: number | null = null;
      if (isPid) {
        const hs = await current(db);
        const p = hs.find((h) => h.host === host)?.procs.find((x) => x.pid === Number(target));
        if (!p) throw new BoardError(`no process ${target} on ${host}`, "not_found", "list them with: chaos procs");
        started = p.started;
      }
      const same = (r: TagRule) => r.host === host && (isPid ? r.pid === Number(target) : r.match === target);
      const rules = loadRules().filter((r) => !(same(r) && r.item === a.item)).map((r) => (a.primary && same(r) ? { ...r, primary: false } : r));
      rules.push({ host, pid: isPid ? Number(target) : null, started, match: isPid ? null : target, item: a.item, ...(a.primary ? { primary: true } : {}), at: Math.floor(Date.now() / 1000), by: ctx.actor });
      saveRules(rules);
      if (timer) afterPass(db); // the page and PROCESSES.md show it now, not at the next read
      return { tagged: { host, target, item: a.item, primary: !!a.primary }, items: rules.filter(same).map((r) => r.item), rules: rules.length };
    },
  },
  {
    name: "proc.untag", tool: "proc_untag", summary: "Remove a process tag: every item the pid or text was tagged to, or only the one given.",
    props: { target: { type: "string", description: "the pid or text" }, item: { type: "integer", description: "only this item (default: all of them)" }, host: { type: "string", description: "the machine" } },
    required: ["target"], positional: ["target", "item"], write: true,
    run: (db, a, ctx) => {
      ownerOnly(ctx);
      const t = String(a.target).trim();
      const before = loadRules();
      const rules = before.filter((r) => !((a.host == null || r.host === a.host) && (r.pid === Number(t) || r.match === t) && (a.item == null || r.item === a.item)));
      saveRules(rules);
      if (timer) afterPass(db);
      return { removed: before.length - rules.length };
    },
  },
];

/** GET /api/procs[?show=all][&scope=all]: the poller's last pass (a fresh read when it isn't running), relevant processes for my items by default; 304 while unchanged. */
export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  if (url.pathname !== "/api/procs") return null;
  await noteWatch();
  const tag = `"p${version}-${probes.stamp(db)}-${url.search}"`;
  if (views && req.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers: { etag: tag, "cache-control": "no-cache" } });
  const hs = views ?? view(db, await current(db));
  const q = url.searchParams;
  const r = answer(db, hs, { show: q.get("show") ?? "relevant", scope: q.get("scope") ?? "mine" });
  return Response.json({ at: Date.now(), version, cadence: cadence(db), ...r }, { headers: views ? { etag: tag, "cache-control": "no-cache" } : {} });
}
