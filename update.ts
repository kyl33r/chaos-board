// `chaos update` (docs/releasing.md, "Seeing a change on your own board"): the live board runs from this
// checkout, so a change merged to main can be checked on it at once, without a release. It fetches,
// fast-forwards to origin/main (or keeps a local HEAD that is ahead of it), checks the store schema,
// restarts the board (through its OS service when one is installed: service.ts), and runs a smoke check:
// health on the new code, every page URL, every page script, the redirects, the main APIs, and every page
// script loading in one shared scope. A failed smoke undoes the
// fast-forward and restarts again. It prints the commit before and after.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import vm from "node:vm";
import { Database } from "bun:sqlite";
import { DB_PATH } from "./config";

const root = import.meta.dir;
const git = (...a: string[]) => { const p = spawnSync("git", a, { cwd: root, encoding: "utf8" }); return { ok: p.status === 0, out: (p.stdout ?? "").trim(), err: (p.stderr ?? "").trim() }; };

export { buildLabel, describeHere } from "./version";

/** True when this checkout's packages need installing: the lockfile moved since `before`, or a declared package is missing. */
export function needsInstall(before: string, dir = root): boolean {
  const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as { dependencies?: Record<string, string> };
  const deps = Object.keys(pkg.dependencies ?? {});
  if (!deps.length) return false;
  if (deps.some((d) => !existsSync(`${dir}/node_modules/${d}/package.json`))) return true;
  return spawnSync("git", ["diff", "--quiet", before, "HEAD", "--", "bun.lock", "package.json"], { cwd: dir }).status === 1;
}

// ---- the plan ----

export type Plan = { action: "fast-forward"; behind: number } | { action: "keep"; ahead: number } | { action: "none" } | { action: "refuse"; why: string };
/** What the update does, from how HEAD and origin/main relate: commits HEAD lacks, and commits only HEAD has. */
export function plan(behind: number, ahead: number): Plan {
  if (behind && ahead) return { action: "refuse", why: `this checkout and origin/main have both moved (${ahead} local, ${behind} on origin): rebase first` };
  if (behind) return { action: "fast-forward", behind };
  if (ahead) return { action: "keep", ahead };
  return { action: "none" };
}

// ---- the smoke ----

export interface Check { name: string; ok: boolean; detail: string }
/** The page scripts in index.html, each run in one shared context: a redeclared top-level name stops a script loading. */
export function scriptsLoad(dir = root): Check {
  const html = readFileSync(`${dir}/public/index.html`, "utf8");
  const scripts = [...html.matchAll(/<script src="\/([^"]+)"/g)].map((m) => m[1]);
  const ctx = vm.createContext({});
  const bad: string[] = [];
  for (const f of scripts) {
    try { vm.runInContext(readFileSync(`${dir}/public/${f}`, "utf8"), ctx, { filename: f }); }
    catch (e) { const m = String((e as Error).message); if (/already been declared|duplicate variable|SyntaxError|Unexpected/.test(m) || (e as Error).name === "SyntaxError") bad.push(`${f}: ${m}`); }
  }
  return { name: "page scripts load together", ok: !bad.length, detail: bad.join("; ") || `${scripts.length} scripts` };
}

export async function smoke(base: string, expectCode: string, f: typeof fetch = fetch): Promise<Check[]> {
  const { PAGE_URLS, OLD_URLS } = await import("./server");
  const out: Check[] = [];
  const get = async (path: string, o: RequestInit = {}) => { try { return await f(new URL(path, base), { ...o, signal: AbortSignal.timeout(20_000) }); } catch (e) { return null; } };
  const h = await get("api/health");
  const hj = h?.ok ? await h.json() : null;
  out.push({ name: "health", ok: !!hj?.ok && hj.version === expectCode, detail: hj ? `code ${hj.version}${hj.version === expectCode ? "" : `, expected ${expectCode}`}` : `HTTP ${h?.status ?? "no answer"}` });
  for (const p of PAGE_URLS) { const r = await get(p.slice(1)); const t = r?.ok ? await r.text() : ""; out.push({ name: `page ${p}`, ok: !!r?.ok && /src="\/nav\.js(\?[^"]*)?"/.test(t), detail: `HTTP ${r?.status ?? "no answer"}` }); }
  const html = readFileSync(`${root}/public/index.html`, "utf8");
  for (const s of [...html.matchAll(/<script src="\/([^"]+)"/g)].map((m) => m[1])) { const r = await get(s); out.push({ name: `script /${s}`, ok: !!r?.ok, detail: `HTTP ${r?.status ?? "no answer"}` }); }
  const [old, to] = Object.entries(OLD_URLS)[0];
  const red = await get(old.slice(1), { redirect: "manual" });
  out.push({ name: `redirect ${old}`, ok: red?.status === 301 && (red.headers.get("location") ?? "").includes(to.split("#")[0]), detail: `HTTP ${red?.status ?? "no answer"} → ${red?.headers.get("location") ?? "-"}` });
  for (const api of ["api/state", "api/needs", "api/goals", "api/runs"]) { const r = await get(api); out.push({ name: `/${api}`, ok: !!r?.ok, detail: `HTTP ${r?.status ?? "no answer"}` }); }
  out.push(scriptsLoad(), packagesInstalled());
  // The canvas's browser bundle is built from the installed packages: a missing one is a 503 here.
  const xy = await get("vendor/xy.js");
  out.push({ name: "script /vendor/xy.js", ok: !!xy?.ok, detail: `HTTP ${xy?.status ?? "no answer"}` });
  return out;
}

/** Every package package.json declares is installed: a first install that never ran fails the update instead of
 *  leaving the canvas on its fallbacks. */
export function packagesInstalled(dir = root): Check {
  const deps = Object.keys((JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {});
  const missing = deps.filter((d) => !existsSync(`${dir}/node_modules/${d}/package.json`));
  return { name: "packages installed", ok: !missing.length, detail: missing.length ? `missing ${missing.join(", ")}: bun install --frozen-lockfile` : `${deps.length} packages` };
}

// ---- the update ----

/** The schema the code at HEAD declares, and the one the database file was last opened with. */
function schemas() {
  const code = Number(/export const SCHEMA = (\d+);/.exec(readFileSync(`${root}/version.ts`, "utf8"))?.[1] ?? 0);
  let file = 0;
  try { const db = new Database(DB_PATH, { readonly: true }); file = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version; db.close(); } catch {}
  return { code, file };
}

export async function update(port: number, say: (s: string) => void = console.log, steps: typeof run = run): Promise<{ ok: boolean; before: string; after: string; checks: Check[] }> {
  const { logPath } = await import("./up");
  const step = { now: "starting" };
  try { return await steps(port, say, step); }
  catch (e) {
    // An error no step expected: say which step it hit, what it said, and where the server's log is.
    const m = String((e as Error)?.message ?? e).trim() || (e as Error)?.name || "an error with no message";
    say(`update: failed while ${step.now}: ${m.split("\n")[0]}. Server log: ${logPath()}. Run chaos update again; chaos status shows what's running`);
    const head = git("rev-parse", "--short", "HEAD").out;
    return { ok: false, before: head, after: head, checks: [] };
  }
}

async function run(port: number, say: (s: string) => void, step: { now: string }): Promise<{ ok: boolean; before: string; after: string; checks: Check[] }> {
  const { urlOf, logPath } = await import("./up");
  const { restartBoard } = await import("./service");
  const { codeVersion } = await import("./version");
  const before = git("rev-parse", "--short", "HEAD").out;
  step.now = "fetching origin";
  if (!git("fetch", "-q", "origin", "main").ok) say("update: couldn't fetch origin; checking this checkout as it is");
  const behind = Number(git("rev-list", "--count", "HEAD..origin/main").out || 0), ahead = Number(git("rev-list", "--count", "origin/main..HEAD").out || 0);
  const p = plan(behind, ahead);
  if (p.action === "refuse") { say(`update: ${p.why}`); return { ok: false, before, after: before, checks: [] }; }
  let moved = false;
  if (p.action === "fast-forward") {
    step.now = "fast-forwarding";
    const ff = git("merge", "--ff-only", "-q", "origin/main");
    if (!ff.ok) { say(`update: couldn't fast-forward (${ff.err.split("\n")[0]}): commit or stash local changes first`); return { ok: false, before, after: before, checks: [] }; }
    moved = true;
    say(`update: fast-forwarded ${p.behind} commit${p.behind === 1 ? "" : "s"} from origin/main`);
  } else if (p.action === "keep") say(`update: this checkout is ${p.ahead} commit${p.ahead === 1 ? "" : "s"} ahead of origin/main; checking it as it is`);
  const after = git("rev-parse", "--short", "HEAD").out;
  const undo = async (why: string) => {
    if (moved) { git("reset", "-q", "--keep", before); say(`update: ${why}; rolled back to ${before}`); await restartBoard(port); }
    else say(`update: ${why}; nothing was fast-forwarded, so nothing to roll back`);
  };
  // The pinned packages (package.json, bun.lock): installed when the lockfile moved or they were never installed.
  if (needsInstall(before)) {
    step.now = "installing the pinned packages";
    const i = spawnSync("bun", ["install", "--frozen-lockfile"], { cwd: root, encoding: "utf8" });
    if (i.status !== 0) { await undo(`bun install --frozen-lockfile failed: ${(i.stderr || i.stdout || "").trim().split("\n").pop()}`); return { ok: false, before, after: moved ? before : after, checks: [] }; }
    say("update: installed the pinned packages (bun install --frozen-lockfile)");
  }
  step.now = "reading the schema";
  const s = schemas();
  if (s.file > s.code) { await undo(`the database is at schema ${s.file}, newer than this code's ${s.code}`); return { ok: false, before, after: moved ? before : after, checks: [] }; }
  if (s.code > s.file) { const b = spawnSync("bun", [`${root}/cli.ts`, "backup", "create"], { cwd: root, encoding: "utf8" }); say(`update: schema ${s.file} → ${s.code}; backup ${b.status === 0 ? "made" : "failed (continuing)"}`); }
  step.now = "restarting the server";
  if (await restartBoard(port) === "service") say(`update: restarted the board's service (${(await import("./service")).LABEL})`);
  step.now = "running the smoke checks";
  const checks = await smoke(urlOf(port), codeVersion());
  const failed = checks.filter((c) => !c.ok);
  for (const c of failed) say(`update: FAILED ${c.name}: ${c.detail}`);
  if (failed.length) say(`update: server log: ${logPath()}`);
  if (failed.length) { await undo(`${failed.length} smoke check${failed.length === 1 ? "" : "s"} failed`); return { ok: false, before, after: moved ? before : after, checks }; }
  const { buildLabel, describeHere } = await import("./version");
  say(`update: ${before} → ${after} · ${checks.length} smoke checks passed · ${buildLabel(describeHere(), JSON.parse(readFileSync(`${root}/package.json`, "utf8")).version)}`);
  return { ok: true, before, after, checks };
}
