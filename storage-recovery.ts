// Recovery cards (docs/processes.md, "Recovery cards"): before a cleanup deletes a path, the board writes a light
// record of it, detailed enough to get it back or to know what it was, and never a copy of what regenerates.
//   regenerable (fleetq workspaces, CI scratch: build output, caches, job folders): the recipe only (the lockfile
//     and its hash, fleetq's restore line, the job and commit), plus a gzip copy of the small logs in it;
//   a git worktree: branch, HEAD, upstream, and a git bundle of ONLY its unpushed commits and a patch of its
//     uncommitted changes (a removable worktree normally has neither: then the card is the recipe);
//   anything else (a purged fleetq archive): the manifest only.
// Each card is a row in the board's database and a small gzip'd JSON file in the backups folder, which is on the
// machine that runs the board (never inside a path being cleaned), capped in size and age, oldest dropped first.
// `chaos storage restore <request|path>` shows the cards and, with --apply, restores what it can into a fresh
// path (never over anything) or prints the commands that regenerate the rest.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { hostname } from "node:os";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { exec, hostArgv, reach, type Exec } from "./compute";
import { getSetting } from "./settings";
import { BoardError, type Ctx } from "./store";
import * as ledger from "./decisions";
import { localStamp } from "./clock";

export type CardKind = "worktree" | "fleetq-workspace" | "ci-scratch" | "fleetq-archive" | "package-cache";
/** How a card gets its path back: the recipe (regenerable), a bundle and patch (git), a copy (small logs), or nothing (manifest). */
export type Recover = "recipe" | "bundle" | "copy" | "manifest";

/** One path a cleanup is about to delete, with what the plan already knows about it. */
export interface Target {
  kind: CardKind; path: string; label: string;
  by: string | null; // who or what made it: the pane, fleetq's owner and job
  why: string; // why it was cleanable
  recipe: string | null; // the line that regenerates it, when there is one
  common_dir?: string; // a worktree's repository
  bytes?: number | null; // the plan's size, kept when the host has nothing to say about the path
}
export interface GitFacts { branch: string; head: string; upstream: string; unpushed: number | null; dirty: number; common_dir: string; remote: string; untracked?: number; ignored?: number; ignored_names?: string[] }
export interface Card {
  id: number; request: number | null; host: string; kind: CardKind; path: string; label: string; bytes: number | null; files: number | null; newest: number | null;
  made_by: string; why: string; recover: Recover; recipe: string; git: GitFacts | null; lock: { file: string; sha256: string } | null;
  backup: string | null; backup_bytes: number; kept: string[]; outcome: string; at: number; dropped: string | null;
}

const here = () => hostname().split(".")[0];
const GB = 1024 ** 3;
const size = (b: number | null | undefined) => (b == null ? "?" : b >= GB ? `${(b / GB).toFixed(1)} GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const MB = 1024 ** 2;
/** Logs and small text files a card keeps a gzip copy of (each under 1 MB). */
const LOG_NAMES = ["*.log", "*.out", "*.err", "*.txt"];
const EACH_MAX = MB;

// ---- the table and the folder ----

const ready = new WeakSet<Database>();
export function ensureCards(db: Database) {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS cleanup_cards (id INTEGER PRIMARY KEY, request INTEGER, host TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL,
    label TEXT NOT NULL, bytes INTEGER, files INTEGER, newest INTEGER, made_by TEXT NOT NULL DEFAULT '', why TEXT NOT NULL DEFAULT '', recover TEXT NOT NULL,
    recipe TEXT NOT NULL DEFAULT '', git TEXT, lock TEXT, backup TEXT, backup_bytes INTEGER NOT NULL DEFAULT 0, kept TEXT NOT NULL DEFAULT '[]',
    outcome TEXT NOT NULL DEFAULT 'carded', at INTEGER NOT NULL, dropped TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS cleanup_cards_request ON cleanup_cards (request)");
  ready.add(db);
}
const cardOf = (r: any): Card => ({ ...r, git: r.git ? JSON.parse(r.git) : null, lock: r.lock ? JSON.parse(r.lock) : null, kept: JSON.parse(r.kept || "[]") });

/** The backups folder: storage.backup_dir, else cleanup-backups next to the board's database, on the machine that runs the board. */
export function backupDir(db: Database): string {
  const set = getSetting(db, "storage.backup_dir") as string | null;
  return (set ? set.replace(/^~(?=\/|$)/, process.env.HOME ?? "") : join(dirname(db.filename || "."), "cleanup-backups")).replace(/\/+$/, "");
}
const capBytes = (db: Database) => Number(getSetting(db, "storage.backup_cap_mb") ?? 200) * MB;
const keepDays = (db: Database) => Number(getSetting(db, "storage.backup_keep_d") ?? 30);
const requestCap = (db: Database) => Number(getSetting(db, "storage.backup_request_mb") ?? 20) * MB;

// ---- what the host says about each path ----

const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
/** A path for the host's shell: ~/… expands there; anything else is quoted as it is. */
const shp = (p: string) => (p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME"/${shq(p.slice(2))}` : shq(p));

/**
 * One block per target: whether it is there, its file count, newest mtime (node_modules and .git aside) and du;
 * git facts when it is a repository (a worktree also gets a bundle of its unpushed commits and a patch of its
 * changes, base64); the first lockfile with its hash; and for the copy kinds, a tar.gz of its small logs (each
 * under 1 MB, at most `copyCap` bytes). Nothing here writes outside the system's temp folder.
 */
export function cardScript(ts: Target[], copyCap: number): string {
  const head = 'if [ "$(uname -s)" = Darwin ]; then ST="stat -f %m"; else ST="stat -c %Y"; fi; ';
  const one = (t: Target, i: number) => {
    const copy = t.kind === "fleetq-workspace" || t.kind === "ci-scratch";
    const logs = LOG_NAMES.map((n) => `-name ${shq(n)}`).join(" -o ");
    return `p=${shp(t.path)}; echo "#card ${i}"; if [ -e "$p" ]; then ` +
      'echo "files $(find "$p" -xdev -type f 2>/dev/null | wc -l | tr -d " ")"; ' +
      'echo "newest $(find "$p" -xdev \\( -name node_modules -o -name .git \\) -prune -o -type f -print0 2>/dev/null | xargs -0 $ST 2>/dev/null | sort -n | tail -1)"; ' +
      'echo "bytes $(du -sk "$p" 2>/dev/null | cut -f1)"; ' +
      'if [ -e "$p/.git" ]; then b=$(git -C "$p" rev-parse --abbrev-ref HEAD 2>/dev/null); h=$(git -C "$p" rev-parse HEAD 2>/dev/null); ' +
      'u=$(git -C "$p" rev-parse --abbrev-ref --symbolic-full-name "@{u}" 2>/dev/null); n=$(git -C "$p" rev-list --count HEAD --not --remotes 2>/dev/null); ' +
      'd=$(git -C "$p" status --porcelain -uno 2>/dev/null | wc -l | tr -d " "); c=$(cd "$p" 2>/dev/null && cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P); ' +
      'o=$(git -C "$p" remote get-url origin 2>/dev/null); printf "git\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$b" "$h" "$u" "$n" "$d" "$c" "$o"; ' +
      (t.kind === "worktree"
        ? 'if [ "${n:-0}" -gt 0 ] 2>/dev/null; then t=$(mktemp); r=HEAD; [ -n "$b" ] && [ "$b" != HEAD ] && r="$b"; ' +
          'if git -C "$p" bundle create "$t" "$r" --not --remotes >/dev/null 2>&1; then printf "bundle\\t%s\\n" "$(base64 < "$t" | tr -d "\\n")"; fi; rm -f "$t"; fi; ' +
          'if [ "${d:-0}" -gt 0 ] 2>/dev/null; then printf "patch\\t%s\\n" "$(git -C "$p" diff HEAD --binary 2>/dev/null | gzip -c | base64 | tr -d "\\n")"; fi; ' +
          // Untracked files (a patch of tracked changes misses them): a tar; ignored ones: counted and named, never copied.
          'ut=$(git -C "$p" ls-files -o --exclude-standard 2>/dev/null | wc -l | tr -d " "); ig=$(git -C "$p" ls-files -o -i --exclude-standard --directory 2>/dev/null | wc -l | tr -d " "); ' +
          'printf "extra\\t%s\\t%s\\t%s\\n" "$ut" "$ig" "$(git -C "$p" ls-files -o -i --exclude-standard --directory 2>/dev/null | head -20 | tr "\\n" "|")"; ' +
          'if [ "${ut:-0}" -gt 0 ] 2>/dev/null; then printf "untracked\\t%s\\n" "$(cd "$p" && git ls-files -o --exclude-standard -z 2>/dev/null | tar --null -czf - -T - 2>/dev/null | base64 | tr -d "\\n")"; fi; '
        : "") +
      'fi; ' +
      'for l in bun.lock bun.lockb package-lock.json pnpm-lock.yaml yarn.lock Cargo.lock go.sum uv.lock poetry.lock; do if [ -f "$p/$l" ]; then ' +
      'printf "lock\\t%s\\t%s\\n" "$l" "$( (shasum -a 256 "$p/$l" 2>/dev/null || sha256sum "$p/$l" 2>/dev/null) | cut -c1-64)"; break; fi; done; ' +
      (copy && copyCap > 0
        ? `L=$(mktemp); find "$p" -maxdepth 3 \\( -name node_modules -o -name .git \\) -prune -o -type f \\( ${logs} \\) -size -${Math.floor(EACH_MAX / 1024)}k -print 2>/dev/null | head -200 | ` +
          `{ tot=0; while IFS= read -r f; do s=$(wc -c < "$f" | tr -d " "); tot=$((tot + s)); [ "$tot" -le ${copyCap} ] && printf "%s\\n" "\${f#$p/}"; done; } > "$L"; ` +
          'if [ -s "$L" ]; then printf "copy\\t%s\\n" "$(cd "$p" && tar czf - -T "$L" 2>/dev/null | base64 | tr -d "\\n")"; fi; rm -f "$L"; '
        : "") +
      'else echo "gone"; fi; echo "#endcard"';
  };
  return head + ts.map(one).join("; ") + '; echo "#end"';
}

export interface Facts { gone: boolean; files: number | null; newest: number | null; bytes: number | null; git: GitFacts | null; bundle: string | null; patch: string | null; untracked: string | null; copy: string | null; lock: { file: string; sha256: string } | null }
/** The script's output → facts per target index; a block the host never finished is missing. */
export function parseCards(out: string): Map<number, Facts> {
  const got = new Map<number, Facts>();
  for (const block of out.split(/^#card /m).slice(1)) {
    const lines = block.split("\n");
    const i = Number(lines[0]);
    if (!lines.includes("#endcard") || !Number.isInteger(i)) continue;
    const f: Facts = { gone: lines.includes("gone"), files: null, newest: null, bytes: null, git: null, bundle: null, patch: null, untracked: null, copy: null, lock: null };
    const n = (s: string | undefined) => (s && /^\d+$/.test(s.trim()) ? Number(s.trim()) : null);
    for (const l of lines) {
      if (l.startsWith("files ")) f.files = n(l.slice(6));
      else if (l.startsWith("newest ")) f.newest = n(l.slice(7));
      else if (l.startsWith("bytes ")) { const k = n(l.slice(6)); f.bytes = k == null ? null : k * 1024; }
      else if (l.startsWith("git\t")) { const g = l.split("\t"); f.git = { branch: g[1] ?? "", head: g[2] ?? "", upstream: g[3] ?? "", unpushed: n(g[4]), dirty: n(g[5]) ?? 0, common_dir: g[6] ?? "", remote: g[7] ?? "" }; }
      else if (l.startsWith("bundle\t")) f.bundle = l.slice(7) || null;
      else if (l.startsWith("patch\t")) f.patch = l.slice(6) || null;
      else if (l.startsWith("untracked\t")) f.untracked = l.slice(10) || null;
      else if (l.startsWith("extra\t") && f.git) { const [, ut, ig, names] = l.split("\t"); f.git.untracked = n(ut) ?? 0; f.git.ignored = n(ig) ?? 0; f.git.ignored_names = (names ?? "").split("|").filter(Boolean); }
      else if (l.startsWith("copy\t")) f.copy = l.slice(5) || null;
      else if (l.startsWith("lock\t")) { const [, file, sha] = l.split("\t"); if (file) f.lock = { file, sha256: sha ?? "" }; }
    }
    got.set(i, f);
  }
  return got;
}

/**
 * The longest script sent to a machine as one command. A remote command reaches the host's shell as a single argument,
 * and Linux refuses any single argument over 128 KB (MAX_ARG_STRLEN) before the script runs: say so, never fail silently.
 */
export const SCRIPT_MAX = 96 * 1024;
/** Split items into runs whose script (build(items)) stays under SCRIPT_MAX; each run keeps its first index. */
export function scriptChunks<T>(items: T[], build: (xs: T[]) => string): { start: number; items: T[] }[] {
  const out: { start: number; items: T[] }[] = [];
  let cur: T[] = [], start = 0;
  for (const [i, x] of items.entries()) {
    if (cur.length && build([...cur, x]).length > SCRIPT_MAX) { out.push({ start, items: cur }); cur = []; start = i; }
    cur.push(x);
  }
  if (cur.length) out.push({ start, items: cur });
  return out;
}

/** How a command reaches a machine: a shell here, or compute.host_probe for a host in compute.host_ssh. */
export function argvOn(host: string, script: string): string[] {
  if (host.toLowerCase() === here().toLowerCase()) return ["/bin/sh", "-c", script];
  if (script.length > SCRIPT_MAX) throw new BoardError(`the command for ${host} is ${Math.round(script.length / 1024)} KB, over the ${SCRIPT_MAX / 1024} KB one ssh call carries`, "conflict", "split it");
  const t = Object.entries(CONFIG.hostSsh ?? {}).find(([k]) => k.toLowerCase() === host.toLowerCase())?.[1];
  if (!t || !CONFIG.hostProbe?.length) throw new BoardError(`no way to reach ${host}`, "not_found", "this machine, or a host in compute.host_ssh with compute.host_probe set");
  return hostArgv(CONFIG.hostProbe, t, script);
}

/** The regenerate line for a target, from what the host said: the plan's own line, else the lockfile's install command. */
const LOCK_CMD: Record<string, string> = { "bun.lock": "bun install --frozen-lockfile", "bun.lockb": "bun install --frozen-lockfile", "package-lock.json": "npm ci", "pnpm-lock.yaml": "pnpm install --frozen-lockfile", "yarn.lock": "yarn install --frozen-lockfile", "Cargo.lock": "cargo build --locked", "go.sum": "go mod download", "uv.lock": "uv sync --locked", "poetry.lock": "poetry install --no-root" };
function recipeOf(t: Target, f: Facts): string {
  const parts = [t.recipe && t.recipe !== "-" ? t.recipe : null];
  if (f.git?.head && t.kind !== "worktree") parts.push(`at commit ${f.git.head.slice(0, 12)}${f.git.remote ? ` of ${f.git.remote}` : ""}`);
  if (f.lock) parts.push(`${LOCK_CMD[f.lock.file] ?? "install"} (lockfile ${f.lock.file} sha256 ${f.lock.sha256.slice(0, 16)})`);
  return parts.filter(Boolean).join("; ");
}

/**
 * Write a card for each target before it is deleted: ask the host once for every target's facts, keep what the
 * kind allows (no copy of anything that regenerates), write the backup file, then prune the folder to its caps.
 * Returns the card id per path; a path with no card must not be deleted (the caller keeps it, and says why).
 */
export async function writeCards(db: Database, host: string, request: number | null, ts: Target[], run: Exec = exec, now = Math.floor(Date.now() / 1000)): Promise<{ cards: Map<string, number>; missing: Map<string, string> }> {
  ensureCards(db);
  const cards = new Map<string, number>(), missing = new Map<string, string>();
  if (!ts.length) return { cards, missing };
  const dir = backupDir(db);
  // The backups never live inside what is being cleaned (a clean of this machine with the folder under a target).
  if (host.toLowerCase() === here().toLowerCase()) for (const t of ts) {
    const abs = t.path.startsWith("~/") ? join(process.env.HOME ?? "", t.path.slice(2)) : t.path;
    if (dir === abs || dir.startsWith(`${abs}/`)) { for (const x of ts) missing.set(x.path, `the backups folder ${dir} is inside ${t.path}: set storage.backup_dir elsewhere`); return { cards, missing }; }
  }
  let budget = requestCap(db);
  // One read per chunk of targets: a remote command is one argument, and Linux refuses one over 128 KB.
  const facts = new Map<number, Facts>();
  let out: string | null = "";
  for (const chunk of scriptChunks(ts, (xs) => cardScript(xs, Math.min(budget, 5 * MB)))) {
    let o: string | null;
    try { o = (await reach(argvOn(host, cardScript(chunk.items, Math.min(budget, 5 * MB))), Number(getSetting(db, "storage.scan_timeout_s") ?? 180) * 1000, run)).out; }
    catch (e) { for (const t of chunk.items) missing.set(t.path, (e as Error).message); continue; }
    if (o == null) out = null;
    for (const [i, f] of parseCards(o ?? "")) facts.set(chunk.start + i, f);
  }
  try { mkdirSync(join(dir, `r${request ?? 0}`), { recursive: true }); } catch (e) { for (const t of ts) missing.set(t.path, `couldn't make the backups folder ${dir}: ${(e as Error).message}`); return { cards, missing }; }
  for (const [i, t] of ts.entries()) {
    const f = facts.get(i);
    if (!f) { if (!missing.has(t.path)) missing.set(t.path, out == null ? `${host} didn't answer the recovery card's read` : "the recovery card's read didn't finish"); continue; }
    // Not on disk (fleetq still lists it, or a worktree folder already went): a manifest card from the plan, and the
    // cleanup goes on; only a read that never answered keeps a path.
    // Unique work is never deleted through a cleanup: only a worktree's card carries it (a bundle and a patch), and the
    // worktree path removes only clean, pushed ones unless the owner asks for that one path (storage clean-path).
    if (t.kind !== "worktree" && f.git && ((f.git.unpushed ?? 1) > 0 || f.git.dirty > 0)) {
      missing.set(t.path, f.git.unpushed == null ? "a repository whose commits on no remote couldn't be counted" : f.git.unpushed ? `holds ${f.git.unpushed} unpushed commit${f.git.unpushed === 1 ? "" : "s"}` : `holds ${f.git.dirty} uncommitted change${f.git.dirty === 1 ? "" : "s"}`);
      continue;
    }
    const kept: string[] = f.gone ? ["not on disk when the card was read"] : [];
    if (f.gone) f.bytes = t.bytes ?? null;
    const take = (b64: string | null, what: string) => {
      if (!b64) return null;
      const n = Math.floor((b64.length * 3) / 4);
      if (n > budget) { kept.push(`${what} too big to keep (${size(n)}, over this request's storage.backup_request_mb)`); return null; }
      budget -= n; kept.push(`${what} (${size(n)})`); return b64;
    };
    const bundle = t.kind === "worktree" ? take(f.bundle, `bundle of ${f.git?.unpushed ?? "?"} unpushed commit${f.git?.unpushed === 1 ? "" : "s"}`) : null;
    const patch = t.kind === "worktree" ? take(f.patch, `patch of ${f.git?.dirty ?? "?"} uncommitted change${f.git?.dirty === 1 ? "" : "s"}`) : null;
    const untracked = t.kind === "worktree" ? take(f.untracked, `tar of ${f.git?.untracked ?? "?"} untracked file${f.git?.untracked === 1 ? "" : "s"}`) : null;
    if (f.git?.ignored) kept.push(`${f.git.ignored} ignored path${f.git.ignored === 1 ? "" : "s"}, not copied: ${(f.git.ignored_names ?? []).slice(0, 5).join(", ")}${(f.git.ignored ?? 0) > 5 ? ", …" : ""}`);
    const copy = take(f.copy, "gzip copy of its small logs");
    const recover: Recover = bundle || patch || untracked ? "bundle" : t.kind === "fleetq-archive" ? "manifest" : copy && !t.recipe ? "copy" : t.recipe || f.lock || t.kind === "worktree" ? "recipe" : copy ? "copy" : "manifest";
    const recipe = t.kind === "worktree" && f.git ? (t.recipe ?? `git --git-dir=${f.git.common_dir} worktree add ${t.path} ${f.git.branch && f.git.branch !== "HEAD" ? f.git.branch : f.git.head}`) : recipeOf(t, f);
    const madeBy = [t.by, f.git?.branch && f.git.branch !== "HEAD" ? `branch ${f.git.branch}` : null, f.git?.head ? `HEAD ${f.git.head.slice(0, 12)}` : null,
      f.git ? (f.git.unpushed === 0 ? `pushed${f.git.upstream ? ` (${f.git.upstream})` : ""}` : f.git.unpushed == null ? "push state unknown" : `${f.git.unpushed} unpushed`) : null].filter(Boolean).join(" · ");
    const id = Number(db.run(`INSERT INTO cleanup_cards (request, host, kind, path, label, bytes, files, newest, made_by, why, recover, recipe, git, lock, kept, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [request, host.toLowerCase(), t.kind, t.path, t.label, f.bytes, f.files, f.newest, madeBy, t.why, recover, recipe,
      f.git ? JSON.stringify({ ...f.git, common_dir: f.git.common_dir || t.common_dir || "" }) : null, f.lock ? JSON.stringify(f.lock) : null, JSON.stringify(kept), now]).lastInsertRowid);
    const rel = `r${request ?? 0}/c${id}.json.gz`;
    const body = gzipSync(JSON.stringify({ card: cardOf(db.query("SELECT * FROM cleanup_cards WHERE id = ?").get(id)), bundle, patch, untracked, copy }));
    try {
      writeFileSync(join(dir, rel), body);
      db.run("UPDATE cleanup_cards SET backup = ?, backup_bytes = ? WHERE id = ?", [rel, body.length, id]);
    } catch (e) { db.run("DELETE FROM cleanup_cards WHERE id = ?", [id]); missing.set(t.path, `couldn't write its recovery card: ${(e as Error).message}`); continue; }
    cards.set(t.path, id);
  }
  prune(db, now);
  return { cards, missing };
}

/** What happened to each carded path (removed, skipped, refused), written after the cleanup. */
export function noteOutcomes(db: Database, outcomes: { id: number; outcome: string }[]) {
  ensureCards(db);
  for (const o of outcomes) db.run("UPDATE cleanup_cards SET outcome = ? WHERE id = ?", [o.outcome.slice(0, 300), o.id]);
}

/**
 * Keep the backups folder inside its caps: cards older than storage.backup_keep_d go (row and file); then, over
 * storage.backup_cap_mb, the oldest files go first, and their rows keep the manifest with why the file was dropped.
 */
/** A card that is the only copy of work (a bundle of unpushed commits, a patch, untracked files of a path that is gone): never pruned, whatever the caps say. */
const ONLY_COPY = "recover = 'bundle' AND outcome LIKE 'removed%'";
export function prune(db: Database, now = Math.floor(Date.now() / 1000)): { removed: number; dropped: number } {
  ensureCards(db);
  const dir = backupDir(db);
  const rm = (rel: string | null) => { if (rel) try { rmSync(join(dir, rel), { force: true }); } catch {} };
  const old = db.query<{ id: number; backup: string | null }, [number]>(`SELECT id, backup FROM cleanup_cards WHERE at < ? AND NOT (${ONLY_COPY})`).all(now - keepDays(db) * 86_400);
  for (const c of old) { rm(c.backup); db.run("DELETE FROM cleanup_cards WHERE id = ?", [c.id]); }
  let total = db.query<{ n: number }, []>("SELECT COALESCE(SUM(backup_bytes), 0) AS n FROM cleanup_cards WHERE backup IS NOT NULL").get()!.n;
  const cap = capBytes(db);
  let dropped = 0;
  if (total > cap) for (const c of db.query<{ id: number; backup: string; backup_bytes: number }, []>(`SELECT id, backup, backup_bytes FROM cleanup_cards WHERE backup IS NOT NULL AND NOT (${ONLY_COPY}) ORDER BY at, id`).all()) {
    if (total <= cap) break;
    rm(c.backup);
    db.run("UPDATE cleanup_cards SET backup = NULL, dropped = ? WHERE id = ?", [`backup file dropped ${localStamp(now * 1000)}: over storage.backup_cap_mb`, c.id]);
    total -= c.backup_bytes; dropped++;
  }
  return { removed: old.length, dropped };
}

// ---- reading cards ----

export function cards(db: Database, o: { request?: number; path?: string; host?: string; limit?: number } = {}): Card[] {
  ensureCards(db);
  if (o.path) {
    const p = o.path.replace(/\/+$/, "");
    return db.query<any, [string, string, string]>("SELECT * FROM cleanup_cards WHERE path = ? OR label = ? OR label = ? ORDER BY id DESC").all(p, p, `fleetq ${p}`).map(cardOf);
  }
  return db.query<any, [number | null, number | null, string | null, string | null, number]>(
    "SELECT * FROM cleanup_cards WHERE (? IS NULL OR request = ?) AND (? IS NULL OR host = lower(?)) ORDER BY id DESC LIMIT ?").all(o.request ?? null, o.request ?? null, o.host ?? null, o.host ?? null, o.limit ?? 200).map(cardOf);
}

export const restoreLine = (c: Pick<Card, "request" | "path">) => `chaos storage restore ${c.request ?? c.path}`;
const RECOVER_WORDS: Record<Recover, string> = { recipe: "regenerate", bundle: "bundle and patch", copy: "gzip copy", manifest: "manifest only" };
/** One card in a few rows: what it was, who made it, why it went, what came of it, how to get it back. */
export function cardLines(c: Card): string[] {
  return [
    `card ${c.id} · ${c.host} · ${c.kind} ${c.label}${c.request != null ? ` · request ${c.request}` : ""} · ${localStamp(c.at * 1000)}`,
    `  was: ${size(c.bytes)}, ${c.files ?? "?"} files, newest ${c.newest ? localStamp(c.newest * 1000) : "?"}`,
    ...(c.made_by ? [`  made by: ${c.made_by}`] : []),
    `  why cleanable: ${c.why}`,
    `  outcome: ${c.outcome}`,
    `  get it back (${RECOVER_WORDS[c.recover]}): ${c.recipe || (c.recover === "manifest" ? "nothing to restore; this card is what is left" : "the backup file")}`,
    ...(c.kept.length ? [`  kept: ${c.kept.join("; ")}`] : []),
    ...(c.backup ? [`  backup: ${c.backup} (${size(c.backup_bytes)})`] : c.dropped ? [`  backup: ${c.dropped}`] : []),
  ];
}

/** The history the Resources page shows: requests with their cards, newest first, and the folder against its caps. */
export function history(db: Database, limit = 100) {
  ensureCards(db);
  const all = cards(db, { limit });
  const byRequest = new Map<string, Card[]>();
  for (const c of all) { const k = `${c.request ?? 0}|${c.host}`; (byRequest.get(k) ?? byRequest.set(k, []).get(k)!).push(c); }
  const used = db.query<{ n: number }, []>("SELECT COALESCE(SUM(backup_bytes), 0) AS n FROM cleanup_cards WHERE backup IS NOT NULL").get()!.n;
  return {
    dir: backupDir(db), used, cap: capBytes(db), keep_d: keepDays(db),
    requests: [...byRequest.values()].map((cs) => ({ request: cs[0].request, host: cs[0].host, at: Math.max(...cs.map((c) => c.at)), restore: restoreLine(cs[0]), bytes: cs.reduce((s, c) => s + (c.bytes ?? 0), 0),
      cards: cs.map((c) => ({ id: c.id, kind: c.kind, label: c.label, path: c.path, bytes: c.bytes, files: c.files, recover: c.recover, outcome: c.outcome, recipe: c.recipe, made_by: c.made_by, why: c.why, backup: c.backup, dropped: c.dropped })) })),
  };
}

// ---- restoring ----

/** The backup file's payloads, when it is still there. */
export function payload(db: Database, c: Card): { bundle: string | null; patch: string | null; untracked: string | null; copy: string | null } | null {
  if (!c.backup) return null;
  const f = join(backupDir(db), c.backup);
  if (!existsSync(f)) return null;
  const j = JSON.parse(gunzipSync(readFileSync(f)).toString());
  return { bundle: j.bundle ?? null, patch: j.patch ?? null, untracked: j.untracked ?? null, copy: j.copy ?? null };
}
/** Larger payloads than this are written next to the backup for the owner to copy over, not sent inline. */
export const INLINE_MAX = SCRIPT_MAX - 4096;

/** A fresh folder for what comes back: the path itself when it is free, else <path>.restored-<card>; never over anything. */
const freshDest = (c: Card) => `d=${shp(c.path)}; [ -e "$d" ] && d="$d.restored-${c.id}"; [ -e "$d" ] && d="$d-$(date +%s)"; `;
const decode = (b64: string, file: string) => `printf '%s' '${b64}' > "${file}.b64"; (base64 -d < "${file}.b64" 2>/dev/null || base64 -D -i "${file}.b64") > "${file}"; rm -f "${file}.b64"; `;

/** The host script that brings one card back, or null when only the recipe can (it is printed instead). */
export function restoreScript(c: Card, p: { bundle: string | null; patch: string | null; untracked?: string | null; copy: string | null }): string | null {
  if (c.kind === "worktree" && c.git?.common_dir) {
    const g = c.git, gd = `git --git-dir=${shq(g.common_dir)}`;
    const branch = g.branch && g.branch !== "HEAD" ? g.branch : "";
    return `${freshDest(c)}T=$(mktemp -d); [ -d ${shq(g.common_dir)} ] || { echo "fail the repository ${g.common_dir} is gone${g.remote ? `: clone ${g.remote} again first` : ""}"; exit 0; }; ` +
      (p.bundle ? `${decode(p.bundle, "$T/b.bundle")}${gd} fetch -q "$T/b.bundle" "+${branch ? `refs/heads/${branch}` : "HEAD"}:refs/restore/card-${c.id}" 2>/dev/null || { echo "fail the bundle didn't apply"; exit 0; }; ` : "") +
      `${gd} cat-file -e ${shq(`${g.head}^{commit}`)} 2>/dev/null || ${gd} fetch -q --all 2>/dev/null; ` +
      `if [ -n ${shq(branch)} ] && [ "$(${gd} rev-parse -q --verify ${shq(`refs/heads/${branch}`)} 2>/dev/null)" = ${shq(g.head)} ] && ${gd} worktree add -q "$d" ${shq(branch)} 2>/dev/null; then :; ` +
      `elif ${gd} worktree add -q ${branch ? `-b ${shq(`${branch}-restored-${c.id}`)} ` : "--detach "}"$d" ${shq(g.head)} 2>/dev/null; then :; else echo "fail commit ${g.head.slice(0, 12)} isn't in the repository: fetch it, then ${c.recipe}"; exit 0; fi; ` +
      (p.patch ? `${decode(p.patch, "$T/p.gz")}gunzip -c "$T/p.gz" | git -C "$d" apply --binary - || { echo "partial $d (the patch didn't apply: it is in $T/p.gz)"; exit 0; }; ` : "") +
      (p.untracked ? `${decode(p.untracked, "$T/u.tgz")}tar xzf "$T/u.tgz" -C "$d" || { echo "partial $d (the untracked files didn't unpack: they are in $T/u.tgz)"; exit 0; }; ` : "") +
      'rm -rf "$T"; echo "ok $d"';
  }
  if (p.copy) return `${freshDest(c)}T=$(mktemp -d); ${decode(p.copy, "$T/c.tgz")}mkdir -p "$d" && tar xzf "$T/c.tgz" -C "$d" && rm -rf "$T" && echo "ok $d" || echo "fail couldn't unpack into $d"`;
  return null;
}

/**
 * Show the cards of a request (or the ones for a path); with apply, bring back what can come back, each into a
 * fresh folder, and print the regenerate line for the rest. One ledger row per apply.
 */
export async function restore(db: Database, ctx: Ctx, ref: string, o: { apply?: boolean } = {}, run: Exec = exec) {
  ensureCards(db);
  const r = ref.trim().replace(/^#/, "");
  const found = /^\d+$/.test(r) ? cards(db, { request: Number(r) }) : cards(db, { path: r });
  if (!found.length) throw new BoardError(`no recovery card for ${ref}`, "not_found", "chaos storage recovery lists the cards (Resources → Cleanup history)");
  const shown = found.map(cardLines);
  if (!o.apply) {
    const can = found.filter((c) => c.recover === "bundle" || c.recover === "copy" || c.kind === "worktree");
    return { cards: found, compact: [...shown.flat(), "", can.length ? `restore into fresh folders: chaos storage restore ${ref} --apply` : "nothing to bring back here: run each get-it-back line"].join("\n") };
  }
  const results: { card: number; path: string; action: string }[] = [];
  const local = join(backupDir(db), "restore");
  for (const c of found) {
    const p = payload(db, c) ?? { bundle: null, patch: null, untracked: null, copy: null };
    const script = restoreScript(c, p);
    if (!script) { results.push({ card: c.id, path: c.path, action: c.recipe ? `regenerate: ${c.recipe}` : "manifest only: nothing to restore" }); continue; }
    if (script.length > INLINE_MAX) {
      // Too big to send in one command: unpack next to the backups and say how to move it over.
      const d = join(local, `card-${c.id}`);
      mkdirSync(d, { recursive: true });
      for (const [k, v] of Object.entries(p)) if (v) writeFileSync(join(d, ({ bundle: "unpushed.bundle", patch: "changes.patch.gz", untracked: "untracked.tgz", copy: "logs.tgz" } as Record<string, string>)[k] ?? `${k}.bin`), Buffer.from(v, "base64"));
      results.push({ card: c.id, path: c.path, action: `too big to send inline: unpacked in ${d}; copy it to ${c.host}, then ${c.recipe}` });
      continue;
    }
    let out: string | null;
    try { out = (await reach(argvOn(c.host, script), 120_000, run)).out; } catch (e) { results.push({ card: c.id, path: c.path, action: `not restored: ${(e as Error).message}` }); continue; }
    const line = (out ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
    results.push({ card: c.id, path: c.path, action: line.startsWith("ok ") ? `restored into ${line.slice(3)}` : line.startsWith("partial ") ? `restored without its changes: ${line.slice(8)}` : line.startsWith("fail ") ? `not restored: ${line.slice(5)}` : `not restored: ${c.host} didn't answer` });
  }
  const done = results.filter((x) => x.action.startsWith("restored"));
  const compact = [`Restore of ${ref}: ${done.length} of ${results.length} brought back`, ...results.map((x) => `  card ${x.card} ${x.path}: ${x.action}`)].join("\n");
  try {
    ledger.decide(db, ctx, { kind: "cleanup", project: "chaos-board", title: `Restored from cleanup ${/^\d+$/.test(r) ? `request ${r}` : r}`.slice(0, 200),
      recommended: "restore into fresh folders, never over anything", chosen: `${done.length} of ${results.length} cards brought back: ${done.map((x) => x.path).slice(0, 6).join(", ") || "none"}`.slice(0, 500),
      basis: ctx.actor === "cli:owner" ? "owner" : "judgment", evidence: compact.slice(0, 2000) });
  } catch {}
  return { results, compact };
}

// ---- commands and the page's read ----

export const COMMANDS: Command[] = [
  {
    name: "storage.recovery", tool: "storage_recovery",
    summary: "Recovery cards of cleaned paths, newest first: what each was (size, files, newest change, who made it), why it was cleanable, what came of it and how to get it back. --request or --machine narrows. Read-only.",
    props: { request: { type: "integer", description: "one clean request's cards" }, machine: { type: "string", description: "one machine's cards" }, limit: { type: "integer", description: "at most this many (default 50)" } },
    positional: ["request"],
    run: (db, a) => {
      const cs = cards(db, { request: a.request as number | undefined, host: a.machine as string | undefined, limit: (a.limit as number | undefined) ?? 50 });
      const h = history(db, 1);
      return { cards: cs, dir: h.dir, used: h.used, cap: h.cap, keep_d: h.keep_d,
        compact: cs.length ? [...cs.flatMap(cardLines), "", `backups: ${h.dir}, ${size(h.used)} of ${size(h.cap)}, kept ${h.keep_d} d`].join("\n") : "No recovery cards yet: a cleanup writes one for each path before it deletes it." };
    },
  },
  {
    name: "storage.restore", tool: "storage_restore", write: true, noTx: true, positional: ["ref"],
    summary: "Show the recovery cards of a clean request (a number) or of a path; with --apply, bring back what can come back into a fresh folder (a worktree from its repository plus the bundle of its unpushed commits and its patch; the gzip copy of small logs) and print the regenerate line for the rest. Never writes over anything; writes a ledger row.",
    props: { ref: { type: "string", description: "the clean request's number, or the path that was cleaned" }, apply: { type: "boolean", description: "restore now (into fresh folders)" } },
    required: ["ref"],
    run: (db, a, ctx) => restore(db, ctx, String(a.ref), { apply: a.apply === true }),
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/storage/recovery") return null;
  return Response.json(history(db, Number(url.searchParams.get("limit")) || 100), { headers: { "cache-control": "no-cache" } });
}
