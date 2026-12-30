// Cleaning a machine's disk (docs/processes.md, "Cleaning up"). Agents audit and ask; only the owner applies.
//   storage candidates: a read-only audit of the git worktrees and clones under the roots. Each gets its
//     tracked changes, untracked files, commits on no remote (git rev-list HEAD --not --remotes), last commit
//     age, and whether a process has it as its working folder (lsof -d cwd), with the pane that owns that
//     process. A linked worktree with none of those, older than --min-age, can be removed; anything else is
//     kept, with why. Sizes come from du and are upper bounds (APFS clones count in full).
//   storage clean request: freezes that plan for chosen worktrees as one pending request: one row on Approvals
//     You and the Compute page. An agent can never apply it.
//     A request can also name known caches (storage.ts CACHES): those the owner clears with the printed
//     command; the board never runs it.
//   Two more kinds free disk for real (storage-scratch.ts): ci-scratch folders under storage.scratch_roots,
//     and fleetq's archives, purged.
//   storage clean --request N --apply: the owner, at a terminal; or an agent under the owner's cleanup grant
//     for that machine (storage-grants.ts) when every row the request removes falls inside it. Each worktree is checked again; one that changed since
//     the plan is skipped and named. The rest go in batches of 5 with `git worktree remove` (no --force; the
//     branch stays), with df before and after each batch in a run record. A batch that frees under
//     storage.clean_min_batch_mb stops it. Each owning pane then gets one notice with its table and the line
//     that recreates each worktree.
//   Before any path goes, storage-recovery.ts writes its recovery card (a path with no card stays). Every apply
//   writes a ledger row. storage clean --all [--apply]: every open, unexpired request on every machine.
import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { exec, hostArgv, reach, type Exec } from "./compute";
import { getSetting } from "./settings";
import { BoardError, cacheGet, cachePut, type Ctx } from "./store";
import { CACHES, DISK_SCRIPT, cacheSizeScript, forHost, parseDisk, parseScan, record, storageByHost } from "./storage";
import { sendNotice, tables } from "./focus-close";
import { paneOfPid } from "./procs";
import { end as runEnd, list as runList, paneItems, start as runStart } from "./runs";
import * as fq from "./storage-fleetq";
import { ensureRequests } from "./resource-requests";
import * as scratch from "./storage-scratch";
import * as grants from "./storage-grants";
import * as ledger from "./decisions";
import { INBOX, ops as store } from "./store";
import { localStamp } from "./clock";
import * as gl from "./grant-ledger";
import { can } from "./rules";
import * as recovery from "./storage-recovery";
import * as boardCaches from "./storage-caches";

const here = () => hostname().split(".")[0];
const GB = 1024 ** 3;
const gb = (b: number | null | undefined) => (b == null ? "?" : b >= 100 * GB ? `${Math.round(b / GB)} GB` : b >= GB / 10 ? `${(b / GB).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const UPPER = "du upper bound: APFS clones count in full, so removing one can free far less; df measures each batch";

/** How a command reaches a machine: a shell here, or compute.host_probe and the target for a host in compute.host_ssh. */
function argvFor(host: string, script: string): { argv: string[]; local: boolean } {
  if (host.toLowerCase() === here().toLowerCase()) return { argv: ["/bin/sh", "-c", script], local: true };
  const t = Object.entries(CONFIG.hostSsh ?? {}).find(([k]) => k.toLowerCase() === host.toLowerCase())?.[1];
  if (!t || !CONFIG.hostProbe?.length) throw new BoardError(`no way to reach ${host}`, "not_found", "this machine, or a host in compute.host_ssh with compute.host_probe set");
  return { argv: hostArgv(CONFIG.hostProbe, t, script), local: false };
}

// ---- the audit ----

const PLAIN = /^[\w.@+ \/~-]+$/;
const shPath = (p: string) => {
  if (!PLAIN.test(p) || p.split("/").includes("..")) throw new BoardError(`can't use the path "${p}"`, "invalid", "~, ~/folder or /absolute/folder, plain characters only");
  return p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : `"${p}"`;
};

/** Facts for each repository found under the roots (or for exactly these folders): one tab-separated line each. */
export function auditScript(o: { roots?: string[]; depth?: number; only?: string[] }): string {
  const list = o.only ? `printf '%s\\n' ${o.only.map((p) => shPath(`${p}/.git`)).join(" ")}`
    : `for r in ${(o.roots ?? ["~"]).map(shPath).join(" ")}; do find "$r" -maxdepth ${o.depth ?? 4} \\( -name node_modules -o -name Library -o -name .Trash -o -name .cache \\) -prune -o -name .git -print -prune 2>/dev/null; done`;
  return 'echo "#home $HOME"; echo "#cwd"; lsof -d cwd -Fpn 2>/dev/null; echo "#repos"; ' +
    `${list} | while IFS= read -r g; do d=\${g%/.git}; [ -e "$g" ] || { printf 'gone\\t%s\\n' "$d"; continue; }; ` +
    'if [ -f "$g" ]; then k=worktree; else k=clone; fi; ' +
    'b=$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null); ' +
    'dirty=$(git -C "$d" status --porcelain -uno 2>/dev/null | wc -l | tr -d " "); ' +
    'untr=$(git -C "$d" status --porcelain -unormal 2>/dev/null | grep -c "^??"); ' +
    'ahead=$(git -C "$d" rev-list --count HEAD --not --remotes 2>/dev/null); ' +
    'last=$(git -C "$d" log -1 --format=%ct 2>/dev/null); ' +
    'common=$(cd "$d" 2>/dev/null && cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P); ' +
    'size=""; [ "$k" = worktree ] && size=$(nice -n 19 du -sk "$d" 2>/dev/null | cut -f1); ' +
    // node_modules (a directory, not a link) and the lock file that reinstalls it: the trivial "node_modules of an idle worktree".
    'lock=""; for f in bun.lock bun.lockb package-lock.json pnpm-lock.yaml yarn.lock; do [ -f "$d/$f" ] && { lock=$f; break; }; done; ' +
    'nm=""; [ -n "$lock" ] && [ -d "$d/node_modules" ] && [ ! -L "$d/node_modules" ] && nm=$(nice -n 19 du -sk "$d/node_modules" 2>/dev/null | cut -f1); ' +
    'printf "repo\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$d" "$k" "$b" "$dirty" "$untr" "$ahead" "$last" "$common" "$size" "$nm" "$lock"; done; echo "#end"';
}

export interface Fact { path: string; kind: "worktree" | "clone"; branch: string; dirty: number; untracked: number; unpushed: number | null; last_commit_at: number | null; common_dir: string; size: number | null; gone?: boolean; node_modules?: number | null; lock?: string | null }
export interface Audit { home: string | null; repos: Fact[]; cwd: { pid: number; path: string }[] }

export function parseAudit(out: string): Audit {
  const home = /^#home (.+)$/m.exec(out)?.[1] ?? null;
  const cwdPart = (out.split(/^#cwd$/m)[1] ?? "").split(/^#repos$/m)[0];
  const cwd: Audit["cwd"] = [];
  let pid = 0;
  for (const l of cwdPart.split("\n")) {
    if (l.startsWith("p")) pid = Number(l.slice(1));
    else if (l.startsWith("n/") && pid) cwd.push({ pid, path: l.slice(1) });
  }
  const repos: Fact[] = [];
  for (const l of (out.split(/^#repos$/m)[1] ?? "").split("\n")) {
    const f = l.split("\t");
    if (f[0] === "gone") repos.push({ path: f[1], kind: "worktree", branch: "", dirty: 0, untracked: 0, unpushed: null, last_commit_at: null, common_dir: "", size: null, gone: true });
    if (f[0] !== "repo" || f.length < 10) continue;
    const n = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
    repos.push({ path: f[1], kind: f[2] === "worktree" ? "worktree" : "clone", branch: f[3], dirty: n(f[4]) ?? 0, untracked: n(f[5]) ?? 0, unpushed: n(f[6]), last_commit_at: n(f[7]), common_dir: f[8], size: n(f[9]) == null ? null : n(f[9])! * 1024,
      node_modules: n(f[10] ?? "") == null ? null : n(f[10])! * 1024, lock: f[11] || null });
  }
  return { home, repos, cwd };
}

export interface Candidate extends Fact {
  display: string; // ~/… when under the home folder
  age_d: number | null;
  in_use: { pid: number; pane: string | null }[];
  owner: string | null; // the pane whose process works in it
  action: "remove" | "keep";
  why: string[]; // why it is kept, or what makes it safe to remove
  recreate: string | null;
}

/** Each repository with its action: remove only a clean, pushed, unused linked worktree older than minAgeD. */
export function classify(a: Audit, host: string, minAgeD: number, nowS = Math.floor(Date.now() / 1000)): Candidate[] {
  return a.repos.filter((r) => !r.gone).map((r) => {
    const display = a.home && (r.path === a.home || r.path.startsWith(`${a.home}/`)) ? `~${r.path.slice(a.home.length)}` : r.path;
    const in_use = a.cwd.filter((c) => c.path === r.path || c.path.startsWith(`${r.path}/`)).map((c) => ({ pid: c.pid, pane: paneOfPid(host, c.pid) }));
    const age_d = r.last_commit_at == null ? null : Math.floor((nowS - r.last_commit_at) / 86_400);
    const why: string[] = [];
    if (r.kind === "clone") why.push("a clone, not a linked worktree: the board removes worktrees only");
    if (r.dirty) why.push(`${r.dirty} tracked change${r.dirty === 1 ? "" : "s"}`);
    if (r.untracked) why.push(`${r.untracked} untracked file${r.untracked === 1 ? "" : "s"}`);
    if (r.unpushed == null) why.push("couldn't count commits on no remote");
    else if (r.unpushed) why.push(`${r.unpushed} commit${r.unpushed === 1 ? "" : "s"} on no remote`);
    if (in_use.length) why.push(`in use: ${in_use.map((u) => `pid ${u.pid}${u.pane ? ` (${u.pane})` : ""}`).join(", ")}`);
    if (r.branch === "HEAD" || !r.branch) why.push("detached HEAD: no branch to recreate it from");
    if (age_d != null && age_d < minAgeD) why.push(`last commit ${age_d} d ago (under --min-age ${minAgeD} d)`);
    const action = why.length ? "keep" : "remove";
    const repo = r.common_dir.replace(/\/\.git$/, "");
    return {
      ...r, display, age_d, in_use, owner: in_use.find((u) => u.pane)?.pane ?? null, action,
      why: action === "remove" ? [`clean, pushed, unused, last commit ${age_d ?? "?"} d ago`] : why,
      recreate: r.kind === "worktree" && r.branch && r.branch !== "HEAD" ? `git -C ${repo} worktree add ${r.path} ${r.branch}` : null,
    };
  });
}

/** How tests (and nothing else) swap fleetq's read. */
type FqRead = () => Promise<fq.Read>;
/** A known cache on the machine, measured now: what it is, its du size, and the owner's command. */
export interface CacheRow { path: string; bytes: number; what: string; cmd: string }
/** du of the known caches on the machine (all, or only these paths); null when the read didn't finish. */
export async function sizeCaches(db: Database, host: string, only?: string[], run: Exec = exec): Promise<CacheRow[] | null> {
  const { out } = await reach(argvFor(host, cacheSizeScript(only)).argv, Number(getSetting(db, "storage.scan_timeout_s") ?? 180) * 1000, run);
  if (out == null || !/^#end$/m.test(out)) return null;
  return parseScan(out).caches.map((c) => ({ path: c.path, bytes: c.bytes, what: c.hint!.what, cmd: forHost(c.hint!.cmd, host) }));
}
/**
 * The git audit, the caches and fleetq's workspaces of a machine. The git audit gives up after storage.scan_timeout_s
 * (o.timeoutS for the background scan); then it throws, or with o.partial the rest still answers, `audit_error` says why.
 */
export async function candidates(db: Database, host: string, o: { roots?: string[]; minAgeD?: number; only?: string[]; fleetq?: FqRead | false; sizeCaches?: boolean; timeoutS?: number; partial?: boolean } = {}, run: Exec = exec) {
  const roots = o.roots?.length ? o.roots : (getSetting(db, "storage.candidate_roots") as string[]) ?? ["~"];
  const minAgeD = o.minAgeD ?? Number(getSetting(db, "storage.candidate_min_age_d") ?? 7);
  const { argv } = argvFor(host, auditScript({ roots, depth: Number(getSetting(db, "storage.candidate_depth") ?? 4), only: o.only }));
  const sized = o.sizeCaches ? sizeCaches(db, host, undefined, run) : Promise.resolve(null); // alongside the audit
  const timeoutS = o.timeoutS ?? Number(getSetting(db, "storage.scan_timeout_s") ?? 180);
  const { out } = await reach(argv, timeoutS * 1000, run);
  const finished = out != null && /^#end$/m.test(out);
  // A machine that doesn't answer at all fails the scan; one that answers but whose audit ran out of time is partial.
  if (!finished && (!o.partial || !(await reach(argvFor(host, 'echo "#up"').argv, 20_000, run)).out?.includes("#up"))) throw new BoardError(`the audit of ${host} didn't finish`, "conflict", "try fewer --roots, or raise storage.scan_timeout_s");
  const audit_error = finished ? null : `the git audit of ${host} didn't finish in ${timeoutS} s (${o.timeoutS ? "storage.autoscan_timeout_s" : "storage.scan_timeout_s"})`;
  const a = finished ? parseAudit(out!) : { home: null, repos: [], cwd: [] };
  const list = classify(a, host, minAgeD);
  // Known caches (requestable: the owner clears them) measured now when asked, else from the last folder scan.
  const live = await sized;
  const known = new Set(CACHES.map((c) => c.path));
  const caches = (live ?? storageByHost(db)[host.toLowerCase()]?.suggestions ?? []).map((c) => ({ ...c, requestable: known.has(c.path) }));
  // fleetq's workspaces on this machine (a provider of its own: no fleetq here, and the worktrees still work).
  const off = getSetting(db, "storage.fleetq") === false;
  const fr = o.fleetq === false ? null : off ? { installed: true, ok: false, error: "the fleetq provider is off (storage.fleetq)", at: Date.now(), hosts: [], workspaces: [] } : await (o.fleetq ?? (() => fq.read()))();
  const fsum = fq.summary(fr, host, minAgeD);
  const fc = fr && fsum.managed ? fq.candidates(fr, host, minAgeD) : [];
  if (fr?.ok) cachePut("storage:fleetq", fr);
  const fleetq = { ...fsum, candidates: fc, reclaim: fc.filter((c) => c.action === "clean").reduce((s, c) => s + (c.size_bytes ?? 0), 0),
    refs_note: "fleetq checks refs at clean time: it refuses a cache whose refs or stash hold unpushed work, and anything pinned or in use" };
  return { host, roots, min_age_d: minAgeD, candidates: list, gone: a.repos.filter((r) => r.gone).map((r) => r.path), caches, caches_measured: live != null, reclaim_upper: list.filter((c) => c.action === "remove").reduce((s, c) => s + (c.size ?? 0), 0), fleetq, audit_error };
}

function candidatesText(r: Awaited<ReturnType<typeof candidates>>): string {
  const rm = r.candidates.filter((c) => c.action === "remove"), keep = r.candidates.filter((c) => c.action === "keep");
  return [
    `${r.host}: ${r.candidates.length} repositories under ${r.roots.join(", ")}: ${rm.length} removable worktrees, up to ${gb(r.reclaim_upper)} (${UPPER})`,
    ...(rm.length ? ["", "REMOVABLE", ...rm.map((c) => `  ${c.display}  ${c.branch}  ${gb(c.size)}  last commit ${c.age_d} d ago`)] : []),
    ...(keep.length ? ["", "KEPT", ...keep.map((c) => `  ${c.display}  ${c.kind}${c.size != null ? `  ${gb(c.size)}` : ""}: ${c.why.join("; ")}`)] : []),
    ...(r.caches.length ? ["", `REGENERABLE CACHES (${r.caches_measured ? "measured now" : "from the last scan"}): the board clears the board-run ones with the tool's own command on apply; the rest need you`, ...r.caches.map((x) => `  ${gb(x.bytes)} ${x.what}${x.requestable ? ` [${x.path}]` : ""}: ${boardCaches.classOf(x.path) ? boardCaches.classOf(x.path)!.cmd : `needs you (${x.cmd})`}`)] : []),
    "", ...fleetqLines(r.fleetq),
    "", rm.length ? `ask the owner: chaos storage clean request ${r.host} --candidates ${rm.map((c) => c.display).join(",")} --reason "…"` : "no worktrees to remove",
    ...(r.caches.some((c) => c.requestable) ? [`caches: add --caches <path>,<path> (the bracketed paths) to the request`] : []),
  ].join("\n");
}

function fleetqLines(f: Awaited<ReturnType<typeof candidates>>["fleetq"]): string[] {
  if (!f.managed) return [`FLEETQ WORKSPACES: ${f.note}`];
  const kinds = Object.entries(f.by_kind).map(([k, v]) => `${v.count} ${k} (${gb(v.bytes)})`).join(", ");
  const go = f.candidates.filter((c) => c.action === "clean");
  return [`FLEETQ WORKSPACES: ${f.count}, ${gb(f.bytes)}: ${kinds}; ${f.pinned} pinned, ${f.in_use} in use, ${f.archived} archived`,
    `  ${go.length} can be cleaned (idle ${f.older.days} d or more), about ${gb(f.reclaim)} by fleetq's own measure; ${f.refs_note}`,
    ...go.slice(0, 10).map((c) => `  ${c.name}  ${c.kind}  ${gb(c.size_bytes)}  idle ${c.age_d} d  ${c.owner}: ${c.does}`),
    ...(go.length > 10 ? [`  … ${go.length - 10} more (--json lists them all)`] : []),
    go.length ? `  ask the owner: chaos storage clean request <machine> --older-than ${f.older.days} --reason "…"  (fleetq's own call: ${f.cmd})` : ""].filter(Boolean);
}

// ---- the request ----

const ensure = ensureRequests; // storage's rows are kind 'storage' in the shared table
export const REQUEST_TTL_S = 86_400;
/** fleetq's part of a plan: the workspaces to clean (each as it was), the ones kept, and fleetq's own call. */
export interface FqPlan { clean: fq.FqCandidate[]; keep: fq.FqCandidate[]; call: string }
export interface CleanRequest { id: number; host: string; by: string; reason: string; at: number; expires_at: number; expired: boolean; plan: Candidate[]; fleetq: FqPlan | null; caches: CacheRow[]; scratch: scratch.ScratchRow[]; archives: scratch.ArchiveRow[]; remove: number; upper: number; fq_count: number; fq_bytes: number; cache_bytes: number; scratch_count: number; scratch_bytes: number; archive_count: number; archive_bytes: number }
export const requestView = (r: any, now: number): CleanRequest => out(r, now);
const out = (r: any, now: number): CleanRequest => {
  const raw = JSON.parse(r.plan);
  const plan = (Array.isArray(raw) ? raw : raw.worktrees) as Candidate[], fleetq = (Array.isArray(raw) ? null : raw.fleetq) as FqPlan | null;
  const caches = (Array.isArray(raw) ? [] : raw.caches ?? []) as CacheRow[];
  const sc = (Array.isArray(raw) ? [] : raw.scratch ?? []) as scratch.ScratchRow[], ar = (Array.isArray(raw) ? [] : raw.archives ?? []) as scratch.ArchiveRow[];
  const rm = plan.filter((c) => c.action === "remove"), scGo = sc.filter((x) => x.action === "remove"), arGo = ar.filter((x) => x.action === "purge");
  return { id: r.id, host: r.host, by: r.by, reason: r.reason, at: r.at, expires_at: r.expires_at, expired: now > r.expires_at, plan, fleetq, caches, scratch: sc, archives: ar, remove: rm.length, upper: rm.reduce((s, c) => s + (c.size ?? 0), 0),
    fq_count: fleetq?.clean.length ?? 0, fq_bytes: (fleetq?.clean ?? []).reduce((s, c) => s + (c.size_bytes ?? 0), 0), cache_bytes: caches.reduce((s, c) => s + c.bytes, 0),
    scratch_count: scGo.length, scratch_bytes: scGo.reduce((s, x) => s + (x.bytes ?? 0), 0), archive_count: arGo.length, archive_bytes: arGo.reduce((s, x) => s + x.bytes, 0) };
};
export function pendingCleans(db: Database, now = Math.floor(Date.now() / 1000)): CleanRequest[] {
  ensure(db);
  return db.query<any, []>("SELECT * FROM resource_requests WHERE kind = 'storage' AND verb = 'clean' AND state = 'pending' ORDER BY id").all().map((r) => out(r, now));
}
/** The newest clean request on each machine (any state), with what an apply measured: for the Compute page. */
export interface LastClean { id: number; state: string; at: number; by: string; title: string; removed: number | null; freed: number | null; caches: number }
export function lastCleans(db: Database, now = Math.floor(Date.now() / 1000)): Record<string, LastClean> {
  ensure(db);
  const rows = db.query<any, []>("SELECT * FROM resource_requests WHERE id IN (SELECT MAX(id) FROM resource_requests WHERE kind = 'storage' AND verb = 'clean' GROUP BY host)").all();
  return Object.fromEntries(rows.map((row) => {
    const r = out(row, now), res = row.result ? JSON.parse(row.result) : null;
    return [r.host, { id: r.id, state: row.state === "pending" && r.expired ? "expired" : row.state, at: r.at, by: r.by, title: cleanTitle(r), removed: res?.removed ?? null, freed: res?.freed ?? null, caches: r.caches.length }];
  }));
}
/** What the last audit (storage candidates) found removable on a machine, kept so the Resources page shows it before anyone clicks. */
export interface AuditNote { bytes: number; at: number }
const auditKey = (host: string) => `storage:audit:${host.toLowerCase()}`;
export const lastAudit = (host: string): AuditNote | null => cacheGet<AuditNote>(auditKey(host), 30 * 86400);
/** Removable worktrees, fleetq's reclaim, requestable caches, CI scratch and archives: upper bounds, like the audit's own sizes. */
export function reclaimable(r: { candidates: { action: string; size: number | null }[]; fleetq?: { managed?: boolean; reclaim?: number } | null; caches: { requestable?: boolean; bytes: number }[] }, sc: { action: string; bytes: number | null }[] | null = null, ar: { action: string; bytes: number }[] = []) {
  return r.candidates.filter((c) => c.action === "remove").reduce((s, c) => s + (c.size ?? 0), 0) + (r.fleetq?.managed ? r.fleetq.reclaim ?? 0 : 0)
    + r.caches.filter((c) => c.requestable).reduce((s, c) => s + c.bytes, 0) + (sc ?? []).filter((x) => x.action === "remove").reduce((s, x) => s + (x.bytes ?? 0), 0)
    + ar.filter((x) => x.action === "purge").reduce((s, x) => s + x.bytes, 0);
}

/**
 * Cleanup on one machine for the Resources page, as one state with what it needs to say: the newest request
 * (waiting for the owner with its apply line, applying while its run is open, applied with df's freed space,
 * refused with why, expired), whether a live cleanup grant covers a waiting one, and the last audit's size.
 */
export interface CleanupView {
  state: "idle" | "waiting" | "applying" | "applied" | "refused" | "expired" | "superseded";
  id: number | null; at: number | null; by: string | null; apply: string | null;
  freed: number | null; removed: number | null; why: string | null;
  grant: { id: number; name: string; by: string } | null; covered: boolean; audit: AuditNote | null;
}
export function cleanupView(db: Database, host: string, now = Math.floor(Date.now() / 1000)): CleanupView {
  ensure(db);
  const h = host.toLowerCase();
  const g = can<{ grant: grants.CleanGrant | null }>(db, { pane: null, agent_token: "no token" }, { action: "clean", resource: "resources/storage", target: h, detail: { anyHolder: true }, now }).hold.grant;
  const grant = g ? { id: g.id, name: g.name, by: g.by } : null;
  const base: CleanupView = { state: "idle", id: null, at: null, by: null, apply: null, freed: null, removed: null, why: null, grant, covered: false, audit: lastAudit(h) };
  const row = db.query<any, [string]>("SELECT * FROM resource_requests WHERE kind = 'storage' AND verb = 'clean' AND host = ? ORDER BY id DESC LIMIT 1").get(h);
  if (!row) return base;
  const r = out(row, now), res = row.result ? JSON.parse(row.result) : null;
  const v: CleanupView = { ...base, id: r.id, at: r.at, by: r.by };
  if (row.state === "applied") {
    const refused = (res?.fleetq?.refused ?? []).map((x: { name: string; reason: string }) => `${x.name}: ${x.reason}`);
    if (!res?.removed && !(res?.freed > 0) && (refused.length || res?.stopped)) return { ...v, state: "refused", why: [res?.stopped, ...refused].filter(Boolean).join("; ").slice(0, 200) };
    return { ...v, state: "applied", freed: res?.freed ?? null, removed: res?.removed ?? null };
  }
  if (row.state === "applying") return { ...v, state: "applying" };
  if (row.state !== "pending") return { ...v, state: row.state === "superseded" ? "superseded" : "refused", why: row.state === "superseded" ? null : row.state };
  if (r.expired) return { ...v, state: "expired" };
  if (runList(db, { state: "running", machine: h }).some((x) => x.label.includes(`(request ${r.id}`))) return { ...v, state: "applying" };
  const c = coverage(db, r, now);
  return { ...v, state: "waiting", apply: applyLine(r.id), covered: !!c.grant && !c.missing.length };
}
// ---- auto-clean's rules (storage-autoclean.ts runs it) ----
export const AUTO_ACTOR = "auto:storage-clean";
/** The cleanup page's Apply: the listed safe items, on the owner's word for it (the ledger basis below). */
export const APPLY_ACTOR = "board:apply";
export const APPLY_WORD = 'owner:"just one apply button manually is enough to clean listed items"';
/** The owner's word that turned auto-clean on, the basis of every auto-clean ledger row. */
export const OWNER_WORD = 'owner:"no need for filing, it should just instantly start cleaning up"';
export const autoAges = (db: Database) => ({ job: Number(getSetting(db, "storage.autoclean_job_d") ?? 2), other: Number(getSetting(db, "storage.autoclean_age_d") ?? 7) });
/** Why auto-clean is off on a machine, or null when it is on. */
export function autocleanOff(db: Database, host: string): string | null {
  if (getSetting(db, "storage.autoclean") === false) return "storage.autoclean is off";
  if (((getSetting(db, "storage.autoclean_off") as string[] | null) ?? []).some((h) => h.toLowerCase() === host.toLowerCase())) return `storage.autoclean_off lists ${host}`;
  return null;
}
/** Why one fleetq workspace isn't safe for auto-clean now, or null: a finished job's folder or a repo cache, idle long enough, nobody using it. */
export function fqUnsafe(db: Database, c: { kind: string; pinned: boolean; in_use: boolean; in_use_by?: string; state: string; age_d: number }): string | null {
  const a = autoAges(db);
  if (c.in_use) return `in use: ${c.in_use_by ?? "a running job"}`;
  if (c.pinned) return "pinned";
  if (c.state !== "live" || c.kind === "archive") return "an archive";
  if (c.kind === "job") return c.age_d >= a.job ? null : `a finished job's folder, idle ${c.age_d} d (cleans at ${a.job} d)`;
  if (c.kind === "cache") return c.age_d >= a.other ? null : `a repo cache, idle ${c.age_d} d (cleans at ${a.other} d)`;
  return `${c.kind === "lane" ? "a lane" : `an ${c.kind} lane`} can hold work: fleetq archives it (restorable), your call`;
}
/** Why auto-clean may not apply this request, or null: every row must be a safe class at its age. */
function autoRefusal(db: Database, r: CleanRequest, manual = false): string | null {
  const off = manual ? null : autocleanOff(db, r.host); // Apply is the owner's click; the setting only governs the schedule
  if (off) return off;
  const a = autoAges(db);
  if (!manual && r.plan.some((c) => c.action === "remove")) return "a git worktree: never auto-cleaned"; // Apply may: each checked again below
  for (const c of r.fleetq?.clean ?? []) { const no = fqUnsafe(db, c); if (no) return `fleetq ${c.name}: ${no}`; }
  for (const x of r.scratch.filter((y) => y.action === "remove")) if ((x.age_d ?? 0) < a.other) return `${x.path}: idle ${x.age_d ?? "?"} d, under ${a.other} d`;
  for (const x of r.archives.filter((y) => y.action === "purge")) if (x.pinned || x.current || x.holds_work || x.age_d < a.other) return `fleetq archive ${x.name}: ${x.pinned ? "pinned" : x.current ? "the lane's current archive" : x.holds_work ? "holds work" : `${x.age_d} d old, under ${a.other} d`}`;
  return null;
}
export const applyLine = (id: number) => `chaos storage clean --request ${id} --apply`;
/** One line that applies several requests in order; null for fewer than two. */
export const applyAllLine = (ids: number[]) => (ids.length < 2 ? null : `chaos storage clean --request ${ids.join(",")} --apply`);
/** Request numbers from --request 4,5 and the words after it (4 5): whole numbers, in order, each once. */
export function requestIds(...vs: unknown[]): number[] {
  const words = vs.flatMap((v) => (Array.isArray(v) ? v : v == null ? [] : [v])).flatMap((v) => String(v).split(/[\s,]+/)).filter(Boolean);
  const bad = words.filter((w) => !/^#?\d+$/.test(w));
  if (bad.length) throw new BoardError(`a request is a number; got ${bad.slice(0, 3).map((b) => `"${b}"`).join(", ")}`, "invalid", "--request 4 5, or --request 4,5");
  return [...new Set(words.map((w) => Number(w.replace(/^#/, ""))))];
}
export const refileLine = (id: number) => `chaos storage clean refile ${id}`;
/** The line that applies every open clean request, whatever their numbers. */
export const CLEAN_ALL_LINE = "chaos storage clean --all --apply";
/** What --all would apply: every pending, unexpired clean request on every machine, and the most it frees. */
export function cleanAllPlan(db: Database, now = Math.floor(Date.now() / 1000)) {
  const rs = pendingCleans(db, now).filter((r) => !r.expired);
  const bytes = (r: CleanRequest) => r.upper + r.fq_bytes + r.scratch_bytes + r.archive_bytes;
  return { requests: rs.map((r) => ({ id: r.id, host: r.host, title: cleanTitle(r), bytes: bytes(r), caches: r.caches.length })), ids: rs.map((r) => r.id),
    bytes: rs.reduce((s, r) => s + bytes(r), 0), cache_bytes: rs.reduce((s, r) => s + r.cache_bytes, 0), line: rs.length ? CLEAN_ALL_LINE : null };
}
/** A request this close to its expiry warns on Needs You, with the refile line. */
export const EXPIRY_WARN_S = 12 * 3600;
/** What a pending request's row says about its expiry: expired → refile it; within 12 h → when, and refile. Else null. */
export function expiryNote(r: { id: number; expires_at: number }, now = Math.floor(Date.now() / 1000)): string | null {
  const left = r.expires_at - now;
  if (left < 0) return `expired: ${refileLine(r.id)} audits it again under a new id`;
  if (left > EXPIRY_WARN_S) return null;
  return `expires in ${left < 3600 ? `${Math.max(1, Math.round(left / 60))} min` : `${Math.round(left / 3600)} h`} (${localStamp(r.expires_at * 1000)}): apply before then, or ${refileLine(r.id)}`;
}
export const cleanTitle = (r: CleanRequest) => `Clean ${r.host}: ${[r.remove ? `${r.remove} worktree${r.remove === 1 ? "" : "s"}, up to ${gb(r.upper)} (du upper bound; df measures each batch)` : null, r.fq_count ? `${r.fq_count} fleetq workspace${r.fq_count === 1 ? "" : "s"}, about ${gb(r.fq_bytes)} (fleetq's measure)` : null, r.scratch_count ? `${r.scratch_count} CI scratch folder${r.scratch_count === 1 ? "" : "s"}, about ${gb(r.scratch_bytes)} (du)` : null, r.archive_count ? `${r.archive_count} fleetq archive${r.archive_count === 1 ? "" : "s"} purged, ${gb(r.archive_bytes)}` : null, r.caches.length ? `${r.caches.length} cache${r.caches.length === 1 ? "" : "s"}, up to ${gb(r.cache_bytes)}` : null].filter(Boolean).join("; ") || "nothing to remove"}`;

/** An agent (or anyone) asks: the chosen worktrees, audited now, frozen as one pending plan. */
export async function request(db: Database, ctx: Ctx, host: string, a: { candidates: string[]; reason: string; allRemovable?: boolean; roots?: string[]; minAgeD?: number; workspaces?: string[]; olderThanD?: number; caches?: string[]; fleetq?: FqRead; fleetqRun?: Exec; scratchOlderThanD?: number; scratchPaths?: string[]; archivesOlderThanD?: number; archiveNames?: string[] }, run: Exec = exec, now = Math.floor(Date.now() / 1000)) {
  ensure(db);
  const reason = a.reason.trim();
  if (!reason) throw new BoardError("a clean request needs a reason", "invalid", 'chaos storage clean request <machine> --candidates … --reason "why"');
  const wantFq = !!a.workspaces?.length || a.olderThanD != null;
  const wantCaches = a.caches ?? [];
  const wantScratch = a.scratchOlderThanD != null || !!a.scratchPaths?.length, wantArchives = a.archivesOlderThanD != null || !!a.archiveNames?.length;
  if (!a.candidates.length && !a.allRemovable && !wantFq && !wantCaches.length && !wantScratch && !wantArchives) throw new BoardError("name what to remove", "invalid", "worktrees: --candidates ~/a,~/b or --all-removable; fleetq workspaces: --workspaces <names> or --older-than <days>; caches: --caches <paths>; CI scratch: --scratch-older-than <days>; fleetq archives: --archives-older-than <days> (chaos storage candidates --scratch --archives lists them)");
  const unknown = wantCaches.filter((p) => !CACHES.some((c) => c.path === p));
  if (unknown.length) throw new BoardError(`not a known cache: ${unknown.slice(0, 3).join(", ")}`, "invalid", "chaos storage candidates --caches lists the known caches with their paths");
  // Measured now, on the machine; one that isn't there is left out.
  const caches = wantCaches.length ? await sizeCaches(db, host, wantCaches, run) : [];
  if (caches == null) throw new BoardError(`couldn't measure the caches on ${host}`, "conflict", "try again, or raise storage.scan_timeout_s");
  const audit = a.allRemovable ? await allRemovable(db, host, a, run)
    : a.candidates.length ? await candidates(db, host, { only: a.candidates, minAgeD: a.minAgeD, fleetq: false }, run) : { candidates: [] as Candidate[], gone: [] as string[] }; // ~/… expands on the machine
  const plan = audit.candidates;
  let fleetq: FqPlan | null = null;
  if (wantFq) {
    const r = await (a.fleetq ?? (() => fq.read()))();
    const s = fq.summary(r, host, a.olderThanD ?? a.minAgeD ?? 7);
    if (!s.managed) throw new BoardError(`no fleetq workspaces to clean on ${host}: ${s.note}`, "invalid", "the worktrees alone: --candidates");
    const all = fq.candidates(r, host, a.olderThanD ?? a.minAgeD ?? Number(getSetting(db, "storage.candidate_min_age_d") ?? 7));
    const named = a.workspaces?.length ? all.filter((c) => a.workspaces!.includes(c.name)) : all;
    const missing = (a.workspaces ?? []).filter((n) => !all.some((c) => c.name === n));
    if (missing.length) throw new BoardError(`fleetq has no workspace ${missing.slice(0, 3).join(", ")} on ${host}`, "not_found", "chaos storage candidates lists them");
    const go = named.filter((c) => c.action === "clean");
    fleetq = { clean: go, keep: a.workspaces?.length ? named.filter((c) => c.action === "keep") : [], call: `fleetq clean --json --host ${host} <${go.length} names>` };
  }
  let scratchRows: scratch.ScratchRow[] = [];
  if (wantScratch) {
    const roots = (getSetting(db, "storage.scratch_roots") as string[] | null) ?? [];
    if (!roots.length) throw new BoardError("no scratch roots: the setting storage.scratch_roots is empty", "invalid", 'the owner sets it: chaos settings set storage.scratch_roots \'["~/build"]\'');
    const got = await scratch.auditScratch(run, (sc) => argvFor(host, sc).argv, roots, a.scratchOlderThanD ?? Number(getSetting(db, "storage.candidate_min_age_d") ?? 7), a.scratchPaths?.length ? a.scratchPaths : undefined);
    if (got == null) throw new BoardError(`couldn't audit the scratch folders on ${host}`, "conflict", "try again");
    scratchRows = got;
  }
  let archiveRows: scratch.ArchiveRow[] = [];
  if (wantArchives) {
    const got = await scratch.readArchives(a.fleetqRun ?? fq.run, host);
    if (!got.ok) throw new BoardError(`couldn't read fleetq's archives on ${host}: ${got.error}`, "conflict", "fleetq archives --host <machine>");
    const all = scratch.archiveCandidates(got.rows, host, a.archivesOlderThanD ?? 7);
    archiveRows = a.archiveNames?.length ? all.filter((x) => a.archiveNames!.includes(x.name)) : all;
    const missing = (a.archiveNames ?? []).filter((n) => !all.some((x) => x.name === n));
    if (missing.length) throw new BoardError(`fleetq has no archive ${missing.slice(0, 3).join(", ")} on ${host}`, "not_found", "fleetq archives --host <machine>");
  }
  for (const g of audit.gone) plan.push({ path: g, display: g, kind: "worktree", branch: "", dirty: 0, untracked: 0, unpushed: null, last_commit_at: null, common_dir: "", size: null, age_d: null, in_use: [], owner: null, action: "keep", why: ["not there (or not a repository)"], recreate: null });
  // A request for the owner replaces the machine's open one; auto-clean's and Apply's internal requests never touch it.
  if (ctx.actor !== AUTO_ACTOR && ctx.actor !== APPLY_ACTOR) db.run("UPDATE resource_requests SET state = 'superseded' WHERE kind = 'storage' AND verb = 'clean' AND host = ? AND state = 'pending'", [host.toLowerCase()]);
  const id = Number(db.run("INSERT INTO resource_requests (kind, host, by, reason, plan, at, expires_at) VALUES ('storage', ?, ?, ?, ?, ?, ?)",
    [host.toLowerCase(), ctx.actor, reason, JSON.stringify({ worktrees: plan, fleetq, caches, scratch: scratchRows, archives: archiveRows, min_age_d: a.minAgeD ?? null }), now, now + REQUEST_TTL_S]).lastInsertRowid);
  const r = out(db.query<any, [number]>("SELECT * FROM resource_requests WHERE id = ?").get(id), now);
  const cover = coverage(db, r, now);
  return { request: r, apply: applyLine(id), grant: cover.grant ? { id: cover.grant.id, name: cover.grant.name, covers: !cover.missing.length, missing: cover.missing } : null,
    compact: [`Request ${id}: ${cleanTitle(r)}. ${cover.grant && !cover.missing.length ? `Covered by cleanup grant ${cover.grant.id}: you may apply it: ${applyLine(id)}` : "Waiting on the owner; nothing removed."}`, ...planLines(r.plan), ...fqPlanLines(r.fleetq), ...scratchLines(r.scratch), ...archiveLines(r.archives), ...cacheLines(r.caches), "",
      ...(cover.grant && cover.missing.length ? [`not covered by cleanup grant ${cover.grant.id}: ${cover.missing.map((m) => `${m.what} (${m.why})`).slice(0, 5).join("; ")}`] : []),
      `the owner applies, at a terminal: ${applyLine(id)}`].join("\n") };
}
/** --all-removable: every worktree the audit under --roots marks removable, plus any named with --candidates. */
async function allRemovable(db: Database, host: string, a: { candidates: string[]; roots?: string[]; minAgeD?: number }, run: Exec) {
  const full = await candidates(db, host, { roots: a.roots?.length ? a.roots : undefined, minAgeD: a.minAgeD, fleetq: false }, run);
  const named = new Set(a.candidates);
  const plan = full.candidates.filter((c) => c.action === "remove" || named.has(c.path) || named.has(c.display));
  if (!plan.some((c) => c.action === "remove")) throw new BoardError(`no removable worktree on ${host} (${full.candidates.length} audited, each kept)`, "conflict", `chaos storage candidates ${host} says why each is kept`);
  return { candidates: plan, gone: [] as string[] };
}

/** Audit an expired (or any unapplied) request's own selection again: a new request, a new id, the same reason. */
export async function refile(db: Database, ctx: Ctx, id: number, run: Exec = exec, now = Math.floor(Date.now() / 1000), o: { fleetq?: FqRead; fleetqRun?: Exec } = {}) {
  ensure(db);
  const row = db.query<any, [number]>("SELECT * FROM resource_requests WHERE id = ? AND kind = 'storage' AND verb = 'clean'").get(id);
  if (!row) throw new BoardError(`no clean request ${id}`, "not_found", "chaos storage clean list shows them");
  if (row.state === "applied") throw new BoardError(`clean request ${id} was applied`, "conflict", `ask afresh: chaos storage clean request ${row.host} --all-removable --reason "…"`);
  const r = out(row, now);
  const fqNames = r.fleetq ? [...r.fleetq.clean, ...r.fleetq.keep].map((c) => c.name) : [];
  const raw = JSON.parse(row.plan), minAgeD = Array.isArray(raw) ? undefined : raw.min_age_d ?? undefined;
  const got = await request(db, ctx, r.host, {
    candidates: r.plan.map((c) => c.path), minAgeD, workspaces: fqNames, caches: r.caches.map((c) => c.path),
    scratchPaths: r.scratch.map((x) => x.path), archiveNames: r.archives.map((x) => x.name),
    reason: `${r.reason.replace(/ \(refiled from request \d+\)$/, "")} (refiled from request ${id})`, fleetq: o.fleetq, fleetqRun: o.fleetqRun,
  }, run, now);
  return { ...got, refiled_from: id, compact: `Refiled request ${id} as ${got.request.id}.\n${got.compact}` };
}

const scratchLines = (rows: scratch.ScratchRow[]) => rows.map((x) => `  ${x.action === "remove" ? "remove" : "keep  "}  ${x.path}  ${gb(x.bytes)}  ${x.age_d ?? "?"} d: ${x.why.join("; ")}`);
const archiveLines = (rows: scratch.ArchiveRow[]) => rows.map((x) => `  ${x.action === "purge" ? "purge " : "keep  "}  fleetq archive ${x.name}  ${gb(x.bytes)}  ${x.archive}: ${x.why}`);

/** What the request would remove, by cleanup kind and age: what a grant must cover. */
export function removals(r: CleanRequest): grants.Removal[] {
  return [
    ...r.plan.filter((c) => c.action === "remove").map((c) => ({ kind: "worktree" as const, what: c.display, age_d: c.age_d })),
    ...(r.fleetq?.clean ?? []).map((c) => ({ kind: "fleetq-workspaces" as const, what: `fleetq ${c.kind} ${c.name}`, age_d: c.age_d })),
    ...r.scratch.filter((x) => x.action === "remove").map((x) => ({ kind: "ci-scratch" as const, what: x.path, age_d: x.age_d })),
    ...r.archives.filter((x) => x.action === "purge").map((x) => ({ kind: "fleetq-archives" as const, what: `fleetq archive ${x.name}`, age_d: x.age_d })),
  ];
}
/** The machine's live cleanup grant and what of the request it doesn't cover. */
function coverage(db: Database, r: CleanRequest, now: number, who?: { pane: string | null; agent_token: string }): { grant: grants.CleanGrant | null; why: string | null; missing: { what: string; why: string }[] } {
  return can<ReturnType<typeof coverage>>(db, who ?? { pane: null, agent_token: "no token" }, { action: "clean", resource: "resources/storage", target: r.host, detail: { removals: removals(r), anyHolder: !who }, now }).hold;
}
const cacheLines = (c: CacheRow[]) => c.map((x) => `  cache   ${x.path}  ${gb(x.bytes)}  ${x.what}: ${boardCaches.classOf(x.path) ? `the board runs ${boardCaches.classOf(x.path)!.cmd}` : `needs you: ${x.cmd}`}`);
const fqPlanLines = (f: FqPlan | null) => (!f ? [] : [`  fleetq: ${f.call}`, ...f.clean.slice(0, 20).map((c) => `  clean   ${c.name}  ${c.kind}  ${gb(c.size_bytes)}  ${c.owner}: ${c.does}`), ...(f.clean.length > 20 ? [`  … ${f.clean.length - 20} more`] : []), ...f.keep.map((c) => `  keep    ${c.name}: ${c.why}`)]);
const planLines = (plan: Candidate[]) => plan.map((c) => `  ${c.action === "remove" ? "remove" : "keep  "}  ${c.display}  ${c.branch || "-"}  ${gb(c.size)}${c.owner ? `  (${c.owner})` : ""}: ${c.why.join("; ")}`);

// ---- apply ----

/** The owner typing in their own terminal (actorFor gives cli:owner only to a CLI call from a tty): not the page, not an agent. */
const ownerAtTerminal = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";
const BATCH = 5;

interface FqRow { c: fq.FqCandidate; action: string; freed: number | null }
/**
 * Apply a request, claimed first: pending → applying in one statement, so two applies of the same request never run at
 * once (the second is told it is applying). A refusal or a failure before the end puts it back to pending.
 */
export async function apply(db: Database, ctx: Ctx, id: number, run: Exec = exec, now = Math.floor(Date.now() / 1000), o: { fleetq?: FqRead; fleetqRun?: Exec } = {}) {
  ensure(db);
  const claimed = db.run("UPDATE resource_requests SET state = 'applying' WHERE id = ? AND kind = 'storage' AND verb = 'clean' AND state = 'pending'", [id]).changes > 0;
  if (!claimed) return applyClaimed(db, ctx, id, run, now, o, false); // says exactly why not: no such request, applying, applied…
  try { return await applyClaimed(db, ctx, id, run, now, o, true); }
  finally { db.run("UPDATE resource_requests SET state = 'pending' WHERE id = ? AND state = 'applying'", [id]); }
}
async function applyClaimed(db: Database, ctx: Ctx, id: number, run: Exec, now: number, o: { fleetq?: FqRead; fleetqRun?: Exec }, claimed: boolean) {
  const owner = ownerAtTerminal(ctx);
  const row = db.query<any, [number]>("SELECT * FROM resource_requests WHERE id = ? AND kind = 'storage' AND verb = 'clean'").get(id);
  if (!row) throw new BoardError(`no clean request ${id}`, "not_found", "chaos needs lists the pending ones");
  if (row.state !== (claimed ? "applying" : "pending")) throw new BoardError(`clean request ${id} is ${row.state}`, "conflict", row.state === "applying" ? "another apply runs it now" : "audit again: chaos storage candidates");
  const r = out(row, now);
  if (r.expired) throw new BoardError(`clean request ${id} expired`, "conflict", `audit it again under a new id: ${refileLine(id)}`);
  let under: grants.CleanGrant | null = null;
  const manual = !owner && ctx.actor === APPLY_ACTOR;
  const auto = !owner && (ctx.actor === AUTO_ACTOR || manual);
  if (auto) {
    // Auto-clean (storage.autoclean) or the page's Apply, each on the owner's word: only the safe classes, each at its age.
    const no = autoRefusal(db, r, manual);
    if (no) throw new BoardError(`auto-clean can't apply request ${id}: ${no}`, "forbidden", `the owner types: ${applyLine(id)}`);
  } else if (!owner) {
    if (ctx.browser) throw new BoardError("only the owner, at a terminal, applies a cleanup (the page never does)", "forbidden", `the owner types: ${applyLine(id)}`);
    const c = coverage(db, r, now, gl.callerOf(db, ctx));
    if (!c.grant && c.why?.includes("covers only its holder")) throw gl.refuseHolder(db, ctx, `storage clean apply ${id}`, /is for (.*), not /.exec(c.why)?.[1] ?? "another pane");
    if (!c.grant) throw new BoardError(`only the owner, at a terminal, applies a cleanup (${c.why})`, "forbidden", `the owner types: ${applyLine(id)}; or grants cleanups on ${r.host}: ${grants.ownerGrantLine(r.host, grants.CLEAN_KINDS, 7, now)}`);
    if (c.missing.length) throw new BoardError(`cleanup grant ${c.grant.id} doesn't cover all of request ${id}: ${c.missing.slice(0, 5).map((m) => `${m.what} (${m.why})`).join("; ")}${c.missing.length > 5 ? ` and ${c.missing.length - 5} more` : ""}`, "forbidden", `the owner types: ${applyLine(id)}; or ask again for only what the grant covers`);
    under = c.grant;
  }
  const want = r.plan.filter((c) => c.action === "remove");
  // Check each again: anything that changed since the plan (changes, files, commits, a process in it) stays.
  const fresh = new Map(want.length ? (await candidates(db, r.host, { only: want.map((c) => c.path), minAgeD: 0, fleetq: false }, run)).candidates.map((c) => [c.path, c]) : []);
  const rows: { c: Candidate; action: string; batch: number | null; freed: number | null }[] = [];
  const go: Candidate[] = [];
  for (const c of want) {
    const f = fresh.get(c.path);
    const changed = !f ? ["it is gone"] : [f.dirty ? `${f.dirty} tracked changes` : "", f.untracked ? `${f.untracked} untracked files` : "", f.unpushed ? `${f.unpushed} commits on no remote` : "", f.unpushed == null ? "commits on no remote unknown" : "", f.in_use.length ? `in use by pid ${f.in_use.map((u) => u.pid).join(", ")}` : "", f.branch !== c.branch ? `branch now ${f.branch}` : ""].filter(Boolean);
    if (changed.length) rows.push({ c, action: `skipped: changed since the plan (${changed.join("; ")})`, batch: null, freed: null });
    else go.push(c);
  }
  // A recovery card for every path before anything goes (storage-recovery.ts); a path with no card stays.
  const carded = new Map<string, number>();
  const card = async (ts: recovery.Target[]) => {
    const w = await recovery.writeCards(db, r.host, id, ts, run, now);
    for (const [p, cid] of w.cards) carded.set(p, cid);
    return w.missing;
  };
  const noCard = await card(go.map((c) => ({ kind: "worktree", path: c.path, label: c.display, by: c.owner, why: c.why.join("; "), recipe: c.recreate, common_dir: c.common_dir, bytes: c.size })));
  for (const c of go.filter((x) => noCard.has(x.path))) { rows.push({ c, action: `skipped: no recovery card (${noCard.get(c.path)})`, batch: null, freed: null }); go.splice(go.indexOf(c), 1); }
  const minFree = Number(getSetting(db, "storage.clean_min_batch_mb") ?? 256) * 1024 ** 2;
  const runRec = runStart(db, ctx, { label: `storage clean ${r.host}: ${[go.length ? `${go.length} worktrees` : "", r.fleetq?.clean.length ? `${r.fleetq.clean.length} fleetq workspaces` : "", r.scratch_count ? `${r.scratch_count} scratch folders` : "", r.archive_count ? `${r.archive_count} archives` : ""].filter(Boolean).join(", ") || "nothing"} (request ${id}${under ? `, grant ${under.id}` : ""})`, machine: r.host });
  const notes: string[] = [];
  const main = async () => { const d = await reach(argvFor(r.host, DISK_SCRIPT).argv, 20_000, run); const p = d.out ? parseDisk(d.out, Date.now()) : null; if (p) record(db, r.host, p); return p?.main?.free ?? null; };
  let stopped: string | null = null;
  for (let b = 0; b * BATCH < go.length; b++) {
    const batch = go.slice(b * BATCH, b * BATCH + BATCH);
    if (stopped) { for (const c of batch) rows.push({ c, action: `not attempted: ${stopped}`, batch: null, freed: null }); continue; }
    const before = await main();
    const script = batch.map((c) => `if git --git-dir=${shq(c.common_dir)} worktree remove ${shq(c.path)} 2>/tmp/chaos-wt-err.$$; then echo "ok ${c.path}"; else echo "fail ${c.path} $(head -c 200 /tmp/chaos-wt-err.$$ | tr '\\n' ' ')"; fi; rm -f /tmp/chaos-wt-err.$$`).join("; ") + '; echo "#end"';
    const res = (await reach(argvFor(r.host, script).argv, 300_000, run)).out ?? "";
    const after = await main();
    const freed = before != null && after != null ? after - before : null;
    const ok = batch.filter((c) => res.split("\n").includes(`ok ${c.path}`));
    for (const c of batch) {
      const fail = new RegExp(`^fail ${c.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (.*)$`, "m").exec(res)?.[1];
      rows.push({ c, action: ok.includes(c) ? "removed (branch kept)" : `not removed: ${fail?.trim() || "no answer"}`, batch: b + 1, freed });
    }
    notes.push(`batch ${b + 1}: ${ok.length}/${batch.length} removed, df ${gb(before)} → ${gb(after)} free (${freed == null ? "not measured" : `${freed >= 0 ? "+" : "−"}${gb(Math.abs(freed))}`})`);
    db.run("UPDATE runs SET note = ?, last_beat = ? WHERE id = ?", [notes.join("; ").slice(0, 900), Math.floor(Date.now() / 1000), runRec.id]);
    if (freed != null && freed < minFree && b * BATCH + BATCH < go.length) stopped = `batch ${b + 1} freed ${gb(Math.max(0, freed))}, under storage.clean_min_batch_mb (${gb(minFree)})`;
  }
  for (const c of r.plan.filter((x) => x.action === "keep")) rows.push({ c, action: `kept: ${c.why.join("; ")}`, batch: null, freed: null });
  // fleetq's workspaces: checked again (pinned, in use, used since the plan, gone), then one fleetq clean with
  // df on the host before and after. fleetq's own refusals come back in the rows.
  const fqRows: FqRow[] = [];
  let fqFreed: number | null = null;
  if (r.fleetq?.clean.length) {
    const now2 = await (o.fleetq ?? (() => fq.read()))();
    const live = new Map(now2.workspaces.filter((w) => w.host.toLowerCase() === r.host).map((w) => [w.name, w]));
    const go2: fq.FqCandidate[] = [];
    for (const c of r.fleetq.clean) {
      const w = live.get(c.name);
      const why = !now2.ok ? `fleetq didn't answer: ${now2.error}` : !w ? "gone" : w.pinned ? "pinned since the plan" : w.in_use ? `in use: ${w.in_use_by ?? "a job"}` : w.last_used_ms > c.last_used_ms ? "used since the plan" : "";
      if (why) fqRows.push({ c, action: `skipped: ${why}`, freed: null }); else go2.push(c);
    }
    const fqNoCard = await card(go2.map((c) => ({ kind: "fleetq-workspace", path: c.path, label: `fleetq ${c.kind} ${c.name}`, by: [c.owner, c.repo ? `repo ${c.repo}` : null].filter(Boolean).join(" · ") || null, why: c.why, recipe: c.recreate, bytes: c.size_bytes })));
    for (const c of go2.filter((x) => fqNoCard.has(x.path))) { fqRows.push({ c, action: `skipped: no recovery card (${fqNoCard.get(c.path)})`, freed: null }); go2.splice(go2.indexOf(c), 1); }
    if (go2.length) {
      const before = await main();
      const res = await fq.clean(r.host, go2.map((c) => c.name), o.fleetqRun);
      const after = await main();
      fqFreed = before != null && after != null ? after - before : null;
      for (const c of go2) {
        const done = res.cleaned.find((x) => x.name === c.name), refused = res.refused.find((x) => x.name === c.name);
        fqRows.push({ c, action: done ? (c.does.startsWith("archive") ? "archived (restorable)" : "deleted") : refused ? `refused by fleetq: ${refused.reason}` : res.not_found.includes(c.name) ? "fleetq didn't find it" : "no answer from fleetq", freed: done?.freed_bytes ?? null });
      }
      const byName = new Map(res.cleaned.map((x) => [x.name, x.freed_bytes]));
      const archived = go2.filter((c) => byName.has(c.name) && c.does.startsWith("archive")), deleted = go2.filter((c) => byName.has(c.name) && !c.does.startsWith("archive"));
      const sumOf = (cs: fq.FqCandidate[]) => cs.reduce((s, c) => s + (byName.get(c.name) ?? 0), 0);
      notes.push(`fleetq: ${res.cleaned.length}/${go2.length} cleaned, ${res.refused.length} refused: ${deleted.length} deleted (${gb(sumOf(deleted))}, gone), ${archived.length} archived (${gb(sumOf(archived))} moved into fleetq's archives, still on disk until purged: --archives-older-than)` +
        `; df ${gb(before)} → ${gb(after)} free (${fqFreed == null ? "not measured" : `${fqFreed >= 0 ? "+" : "−"}${gb(Math.abs(fqFreed))}`}; other writers on this disk move df too)`);
      db.run("UPDATE runs SET note = ?, last_beat = ? WHERE id = ?", [notes.join("; ").slice(0, 900), Math.floor(Date.now() / 1000), runRec.id]);
    }
  }
  for (const c of r.fleetq?.keep ?? []) fqRows.push({ c, action: `kept: ${c.why}`, freed: null });
  // CI scratch: each folder audited again (open, changed, a repository with work in it, gone) and removed in batches with df around each.
  const scRows: { path: string; action: string; bytes: number | null }[] = [];
  let scFreed: number | null = null;
  const scWant = r.scratch.filter((x) => x.action === "remove");
  if (scWant.length) {
    const roots = [...new Set(scWant.map((x) => x.root))];
    const fresh = await scratch.auditScratch(run, (sc) => argvFor(r.host, sc).argv, roots, 0, scWant.map((x) => x.path));
    const now2 = new Map((fresh ?? []).map((x) => [x.path, x]));
    const ok: scratch.ScratchRow[] = [];
    for (const x of scWant) {
      const f = now2.get(x.path);
      const why = !fresh ? "the re-check didn't answer" : !f ? "gone" : f.action !== "remove" ? f.why.join("; ") : (f.mtime ?? 0) > (x.mtime ?? 0) ? "changed since the plan" : "";
      if (why) scRows.push({ path: x.path, action: `skipped: ${why}`, bytes: null }); else ok.push(f!);
    }
    const scNoCard = await card(ok.map((x) => ({ kind: "ci-scratch", path: x.path, label: x.path, by: null, why: x.why.join("; "), recipe: null, bytes: x.bytes })));
    for (const x of ok.filter((y) => scNoCard.has(y.path))) { scRows.push({ path: x.path, action: `skipped: no recovery card (${scNoCard.get(x.path)})`, bytes: null }); ok.splice(ok.indexOf(x), 1); }
    for (let b = 0; b * BATCH < ok.length; b++) {
      const batch = ok.slice(b * BATCH, b * BATCH + BATCH);
      const before = await main();
      const res = (await reach(argvFor(r.host, scratch.removeScript(batch)).argv, 600_000, run)).out ?? "";
      const after = await main();
      if (before != null && after != null) scFreed = (scFreed ?? 0) + (after - before);
      for (const x of batch) scRows.push({ path: x.path, action: res.split("\n").includes(`ok ${x.path}`) ? "removed" : "not removed", bytes: x.bytes });
      notes.push(`scratch batch ${b + 1}: ${batch.filter((x) => res.split("\n").includes(`ok ${x.path}`)).length}/${batch.length} removed (du ${gb(batch.reduce((s, x) => s + (x.bytes ?? 0), 0))}, deleted); df ${gb(before)} → ${gb(after)} free`);
    }
  }
  // fleetq archives: read again (pinned or gone since the plan stays), purged with fleetq clean --purge.
  const arRows: { name: string; archive: string; action: string; bytes: number }[] = [];
  let arFreed: number | null = null;
  const arWant = r.archives.filter((x) => x.action === "purge");
  if (arWant.length) {
    const fqRun = o.fleetqRun ?? fq.run;
    const live = await scratch.readArchives(fqRun, r.host);
    const have = new Map(live.rows.map((x) => [x.name, x]));
    const go3 = arWant.filter((x) => { const l = have.get(x.name); const why = !live.ok ? `fleetq didn't answer: ${live.error}` : !l ? "gone" : l.pinned ? "pinned since the plan" : l.current ? "the lane's current archive now: the only copy of its work" : (l as { holds_work?: boolean }).holds_work ? "fleetq says it holds work" : ""; if (why) arRows.push({ name: x.name, archive: x.archive, action: `skipped: ${why}`, bytes: x.bytes }); return !why; });
    const arPath = (x: scratch.ArchiveRow) => x.archive || `fleetq archive ${x.name}`;
    const arNoCard = await card(go3.map((x) => ({ kind: "fleetq-archive", path: arPath(x), label: `fleetq archive ${x.name}`, by: x.owner || null, why: x.why, recipe: null, bytes: x.bytes })));
    for (const x of go3.filter((y) => arNoCard.has(arPath(y)))) { arRows.push({ name: x.name, archive: x.archive, action: `skipped: no recovery card (${arNoCard.get(arPath(x))})`, bytes: x.bytes }); go3.splice(go3.indexOf(x), 1); }
    if (go3.length) {
      const before = await main();
      const res = await scratch.purgeArchives(fqRun, r.host, go3.map((x) => x.name));
      const after = await main();
      arFreed = before != null && after != null ? after - before : null;
      for (const x of go3) { const rf = res.refused.find((y) => y.name === x.name); arRows.push({ name: x.name, archive: x.archive, action: rf ? `refused by fleetq: ${rf.reason}` : res.purged.some((y) => y.name === x.name) ? "purged (deleted; no restore)" : "no answer from fleetq", bytes: x.bytes }); }
      notes.push(`fleetq archives: ${res.purged.length}/${go3.length} purged, ${gb(go3.filter((x) => res.purged.some((y) => y.name === x.name)).reduce((s, x) => s + x.bytes, 0))} deleted; df ${gb(before)} → ${gb(after)} free (other writers on this disk move df too)`);
    }
  }
  // Caches: the board runs the board-run classes itself (the owner's apply; under a grant only the classes it names),
  // each with the tool's own command, a recovery card first; the rest need the owner (an app to quit, a choice).
  let cacheRes: Awaited<ReturnType<typeof boardCaches.clear>> = { rows: [], freed: 0, line: "" };
  const allowed = owner ? null : can<Set<string>>(db, gl.callerOf(db, ctx), { action: "clear-cache", resource: "resources/storage", target: r.host, detail: { anyHolder: true }, now }).hold;
  const cacheGo = r.caches.filter((c) => { const k = boardCaches.classOf(c.path)?.kind; return !!k && (allowed == null || allowed.has(k)); });
  const cacheLeft = r.caches.filter((c) => !cacheGo.includes(c));
  if (cacheGo.length) { cacheRes = await boardCaches.clear(db, r.host, cacheGo, run, { request: id, fleetq: o.fleetq }); if (cacheRes.line) notes.push(cacheRes.line); }
  runEnd(db, ctx, runRec.id, { state: "done", note: notes.join("; ").slice(0, 900) || "nothing removed" });
  const outcome = (path: string, action: string) => { const cid = carded.get(path); return cid == null ? [] : [{ id: cid, outcome: action }]; };
  recovery.noteOutcomes(db, [...rows.flatMap((x) => outcome(x.c.path, x.action)), ...fqRows.flatMap((x) => outcome(x.c.path, x.action)), ...scRows.flatMap((x) => outcome(x.path, x.action)),
    ...arRows.flatMap((x) => outcome(x.archive || `fleetq archive ${x.name}`, x.action))]);
  const cardsLine = carded.size ? `${carded.size} recovery card${carded.size === 1 ? "" : "s"} written first: chaos storage restore ${id}` : null;
  const total = notes.length ? rows.filter((x) => x.batch != null).reduce((m, x) => m.set(x.batch!, x.freed ?? 0), new Map<number, number>()) : new Map();
  const freedTotal = [...total.values()].reduce((s, v) => s + v, 0) + (fqFreed ?? 0) + (scFreed ?? 0) + (arFreed ?? 0);
  const result = {
    removed: rows.filter((x) => x.action.startsWith("removed")).length, skipped: rows.filter((x) => !x.action.startsWith("removed")).length, freed: freedTotal, batches: notes, stopped, run: runRec.id,
    caches: cacheRes.rows, caches_left: cacheLeft.map((c) => ({ path: c.path, what: c.what, cmd: c.cmd, bytes: c.bytes })), caches_freed: cacheRes.freed,
    scratch: scRows.length ? { removed: scRows.filter((x) => x.action === "removed").length, skipped: scRows.filter((x) => x.action !== "removed").length, du_bytes: scRows.filter((x) => x.action === "removed").reduce((s, x) => s + (x.bytes ?? 0), 0), df_freed: scFreed } : null,
    archives: arRows.length ? { purged: arRows.filter((x) => x.action.startsWith("purged")).length, bytes: arRows.filter((x) => x.action.startsWith("purged")).reduce((s, x) => s + x.bytes, 0), df_freed: arFreed } : null,
    grant: under ? { id: under.id, name: under.name } : null, cards: carded.size,
    fleetq: r.fleetq ? { cleaned: fqRows.filter((x) => x.action === "deleted" || x.action.startsWith("archived")).length, refused: fqRows.filter((x) => x.action.startsWith("refused")).map((x) => ({ name: x.c.name, reason: x.action.replace(/^refused by fleetq: /, "") })), skipped: fqRows.filter((x) => x.action.startsWith("skipped")).length, df_freed: fqFreed } : null,
  };
  db.run("UPDATE resource_requests SET state = 'applied', run_id = ?, result = ? WHERE id = ?", [runRec.id, JSON.stringify(result), id]);
  const notices = notify(db, ctx, r, rows, fqRows);
  const did = [result.removed ? `${result.removed} worktree${result.removed === 1 ? "" : "s"} removed` : "", result.fleetq?.cleaned ? `${result.fleetq.cleaned} fleetq workspace${result.fleetq.cleaned === 1 ? "" : "s"} cleaned` : "",
    result.scratch?.removed ? `${result.scratch.removed} scratch folder${result.scratch.removed === 1 ? "" : "s"} removed` : "", result.archives?.purged ? `${result.archives.purged} archive${result.archives.purged === 1 ? "" : "s"} purged` : ""].filter(Boolean);
  const kept = rows.filter((x) => !x.action.startsWith("removed")).length + fqRows.filter((x) => !(x.action === "deleted" || x.action.startsWith("archived"))).length + scRows.filter((x) => x.action !== "removed").length + arRows.filter((x) => !x.action.startsWith("purged")).length;
  const deleted = rows.filter((x) => x.action.startsWith("removed")).reduce((a, x) => a + (x.c.size ?? 0), 0) + fqRows.reduce((a, x) => a + (x.freed ?? 0), 0)
    + scRows.filter((x) => x.action === "removed").reduce((a, x) => a + (x.bytes ?? 0), 0) + arRows.filter((x) => x.action.startsWith("purged")).reduce((a, x) => a + x.bytes, 0);
  const compactHead = `Cleaned ${r.host}${under ? ` under cleanup grant ${under.id}` : ""}: ${did.join(", ") || "nothing removed"}${kept ? `, ${kept} kept or skipped` : ""}, ${gb(freedTotal)} more free by df (other writers on the disk count too), run ${runRec.id}`;
  const what = [...rows.filter((x) => x.action.startsWith("removed")).map((x) => x.c.display), ...fqRows.filter((x) => x.action === "deleted" || x.action.startsWith("archived")).map((x) => `fleetq ${x.c.name} (${x.action})`), ...scRows.filter((x) => x.action === "removed").map((x) => x.path), ...arRows.filter((x) => x.action.startsWith("purged")).map((x) => `archive ${x.name}`)];
  const evidence = [compactHead, ...notes, ...(cardsLine ? [cardsLine] : [])].join("\n").slice(0, 2000);
  // Every apply writes its ledger row: under a grant (its basis), or the owner's own at a terminal.
  const headline = `cleaned ${gb(deleted)} on ${r.host}: ${did.join(", ") || "nothing"}`;
  try { ledger.decide(db, ctx, { kind: "cleanup", project: "chaos-board", title: (auto ? headline : `Cleaned ${r.host} (request ${id})`).slice(0, 200), recommended: manual ? "clean what Apply named, each checked again, recovery cards first" : auto ? "auto-clean the safe classes, recovery cards first" : "apply the request as frozen, recovery cards first", chosen: `${what.length} removed: ${what.slice(0, 8).join(", ")}${what.length > 8 ? ", …" : ""}`.slice(0, 500), basis: under ? `grant:${under.name}` : manual ? APPLY_WORD : auto ? OWNER_WORD : "owner", evidence }); } catch (e) { notes.push(`ledger row not written: ${(e as Error).message}`); }
  // Auto-clean tells the owner what it did: one line, no action asked (the ledger row has the detail).
  if (auto && what.length) {
    const t = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
    store.itemAdd(db, { actor: "storage", role: "owner" }, t, headline, { needs_you: 0, source: "auto:storage-clean", key: `auto:storage-clean:${id}`, meta: `${evidence}\nRemoved: ${what.join(", ").slice(0, 1500)}\nRestore: chaos storage restore ${id}\nStop it: chaos settings set storage.autoclean false` });
  }
  if (under) {
    const t = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
    store.itemAdd(db, { actor: "storage", role: "owner" }, t, `FYI: ${ctx.actor} cleaned ${r.host} under cleanup grant ${under.id}: ${gb(freedTotal)} by df`, { needs_you: 1, source: "auto:storage-fyi", key: `auto:storage-fyi:${id}`, meta: `${evidence}\nRemoved: ${what.join(", ").slice(0, 1500)}\nStop it: chaos storage clean revoke ${under.id}` });
  }
  return { ...result, headline, rows: rows.map((x) => ({ path: x.c.display, owner: x.c.owner, action: x.action, batch: x.batch, freed: x.freed, recreate: x.c.recreate })),
    fleetq_rows: fqRows.map((x) => ({ name: x.c.name, kind: x.c.kind, owner: x.c.pane, action: x.action, freed: x.freed, recreate: x.c.recreate })), notices,
    scratch_rows: scRows, archive_rows: arRows,
    compact: [compactHead, ...notes.map((n) => `  ${n}`), ...(stopped ? [`  stopped: ${stopped}`] : []), ...(cardsLine ? [`  ${cardsLine}`] : []), ...boardCaches.cacheLines(cacheRes.rows), ...cacheLeft.map((c) => `  ${c.what}: needs you (${c.cmd}): open it in a terminal`)].join("\n") };
}
const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * Several requests, in order. Each is checked and applied on its own (audited again, under the owner or a
 * grant); one that is refused, expired or fails is reported and the rest still run. One line each, then a total.
 */
export async function applyMany(db: Database, ctx: Ctx, ids: number[], run: Exec = exec, now = Math.floor(Date.now() / 1000), o: { fleetq?: FqRead; fleetqRun?: Exec } = {}) {
  const results: { id: number; ok: boolean; line: string; freed: number | null; result?: Awaited<ReturnType<typeof apply>> }[] = [];
  for (const id of ids) {
    try {
      const r = await apply(db, ctx, id, run, now, o);
      results.push({ id, ok: true, freed: r.freed, result: r, line: `request ${id}: ${r.compact.split("\n")[0]}` });
    } catch (e) {
      const m = e instanceof BoardError ? e.message : String((e as Error).message);
      results.push({ id, ok: false, freed: null, line: `request ${id}: not applied: ${m}` });
    }
  }
  const done = results.filter((x) => x.ok), freed = done.reduce((s, x) => s + (x.freed ?? 0), 0);
  const total = `${done.length} of ${ids.length} applied${results.length - done.length ? `, ${results.length - done.length} not (each says why)` : ""}; ${gb(freed)} more free by df across them (other writers on the disks count too)`;
  return { results: results.map(({ result, ...x }) => ({ ...x, removed: result?.removed ?? null })), total, compact: [...results.map((x) => x.line), total].join("\n") };
}

/** Each owning pane gets its table once; the caller and the master get the whole table. */
function notify(db: Database, ctx: Ctx, r: CleanRequest, wtRows: { c: Candidate; action: string; batch: number | null; freed: number | null }[], fqRows: FqRow[] = []) {
  const head = ["what", "action", "freed", "recreate"];
  // One shape for both: a worktree (freed: its batch's df) and a fleetq workspace (freed: fleetq's measure).
  const rows = [
    ...wtRows.map((x) => ({ owner: x.c.owner, cells: [x.c.display, x.action, x.batch == null ? "-" : `batch ${x.batch}: ${x.freed == null ? "not measured" : gb(x.freed)}`, x.c.recreate && x.action.startsWith("removed") ? forHost(x.c.recreate, r.host) : "-"] })),
    ...fqRows.map((x) => ({ owner: x.c.pane, cells: [`fleetq ${x.c.kind} ${x.c.name}`, x.action, x.freed == null ? "-" : `${gb(x.freed)} (fleetq)`, x.action === "deleted" || x.action.startsWith("archived") ? x.c.recreate : "-"] })),
  ];
  const line = (x: (typeof rows)[number]) => x.cells;
  const sent: { pane: string; item: number | null }[] = [];
  for (const pane of [...new Set(rows.map((x) => x.owner).filter((o): o is string => !!o))].sort()) {
    const mine = rows.filter((x) => x.owner === pane);
    const t = tables(head, mine.map(line));
    const intro = `To ${pane}: the owner cleaned ${r.host} (request ${r.id}, asked by ${r.by}). Your ${mine.length} worktree${mine.length === 1 ? "" : "s"} and workspace${mine.length === 1 ? "" : "s"}:`;
    const item = paneItems(db, pane)[0] ?? null;
    if (sendNotice(db, ctx, { ref: r.id, kind: "clean", pane, item, plain: `${intro}\n${t.plain}`, md: `${intro}\n\n${t.md}` })) sent.push({ pane, item });
  }
  const t = tables(["owner", ...head], rows.map((x) => [x.owner ?? "(none)", ...line(x)]));
  const intro = `The owner cleaned ${r.host} (request ${r.id}, asked by ${r.by}: ${r.reason}). Freed space is df's, per batch; du sizes were upper bounds.`;
  for (const pane of ["master", /^(?:cli|mcp):(.+)$/.exec(r.by)?.[1]].filter((p): p is string => !!p && !sent.some((s) => s.pane === p)))
    if (sendNotice(db, ctx, { ref: r.id, kind: "clean", pane, item: null, plain: `${intro}\n${t.plain}`, md: `${intro}\n\n${t.md}` })) sent.push({ pane, item: null });
  return sent;
}

// ---- commands ----

const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : String(v ?? "").split(",")).map((s) => s.trim()).filter(Boolean);
export const COMMANDS: Command[] = [
  {
    name: "storage.candidates", tool: "storage_candidates",
    summary: `Audit a machine's git worktrees and clones under --roots (default storage.candidate_roots): tracked changes, untracked files, commits on no remote, last commit age, any process working in it (and its pane). A clean, pushed, unused worktree older than --min-age days is removable; the rest are kept with why. Plus regenerable caches with the command to run (never run by the board). Read-only. Sizes: ${UPPER}.`,
    props: { machine: { type: "string", description: "the machine (default: this one)" }, roots: { type: "array", items: { type: "string" }, description: "folders to search, comma-separated (~/code,~/work)" }, min_age: { type: "integer", description: "days since the last commit before a worktree can go (default storage.candidate_min_age_d)" },
      caches: { type: "boolean", description: "also measure the known caches now (du), instead of showing the last folder scan's" },
      scratch: { type: "boolean", description: "also list CI scratch folders (target-*, fleetq-*, wt-*) under storage.scratch_roots" },
      archives: { type: "boolean", description: "also list fleetq's archives (purgeable)" } },
    positional: ["machine"],
    run: (db, a) => audit(db, String(a.machine ?? here()), a),
  },
];

/** storage candidates for one machine, its scratch and archives when asked, with the audit's size kept for the page. */
export async function audit(db: Database, host: string, a: { roots?: unknown; min_age?: unknown; caches?: unknown; scratch?: unknown; archives?: unknown }, run: Exec = exec, f: { fleetq?: FqRead; fleetqRun?: Exec; timeoutS?: number; partial?: boolean } = {}) {
  const minAgeD = (a.min_age as number | undefined) ?? Number(getSetting(db, "storage.candidate_min_age_d") ?? 7);
  const r = await candidates(db, host, { roots: a.roots ? list(a.roots) : undefined, minAgeD: a.min_age as number | undefined, sizeCaches: a.caches === true, fleetq: f.fleetq, timeoutS: f.timeoutS, partial: f.partial }, run);
  const roots = (getSetting(db, "storage.scratch_roots") as string[] | null) ?? [];
  const sc = a.scratch ? await scratch.auditScratch(run, (x) => argvFor(host, x).argv, roots, minAgeD) : null;
  const ar = a.archives ? await scratch.readArchives(f.fleetqRun ?? fq.run, host) : null;
  const archives = ar?.ok ? scratch.archiveCandidates(ar.rows, host, minAgeD) : [];
  const extra = [
    ...(a.scratch ? ["", roots.length ? `CI scratch under ${roots.join(", ")}:` : "CI scratch: storage.scratch_roots is empty", ...(sc ?? []).map((x) => `  ${x.action === "remove" ? "remove" : "keep  "}  ${x.path}  ${gb(x.bytes)}: ${x.why.join("; ")}`), ...(sc && sc.some((x) => x.action === "remove") ? [`  ask: chaos storage clean request ${host} --scratch-older-than ${minAgeD} --reason "…"`] : [])] : []),
    ...(a.archives ? ["", ar?.ok ? `fleetq archives (${archives.length}, ${gb(archives.reduce((s, x) => s + x.bytes, 0))}):` : `fleetq archives: ${ar?.error}`, ...archives.slice(0, 20).map((x) => `  ${x.action === "purge" ? "purge " : "keep  "}  ${x.name}  ${gb(x.bytes)}  ${x.archive}: ${x.why}`), ...(archives.some((x) => x.action === "purge") ? [`  ask: chaos storage clean request ${host} --archives-older-than ${minAgeD} --reason "…"`] : [])] : []),
  ];
  cachePut(auditKey(host), { bytes: reclaimable(r, sc, archives), at: Math.floor(Date.now() / 1000) } satisfies AuditNote);
  return { ...r, scratch: sc, archives, compact: [candidatesText(r), ...extra].join("\n") };
}

const COMMANDS_REST: Command[] = [
  {
    name: "storage.clean.request", tool: "storage_clean_request", write: true, noTx: true,
    summary: "Ask the owner to remove worktrees, clean fleetq workspaces or clear known caches: audits the chosen ones now and freezes the plan (what goes, what stays and why, the pane working in each) as one row on Approvals and the Compute page. Only the owner applies it; it expires in 24 h.",
    props: {
      machine: { type: "string", description: "the machine (default: this one)" },
      candidates: { type: "array", items: { type: "string" }, description: "the worktree folders, comma-separated (from storage candidates)" },
      workspaces: { type: "array", items: { type: "string" }, description: "fleetq workspaces by name, comma-separated (from storage candidates)" },
      older_than: { type: "integer", description: "every fleetq workspace idle at least this many days that fleetq would clean (not pinned, not in use)" },
      caches: { type: "array", items: { type: "string" }, description: "known caches by path, comma-separated (from storage candidates --caches); on apply the board clears the board-run ones with the tool's own command" },
      reason: { type: "string", description: "why (shown to the owner)" },
      min_age: { type: "integer", description: "days since the last commit (default storage.candidate_min_age_d)" },
      scratch_older_than: { type: "integer", description: "every CI scratch folder under storage.scratch_roots idle at least this many days (removable ones only)" },
      scratch: { type: "array", items: { type: "string" }, description: "CI scratch folders by path, comma-separated (from storage candidates --scratch)" },
      archives_older_than: { type: "integer", description: "every fleetq archive at least this many days old, purged (deleted: no restore)" },
      archives: { type: "array", items: { type: "string" }, description: "fleetq archives by name (name@stamp), comma-separated" },
      all_removable: { type: "boolean", description: "every worktree the audit marks removable (storage candidates), none typed" },
      roots: { type: "array", items: { type: "string" }, description: "with --all-removable: folders to audit, comma-separated (default storage.candidate_roots)" },
    },
    required: ["reason"], positional: ["machine"],
    run: (db, a, ctx) => request(db, ctx, String(a.machine ?? here()), { candidates: list(a.candidates), workspaces: list(a.workspaces), olderThanD: a.older_than as number | undefined, caches: list(a.caches), reason: String(a.reason ?? ""), minAgeD: a.min_age as number | undefined,
      scratchOlderThanD: a.scratch_older_than as number | undefined, scratchPaths: list(a.scratch), archivesOlderThanD: a.archives_older_than as number | undefined, archiveNames: list(a.archives),
      allRemovable: a.all_removable === true, roots: list(a.roots) }),
  },
  {
    name: "storage.clean", tool: "storage_clean", write: true, noTx: true,
    summary: "Apply a clean request (the owner, typed at a terminal; or an agent under the owner's cleanup grant for that machine when it covers every row; never the page): each worktree checked again, the unchanged ones removed with git worktree remove in batches of 5 (branches kept), df before and after each batch in a run record, stopping when a batch frees under storage.clean_min_batch_mb; each owning pane gets a table with the line that recreates its worktree. A recovery card is written for every path before it goes (chaos storage restore). --all: every open clean request on every machine. Without --apply: the plan.",
    props: { request: { type: "array", items: { type: "string" }, description: "the clean request's number, or several: --request 4,5 or --request 4 5 (applied in order)" }, more: { type: "string", description: "more request numbers" }, apply: { type: "boolean", description: "do it (the owner, or an agent under a cleanup grant)" },
      all: { type: "boolean", description: "every open, unexpired clean request on every machine, whatever their numbers (without --apply: the list and the total)" } },
    positional: ["more"],
    run: async (db, a, ctx) => {
      if (a.all === true) {
        if (a.request != null || a.more) throw new BoardError("--all takes no request numbers", "invalid", `${CLEAN_ALL_LINE}, or --request 4,5 --apply`);
        const plan = cleanAllPlan(db);
        if (!plan.ids.length) return { ...plan, compact: "No open clean requests: nothing to apply." };
        if (a.apply) return applyMany(db, ctx, plan.ids);
        return { ...plan, compact: [`${plan.ids.length} open clean request${plan.ids.length === 1 ? "" : "s"}, up to ${gb(plan.bytes)} (du upper bounds; df measures each batch)${plan.cache_bytes ? `, plus ${gb(plan.cache_bytes)} of caches` : ""}:`,
          ...plan.requests.map((r) => `  ${r.id}  ${r.title}`), "", `apply them all: ${CLEAN_ALL_LINE} (the owner, at a terminal; a recovery card is written for each path first)`].join("\n") };
      }
      const ids = requestIds(a.request, a.more);
      if (!ids.length) throw new BoardError("which request?", "invalid", `--request 4, --request 4,5, or --all (${CLEAN_ALL_LINE})`);
      if (a.apply) return ids.length === 1 ? apply(db, ctx, ids[0]) : applyMany(db, ctx, ids);
      const pending = pendingCleans(db);
      const rs = ids.map((id) => pending.find((x) => x.id === id) ?? (() => { throw new BoardError(`no pending clean request ${id}`, "not_found", "chaos needs lists the pending ones"); })());
      const one = (r: CleanRequest) => [`${cleanTitle(r)}: asked by ${r.by}: ${r.reason}`, ...((n) => (n ? [`  ${n}`] : []))(expiryNote(r)), ...planLines(r.plan), ...fqPlanLines(r.fleetq), ...scratchLines(r.scratch), ...archiveLines(r.archives), ...cacheLines(r.caches)];
      const line = applyAllLine(ids) ?? applyLine(ids[0]);
      return rs.length === 1 ? { request: rs[0], compact: [...one(rs[0]), "", `apply: ${line} (the owner, at a terminal)`].join("\n") } : { requests: rs, compact: [...rs.flatMap((r) => [`request ${r.id}:`, ...one(r), ""]), `apply all, in order: ${line} (the owner, at a terminal)`].join("\n") };
    },
  },
];

COMMANDS.push(
  ...COMMANDS_REST,
  {
    name: "storage.clean.refile", tool: "storage_clean_refile", write: true, noTx: true, positional: ["request"],
    summary: "File an expired (or any unapplied) clean request again: its own worktrees, workspaces, caches, scratch folders and archives audited now, under a new id with the same reason. The old one is superseded.",
    props: { request: { type: "integer", description: "the old request's number" } }, required: ["request"],
    run: (db, a, ctx) => refile(db, ctx, Number(a.request)),
  },
  {
    name: "storage.clean.grants", tool: "storage_clean_grants",
    summary: "The owner's cleanup grants: machine, kinds, age, expiry, whether each is live, and its revoke line. Read-only. The owner grants with chaos resources storage grant <machine> --kinds … --older-than N --until DATE.",
    props: {},
    run: (db) => { const g = grants.grantsView(db); return { grants: g.map((x) => ({ ...x, revoke: `chaos storage clean revoke ${x.id}` })), compact: g.length ? g.map((x) => `grant ${x.id} ${x.name}: ${x.host} ${x.kinds.join(",")} idle ≥ ${x.older_than_d} d until ${new Date(x.until * 1000).toLocaleString()} · ${x.live ? "live" : x.why || "not live"}`).join("\n") : "No cleanup grants." }; },
  },
  {
    name: "storage.clean.revoke", tool: "storage_clean_revoke", write: true, positional: ["grant"],
    summary: "Revoke a cleanup grant (anyone): the next apply under it is refused.",
    props: { grant: { type: "integer", description: "the grant's number (storage clean grants)" } }, required: ["grant"],
    run: (db, a, ctx) => grants.revokeClean(db, ctx, Number(a.grant)),
  },
);

export async function handle(): Promise<Response | null> { return null; }
