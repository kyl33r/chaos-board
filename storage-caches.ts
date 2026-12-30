// Board-run caches (docs/processes.md, "Caches the board clears"). The owner reviewed them; nobody should have to
// type them one by one. Each class is cleared with the tool's own command (or the removal of exactly that one cache
// folder when the tool has none), on the machine where it lives, never while a fleetq job runs there (it waits for
// the next scan), a recovery card first (recipe only: a cache rebuilds itself), and the space freed is measured per
// class with du before and after. Who may run a class: the owner at a terminal, an owner's grant that names the class
// for that machine or for all (`chaos resources storage grant <machine|all> --kinds caches:npm,caches:docker --until
// <date>`), or an agent passing the owner's own words for this run (the ledger row quotes them).
// Never board-run, because they need a human choice or a quit app: VS Code extensions and its caches, per-app
// ~/Library/Caches folders, Codex runtime downloads. Those show under Needs you with Open in terminal.
import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import type { Exec } from "./compute";
import { exec, reach } from "./compute";
import { CONFIG } from "./config";
import { cacheSizeScript, parseScan } from "./storage";
import { BoardError, INBOX, ops as store, type Ctx } from "./store";
import { can } from "./rules";
import { getSetting } from "./settings";
import * as fq from "./storage-fleetq";
import * as grants from "./storage-grants";
import * as gl from "./grant-ledger";
import * as recovery from "./storage-recovery";
import * as ledger from "./decisions";

export interface CacheClass { kind: string; paths: string[]; what: string; cmd: string; busy?: RegExp }
/** Each class: the home-relative folders it clears (the paths storage.ts CACHES measures) and the command that does it. */
export const CACHE_CLASSES: CacheClass[] = [
  { kind: "caches:npm", paths: [".npm"], what: "npm cache", cmd: "npm cache clean --force", busy: /(^|\/)(npm|npx)( |$)/ },
  { kind: "caches:npx", paths: [".npm/_npx"], what: "npx downloads", cmd: 'rm -rf "$HOME/.npm/_npx"', busy: /(^|\/)(npm|npx)( |$)/ },
  { kind: "caches:pnpm", paths: ["Library/pnpm/store", ".local/share/pnpm/store"], what: "pnpm store", cmd: "pnpm store prune", busy: /(^|\/)pnpm( |$)/ },
  { kind: "caches:yarn", paths: ["Library/Caches/Yarn", ".cache/yarn"], what: "Yarn cache", cmd: "yarn cache clean", busy: /(^|\/)yarn( |$)/ },
  { kind: "caches:bun", paths: [".bun/install/cache"], what: "bun package cache", cmd: "bun pm cache rm", busy: /(^|\/)bun( |$)/ },
  { kind: "caches:uv", paths: [".cache/uv"], what: "uv cache", cmd: "uv cache clean", busy: /(^|\/)uvx?( |$)/ },
  { kind: "caches:gradle", paths: [".gradle/caches"], what: "Gradle caches", cmd: 'rm -rf "$HOME/.gradle/caches"', busy: /GradleDaemon|(^|\/)gradlew?( |$)/ },
  { kind: "caches:homebrew", paths: ["Library/Caches/Homebrew"], what: "Homebrew downloads", cmd: "brew cleanup --prune=all", busy: /(^|\/)brew( |$)/ },
  { kind: "caches:go", paths: ["go/pkg/mod"], what: "Go module cache", cmd: "go clean -modcache", busy: /(^|\/)go (build|test|run|mod|install|get)( |$)/ },
  { kind: "caches:pip", paths: ["Library/Caches/pip", ".cache/pip"], what: "pip cache", cmd: "pip cache purge || pip3 cache purge", busy: /(^|\/)pip3?( |$)/ },
  { kind: "caches:cargo", paths: [".cargo/registry/cache"], what: "Cargo download cache", cmd: 'rm -rf "$HOME/.cargo/registry/cache"', busy: /(^|\/)(cargo|rustc)( |$)/ },
  { kind: "caches:docker", paths: ["Library/Group Containers/HUAQ24HBR6.dev.orbstack", ".docker"], what: "Docker/OrbStack unused images and build cache (never containers or volumes)", cmd: "docker image prune -a -f && docker builder prune -a -f", busy: /docker[- ]buildx?|buildkitd/ },
  { kind: "caches:xcode", paths: ["Library/Developer/Xcode/DerivedData"], what: "Xcode build output", cmd: 'rm -rf "$HOME/Library/Developer/Xcode/DerivedData"', busy: /xcodebuild/ },
  { kind: "caches:simulator", paths: ["Library/Developer/CoreSimulator/Caches"], what: "Simulator caches", cmd: "xcrun simctl delete unavailable", busy: /simctl/ },
];
/** Known caches the board never runs: a human choice or a quit app. */
export const HUMAN_CACHES = [".vscode/extensions", "Library/Application Support/Code/CachedData", "Library/Caches/com.microsoft.VSCode.ShipIt", ".cache/codex-runtimes", "Library/Caches"];
export const classOf = (path: string) => CACHE_CLASSES.find((c) => c.paths.includes(path)) ?? null;
/** Smaller than this, a cache isn't worth clearing on a schedule. */
export const MIN_BYTES = 256 * 1024 ** 2;

const GB = 1024 ** 3;
const gb = (b: number) => (b >= GB / 10 ? `${(b / GB).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);

/** Is a fleetq job running on the machine? (A workspace in use is a running job's.) Fails closed: a fleetq that doesn't answer counts as busy; only a machine with no fleetq at all has no jobs. */
export async function jobRunning(host: string, read: () => Promise<fq.Read> = () => fq.read()): Promise<string | null> {
  const r = await read();
  if (!r.installed) return null;
  if (!r.ok) return `fleetq didn't answer (${r.error ?? "no answer"}), so it can't say no job runs`;
  const busy = r.workspaces.filter((w) => w.host.toLowerCase() === host.toLowerCase() && w.in_use);
  return busy.length ? (busy[0].in_use_by ?? `${busy.length} fleetq job${busy.length === 1 ? "" : "s"}`) : null;
}

export interface CacheRow { kind: string; what: string; cmd: string; paths: string[]; before: number; after: number | null; freed: number | null; action: string }

/**
 * Clear these caches on one machine (each { path, bytes } from the audit's du): one run per class, a recovery card
 * first, du after. The caller has decided who may (see the header). Returns a row per class and one line.
 */
export async function clear(db: Database, host: string, items: { path: string; bytes: number }[], run: Exec = exec, o: { request?: number | null; fleetq?: () => Promise<fq.Read> } = {}): Promise<{ rows: CacheRow[]; freed: number; line: string }> {
  const byClass = new Map<string, { c: CacheClass; paths: string[]; before: number }>();
  for (const it of items) {
    const c = classOf(it.path);
    if (!c) continue;
    const x = byClass.get(c.kind) ?? byClass.set(c.kind, { c, paths: [], before: 0 }).get(c.kind)!;
    x.paths.push(it.path); x.before += it.bytes;
  }
  const classes = [...byClass.values()];
  if (!classes.length) return { rows: [], freed: 0, line: "" };
  const row = (x: (typeof classes)[number], action: string, after: number | null = null): CacheRow => ({ kind: x.c.kind, what: x.c.what, cmd: x.c.cmd, paths: x.paths, before: x.before, after, freed: after == null ? null : Math.max(0, x.before - after), action });
  // Under bun test, clearing this machine's caches through the plain shell would hit the real home folder: refuse.
  if (process.env.NODE_ENV === "test" && run === exec && host.toLowerCase() === hostname().split(".")[0].toLowerCase())
    throw new BoardError("a test must not clear this machine's real caches: pass a run that sets HOME to a temp folder", "forbidden", "run = (argv, t) => exec([\"env\", `HOME=${tmp}`, ...argv], t)");
  const busy = await jobRunning(host, o.fleetq);
  if (busy) return { rows: classes.map((x) => row(x, `waiting: ${busy.startsWith("fleetq didn't") ? busy : `a fleetq job runs on ${host} (${busy})`}; the next run clears it`)), freed: 0, line: `caches on ${host} wait: ${busy.startsWith("fleetq didn't") ? "fleetq didn't answer" : "a fleetq job runs there"}` };
  // Outside fleetq too: a class whose tool runs on the machine now (an install, a build) waits. Unreadable: all wait.
  const ps = (await reach(recovery.argvOn(host, 'ps -Ao pid=,args= 2>/dev/null; echo "#end"'), 30_000, run)).out;
  if (ps == null || !/^#end$/m.test(ps)) return { rows: classes.map((x) => row(x, `waiting: ${host}'s processes couldn't be read, so nothing is cleared`)), freed: 0, line: `caches on ${host} wait: its processes couldn't be read` };
  const self = host.toLowerCase() === hostname().split(".")[0].toLowerCase() ? new Set([process.pid, process.ppid]) : new Set<number>();
  const procs = ps.split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m && !self.has(Number(m[1]))).map((m) => m[2]);
  const using = (x: (typeof classes)[number]) => (x.c.busy ? procs.find((a) => x.c.busy!.test(a)) : undefined);
  const inUse = classes.filter((x) => using(x));
  const waiting = inUse.map((x) => row(x, `waiting: ${x.c.what.split(" (")[0]} is in use (${using(x)!.slice(0, 80)}); the next run clears it`));
  classes.splice(0, classes.length, ...classes.filter((x) => !inUse.includes(x)));
  if (!classes.length) return { rows: waiting, freed: 0, line: `caches on ${host} wait: their tools are running` };
  const w = await recovery.writeCards(db, host, o.request ?? null, classes.map((x) => ({ kind: "package-cache" as const, path: `~/${x.paths[0]}`, label: x.c.what, by: null, why: "a cache: it rebuilds itself", recipe: `rebuilds itself on the next install or build (cleared with: ${x.c.cmd})`, bytes: x.before })), run);
  const go = classes.filter((x) => w.cards.has(`~/${x.paths[0]}`));
  const rows: CacheRow[] = [...waiting, ...classes.filter((x) => !go.includes(x)).map((x) => row(x, `not cleared: no recovery card (${w.missing.get(`~/${x.paths[0]}`)})`))];
  if (go.length) {
    const script = go.map((x) => `if (cd "$HOME" && ${x.c.cmd}) >/dev/null 2>&1; then echo "ok ${x.c.kind}"; else echo "fail ${x.c.kind}"; fi`).join("; ") + '; echo "#end"';
    const out = (await reach(recovery.argvOn(host, script), 900_000, run)).out ?? "";
    const sized = await reach(recovery.argvOn(host, cacheSizeScript(go.flatMap((x) => x.paths))), Number(getSetting(db, "storage.scan_timeout_s") ?? 180) * 1000, run);
    const after = new Map((sized.out && /^#end$/m.test(sized.out) ? parseScan(sized.out).caches : []).map((c) => [c.path, c.bytes]));
    for (const x of go) {
      const ok = out.split("\n").includes(`ok ${x.c.kind}`);
      const left = sized.out ? x.paths.reduce((s, p) => s + (after.get(p) ?? 0), 0) : null;
      const r = row(x, ok ? "cleared" : "not cleared: the command failed", left);
      rows.push(r);
      recovery.noteOutcomes(db, [{ id: w.cards.get(`~/${x.paths[0]}`)!, outcome: ok ? `cleared${r.freed != null ? `, ${gb(r.freed)} freed` : ""}` : r.action }]);
    }
  }
  const done = rows.filter((x) => x.action === "cleared"), freed = done.reduce((s, x) => s + (x.freed ?? 0), 0);
  return { rows, freed, line: done.length ? `cleared ${gb(freed)} of caches on ${host}: ${done.map((x) => `${x.what.split(" (")[0]} ${x.freed == null ? "" : gb(x.freed)}`.trim()).join(", ")}` : rows.length ? `caches on ${host}: ${rows.map((x) => `${x.what.split(" (")[0]}: ${x.action}`).join("; ")}` : "" };
}
export const cacheLines = (rows: CacheRow[]) => rows.map((x) => `  ${x.what.split(" (")[0]}: ${x.action}${x.action === "cleared" ? `, ${x.freed == null ? "freed not measured" : `${gb(x.freed)} freed`} (${x.cmd})` : ""}`);

/** Write the batch's ledger row and one notification line (a scheduled clear, or an agent on the owner's word). */
export function record(db: Database, ctx: Ctx, host: string, res: { rows: CacheRow[]; line: string }, basis: string) {
  if (!res.rows.some((x) => x.action === "cleared")) return;
  try { ledger.decide(db, ctx, { kind: "cleanup", project: "chaos-board", title: res.line.slice(0, 200), recommended: "clear the board-run caches with each tool's own command, recovery cards first", chosen: res.line.slice(0, 500), basis, evidence: cacheLines(res.rows).join("\n").slice(0, 2000) }); } catch {}
  const t = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
  store.itemAdd(db, { actor: "storage", role: "owner" }, t, res.line, { needs_you: 0, source: "auto:storage-caches", key: `auto:storage-caches:${host}:${Date.now()}`, meta: cacheLines(res.rows).join("\n") });
}

/** chaos storage caches: which classes the board may clear here and why; with --apply, clear them. */
export async function cachesCommand(db: Database, ctx: Ctx, host: string, a: { kinds?: string[]; apply?: boolean; word?: string }, run: Exec = exec, o: { fleetq?: () => Promise<fq.Read>; ownerSession?: number } = {}) {
  // The owner: at a terminal, or clicking on the board page with a live owner session (POST /api/storage/owner).
  const owner = o.ownerSession != null || (ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner");
  const word = (a.word ?? "").trim();
  if (word && (word.split(/\s+/).length < 3 || word.length > 300)) throw new BoardError("--word takes the owner's own words for this run (a sentence of 3 words or more, at most 300 characters)", "invalid", '--word "clear the docker cache on mini"');
  const granted = can<Set<string>>(db, owner ? { pane: null, agent_token: "no token" } : gl.callerOf(db, ctx), { action: "clear-cache", resource: "resources/storage", target: host, detail: { anyHolder: owner } }).hold;
  const sized = await reach(recovery.argvOn(host, cacheSizeScript(CACHE_CLASSES.flatMap((c) => c.paths))), Number(getSetting(db, "storage.scan_timeout_s") ?? 180) * 1000, run);
  if (!sized.out || !/^#end$/m.test(sized.out)) throw new BoardError(`couldn't measure the caches on ${host}`, "conflict", "try again");
  const found = parseScan(sized.out).caches.filter((c) => classOf(c.path) && (!a.kinds?.length || a.kinds.includes(classOf(c.path)!.kind)));
  const may = (k: string) => owner || !!word || granted.has(k);
  if (!a.apply) return { caches: found.map((c) => ({ ...c, kind: classOf(c.path)!.kind, may: may(classOf(c.path)!.kind) })), compact: found.length ? found.map((c) => `  ${gb(c.bytes)}  ${classOf(c.path)!.what}: ${may(classOf(c.path)!.kind) ? "the board clears it with --apply" : `needs a grant (caches:${classOf(c.path)!.kind.slice(7)}) or the owner's word`}`).join("\n") : `no board-run caches on ${host}` };
  const go = found.filter((c) => may(classOf(c.path)!.kind));
  if (!go.length) throw new BoardError(`nothing the board may clear on ${host}`, "forbidden", `${grants.ownerGrantLine(host, [...new Set(found.map((c) => classOf(c.path)!.kind))], 0)}, or pass the owner's words with --word "…"`);
  const res = await clear(db, host, go, run, { fleetq: o.fleetq });
  record(db, ctx, host, res, owner ? "owner" : word ? `owner:"${word.replace(/"/g, "'").slice(0, 110)}"` : `standing:cache grant on ${host}`);
  return { ...res, compact: [res.line || "nothing cleared", ...cacheLines(res.rows)].join("\n") };
}
