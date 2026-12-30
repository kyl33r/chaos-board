// Two cleanup kinds that free disk for real (docs/processes.md, "Cleaning up"):
//   ci-scratch       folders named target-*, fleetq-* or wt-* directly under the scratch roots (setting
//                    storage.scratch_roots): build output, source copies, branch copies. Folders only, never a
//                    file, never a symlink, never one a process has open. One that is a git repository with
//                    tracked changes, untracked files or commits on no remote is kept, whoever asks.
//   fleetq-archives  the archives fleetq keeps of the lanes it archived (`fleetq archives`), purged with
//                    `fleetq clean --purge`. Purging a workspace's current archive means it can't be restored.
// Both are audited read-only here; storage-clean.ts freezes them into a request and applies them.
import type { Exec } from "./compute";

const DAY_S = 86_400;
export const SCRATCH_NAMES = ["target-*", "fleetq-*", "wt-*"];
const NAME_RE = /^(target|fleetq|wt)-[^/]+$/;

export interface ScratchRow {
  path: string; root: string; name: string; bytes: number | null; mtime: number | null; age_d: number | null;
  git: { dirty: number; untracked: number; unpushed: number | null } | null; open: number[];
  action: "remove" | "keep"; why: string[];
}

const PLAIN = /^[\w.@+ /~-]+$/;
const shRoot = (p: string) => {
  if (!PLAIN.test(p) || p.split("/").includes("..")) throw new Error(`can't use the scratch root "${p}"`);
  return p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : `"${p}"`;
};

/**
 * One line per scratch folder: size (du -sk), the newest mtime two levels down, and git facts when it's a
 * repository. Then every open file's path under the roots (lsof), so a folder a process uses is kept.
 * With `only`, exactly those folders (each must still be a direct child of a root with a scratch name).
 */
export function scratchScript(roots: string[], only?: string[]): string {
  const rs = roots.map(shRoot).join(" ");
  const pick = only?.length
    ? `for d in ${only.map(shRoot).join(" ")}; do printf '%s\\n' "$d"; done`
    : `for r in ${rs}; do [ -d "$r" ] && find "$r" -mindepth 1 -maxdepth 1 -type d \\( -name 'target-*' -o -name 'fleetq-*' -o -name 'wt-*' \\) 2>/dev/null; done`;
  return 'echo "#home $HOME"; echo "#now $(date +%s)"; ' +
    `if [ "$(uname -s)" = Darwin ]; then ST="stat -f %m"; else ST="stat -c %Y"; fi; echo "#dirs"; ${pick} | while IFS= read -r d; do ` +
    '[ -d "$d" ] && [ ! -L "$d" ] || { printf "gone\\t%s\\n" "$d"; continue; }; ' +
    'k=$(du -sk "$d" 2>/dev/null | cut -f1); m=$(find "$d" -maxdepth 2 -print0 2>/dev/null | xargs -0 $ST 2>/dev/null | sort -n | tail -1); ' +
    'if [ -e "$d/.git" ]; then g=$(git -C "$d" status --porcelain -uno 2>/dev/null | wc -l | tr -d " "); u=$(git -C "$d" status --porcelain -unormal 2>/dev/null | grep -c "^??"); p=$(git -C "$d" rev-list --count HEAD --not --remotes 2>/dev/null || echo "?"); else g=-; u=-; p=-; fi; ' +
    'printf "dir\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$d" "$k" "$m" "$g" "$u" "$p"; done; ' +
    `command -v lsof >/dev/null && echo "#lsof"; echo "#open"; for r in ${rs}; do [ -d "$r" ] && lsof -Fpn +D "$r" 2>/dev/null; done | awk -v roots="$(for r in ${rs}; do printf '%s\\n' "$r"; done)" 'BEGIN { n = split(roots, R, "\\n") } /^p/ { pid = substr($0, 2) } /^n/ { f = substr($0, 2); for (i = 1; i <= n; i++) if (R[i] != "" && index(f, R[i] "/") == 1) { print pid "\\t" f; break } }'`;
}

/** The script's output → each folder with its action: removable only when it's a scratch folder, idle olderThanD days, unopened and, if a repository, clean and pushed. */
export function parseScratch(out: string, roots: string[], olderThanD: number): ScratchRow[] {
  const lines = out.split("\n");
  const home = lines.find((l) => l.startsWith("#home "))?.slice(6) ?? "";
  const now = Number(lines.find((l) => l.startsWith("#now "))?.slice(5)) || Math.floor(Date.now() / 1000);
  const abs = roots.map((r) => (r === "~" ? home : r.startsWith("~/") ? `${home}/${r.slice(2)}` : r));
  const canSee = lines.includes("#lsof");
  const open = new Map<string, number[]>();
  const at = lines.indexOf("#open");
  for (const l of at < 0 ? [] : lines.slice(at + 1)) {
    const [pid, f] = l.split("\t");
    if (!f) continue;
    const top = abs.map((r) => (f.startsWith(`${r}/`) ? `${r}/${f.slice(r.length + 1).split("/")[0]}` : null)).find(Boolean);
    if (top) (open.get(top) ?? open.set(top, []).get(top)!).push(Number(pid));
  }
  const rows: ScratchRow[] = [];
  for (const l of lines) {
    const f = l.split("\t");
    if (f[0] === "gone") { rows.push({ path: f[1], root: "", name: f[1].split("/").pop() ?? "", bytes: null, mtime: null, age_d: null, git: null, open: [], action: "keep", why: ["not there, or not a folder"] }); continue; }
    if (f[0] !== "dir") continue;
    const [, path, kb, m, g, u, p] = f;
    const root = abs.find((r) => path.startsWith(`${r}/`)) ?? "";
    const name = root ? path.slice(root.length + 1) : path.split("/").pop() ?? "";
    const mtime = m ? Number(m) : null;
    const age_d = mtime == null ? null : Math.floor((now - mtime) / DAY_S);
    const git = g === "-" ? null : { dirty: Number(g) || 0, untracked: Number(u) || 0, unpushed: p === "?" ? null : Number(p) };
    const pids = [...new Set(open.get(path) ?? [])];
    const why = [
      !root ? "not directly under a scratch root" : "",
      root && !NAME_RE.test(name) ? `not a scratch name (${SCRATCH_NAMES.join(", ")})` : "",
      pids.length ? `open by pid ${pids.slice(0, 5).join(", ")}` : canSee ? "" : "no lsof on the host: can't tell whether a process has it open",
      git?.dirty ? `${git.dirty} tracked changes` : "",
      git?.untracked ? `${git.untracked} untracked files` : "",
      git && git.unpushed == null ? "commits on no remote unknown" : git?.unpushed ? `${git.unpushed} commits on no remote` : "",
      age_d == null ? "age unknown" : age_d < olderThanD ? `changed ${age_d} d ago (under ${olderThanD} d)` : "",
    ].filter(Boolean);
    rows.push({ path, root, name, bytes: kb ? Number(kb) * 1024 : null, mtime, age_d, git, open: pids, action: why.length ? "keep" : "remove", why: why.length ? why : [`idle ${age_d} d, nothing open${git ? ", clean and pushed" : ""}`] });
  }
  return rows.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
}

export async function auditScratch(run: Exec, argvFor: (script: string) => string[], roots: string[], olderThanD: number, only?: string[]): Promise<ScratchRow[] | null> {
  if (!roots.length) return [];
  const out = await run(argvFor(scratchScript(roots, only)), 300_000);
  return out == null ? null : parseScratch(out, roots, olderThanD);
}

const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
/** Remove exactly these folders: each still a non-symlink folder with a scratch name directly under a root. */
export function removeScript(rows: ScratchRow[]): string {
  return rows.map((r) => {
    if (!r.root || !NAME_RE.test(r.name) || r.path !== `${r.root}/${r.name}`) throw new Error(`refusing to remove ${r.path}: not a scratch folder`);
    const p = shq(r.path);
    return `if [ -d ${p} ] && [ ! -L ${p} ] && rm -rf -- ${p}; then echo "ok ${r.path}"; else echo "fail ${r.path}"; fi`;
  }).join("; ") + '; echo "#end"';
}

// ---- fleetq archives ----

export interface ArchiveRow { name: string; workspace: string; host: string; archive: string; bytes: number; created_ms: number; age_d: number; current: boolean; pinned: boolean; owner: string; holds_work?: boolean; action: "purge" | "keep"; why: string }

export async function readArchives(run: Exec, host: string): Promise<{ ok: boolean; error: string | null; rows: Omit<ArchiveRow, "action" | "why" | "age_d">[] }> {
  const out = await run(["fleetq", "archives", "--json", "--host", host], 120_000);
  try {
    const j = out ? JSON.parse(out) : null;
    if (!j || j.ok === false) return { ok: false, error: j?.error?.message ?? "fleetq archives didn't answer", rows: [] };
    return { ok: true, error: null, rows: (j.archives ?? []).map((a: any) => ({ name: String(a.name), workspace: String(a.workspace ?? ""), host: String(a.host ?? host), archive: String(a.archive ?? ""), bytes: Number(a.bytes) || 0, created_ms: Number(a.created_ms) || 0, current: !!a.current, pinned: !!a.pinned, owner: String(a.owner ?? ""),
      // An archive fleetq says holds work (uncommitted, untracked, unpushed): its only copy.
      holds_work: !!(a.holds_work || a.dirty || a.untracked || a.unpushed || a.uncommitted) })) };
  } catch { return { ok: false, error: "fleetq archives' answer wasn't JSON", rows: [] }; }
}

export function archiveCandidates(rows: Omit<ArchiveRow, "action" | "why" | "age_d">[], host: string, olderThanD: number, nowMs = Date.now()): ArchiveRow[] {
  return rows.filter((r) => r.host.toLowerCase() === host.toLowerCase()).map((r) => {
    const age_d = Math.floor((nowMs - r.created_ms) / (DAY_S * 1000));
    // A current archive is the lane's only copy: its HEAD and its uncommitted and untracked work. Never purged, by any path.
    const why = r.pinned ? "pinned" : r.current ? "the lane's current archive: its HEAD and uncommitted work, the only copy (fleetq restore needs it)"
      : r.holds_work ? "fleetq says it holds work" : age_d < olderThanD ? `archived ${age_d} d ago (under ${olderThanD} d)` : "";
    return { ...r, age_d, action: why ? "keep" as const : "purge" as const, why: why || `archived ${age_d} d ago; an older archive` };
  }).sort((a, b) => b.bytes - a.bytes);
}

export interface PurgeResult { purged: { name: string; freed_bytes: number }[]; refused: { name: string; reason: string }[]; freed_bytes: number }
export async function purgeArchives(run: Exec, host: string, names: string[]): Promise<PurgeResult> {
  const out: PurgeResult = { purged: [], refused: [], freed_bytes: 0 };
  for (let i = 0; i < names.length; i += 50) {
    const chunk = names.slice(i, i + 50);
    const res = await run(["fleetq", "clean", "--purge", "--json", "--host", host, ...chunk], 600_000);
    let j: any = null;
    try { j = res ? JSON.parse(res) : null; } catch {}
    if (!j || j.ok === false) { for (const n of chunk) out.refused.push({ name: n, reason: j?.error?.message ?? "fleetq clean --purge didn't answer" }); continue; }
    out.purged.push(...(j.cleaned ?? j.purged ?? []).map((c: any) => ({ name: String(c.name), freed_bytes: Number(c.freed_bytes) || 0 })));
    out.refused.push(...(j.refused ?? []).map((c: any) => ({ name: String(c.name), reason: String(c.reason ?? "refused") })));
    for (const n of j.not_found ?? []) out.refused.push({ name: String(n), reason: "fleetq didn't find it" });
    out.freed_bytes += Number(j.freed_bytes) || 0;
  }
  return out;
}
