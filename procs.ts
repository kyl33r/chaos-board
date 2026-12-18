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
import { exec, hostArgv, type Exec } from "./compute";
import { redact } from "./prompt";
import { valueReason } from "./secrets";
import { getSetting } from "./settings";
import { BoardError } from "./store";
import { adapt, heavy, heavyNow, list as runList, type Heavy } from "./runs";

/** Heavy processes (runs.heavy_cpu for runs.heavy_min) with no tag and no run over them, from these views. */
function untrackedHeavy(db: Database, views: HostView[]): Heavy[] {
  return heavy(views.filter((h) => h.reachable), runList(db), Number(getSetting(db, "runs.heavy_cpu") ?? 80), Number(getSetting(db, "runs.heavy_min") ?? 60) * 60).filter((x) => !x.tracked);
}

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
export interface Tag { item: number | null; title: string | null; pane: string | null; source: TagSource; via: string }
export interface Node extends Proc {
  tag: Tag | null;
  noise: boolean; // folded by default: system processes and short-lived shells with nothing tagged below
  children: Node[];
  total: { count: number; cpu: number; mem_bytes: number }; // this process and everything below it
}
export interface HostProcs {
  host: string; local: boolean; reachable: boolean; error: string | null;
  at: number | null; // when the rows were read (ms)
  procs: Proc[];
}
export interface HostView extends Omit<HostProcs, "procs"> { roots: Node[]; count: number; tagged: number }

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
 * it the same. Nothing reads an environment.
 */
export const SCRIPT =
  'me=$(id -un); t=$(ps -ww -A -o pid=,ppid=,user=,etime=,pcpu=,rss=,state=,args=) || exit 1; echo "#ps"; printf \'%s\\n\' "$t"; echo "#cwd"; ' +
  `p=$(printf '%s\\n' "$t" | awk -v me="$me" '$3 == me && $7 !~ /^Z/ && $8 !~ /^(\\/(System|Applications|Library|usr\\/(libexec|sbin))\\/|\\[)/ { print $1; if (++n >= ${CWD_CAP}) exit }'); ` +
  'if [ -d /proc/self ]; then printf \'%s\\n\' "$p" | while read -r i; do d=$(readlink "/proc/$i/cwd" 2>/dev/null) && echo "$i $d"; done; ' +
  'elif [ -n "$p" ]; then lsof -a -d cwd -p "$(printf \'%s\' "$p" | tr \'\\n\' ,)" -Fpn -n -P 2>/dev/null; fi; echo "#end"';

/** ps etime ([[dd-]hh:]mm:ss) in seconds. */
export function etime(s: string): number {
  const [d, rest] = s.includes("-") ? s.split("-") : ["0", s];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(d) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** The script's output: processes (redacted as they are read) with their working directories. */
export function parse(out: string, nowS: number): Proc[] {
  const [psPart, cwdPart = ""] = out.replace(/^#end$[\s\S]*/m, "").split(/^#cwd$/m);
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

export interface TagRule { host: string | null; pid: number | null; started: number | null; match: string | null; item: number; at: number; by: string }
export interface TagContext {
  rules: TagRule[];
  paths: Record<string, number>; // path prefix → item id (procs.path_items)
  panePids: Map<number, string>; // claude pid → pane name (local panes only)
  paneItem: (pane: string) => number | null; // the item a pane is working on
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

/** A process's own tag (not inherited), in priority order: explicit, fleetq job, path map, Claude pane. */
export function ownTag(p: Proc, parent: Proc | undefined, host: string, local: boolean, c: TagContext): Tag | null {
  const mk = (item: number | null, source: TagSource, via: string, pane: string | null = null): Tag => ({ item, title: item == null ? null : c.title(item), pane, source, via });
  for (const r of c.rules) {
    if (r.host && r.host !== host) continue;
    if (r.pid != null && r.pid === p.pid && (r.started == null || Math.abs(r.started - p.started) < 120)) return mk(r.item, "explicit", `pid ${p.pid}`);
    if (r.match && r.pid == null && p.cmd.toLowerCase().includes(r.match.toLowerCase())) return mk(r.item, "explicit", `"${r.match}"`);
  }
  if (parent && FLEETQ_RUNNER.test(parent.exe)) {
    const job = c.jobs.find((j) => j.host === host && Math.abs(j.started_s - p.started) <= 3);
    if (job) return mk(job.pane ? c.paneItem(job.pane) : null, "fleetq", `job ${job.id}`, job.pane);
  }
  const path = longestPrefix(c.paths, p.cwd);
  if (path) return mk(path[1], "path", path[0]);
  if (local) {
    const pane = c.panePids.get(p.pid);
    if (pane) return mk(c.paneItem(pane), "pane", `pane ${pane}`, pane);
  }
  return null;
}

// ---- the tree ----

const SYSTEM_USER = (u: string) => u === "root" || u.startsWith("_") || u === "daemon" || u === "nobody";
const SHELL = /^(sh|bash|zsh|dash|fish|login)$/;

/** Processes as a tree (by ppid), each tagged (its own tag, else its nearest tagged ancestor's), with subtree totals. */
export function buildTree(procs: Proc[], host: string, local: boolean, c: TagContext): Node[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const nodes = new Map<number, Node>(procs.map((p) => [p.pid, { ...p, tag: null, noise: false, children: [], total: { count: 1, cpu: p.cpu, mem_bytes: p.mem_bytes } }]));
  const roots: Node[] = [];
  for (const n of nodes.values()) {
    const parent = n.ppid !== n.pid ? nodes.get(n.ppid) : undefined;
    if (parent) parent.children.push(n); else roots.push(n);
  }
  const below = new Map<number, boolean>(); // a tagged process at or under this one
  const visit = (n: Node, from: { tag: Tag; pid: number } | null) => {
    const own = ownTag(n, byPid.get(n.ppid), host, local, c);
    n.tag = own ?? (from ? { ...from.tag, source: "inherited", via: `pid ${from.pid}` } : null);
    const pass = own ? { tag: own, pid: n.pid } : from;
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
  for (const r of roots) visit(r, null);
  return roots;
}

const walk = (ns: Node[], f: (n: Node) => void) => { for (const n of ns) { f(n); walk(n.children, f); } };
export const flatten = (ns: Node[]) => { const out: Node[] = []; walk(ns, (n) => out.push(n)); return out; };

// ---- collection and the poller ----

export interface Target { host: string; local: boolean; argv: string[] }
/** This machine, then each host in compute.host_ssh (reached with compute.host_probe). */
export function targets(cfg: Pick<typeof CONFIG, "hostProbe" | "hostSsh"> = CONFIG): Target[] {
  const here = hostname().split(".")[0];
  const out: Target[] = [{ host: here, local: true, argv: ["/bin/sh", "-c", SCRIPT] }];
  for (const [host, target] of Object.entries(cfg.hostSsh ?? {})) if (cfg.hostProbe?.length) out.push({ host, local: false, argv: hostArgv(cfg.hostProbe, target, SCRIPT) });
  return out;
}

export async function collect(t: Target, run: Exec = exec, now = Date.now()): Promise<HostProcs> {
  const out = await run(t.argv, t.local ? 10_000 : 15_000);
  if (out == null || !out.includes("#ps") || !/^#end$/m.test(out)) return { host: t.host, local: t.local, reachable: false, error: t.local ? "ps failed" : "ssh did not answer", at: null, procs: [] };
  return { host: t.host, local: t.local, reachable: true, error: null, at: now, procs: parse(out, Math.floor(now / 1000)) };
}

/** Seconds until a host is read again: the interval, doubled per miss in a row, at most 10 minutes. */
export const backoff = (pollS: number, misses: number) => Math.min(pollS * 2 ** Math.min(misses, 6), 600);

interface Slot { last: HostProcs | null; misses: number; at: number }
const slots = new Map<string, Slot>();
let timer: ReturnType<typeof setInterval> | null = null;
let watchedAt = 0;
/** A page that shows processes or runs asked for them (the Compute page polls while it's open). */
export const noteWatch = (t = Date.now()) => { watchedAt = t; };
const WATCH_MS = 60_000;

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
export async function pollOnce(db: Database, run: Exec = exec, now = Date.now(), ts = targets()) {
  const { s: everyS } = cadence(db, now);
  if (everyS == null) return false;
  let read = 0;
  await Promise.all(ts.map(async (t) => {
    const s = slots.get(t.host) ?? { last: null, misses: 0, at: 0 };
    if (now < s.at + backoff(everyS, s.misses) * 1000) return;
    read++;
    const r = await collect(t, run, now);
    s.misses = r.reachable ? 0 : s.misses + 1;
    s.last = r;
    s.at = now;
    slots.set(t.host, s);
  }));
  if (read) afterPass(db);
  return read > 0;
}

export function startPoller(db: Database) {
  if (timer || getSetting(db, "procs.poll_s") === 0) return;
  const tick = () => pollOnce(db).catch(() => {});
  tick();
  timer = setInterval(tick, 5_000); // each host keeps its own schedule; this only checks whose turn it is
}
export function stopPoller() { if (timer) clearInterval(timer); timer = null; slots.clear(); counts = {}; views = null; version = 0; watchedAt = 0; }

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
  const working = db.query<{ id: number }, [string, string]>(
    "SELECT id FROM live_items WHERE status = 'open' AND kind != 'goal' AND (claimed_by = ? OR owner_pane = ?) ORDER BY (run_state = 'running') DESC, (claimed_by IS NOT NULL) DESC, updated_at DESC LIMIT 1");
  let jobs: TagContext["jobs"] = [], jobsOk = false;
  try {
    const r = Bun.spawnSync(["fleetq", "--json", "jobs"], { stdout: "pipe", stderr: "ignore" });
    const q = JSON.parse(r.stdout.toString() || "{}");
    jobsOk = r.exitCode === 0 && Array.isArray(q.jobs);
    jobs = (q.jobs ?? []).map((x: any) => x.job ?? x).filter((j: any) => j.state === "running" && j.started_at_ms).map((j: any) => {
      const labels: string[] = j.labels ?? [];
      return { host: j.host, started_s: Math.floor(j.started_at_ms / 1000), id: String(j.id).slice(0, 8), pane: labels.find((l) => l.startsWith("pane="))?.slice(5) ?? null, label: labels.join(",") || null };
    });
  } catch {}
  return {
    rules,
    paths: Object.fromEntries(Object.entries((getSetting(db, "procs.path_items") as Record<string, string>) ?? {}).map(([k, v]) => [k, Number(v)]).filter(([, v]) => Number.isInteger(v))),
    panePids: new Map(panes.map((p) => [p.pid!, p.name])),
    paneItem: (pane) => working.get(pane, pane)?.id ?? null,
    jobs, jobsOk,
    title: (item) => title.get(item)?.title ?? null,
  };
}

export function view(db: Database, hosts: HostProcs[], c = tagContext(db)): HostView[] {
  return hosts.map(({ procs, ...h }) => {
    const roots = buildTree(procs, h.host, h.local, c);
    const all = flatten(roots);
    return { ...h, roots, count: all.length, tagged: all.filter((n) => n.tag?.item != null).length };
  });
}

/** Running processes per item, from the poller's last pass (Board rows show the count). */
let counts: Record<number, number> = {};
/** The poller's last views and a counter that moves when they change (the page's ETag). */
let views: HostView[] | null = null, version = 0;
export const countsByItem = () => counts;

// ---- markdown (procs.md_path; the same text as `chaos procs --md`) ----

const ago = (s: number) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
const mb = (b: number) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)}G` : `${Math.round(b / 2 ** 20)}M`);
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/`/g, "'");

export function markdown(views: HostView[], at = Date.now(), untracked: Heavy[] = []): string {
  const lines = [`# Processes`, "", `Generated ${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC by the board. Commands are redacted; system processes are folded.`, ""];
  if (untracked.length) {
    lines.push(`## Untracked heavy (${untracked.length})`, "", "Busy for a long time with no run and no tag. Record it (`board run start --item N --machine M --pid P -- <label>`) or tag it (`board proc tag <pid> <item>`).", "", "| machine | pid | elapsed | cpu | command |", "| --- | --- | --- | --- | --- |");
    for (const x of untracked) lines.push(`| ${cell(x.machine)} | ${x.pid} | ${ago(x.elapsed_s)} | ${x.cpu.toFixed(1)} | \`${cell(x.cmd)}\` |`);
    lines.push("");
  }
  for (const h of views) {
    lines.push(`## ${h.host}${h.local ? " (this machine)" : ""}`, "");
    if (!h.reachable) { lines.push(`**Unreachable:** ${h.error ?? "no answer"}. Shown again when it answers.`, ""); continue; }
    const rows = flatten(h.roots).filter((n) => !n.noise);
    const tagged = rows.filter((n) => n.tag?.item != null || n.tag?.pane);
    const free = rows.filter((n) => !(n.tag?.item != null || n.tag?.pane));
    lines.push(`${h.count} processes, ${h.tagged} tagged to an item; read ${h.at ? ago(Math.round((at - h.at) / 1000)) : "?"} ago.`, "");
    const byItem = new Map<string, Node[]>();
    for (const n of tagged) { const k = n.tag!.item != null ? `#${n.tag!.item} ${n.tag!.title ?? ""}`.trim() : `pane ${n.tag!.pane} (no item)`; byItem.set(k, [...(byItem.get(k) ?? []), n]); }
    for (const [k, ns] of byItem) {
      lines.push(`### ${cell(k)}`, "", "| pid | elapsed | cpu | mem | command | tag |", "| --- | --- | --- | --- | --- | --- |");
      for (const n of ns) lines.push(`| ${n.pid} | ${ago(n.elapsed_s)} | ${n.cpu.toFixed(1)} | ${mb(n.mem_bytes)} | \`${cell(n.cmd.slice(0, 160))}\` | ${n.tag!.source} (${cell(n.tag!.via)}) |`);
      lines.push("");
    }
    lines.push(`### Unassigned (${free.length})`, "");
    if (free.length) {
      lines.push("| pid | elapsed | cpu | mem | command |", "| --- | --- | --- | --- | --- |");
      for (const n of free.sort((a, b) => b.cpu - a.cpu).slice(0, 60)) lines.push(`| ${n.pid} | ${ago(n.elapsed_s)} | ${n.cpu.toFixed(1)} | ${mb(n.mem_bytes)} | \`${cell(n.cmd.slice(0, 160))}\` |`);
      if (free.length > 60) lines.push("", `…and ${free.length - 60} more (chaos procs --json lists all).`);
    }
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
  for (const h of vs) for (const n of flatten(h.roots)) if (n.tag?.item != null) next[n.tag.item] = (next[n.tag.item] ?? 0) + 1;
  counts = next;
  views = vs; version++;
  const path = mdPath(db);
  if (path) writeAtomic(path, markdown(vs, Date.now(), heavyNow().filter((x) => !x.tracked)));
}

// ---- commands and the page's route ----

const ownerOnly = (ctx: { role: string }) => { if (ctx.role !== "owner") throw new BoardError("tagging processes is the owner's", "forbidden", "ask the owner, or add an allow rule: chaos perms"); };

export const COMMANDS: Command[] = [
  {
    name: "procs", tool: "procs",
    summary: "Every process on each machine (this one and compute.host_ssh's), as a tree, each tagged to the board item it works for (explicit tags, fleetq jobs, procs.path_items, the Claude pane, or its parent). Commands are redacted. md: the same markdown the server writes to procs.md_path.",
    props: {
      host: { type: "string", description: "only this machine" },
      item: { type: "integer", description: "only the processes tagged to this item" },
      md: { type: "boolean", description: "print markdown instead of JSON" },
      all: { type: "boolean", description: "include folded system processes" },
    },
    run: async (db, a) => {
      let views = view(db, await current(db));
      if (a.host) views = views.filter((h) => h.host === a.host);
      const untracked = untrackedHeavy(db, views);
      if (a.md) return { markdown: markdown(views, Date.now(), untracked) };
      const keepNode = (n: Node): Node | null => {
        const kids = n.children.map(keepNode).filter((x): x is Node => !!x);
        const self = (a.all || !n.noise) && (a.item == null || n.tag?.item === a.item);
        return self || kids.length ? { ...n, children: kids } : null;
      };
      const warnings = untracked.map((x) => `untracked heavy: ${x.machine} pid ${x.pid} ${x.exe} at ${x.cpu.toFixed(0)}% CPU for ${ago(x.elapsed_s)}, with no run or tag (board run start --item N --machine ${x.machine} --pid ${x.pid} -- <label>)`);
      return { ...(warnings.length ? { warnings } : {}), hosts: views.map((h) => ({ ...h, roots: h.roots.map(keepNode).filter(Boolean) })) };
    },
  },
  {
    name: "proc.tag", tool: "proc_tag",
    summary: "Tag a process (by pid) or every process whose redacted command contains some text to a board item; children inherit it. A pid tag lasts while that process lives.",
    props: {
      target: { type: "string", description: "a pid, or text the command contains (e.g. a run's directory name)" },
      item: { type: "integer", description: "the board item" },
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
      const rules = loadRules().filter((r) => !(r.host === host && (isPid ? r.pid === Number(target) : r.match === target)));
      rules.push({ host, pid: isPid ? Number(target) : null, started, match: isPid ? null : target, item: a.item, at: Math.floor(Date.now() / 1000), by: ctx.actor });
      saveRules(rules);
      return { tagged: { host, target, item: a.item }, rules: rules.length };
    },
  },
  {
    name: "proc.untag", tool: "proc_untag", summary: "Remove a process tag (the pid or text it was tagged by).",
    props: { target: { type: "string", description: "the pid or text" }, host: { type: "string", description: "the machine" } },
    required: ["target"], positional: ["target"], write: true,
    run: (_db, a, ctx) => {
      ownerOnly(ctx);
      const t = String(a.target).trim();
      const before = loadRules();
      const rules = before.filter((r) => !((a.host == null || r.host === a.host) && (r.pid === Number(t) || r.match === t)));
      saveRules(rules);
      return { removed: before.length - rules.length };
    },
  },
];

/** GET /api/procs: the poller's last views (a fresh read when it isn't running); 304 while they haven't changed. */
export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  if (url.pathname !== "/api/procs") return null;
  noteWatch();
  const tag = `"p${version}-${url.search}"`;
  if (views && req.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers: { etag: tag, "cache-control": "no-cache" } });
  const hs = views ?? view(db, await current(db));
  return Response.json({ at: Date.now(), version, cadence: cadence(db), hosts: hs }, { headers: views ? { etag: tag, "cache-control": "no-cache" } : {} });
}
