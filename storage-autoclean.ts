// Auto-clean (docs/processes.md, "Auto-clean"). Nobody files or applies anything for the safe classes:
//   every storage.autoscan_h hours per machine (default 6), and sooner when the machine's main disk is under its
//   floor (not "ok") or fleetq's NEEDS-DISK notice is there (never more often than storage.autoscan_gap_m), the board
//   scans every machine at once (storage candidates with the caches, CI scratch and fleetq archives; du niced) and,
//   when storage.autoclean is on for that machine, deletes the safe classes at once, a recovery card before each:
//     fleetq job folders of finished jobs (idle storage.autoclean_job_d, 2 days), fleetq repo caches, fleetq archives
//     and CI scratch (idle storage.autoclean_age_d, 7 days), and the board-run cache classes an owner's grant names
//     (storage-caches.ts: the tool's own command, never while a fleetq job runs on the machine).
//   Never a workspace a job uses, never anything pinned, never a folder holding unpushed commits or uncommitted
//   changes, never a git worktree. Each batch is one ledger row (basis: the owner's word) and one notification.
//   Everything else is listed, by criticality, on the machine's cleanup page (/work/compute/<machine>/cleanup):
//   Needs you (unique work, lanes, large folders nothing knows), Ready to clean (one Apply), Recently cleaned.
// The loop never stops itself: a machine whose scan fails is retried at its next time, with one log line when it
// starts failing and one when it recovers. storage.autoscan_h = 0 turns the scan off, and the views say so and why.
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { CONFIG } from "./config";
import type { Exec } from "./compute";
import { exec, reach } from "./compute";
import { getSetting } from "./settings";
import { BoardError, cacheGet, cachePut, type Ctx } from "./store";
import { can } from "./rules";
import type { Command } from "./api";
import { forHost, storageByHost } from "./storage";
import * as clean from "./storage-clean";
import * as recovery from "./storage-recovery";
import * as ledger from "./decisions";
import * as boardCaches from "./storage-caches";
import * as grants from "./storage-grants";
import { ownerPage } from "./owner-session";
import * as nodeModules from "./storage-node-modules";
import { CLEANUP_TIERS, TIER_ORDER, fqKind, type How, type ItemKind, type Tier } from "./storage-tiers";

/** Who auto-clean runs as: the board's own actor, allowed only the safe classes (storage-clean.ts autoRefusal). */
export const AUTO: Ctx = { actor: clean.AUTO_ACTOR, role: "agent" };
const here = () => hostname().split(".")[0];
const GB = 1024 ** 3;
const gb = (b: number) => (b >= 100 * GB ? `${Math.round(b / GB)} GB` : b >= GB / 10 ? `${(b / GB).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const nowS = () => Math.floor(Date.now() / 1000);

/** A folder this big that no row explains is listed under Needs you ("what is it?"). */
export const LARGE_UNKNOWN = 20 * GB;
/** A node_modules under this isn't worth a row. */
export const NM_MIN_BYTES = 50 * 1024 ** 2;
/** Rows a scan keeps for the page (trivial first, so a long list of dangerous ones never hides a safe one). */
const ROW_CAP = 1000;

/** One row of the cleanup page. */
export interface Row {
  section: Tier | "kept"; // its danger tier (storage-tiers.ts), or kept by the owner
  kind: ItemKind; how: How; // the table's: what it is, who can clean it (Apply, the owner's session, a terminal only)
  safe: string; restore: string; // the table's: why it is or isn't safe, what Restore brings back
  cls: string; label: string; path: string; bytes: number | null; age_d: number | null; why: string;
  id?: string; // what Apply names: fq:<workspace>, sc:<path>, ar:<archive>, cache:<class>, wt:<worktree>, nm:<repo>; own:<worktree> for the owner's session
  paths?: string[]; // a cache row's home-relative folders
  clean: string | null; // the line that removes it (the owner, at a terminal), when there is one
  terminal: string; // the line that opens it in a terminal
}
export interface ScanNote {
  host: string; at: number; took_s: number; trigger: string; ok: boolean; error: string | null;
  bytes: number; // what is left cleanable after this scan (du upper bounds; fleetq's measure for its workspaces)
  cleaned: { request: number | null; line: string; bytes: number } | null; // what this scan deleted
  rows: Row[]; // what is left, for the cleanup page
  partial?: string | null; // a part of the scan that didn't finish (its rows are the last scan's)
}
const noteKey = (h: string) => `storage:autoscan:${h.toLowerCase()}`;
export function lastScanNote(host: string): ScanNote | null {
  const n = cacheGet<ScanNote>(noteKey(host), 60 * 86_400);
  return n && n.rows.some((r) => !r.kind) ? { ...n, rows: n.rows.map(tierRow) } : n;
}
/** A row a scan wrote before the tiers (section needs or ready, no kind): its kind by its class, so the page lists it until the next scan. */
function tierRow(r: Row): Row {
  if (r.kind) return r;
  const c = r.cls, idp = r.id?.split(":")[0];
  const kind: ItemKind = idp === "fq" ? (c.endsWith("job") ? "fq-job" : c.endsWith("cache") ? "fq-cache" : "fq-lane") : idp === "sc" ? "scratch" : idp === "ar" ? "archive" : idp === "cache" ? "cache"
    : c === "git worktree, clean and pushed" ? "worktree-pushed" : c === "git worktree with unique work" ? "worktree-work" : c === "git clone with unique work" ? "clone-work" : c === "CI scratch with unique work" ? "scratch-work"
    : c === "fleetq archive holding work" ? "archive-work" : c === "cache that needs you" ? "cache-human" : c.startsWith("fleetq") ? "fq-work" : "unknown";
  const t = CLEANUP_TIERS[kind];
  const id = kind === "worktree-pushed" ? `wt:${r.path}` : kind === "worktree-work" ? `own:${r.path}` : r.id;
  return { ...r, kind, id, how: t.how, safe: t.safe, restore: t.restore.replace("<path>", r.path), section: (r.section as string) === "kept" ? "kept" : t.tier };
}

const hours = (db: Database) => Number(getSetting(db, "storage.autoscan_h") ?? 6);
const gapS = (db: Database) => Number(getSetting(db, "storage.autoscan_gap_m") ?? 30) * 60;

/** The machines the scan reads: this one, and every host compute.host_ssh reaches. */
export function machines(): string[] {
  const me = here();
  return [me, ...Object.keys(CONFIG.hostSsh ?? {}).filter((k) => k.toLowerCase() !== me.toLowerCase())];
}

/** fleetq's NEEDS-DISK notice: on this machine the file itself, elsewhere the ssh probe's last read of it. */
function needsDisk(host: string): boolean {
  if (host.toLowerCase() === here().toLowerCase()) return existsSync(`${homedir()}/fleetq/NEEDS-DISK`);
  return !!cacheGet<{ needsDisk?: boolean }>(`probe:${host}`, 3600)?.needsDisk;
}
const diskLow = (db: Database, host: string) => { const l = storageByHost(db)[host.toLowerCase()]?.level; return !!l && l !== "ok"; };

/** Why a machine is due now (the reason is kept with the result), or null. */
export function dueWhy(db: Database, host: string, now = nowS(), o: { needsDisk?: (h: string) => boolean } = {}): string | null {
  const h = hours(db);
  if (!h) return null;
  const last = lastScanNote(host);
  const age = last ? now - last.at : Infinity;
  if (age >= h * 3600) return last ? `every ${h} h` : "first scan";
  if (age < gapS(db)) return null;
  if (diskLow(db, host)) return `disk ${storageByHost(db)[host.toLowerCase()]?.level}`;
  if ((o.needsDisk ?? needsDisk)(host)) return "fleetq NEEDS-DISK";
  return null;
}

// ---- rows found holding unique work: kept out of Ready to clean, with why ----
const heldKey = (h: string) => `storage:held:${h.toLowerCase()}`;
const heldOf = (host: string): Record<string, string> => cacheGet<Record<string, string>>(heldKey(host), 30 * 86_400) ?? {};
/** From an apply's rows: what its recovery card read refused for unique work (unpushed commits, changes), by row id. */
function noteHeld(host: string, out: { fleetq_rows: any[]; scratch_rows: any[] }) {
  const why = (a: string) => /no recovery card \((holds [^)]*|a repository whose commits[^)]*)\)/.exec(a)?.[1] ?? null;
  const add: Record<string, string> = {};
  for (const r of out.fleetq_rows) { const w = why(r.action); if (w) add[`fq:${r.name}`] = w; }
  for (const r of out.scratch_rows) { const w = why(r.action); if (w) add[`sc:${r.path}`] = w; }
  if (Object.keys(add).length) cachePut(heldKey(host), { ...heldOf(host), ...add });
}

// ---- the owner's keeps: a Needs-you row he looked at and keeps ----

function ensureKeeps(db: Database) { db.exec("CREATE TABLE IF NOT EXISTS cleanup_keeps (host TEXT NOT NULL, path TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (host, path))"); }
export function keeps(db: Database, host: string): Set<string> {
  ensureKeeps(db);
  return new Set(db.query<{ path: string }, [string]>("SELECT path FROM cleanup_keeps WHERE host = ?").all(host.toLowerCase()).map((r) => r.path));
}

// ---- one machine ----

const termLine = (host: string, path: string) => forHost(`cd '${path.replace(/'/g, "'\\''")}' && $SHELL`, host).replace(/^ssh /, "ssh -t ");
const cleanPathLine = (host: string, path: string) => `chaos storage clean-path ${host} ${path} --apply`;

/**
 * Scan one machine; when auto-clean is on, delete the safe classes at once (recovery cards first, through
 * storage-clean.ts apply as the auto actor); keep what is left, by criticality, for the cleanup page. Never throws.
 */
export async function scanMachine(db: Database, host: string, trigger: string, run: Exec = exec, o: { fleetqRun?: Exec; fleetq?: () => Promise<any>; onAudit?: (r: Awaited<ReturnType<typeof clean.audit>>) => void; dryRun?: boolean } = {}): Promise<ScanNote> {
  const t0 = nowS();
  const base: ScanNote = { host, at: t0, took_s: 0, trigger, ok: false, error: null, bytes: 0, cleaned: null, rows: [] };
  try {
    const fqOn = getSetting(db, "storage.fleetq") !== false;
    const scratchOn = ((getSetting(db, "storage.scratch_roots") as string[] | null) ?? []).length > 0;
    // The git audit gets the background budget and may give up alone: fleetq, scratch, archives and caches still list.
    const r = await clean.audit(db, host, { caches: getSetting(db, "storage.autoscan_caches") !== false, scratch: scratchOn, archives: fqOn, min_age: 0 }, run,
      { fleetq: o.fleetq, fleetqRun: o.fleetqRun, timeoutS: Number(getSetting(db, "storage.autoscan_timeout_s") ?? 900), partial: true });
    o.onAudit?.(r);
    const off = clean.autocleanOff(db, host), a = clean.autoAges(db), minWt = Number(getSetting(db, "storage.candidate_min_age_d") ?? 7);
    const fqAll = r.fleetq?.managed ? r.fleetq.candidates : [];
    const fqGo = fqAll.filter((c) => !clean.fqUnsafe(db, c));
    const scGo = (r.scratch ?? []).filter((x) => x.action === "remove" && (x.age_d ?? 0) >= a.other);
    const arGo = (r.archives ?? []).filter((x) => x.action === "purge" && x.age_d >= a.other); // never a current archive or one holding work
    const granted = can<Set<string>>(db, { pane: null, agent_token: "no token" }, { action: "clear-cache", resource: "resources/storage", target: host, detail: { anyHolder: true } }).hold;
    const cacheGo = r.caches.filter((c) => { const k = boardCaches.classOf(c.path)?.kind; return !!k && granted.has(k) && c.bytes >= boardCaches.MIN_BYTES; });
    const note: ScanNote = { ...base, ok: true };
    const done = new Set<string>();
    if (o.dryRun) {
      // A dry run says what this scan would delete and deletes nothing; the last real scan's note stays as it was.
      const would = [fqGo.length ? `${fqGo.length} fleetq workspace${fqGo.length === 1 ? "" : "s"}` : "", scGo.length ? `${scGo.length} CI scratch folder${scGo.length === 1 ? "" : "s"}` : "", arGo.length ? `${arGo.length} archive${arGo.length === 1 ? "" : "s"}` : "", cacheGo.length ? `caches ${cacheGo.map((c) => boardCaches.classOf(c.path)!.kind.slice(7)).join(", ")}` : ""].filter(Boolean);
      return { ...note, took_s: nowS() - t0, cleaned: { request: null, line: off ? `dry run: nothing would go (${off})` : `dry run: would clean ${would.join(", ") || "nothing"} on ${host}`, bytes: 0 } };
    }
    if (!off && fqGo.length + scGo.length + arGo.length) {
      // Only the rows named here: an age with no names would widen the request to every eligible row.
      const req = await clean.request(db, AUTO, host, { candidates: [],
        ...(fqGo.length ? { workspaces: fqGo.map((c) => c.name), olderThanD: Math.min(a.job, a.other) } : {}),
        ...(scGo.length ? { scratchPaths: scGo.map((x) => x.path), scratchOlderThanD: a.other } : {}),
        ...(arGo.length ? { archiveNames: arGo.map((x) => x.name), archivesOlderThanD: a.other } : {}),
        reason: `auto-clean (${trigger})`, fleetq: o.fleetq, fleetqRun: o.fleetqRun }, run);
      try {
        const out = await clean.apply(db, AUTO, req.request.id, run, undefined, { fleetq: o.fleetq, fleetqRun: o.fleetqRun });
        noteHeld(host, out);
        note.cleaned = { request: req.request.id, line: out.headline, bytes: 0 };
        for (const x of [...out.fleetq_rows.filter((y: any) => y.action === "deleted" || y.action.startsWith("archived")).map((y: any) => y.name), ...out.scratch_rows.filter((y: any) => y.action === "removed").map((y: any) => y.path), ...out.archive_rows.filter((y: any) => y.action.startsWith("purged")).map((y: any) => y.name)]) done.add(x);
      } catch (e) { note.cleaned = { request: req.request.id, line: `not cleaned: ${(e as Error).message}`, bytes: 0 }; }
    }
    if (!off && cacheGo.length) {
      const c = await boardCaches.clear(db, host, cacheGo, run, { fleetq: o.fleetq });
      boardCaches.record(db, AUTO, host, c, `standing:cache grant on ${host}`);
      for (const x of c.rows) if (x.action === "cleared") for (const p of x.paths) done.add(p);
      if (c.line) note.cleaned = { request: note.cleaned?.request ?? null, line: [note.cleaned?.line, c.line].filter(Boolean).join("; "), bytes: c.freed };
    }
    // What is left, each with its danger tier from the one table (storage-tiers.ts).
    const kept = keeps(db, host), rows: Row[] = [];
    const add = (kind: ItemKind, x: Omit<Row, "section" | "terminal" | "kind" | "how" | "safe" | "restore">) => {
      const t = CLEANUP_TIERS[kind];
      rows.push({ ...x, kind, how: t.how, safe: t.safe, restore: t.restore.replace("<path>", x.path), section: kept.has(x.path) && t.tier !== "trivial" ? "kept" : t.tier, cls: x.cls || t.what, terminal: termLine(host, x.path) });
    };
    if (r.audit_error) {
      // The git audit gave up: its rows are the last scan's, said so; the rest of this scan is fresh.
      note.partial = r.audit_error;
      for (const x of lastScanNote(host)?.rows ?? []) if (["worktree-work", "clone-work", "worktree-pushed", "node-modules"].includes(x.kind)) rows.push({ ...x, why: x.why.endsWith("(the last scan's)") ? x.why : `${x.why} (the last scan's)` });
    }
    for (const c of r.candidates) {
      const unique = c.dirty || c.untracked || c.unpushed || c.unpushed == null;
      if (unique) add(c.kind === "clone" ? "clone-work" : "worktree-work", { id: c.kind === "worktree" ? `own:${c.path}` : undefined, cls: "", label: c.display, path: c.path, bytes: c.size, age_d: c.age_d, why: c.why.join("; "), clean: c.kind === "worktree" ? cleanPathLine(host, c.path) : null });
      else if (c.kind === "worktree" && c.action === "remove" && (c.age_d ?? 0) >= minWt) add("worktree-pushed", { id: `wt:${c.path}`, cls: "", label: c.display, path: c.path, bytes: c.size, age_d: c.age_d, why: c.why.join("; "), clean: cleanPathLine(host, c.path) });
      // An idle repository's node_modules (its lock file reinstalls it), whatever the repository holds.
      if (c.node_modules && c.node_modules >= NM_MIN_BYTES && c.lock && !c.in_use.length && (c.age_d ?? 0) >= minWt)
        add("node-modules", { id: `nm:${c.path}`, cls: "", label: `${c.display}/node_modules`, path: `${c.path}/node_modules`, bytes: c.node_modules, age_d: c.age_d, why: `idle ${c.age_d} d, nothing running in it; ${c.lock} reinstalls it`, clean: null });
    }
    // A row an Apply (or auto-clean) found holding unique work is dangerous now, with why.
    const held = heldOf(host);
    const safeOrHeld = (kind: ItemKind, x: Parameters<typeof add>[1]) => (held[x.id!] ? add("fq-work", { ...x, id: undefined, cls: `${x.cls || CLEANUP_TIERS[kind].what} with unique work`, why: held[x.id!] }) : add(kind, x));
    for (const c of fqGo) if (!done.has(c.name)) safeOrHeld(fqKind(c.kind), { id: `fq:${c.name}`, cls: `fleetq ${c.kind}`, label: `fleetq ${c.kind} ${c.name}`, path: c.path, bytes: c.size_bytes, age_d: c.age_d, why: c.why, clean: null });
    for (const c of fqAll) {
      if (c.in_use || c.pinned || c.state !== "live" || c.kind === "archive" || c.kind === "job" || c.kind === "cache") continue;
      const no = clean.fqUnsafe(db, c);
      if (no && c.age_d >= a.other) add("fq-work", { cls: `fleetq ${c.kind}`, label: `fleetq ${c.kind} ${c.name}`, path: c.path, bytes: c.size_bytes, age_d: c.age_d, why: `${no}; idle ${c.age_d} d`, clean: `fleetq clean --host ${host} ${c.name}` });
    }
    for (const x of scGo) if (!done.has(x.path)) safeOrHeld(x.git ? "scratch-clone" : "scratch", { id: `sc:${x.path}`, cls: "", label: x.path, path: x.path, bytes: x.bytes, age_d: x.age_d, why: x.why.join("; "), clean: null });
    for (const x of r.scratch ?? []) if (x.action !== "remove" && x.git && (x.git.dirty || x.git.untracked || x.git.unpushed)) add("scratch-work", { cls: "", label: x.path, path: x.path, bytes: x.bytes, age_d: x.age_d, why: x.why.join("; "), clean: null });
    for (const x of arGo) if (!done.has(x.name)) add("archive", { id: `ar:${x.name}`, cls: "", label: `fleetq archive ${x.name}`, path: x.archive || x.name, bytes: x.bytes, age_d: x.age_d, why: x.why, clean: null });
    for (const x of r.archives ?? []) if ((x.current || x.holds_work) && x.age_d >= a.other) add("archive-work", { cls: "", label: `fleetq archive ${x.name}`, path: x.archive || x.name, bytes: x.bytes, age_d: x.age_d, why: x.why, clean: null });
    const cacheRows = new Map<string, Row>();
    for (const c of r.caches) {
      if (done.has(c.path) || c.bytes < boardCaches.MIN_BYTES) continue;
      const k = boardCaches.classOf(c.path);
      if (k) {
        const row = cacheRows.get(k.kind);
        if (row) { row.bytes = (row.bytes ?? 0) + c.bytes; row.paths!.push(c.path); continue; }
        add("cache", { id: `cache:${k.kind}`, paths: [c.path], cls: "", label: k.what.split(" (")[0], path: `~/${c.path}`, bytes: c.bytes, age_d: null, why: `${k.cmd}; waits while a fleetq job or the tool runs on ${host}`, clean: null });
        cacheRows.set(k.kind, rows[rows.length - 1]);
      } else if (boardCaches.HUMAN_CACHES.includes(c.path)) add("cache-human", { cls: "", label: `~/${c.path}`, path: `~/${c.path}`, bytes: c.bytes, age_d: null, why: `${c.what}: ${c.cmd}`, clean: null });
    }
    // Large folders nothing above explains (the last Measure folders): what is it?
    const known = [...r.caches.map((c) => c.path), ...rows.map((x) => x.path)];
    for (const f of storageByHost(db)[host.toLowerCase()]?.scan?.rows ?? []) {
      if (f.bytes < LARGE_UNKNOWN || known.some((k) => k === f.path || k.startsWith(`${f.path}/`) || f.path.startsWith(`${k}/`) || k.endsWith(`/${f.path}`))) continue;
      add("unknown", { cls: "", label: `~/${f.path}`, path: `~/${f.path}`, bytes: f.bytes, age_d: null, why: "from the last Measure folders", clean: null });
    }
    const order = { trivial: 0, careful: 1, dangerous: 2, kept: 3 } as const;
    note.rows = rows.sort((x, y) => order[x.section] - order[y.section] || (y.bytes ?? 0) - (x.bytes ?? 0)).slice(0, ROW_CAP);
    note.bytes = rows.filter((x) => x.section !== "kept").reduce((s, x) => s + (x.bytes ?? 0), 0);
    note.took_s = nowS() - t0;
    cachePut(noteKey(host), note);
    return note;
  } catch (e) {
    const prev = lastScanNote(host);
    const note: ScanNote = { ...(prev ?? base), at: t0, took_s: nowS() - t0, trigger, ok: false, error: (e as Error).message ?? String(e), cleaned: null };
    if (!o.dryRun) cachePut(noteKey(host), note); // a dry run never replaces the last real scan, failed or not
    return note;
  }
}

// ---- the loop ----

const running = new Set<string>();
const failing = new Set<string>();
let started = false;
/** One pass: every due machine at once (a machine already scanning keeps its scan). */
export function pass(db: Database, o: { run?: Exec; now?: number; needsDisk?: (h: string) => boolean; log?: (s: string) => void; fleetq?: () => Promise<any>; fleetqRun?: Exec } = {}): Promise<ScanNote[]> {
  const log = o.log ?? ((s: string) => console.log(s));
  const due = machines().map((h) => [h, dueWhy(db, h, o.now, o)] as const).filter(([h, why]) => why && !running.has(h.toLowerCase()));
  return Promise.all(due.map(async ([h, why]) => {
    running.add(h.toLowerCase());
    // A Scan now pressed while this runs finds this run (GET /api/storage/find) instead of waiting for one that never starts.
    const f: FindRun = { host: h, state: "running", started: Date.now(), finished: null, error: null, note: null };
    finds.set(h.toLowerCase(), f);
    try {
      const n = await scanMachine(db, h, why!, o.run, { fleetq: o.fleetq, fleetqRun: o.fleetqRun });
      Object.assign(f, { note: n, state: n.ok ? "done" : "failed", error: n.error, finished: Date.now() });
      if (!n.ok && !failing.has(h)) { failing.add(h); log(`auto-clean: scan of ${h} failing: ${n.error} (retried every ${hours(db)} h)`); }
      if (n.ok && failing.delete(h)) log(`auto-clean: scan of ${h} recovered`);
      return n;
    } finally { running.delete(h.toLowerCase()); }
  }));
}
/** The board's loop: a pass a minute and a half after start, then every minute (each machine only when due). */
export function startAutoClean(db: Database) {
  if (started) return;
  started = true;
  const tick = () => { pass(db).catch((e) => console.error("auto-clean", e)); };
  setTimeout(tick, 90_000);
  setInterval(tick, 60_000);
}

// ---- Scan now: the same scan, started from the page or the CLI, with its progress read over GET ----
// The page never holds a request open for the minutes a big disk takes: storage.find starts one run per machine and
// returns; the page polls GET /api/storage/find. Runs live in this process: after a restart the list is empty, and the
// page's one restart check (public/app.js bootChanged) says so.
export interface FindRun { host: string; state: "running" | "done" | "failed"; started: number; finished: number | null; error: string | null; note: ScanNote | null }
const finds = new Map<string, FindRun>();
export function findView() { return { runs: [...finds.values()] }; }
/** Start (or keep) a scan per machine; a machine already scanning, by the page or the loop, keeps its scan. */
export function startFind(db: Database, hosts: string[], run: Exec = exec, o: { dryRun?: boolean } = {}) {
  for (const host of hosts) {
    const k = host.toLowerCase();
    if (finds.get(k)?.state === "running") continue; // already scanning (the page's or the schedule's run): watch that one
    const f: FindRun = { host, state: "running", started: Date.now(), finished: null, error: null, note: null };
    finds.set(k, f);
    running.add(k);
    scanMachine(db, host, o.dryRun ? "dry run" : "scan now", run, { dryRun: o.dryRun })
      .then((n) => { f.note = n; f.state = n.ok ? "done" : "failed"; f.error = n.error; })
      .finally(() => { f.finished = Date.now(); running.delete(k); });
  }
  return { ...findView(), compact: `scanning ${hosts.join(", ")}: chaos storage autoclean shows each result` };
}

// ---- Apply: clean what the last scan listed, as ticked ----
// The owner's word: "just one apply button manually is enough to clean listed items". Apply names ready rows by id (none:
// every ready row), freezes them into an internal request and applies it at once: the request reads fleetq and the scratch
// folders again and apply checks each again (in use, pinned, used since, changed, unique work), a recovery card before each
// delete. No new scan of the disk. Caches go by the tool's own command, never while a fleetq job runs there.
export const APPLY: Ctx = { actor: clean.APPLY_ACTOR, role: "agent" };
export async function applyListed(db: Database, host: string, ids: string[] | null, run: Exec = exec, o: { fleetq?: () => Promise<any>; fleetqRun?: Exec; dryRun?: boolean } = {}) {
  const n = lastScanNote(host);
  if (!n?.ok) throw new BoardError(`nothing listed for ${host} yet`, "conflict", `scan it first: chaos storage find --machines ${host}`);
  // Named rows, or with none named the trivial tier (what the page ticks by default). Only Apply's rows: trivial and
  // careful; a dangerous row goes through the owner's session (clean-path), never here.
  const want = ids && ids.length ? new Set(ids) : null;
  const go = n.rows.filter((r) => r.how === "apply" && r.section !== "kept" && r.id && (want ? want.has(r.id) : r.section === "trivial"));
  const refused = want ? [...want].filter((id) => !go.some((r) => r.id === id)) : [];
  if (refused.length && !go.length) throw new BoardError(`Apply can't clean ${refused.slice(0, 3).join(", ")} on ${host}: not listed, or not Apply's to clean`, "invalid", "a dangerous row goes with Clean with recovery bundle (the owner's session)");
  if (!go.length) throw new BoardError(`nothing ticked to clean on ${host}`, "invalid", "tick something under Trivial or Careful");
  const ofKind = (p: string) => go.filter((r) => r.id!.startsWith(p)).map((r) => r.id!.slice(p.length));
  const fqNames = ofKind("fq:"), scPaths = ofKind("sc:"), arNames = ofKind("ar:"), cacheKinds = ofKind("cache:"), wtPaths = ofKind("wt:"), nmRepos = ofKind("nm:");
  const count = (k: number, one: string, many = `${one}s`) => (k ? `${k} ${k === 1 ? one : many}` : "");
  const words = [count(fqNames.length, "fleetq workspace"), count(scPaths.length, "CI scratch folder"), count(arNames.length, "archive"), count(wtPaths.length, "pushed worktree"), count(nmRepos.length, "node_modules folder"),
    cacheKinds.length ? `caches ${cacheKinds.map((k) => k.slice(7)).join(", ")}` : ""].filter(Boolean).join(", ");
  if (o.dryRun) return { line: `dry run: Apply would clean ${words} on ${host}`, request: null as number | null, cleaned: [] as string[] };
  const a = clean.autoAges(db), lines: string[] = [], cleaned: string[] = [];
  let request: number | null = null;
  if (fqNames.length + scPaths.length + arNames.length + wtPaths.length) {
    const req = await clean.request(db, APPLY, host, { candidates: wtPaths,
      ...(fqNames.length ? { workspaces: fqNames, olderThanD: Math.min(a.job, a.other) } : {}),
      ...(scPaths.length ? { scratchPaths: scPaths, scratchOlderThanD: a.other } : {}),
      ...(arNames.length ? { archiveNames: arNames, archivesOlderThanD: a.other } : {}),
      reason: "Apply on the cleanup page", fleetq: o.fleetq, fleetqRun: o.fleetqRun }, run);
    request = req.request.id;
    const out = await clean.apply(db, APPLY, req.request.id, run, undefined, { fleetq: o.fleetq, fleetqRun: o.fleetqRun });
    noteHeld(host, out);
    lines.push(out.headline);
    cleaned.push(...out.fleetq_rows.filter((y: any) => y.action === "deleted" || y.action.startsWith("archived")).map((y: any) => `fq:${y.name}`),
      ...out.scratch_rows.filter((y: any) => y.action === "removed").map((y: any) => `sc:${y.path}`), ...out.archive_rows.filter((y: any) => y.action.startsWith("purged")).map((y: any) => `ar:${y.name}`),
      ...out.rows.filter((y: any) => y.action.startsWith("removed")).map((y: any) => `wt:${wtPaths.find((p) => p === y.path || p.endsWith(y.path.replace(/^~/, ""))) ?? y.path}`));
  }
  if (nmRepos.length) {
    const c = await nodeModules.clearNodeModules(db, APPLY, host, nmRepos, clean.APPLY_WORD, run);
    if (c.line) lines.push(c.line);
    cleaned.push(...c.rows.filter((x) => x.action === "removed").map((x) => `nm:${x.repo}`));
  }
  if (cacheKinds.length) {
    const items = go.filter((r) => r.id!.startsWith("cache:")).flatMap((r) => (r.paths ?? []).map((p) => ({ path: p, bytes: (r.bytes ?? 0) / (r.paths?.length || 1) })));
    const c = await boardCaches.clear(db, host, items, run, { request, fleetq: o.fleetq });
    boardCaches.record(db, APPLY, host, c, clean.APPLY_WORD);
    if (c.line) lines.push(c.line);
    cleaned.push(...c.rows.filter((x) => x.action === "cleared").map((x) => `cache:${x.kind}`));
  }
  // The list loses what went; the rest stays listed until the next scan.
  const gone = new Set(cleaned), held = heldOf(host);
  const t = CLEANUP_TIERS["fq-work"];
  const left: ScanNote = { ...n, rows: n.rows.filter((r) => !r.id || !gone.has(r.id)).map((r) => (r.id && held[r.id] ? { ...r, id: undefined, section: t.tier, kind: t.kind, how: t.how, safe: t.safe, restore: t.restore, cls: `${r.cls} with unique work`, why: held[r.id] } : r)), cleaned: { request, line: lines.join("; ") || `nothing cleaned on ${host}`, bytes: 0 } };
  cachePut(noteKey(host), left);
  return { line: left.cleaned!.line, request, cleaned };
}
/** Apply in the background, its progress read like Scan now's (GET /api/storage/find). */
export function startApply(db: Database, host: string, ids: string[] | null, run: Exec = exec, o: { dryRun?: boolean } = {}) {
  const k = host.toLowerCase();
  if (finds.get(k)?.state === "running" || running.has(k)) throw new BoardError(`${host} is busy (a scan or an Apply runs)`, "conflict", "wait for it to finish");
  const f: FindRun = { host, state: "running", started: Date.now(), finished: null, error: null, note: null };
  finds.set(k, f); running.add(k);
  applyListed(db, host, ids, run, o)
    .then((r) => { f.note = { ...(lastScanNote(host) ?? ({} as ScanNote)), cleaned: { request: r.request, line: r.line, bytes: 0 } }; f.state = "done"; })
    .catch((e) => { f.error = e instanceof BoardError ? e.message : String((e as Error)?.message ?? e); f.state = "failed"; })
    .finally(() => { f.finished = Date.now(); running.delete(k); });
  return { ...findView(), compact: `${o.dryRun ? "dry run of " : ""}Apply on ${host}: chaos storage autoclean ${host} shows what is left` };
}

// ---- views ----

/** Per machine: the last scan, whether auto-clean is on (and why not), the next scan. The Resources page and the Health card read it. */
export function autocleanView(db: Database, now = nowS()) {
  const h = hours(db), a = clean.autoAges(db);
  return {
    on: h > 0, every_h: h, why_off: h > 0 ? null : "storage.autoscan_h is 0", ages: a,
    machines: machines().map((host) => {
      const n = lastScanNote(host), off = clean.autocleanOff(db, host);
      return {
        host, scanning: running.has(host.toLowerCase()), age_s: n ? now - n.at : null, next_at: h > 0 ? (n ? n.at + h * 3600 : now) : null,
        last: n ? { at: n.at, ok: n.ok, error: n.error, trigger: n.trigger, bytes: n.bytes, cleaned: n.cleaned, partial: n.partial ?? null, tiers: tierCounts(n.rows) } : null,
        auto: off ? { on: false, why: off, line: off.startsWith("storage.autoclean_off") ? "chaos settings set storage.autoclean_off '[]'" : "chaos settings set storage.autoclean true" }
          : { on: true, job_d: a.job, age_d: a.other, caches: [...can<Set<string>>(db, { pane: null, agent_token: "no token" }, { action: "clear-cache", resource: "resources/storage", target: host, detail: { anyHolder: true }, now }).hold].sort(), grant_caches: grants.ownerGrantLine(host, ["caches"], 0, now) },
      };
    }),
  };
}
/** One line per machine for the Health card and the CLI. */
export const autocleanLine = (m: ReturnType<typeof autocleanView>["machines"][number]) =>
  m.auto.on ? `auto-clean on for ${m.host} (fleetq job folders after ${m.auto.job_d} d; repo caches, archives, CI scratch after ${m.auto.age_d} d; caches: ${m.auto.caches!.length ? m.auto.caches!.map((k) => k.slice(7)).join(", ") : "none granted"})` : `auto-clean off for ${m.host}: the scan lists what is safe, Apply cleans it`;

/** Rows and bytes per tier (kept rows left out). */
export function tierCounts(rows: Row[]) {
  return Object.fromEntries(TIER_ORDER.map((t) => { const xs = rows.filter((x) => x.section === t); return [t, { n: xs.length, bytes: xs.reduce((s, x) => s + (x.bytes ?? 0), 0) }]; })) as Record<Tier, { n: number; bytes: number }>;
}

/** The machine's cleanup page: free disk against its floor and the trend, then what is left by criticality, then what was cleaned. */
export function cleanupPage(db: Database, host: string, now = nowS()) {
  const s = storageByHost(db)[host.toLowerCase()] ?? null, n = lastScanNote(host), v = autocleanView(db, now).machines.find((m) => m.host.toLowerCase() === host.toLowerCase());
  const floorPct = Number(getSetting(db, "storage.alert_pct") ?? 10);
  const recent = recovery.cards(db, { host, limit: 200 }).filter((c) => now - c.at < 30 * 86_400);
  return {
    host, disk: s?.main ? { free: s.main.free, total: s.main.total, free_pct: s.main.free_pct, floor_pct: floorPct, level: s.level, full_in_s: s.trend.full_in_s } : null,
    scan: n ? { at: n.at, age_s: now - n.at, ok: n.ok, error: n.error, trigger: n.trigger, cleaned: n.cleaned } : null, scanning: !!v?.scanning, next_at: v?.next_at ?? null, auto: v?.auto ?? null,
    partial: n?.partial ?? null,
    trivial: (n?.rows ?? []).filter((x) => x.section === "trivial"), careful: (n?.rows ?? []).filter((x) => x.section === "careful"), dangerous: (n?.rows ?? []).filter((x) => x.section === "dangerous"), kept: (n?.rows ?? []).filter((x) => x.section === "kept"),
    recent: recent.map((c) => ({ id: c.id, at: c.at, kind: c.kind, label: c.label, bytes: c.bytes, outcome: c.outcome, recover: c.recover, recipe: c.recipe, restore: `chaos storage restore ${c.path} --apply` })),
  };
}

// ---- the owner's one path: a worktree with unique work, removed with its recovery bundle ----

/** Remove one git worktree the owner names, whatever it holds: its card (bundle of unpushed commits, patch of changes) first, then git worktree remove --force. The owner only, at a terminal. */
export async function cleanPath(db: Database, ctx: Ctx, host: string, path: string, o: { apply?: boolean; ownerSession?: number; dropIgnored?: boolean } = {}, run: Exec = exec) {
  if (o.ownerSession == null && !(ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner")) throw new BoardError("only the owner, at a terminal, removes a path with unique work", "forbidden", `the owner types: ${cleanPathLine(host, path)}`);
  const c = (await clean.candidates(db, host, { only: [path], minAgeD: 0, fleetq: false }, run)).candidates[0];
  if (!c) throw new BoardError(`${path} on ${host} isn't a git repository`, "not_found", "chaos storage autoclean lists what needs you");
  if (c.kind !== "worktree") throw new BoardError(`${path} is a clone, not a linked worktree: the board removes worktrees only`, "invalid", "remove a clone yourself");
  if (c.in_use.length) throw new BoardError(`${path} is in use: pid ${c.in_use.map((u) => u.pid).join(", ")}`, "conflict", "stop it first");
  // Without apply: what its recovery card will hold, for the page to show before the owner's yes.
  const holds = [c.unpushed ? `a bundle of ${c.unpushed} unpushed commit${c.unpushed === 1 ? "" : "s"}` : "", c.dirty ? `a patch of ${c.dirty} uncommitted change${c.dirty === 1 ? "" : "s"}` : "", c.untracked ? `a tar of ${c.untracked} untracked file${c.untracked === 1 ? "" : "s"}` : ""].filter(Boolean);
  const cardLine = `recovery card: ${holds.join(", ") || "its branch and recipe"}${c.unpushed == null ? " (its unpushed commits can't be counted: it stays)" : ""}; ignored files ${o.dropIgnored ? "go too, not kept" : "stay unless you tick drop ignored files"}`;
  if (!o.apply) return { candidate: c, card: cardLine, compact: `${host}: ${c.display} (${c.branch}): ${c.why.join("; ")}\n${cardLine}\nremove it with its recovery bundle: ${cleanPathLine(host, path)}` };
  const w = await recovery.writeCards(db, host, null, [{ kind: "worktree", path: c.path, label: c.display, by: c.owner, why: `the owner's call: ${c.why.join("; ")}`, recipe: c.recreate, common_dir: c.common_dir, bytes: c.size }], run);
  const id = w.cards.get(c.path);
  if (id == null) throw new BoardError(`no recovery card for ${path}: ${w.missing.get(c.path)}`, "conflict", "nothing was removed");
  const card = recovery.cards(db, { path: c.path })[0];
  // The card must hold every piece of work the worktree has, or nothing is removed.
  const g = card.git, p = recovery.payload(db, card) ?? { bundle: null, patch: null, untracked: null, copy: null };
  const gap = !g ? "its git facts couldn't be read"
    : g.unpushed == null ? "its commits on no remote couldn't be counted"
    : g.unpushed > 0 && !p.bundle ? `${g.unpushed} unpushed commit${g.unpushed === 1 ? "" : "s"} with no bundle on the card`
    : g.dirty > 0 && !p.patch ? `${g.dirty} uncommitted change${g.dirty === 1 ? "" : "s"} with no patch on the card`
    : (g.untracked ?? 0) > 0 && !p.untracked ? `${g.untracked} untracked file${g.untracked === 1 ? "" : "s"} with no copy on the card`
    : (g.ignored ?? 0) > 0 && !o.dropIgnored ? `${g.ignored} ignored path${g.ignored === 1 ? "" : "s"} the card doesn't copy (${(g.ignored_names ?? []).slice(0, 5).join(", ")}): tick "drop ignored files" (--drop-ignored) to remove them too`
    : null;
  if (gap) { recovery.noteOutcomes(db, [{ id, outcome: `kept: ${gap}` }]); throw new BoardError(`${path} stays: ${gap}`, "conflict", "push or commit what it holds, or keep it; nothing was removed"); }
  const out = (await reach(recovery.argvOn(host, `git --git-dir='${c.common_dir}' worktree remove --force '${c.path}' && echo ok`), 120_000, run)).out ?? "";
  const ok = out.trim().endsWith("ok");
  recovery.noteOutcomes(db, [{ id, outcome: ok ? "removed (forced; branch kept)" : "not removed" }]);
  const line = `${ok ? "removed" : "couldn't remove"} ${c.display} on ${host} (${c.why.join("; ")}); recovery card ${id}: chaos storage restore ${c.path} --apply`;
  try { ledger.decide(db, ctx, { kind: "cleanup", project: "chaos-board", title: `Removed ${c.display} on ${host} with its recovery bundle`.slice(0, 200), recommended: "keep it until its work is pushed", chosen: line.slice(0, 500), basis: "owner", evidence: o.ownerSession != null ? `${line}\nfrom the board page, owner session S${o.ownerSession}` : line }); } catch {}
  return { removed: ok, card: id, compact: line };
}

export function keep(db: Database, ctx: Ctx, host: string, path: string, on = true) {
  ensureKeeps(db);
  if (on) db.run("INSERT INTO cleanup_keeps (host, path, by, at) VALUES (?, ?, ?, ?) ON CONFLICT(host, path) DO UPDATE SET by = excluded.by, at = excluded.at", [host.toLowerCase(), path, ctx.actor, nowS()]);
  else db.run("DELETE FROM cleanup_keeps WHERE host = ? AND path = ?", [host.toLowerCase(), path]);
  const n = lastScanNote(host);
  if (n) { for (const r of n.rows) if (r.path === path) r.section = on ? (r.section === "trivial" ? r.section : "kept") : (r.section === "kept" ? CLEANUP_TIERS[r.kind].tier : r.section); cachePut(noteKey(host), n); }
  return { compact: on ? `kept ${path} on ${host}: it leaves Needs you` : `${path} on ${host} is back under Needs you` };
}

// ---- commands and the page's reads ----

const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : String(v ?? "").split(",")).map((x) => x.trim()).filter(Boolean);
const ago = (s: number) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))} min` : s < 172_800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} d`);
export const COMMANDS: Command[] = [
  {
    name: "storage.find", tool: "storage_find",
    summary: "Scan now, in the background: the scheduled scan started at once on each machine (all at once). It deletes the safe classes when auto-clean is on (recovery cards first) and lists the rest on the machine's cleanup page. Returns at once; GET /api/storage/find reads each run.",
    props: { machines: { type: "array", items: { type: "string" }, description: "the machines, comma-separated (none: only read where the runs stand)" }, dry_run: { type: "boolean", description: "say what it would clean, delete nothing" } },
    run: (db, a) => (list(a.machines).length ? startFind(db, list(a.machines), exec, { dryRun: a.dry_run === true }) : findView()),
  },
  {
    name: "storage.apply", tool: "storage_apply", write: true, noTx: true, positional: ["machine"],
    summary: "Clean what the last scan listed on a machine: its trivial rows, or --items by id (trivial and careful rows; a dangerous one goes with clean-path, the owner's call). Each checked again, a recovery card before each delete, a ledger row and a notification. No new scan. Runs in the background; GET /api/storage/find reads it.",
    props: { machine: { type: "string", description: "the machine" }, items: { type: "array", items: { type: "string" }, description: "the rows' ids, comma-separated (fq:<name>, sc:<path>, ar:<name>, cache:<class>, wt:<worktree>, nm:<repository>); none: every trivial row" }, dry_run: { type: "boolean", description: "say what it would clean, delete nothing" } },
    required: ["machine"],
    run: (db, a) => startApply(db, String(a.machine), list(a.items).length ? list(a.items) : null, exec, { dryRun: a.dry_run === true }),
  },
  {
    name: "storage.autoclean", tool: "storage_autoclean",
    summary: "The cleanup scan per machine: the last scan, what it or the last Apply cleaned, how many trivial, careful and dangerous items it listed, the next scan, and whether auto-clean is on. With a machine: its cleanup page, by danger tier. Read-only.",
    props: { machine: { type: "string", description: "one machine's cleanup page" } }, positional: ["machine"],
    run: (db, a) => {
      if (a.machine) {
        const p = cleanupPage(db, String(a.machine));
        const row = (x: Row) => `  ${x.id && x.how === "apply" ? `[${x.id}] ` : ""}${x.label}  ${x.bytes == null ? "" : gb(x.bytes)}${x.age_d != null ? `  ${x.age_d} d` : ""}  ${x.cls}: ${x.why}${x.how === "owner" && x.clean ? `\n    the owner: ${x.clean}` : ""}`;
        const head = { trivial: `TRIVIAL (${p.trivial.length}): regenerable; chaos storage apply ${p.host} cleans them`, careful: `CAREFUL (${p.careful.length}): restorable; chaos storage apply ${p.host} --items <id>,<id>`, dangerous: `DANGEROUS (${p.dangerous.length}): unique work; the owner's session, or a terminal` };
        return { ...p, compact: [`${p.host}: ${p.disk ? `${gb(p.disk.free)} free (${p.disk.free_pct}%, floor ${p.disk.floor_pct}%)` : "disk not read yet"}${p.scan ? `; scanned ${ago(p.scan.age_s)} ago` : "; not scanned yet"}${p.partial ? ` (${p.partial}: its git rows are the last scan's)` : ""}`,
          ...TIER_ORDER.flatMap((t) => [head[t], ...p[t].map(row)]), `RECENTLY CLEANED (${p.recent.length})`, ...p.recent.slice(0, 20).map((c) => `  ${c.label}  ${c.bytes == null ? "" : gb(c.bytes)}  ${c.outcome}: ${c.restore}`)].join("\n") };
      }
      const v = autocleanView(db);
      const lines = v.machines.map((m) => {
        const n = m.last;
        const found = !n ? "not scanned yet" : n.ok ? `scanned ${ago(m.age_s!)} ago (${n.trigger}): ${TIER_ORDER.map((t) => `${n.tiers[t].n} ${t} (${gb(n.tiers[t].bytes)})`).join(", ")}${n.partial ? `; ${n.partial}` : ""}` : `last scan failed ${ago(m.age_s!)} ago: ${n.error}`;
        return [`${m.host}: ${m.scanning ? "scanning now" : found}`, ...(n?.cleaned ? [`  ${n.cleaned.line}`] : []), `  ${autocleanLine(m)}`].join("\n");
      });
      return { ...v, compact: [v.on ? `scans every ${v.every_h} h per machine, sooner when a disk is low` : `scan off: ${v.why_off}`, ...lines].join("\n") };
    },
  },
  {
    name: "storage.clean-path", tool: "storage_clean_path", write: true, noTx: true, positional: ["machine", "path"],
    summary: "Remove one git worktree the owner names, even with unpushed commits or changes: its recovery card (a bundle of the unpushed commits, a patch of the changes, a tar of its untracked files) is written first, and it stays unless the card holds all of that (ignored files only with --drop-ignored); then git worktree remove --force; the branch stays. The owner only, at a terminal or the page with an owner session. Without --apply: what it holds.",
    props: { machine: { type: "string", description: "the machine" }, path: { type: "string", description: "the worktree's folder" }, apply: { type: "boolean", description: "remove it now" }, drop_ignored: { type: "boolean", description: "also remove its ignored files (build output, .env files…), which the card names but doesn't copy" } },
    required: ["machine", "path"],
    run: (db, a, ctx) => cleanPath(db, ctx, String(a.machine), String(a.path), { apply: a.apply === true, dropIgnored: a.drop_ignored === true }),
  },
  {
    name: "storage.caches", tool: "storage_caches", write: true, noTx: true, positional: ["machine"],
    summary: "The board-run caches on a machine (npm, npx, pnpm, yarn, bun, uv, Gradle, Homebrew, Go, pip, Cargo, Docker images and build cache, Xcode, simulators): their size and whether the board may clear them; with --apply, clear them with each tool's own command, a recovery card first, never while a fleetq job runs there. The owner at a terminal, a grant naming the classes, or an agent passing the owner's words with --word.",
    props: { machine: { type: "string", description: "the machine" }, kinds: { type: "array", items: { type: "string" }, description: "only these classes, comma-separated (caches:npm,caches:docker)" }, apply: { type: "boolean", description: "clear them now" }, word: { type: "string", description: "the owner's own words asking for this run (quoted in the ledger row)" } },
    required: ["machine"],
    run: (db, a, ctx) => boardCaches.cachesCommand(db, ctx, String(a.machine), { kinds: list(a.kinds), apply: a.apply === true, word: a.word as string | undefined }),
  },
  {
    name: "storage.keep", tool: "storage_keep", write: true, positional: ["machine", "path"],
    summary: "Keep a path that needs you (it leaves Needs you on the machine's cleanup page); --off puts it back. Auto-clean never touches those rows either way.",
    props: { machine: { type: "string", description: "the machine" }, path: { type: "string", description: "the path, as the cleanup page shows it" }, off: { type: "boolean", description: "stop keeping it" } },
    required: ["machine", "path"],
    run: (db, a, ctx) => keep(db, ctx, String(a.machine), String(a.path), a.off !== true),
  },
];

/**
 * GET /api/storage/find (Scan now runs) and /api/storage/cleanup?machine= (the cleanup page): reads, so a preview answers them.
 * POST /api/storage/owner: what only the owner may do, clicked on the cleanup page with a live owner session (owner-session.ts:
 * same-origin, its cookie and its CSRF token): remove a worktree with unique work (clean-path) or clear caches no grant covers.
 * Without a session the answer is 403 with code owner_login, and the page says to run `chaos owner login` once.
 */
export async function handle(db: Database, url: URL, req?: Request): Promise<Response | null> {
  const nc = { headers: { "cache-control": "no-cache" } };
  if (url.pathname === "/api/storage/owner" && req?.method === "POST") {
    const p = ownerPage(db, req);
    if (!p.ok) return Response.json({ ok: false, error: `only the owner does this from the page: ${p.why}`, code: "owner_login", fix: "chaos owner login" }, { status: 403 });
    const a = (await req.json().catch(() => ({}))) as { action?: string; machine?: string; path?: string; kinds?: string[]; apply?: boolean; drop_ignored?: boolean };
    const ctx: Ctx = { actor: "ui:owner", role: "owner", browser: true, session: `owner-page:${p.session}` }; // the proven session: the grant ledger attributes by it
    try {
      if (a.action === "clean-path" && a.machine && a.path) return Response.json({ ok: true, result: await cleanPath(db, ctx, a.machine, a.path, { apply: a.apply !== false, ownerSession: p.session, dropIgnored: a.drop_ignored === true }) });
      if (a.action === "caches" && a.machine) return Response.json({ ok: true, result: await boardCaches.cachesCommand(db, ctx, a.machine, { kinds: a.kinds, apply: a.apply !== false }, exec, { ownerSession: p.session }) });
      return Response.json({ ok: false, error: "action is clean-path (machine, path) or caches (machine, kinds)", code: "invalid" }, { status: 400 });
    } catch (e) {
      return Response.json({ ok: false, error: e instanceof BoardError ? e.message : String(e), code: e instanceof BoardError ? e.code : "error" }, { status: 400 });
    }
  }
  if (url.pathname === "/api/storage/find") return Response.json(findView(), nc);
  if (url.pathname === "/api/storage/cleanup") return Response.json(cleanupPage(db, String(url.searchParams.get("machine") ?? here())), nc);
  return null;
}
