// The repository audit behind `storage candidates` (docs/processes.md, "Cleaning up"): shell scripts that run
// on the machine, their parsers, and the rule that decides what may go. Three passes, each read-only:
//   1. facts  (auditScript): every repository under the roots, and for each target (all, or the named ones)
//      its changes, untracked files, stash, commits on no pushed ref, last commit, last use, remotes.
//   2. reach  (reachScript): for the repositories whose only blocker is commits on no pushed ref, whether a
//      store on the machine holds every branch tip and HEAD: a network remote's refs in any repository there,
//      a bare repository's refs (a hub something pushes into, not a fleetq workspace), or the bundle a clone
//      came from. A worktree's own repository never counts: it holds the worktree's branch whatever was pushed.
//   3. sizes  (sizeScript): du of each removable clone, inside the time budget.
// A pushed ref is a remote-tracking ref of a network remote (https, ssh, git@host:path). A local path, a
// bundle or file:// is not one: pass 2 checks the store itself, as it is now.

export const PLAIN = /^[\w.@+ \/~-]+$/;
/** A folder as the machine's shell reads it: ~ and ~/… expand there; plain characters only, no "..". */
export const shPath = (p: string, err: (m: string) => Error = (m) => new Error(m)) => {
  if (!PLAIN.test(p) || p.split("/").includes("..")) throw err(`can't use the path "${p}"`);
  return p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : `"${p}"`;
};
export const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** https://, ssh://, git://, user@host:path, host:path. Not a local path, a bundle, or file://. */
export const isNetworkUrl = (u: string) => !/^(\/|\.|~|file:)/.test(u) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^[^/\s]+:[^/]/.test(u) || /^[^/\s]+@[^/\s]+:/.test(u));
/** The same test in the machine's shell, as a case pattern: "net" or "local". Written for sh and zsh alike. */
const NET_CASE = (v: string) => `case "${v}" in (/*|.*|"~"*|file:*) echo local;; (*://*|*:*) echo net;; (*) echo local;; esac`; // (pattern): bash 3.2 misparses a bare ) inside $( )

/**
 * Every script starts with this: git never fetches for a read (a partial clone fetches a missing object from its
 * remote on demand) and never prompts for a password.
 */
const NO_FETCH = "export GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0; ";
/** Newest mtime of the given files (GNU or BSD stat), one number or nothing. */
const STAT = 'st() { if [ "$(uname -s)" = Darwin ]; then stat -f %m "$@" 2>/dev/null; else stat -c %Y "$@" 2>/dev/null; fi | sort -n | tail -1; }; ';

/**
 * Ignored files a fresh install or build makes again (dependencies, build output, tool caches). Any other
 * ignored file (an .env, a local database, a log) is the repository's own and keeps it: removing the folder
 * would lose it, and no remote holds it.
 */
export const REGENERABLE = /(^|\/)(node_modules|\.venv|venv|env|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.nox|\.eggs|[^/]+\.egg-info|dist|build|out|target|\.next|\.nuxt|\.turbo|\.parcel-cache|\.svelte-kit|\.cache|coverage|\.gradle|\.terraform|\.bun|vendor|[^/]+\.pyc|\.DS_Store)\/?$/;

const FIND = (roots: string[], depth: number) =>
  `for r in ${roots.map((p) => shPath(p)).join(" ")}; do find "$r" -maxdepth ${depth} \\( -name node_modules -o -name Library -o -name .Trash -o -name .cache \\) -prune -o -name .git -print -prune -o -name '*.git' -type d -print -prune 2>/dev/null; done`;

/**
 * Pass 1's worker, run with sh for one repository ($1, its .git): one facts line into a file of its own under
 * $T/r, or #cut past $end.
 */
const FACTS = STAT + 'g=$1; o=$(mktemp "$T/r/XXXXXX") || exit 0; exec > "$o"; [ "$(date +%s)" -lt "$end" ] || { echo "#cut"; exit 0; }; ' +
  'd=${g%/.git}; [ -e "$g" ] || { printf "gone\\t%s\\n" "$d"; exit 0; }; ' +
  'if [ -f "$g" ]; then k=worktree; else k=clone; fi; ' +
  'b=$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null); h=$(git -C "$d" rev-parse -q --verify HEAD 2>/dev/null); ' +
  'gd=$(git -C "$d" rev-parse --absolute-git-dir 2>/dev/null); ' +
  'git --no-optional-locks -C "$d" status --porcelain --ignored -unormal 2>/dev/null > "$o.st"; ' +
  'dirty=$(grep -cv "^[?!][?!] " "$o.st"); untr=$(grep -c "^?? " "$o.st"); ' +
  `ign=$(sed -n 's/^!! //p' "$o.st" | grep -vE ${shq(REGENERABLE.source.replace(/\\\//g, "/"))} | head -200); rm -f "$o.st"; nign=$(printf '%s' "$ign" | grep -c .); ignx=$(printf '%s\\n' "$ign" | head -3 | tr "\\n" "|"); ` +
  `set --; rem=""; for r in $(git -C "$d" remote 2>/dev/null); do u=$(git -C "$d" remote get-url "$r" 2>/dev/null); rem="$rem|$r=$u"; [ "$(${NET_CASE("$u")})" = net ] && set -- "$@" "--remotes=$r/*"; done; ` +
  'if [ -z "$h" ]; then ahead=""; elif [ "$k" = worktree ]; then ahead=$(git -C "$d" rev-list --count --max-count=1001 "$h" --not "$@" 2>/dev/null); else ahead=$(git -C "$d" rev-list --count --max-count=1001 "$h" --branches --not "$@" 2>/dev/null); fi; ' +
  'tips=""; sth=0; lk=0; if [ "$k" = clone ]; then tips=$(git -C "$d" for-each-ref --format="%(objectname)" refs/heads 2>/dev/null | sort -u | tr "\\n" ,); ' +
  'git -C "$d" rev-parse -q --verify refs/stash >/dev/null 2>&1 && sth=1; lk=$(ls "$g/worktrees" 2>/dev/null | wc -l | tr -d " "); fi; ' +
  'last=$(git -C "$d" log -1 --format=%ct 2>/dev/null); act=$(st "$gd/index" "$gd/HEAD" "$gd/logs/HEAD" "$gd/FETCH_HEAD" "$gd/ORIG_HEAD"); ' +
  'common=$(cd "$d" 2>/dev/null && cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P); ' +
  'size=""; [ "$k" = worktree ] && size=$(du -sk "$d" 2>/dev/null | cut -f1); ' +
  'printf "repo\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$d" "$k" "$b" "$dirty" "$untr" "$ahead" "$last" "$common" "$size" "$h" "$tips" "$sth" "$lk" "$act" "$rem" "$nign" "$ignx"';

/**
 * Pass 1. Every repository under the roots (found: its kind, remotes from its config, alternates), then one
 * facts line per target: all found worktrees and clones, or exactly `only`.
 */
export function auditScript(o: { roots?: string[]; depth?: number; only?: string[]; budgetS?: number }): string {
  const targets = o.only ? `printf '%s\\n' ${o.only.map((p) => shPath(`${p}/.git`)).join(" ")}` : `grep -E '/\\.git$' "$T/found"`;
  return NO_FETCH + `end=$(( $(date +%s) + ${Math.max(5, Math.floor(o.budgetS ?? 600))} )); ` + 'T=$(mktemp -d) || exit 1; ' + STAT + 'echo "#home $HOME"; echo "#now $(date +%s)"; echo "#cwd"; lsof -d cwd,txt -Fpn 2>/dev/null; ' +
    // Named targets that are all worktrees need no walk: only a clone can have others borrow from or clone it.
    (o.only ? `: > "$T/found"; for g in ${o.only.map((p) => shPath(`${p}/.git`)).join(" ")}; do [ -d "$g" ] && { ${FIND(o.roots ?? ["~"], o.depth ?? 4)} > "$T/found"; break; }; done; `
      : `${FIND(o.roots ?? ["~"], o.depth ?? 4)} > "$T/found"; `) + 'echo "#found"; ' +
    'while IFS= read -r g; do case "$g" in ' +
    '*/.git) d=${g%/.git}; if [ -f "$g" ]; then printf "found\\t%s\\tworktree\\n" "$d"; continue; fi; printf "found\\t%s\\tclone\\n" "$d"; c="$g";; ' +
    '*) [ -f "$g/HEAD" ] && [ -d "$g/objects" ] || continue; d=$g; printf "found\\t%s\\tbare\\n" "$d"; c="$g";; esac; ' +
    'sed -n "s/^\\[remote \\"\\(.*\\)\\"\\]/remote \\1/p; s/^[[:space:]]*url = /url /p" "$c/config" 2>/dev/null | while IFS= read -r l; do printf "cfg\\t%s\\t%s\\n" "$d" "$l"; done; ' +
    '[ -f "$c/objects/info/alternates" ] && while IFS= read -r a; do printf "alt\\t%s\\t%s\\n" "$d" "$a"; done < "$c/objects/info/alternates"; ' +
    'done < "$T/found"; echo "#repos"; ' +
    // One repository per worker, four at a time, niced; each writes its line to a file of its own (a line can be
    // longer than a pipe writes at once). Past the budget a worker writes #cut instead: never removable, and the
    // answer still ends.
    `printf '%s\\n' ${shq(FACTS)} > "$T/one.sh"; mkdir "$T/r"; export T end; ` +
    `${targets} | tr "\\n" "\\0" | xargs -0 -P 4 -n 1 nice -n 10 sh "$T/one.sh"; cat "$T"/r/* 2>/dev/null; rm -rf "$T"; echo "#end"`;
}

export interface Remote { name: string; url: string }
export interface Fact {
  path: string; kind: "worktree" | "clone"; branch: string; dirty: number; untracked: number;
  unpushed: number | null; // commits (HEAD, and a clone's branches) on no pushed ref; 1001 means "1000+"
  last_commit_at: number | null; common_dir: string; size: number | null; gone?: boolean;
  head: string; tips: string[]; stash: boolean; linked: number; active_at: number | null; remotes: Remote[];
  ignored: number; ignored_eg: string[]; // ignored files no install or build makes again (REGENERABLE), and the first few
}
export interface Found { path: string; kind: "worktree" | "clone" | "bare"; remotes: Remote[]; alternates: string[] }
export interface Audit { home: string | null; now: number | null; repos: Fact[]; found: Found[]; cwd: { pid: number; path: string }[] }

const num = (s: string | undefined) => (s != null && /^\d+$/.test(s) ? Number(s) : null);

export function parseAudit(out: string): Audit {
  const home = /^#home (.+)$/m.exec(out)?.[1] ?? null;
  const now = num(/^#now (\d+)$/m.exec(out)?.[1]);
  const cwdPart = (out.split(/^#cwd$/m)[1] ?? "").split(/^#(found|repos)$/m)[0];
  const cwd: Audit["cwd"] = [];
  let pid = 0;
  for (const l of cwdPart.split("\n")) {
    if (l.startsWith("p")) pid = Number(l.slice(1));
    else if (l.startsWith("n/") && pid && !cwd.some((c) => c.pid === pid && c.path === l.slice(1))) cwd.push({ pid, path: l.slice(1) });
  }
  const found = new Map<string, Found>();
  let pending: string | null = null; // a [remote "x"] section waits for its url
  for (const l of ((out.split(/^#found$/m)[1] ?? "").split(/^#repos$/m)[0]).split("\n")) {
    const [tag, path, rest] = l.split("\t");
    if (tag === "found") { found.set(path, { path, kind: rest as Found["kind"], remotes: [], alternates: [] }); pending = null; }
    const f = found.get(path);
    if (!f) continue;
    if (tag === "cfg" && rest?.startsWith("remote ")) pending = rest.slice(7);
    else if (tag === "cfg" && rest?.startsWith("url ") && pending) { f.remotes.push({ name: pending, url: rest.slice(4).trim() }); pending = null; }
    else if (tag === "alt" && rest) f.alternates.push(rest.trim());
  }
  const repos: Fact[] = [];
  for (const l of (out.split(/^#repos$/m)[1] ?? "").split("\n")) {
    const f = l.split("\t");
    if (f[0] === "gone") repos.push({ path: f[1], kind: "worktree", branch: "", dirty: 0, untracked: 0, unpushed: null, last_commit_at: null, common_dir: "", size: null, gone: true, head: "", tips: [], stash: false, linked: 0, active_at: null, remotes: [], ignored: 0, ignored_eg: [] });
    if (f[0] !== "repo" || f.length < 10) continue;
    const kb = num(f[9]);
    repos.push({
      path: f[1], kind: f[2] === "worktree" ? "worktree" : "clone", branch: f[3], dirty: num(f[4]) ?? 0, untracked: num(f[5]) ?? 0, unpushed: num(f[6]),
      last_commit_at: num(f[7]), common_dir: f[8], size: kb == null ? null : kb * 1024, head: f[10] ?? "", tips: (f[11] ?? "").split(",").filter(Boolean),
      stash: f[12] === "1", linked: num(f[13]) ?? 0, active_at: num(f[14]),
      remotes: (f[15] ?? "").split("|").filter(Boolean).map((x) => ({ name: x.slice(0, x.indexOf("=")), url: x.slice(x.indexOf("=") + 1) })),
      ignored: num(f[16]) ?? 0, ignored_eg: (f[17] ?? "").split("|").filter(Boolean),
    });
  }
  return { home, now, repos, found: [...found.values()], cwd };
}

// ---- pass 2: reach ----

/** A store on the machine that holds a tip: shown as `where`, rechecked at apply through `path`. */
export interface Held { where: string; path: string }
/** Where each tip is held, and the clones whose own bundle holds all of theirs. `all`: assume everything is (to find what pass 2 should ask about). */
export interface Reach { tips: Map<string, Held[]>; bundles: Map<string, Held>; all?: boolean }
export const NO_REACH: Reach = { tips: new Map(), bundles: new Map() };

/** A bundle a clone came from that can stand for it: a file in a lasting folder (not /tmp or /var/folders). */
export const lastingBundle = (url: string) => /^\/.+\.bundle$/.test(url) && !/^\/(tmp|private\/tmp|private\/var\/folders|var\/folders)\//.test(url);

/**
 * Pass 2, for the tips nothing pushed holds yet. Each anchor (a repository on the machine) is asked which tips it
 * has (cat-file), then which of those its refs reach (one rev-list: a tip it doesn't print is held): a network
 * remote's refs in a working repository, every ref of a bare one, never a worktree's HEAD (itself something a
 * cleanup may remove). A walk that fails holds nothing. Each clone from a lasting bundle with no prerequisites is
 * asked whether every tip is in one of the bundle's heads. Stops at the budget and still ends with #end.
 */
export function reachScript(tips: string[], anchors: string[], bundles: { path: string; bundle: string; tips: string[] }[], budgetS: number): string {
  const anchor = (a: string) => `for _ in 1; do [ $stop = 0 ] || break; [ "$(date +%s)" -lt "$end" ] || { echo "#cut"; stop=1; break; }; a=${shq(a)}; k=pushed; ` +
    'if [ "$(git -C "$a" rev-parse --is-bare-repository 2>/dev/null)" = true ]; then k=hub; git -C "$a" for-each-ref --format="^%(refname)" > "$T/neg" 2>/dev/null; else ' +
    `: > "$T/neg"; for r in $(git -C "$a" remote 2>/dev/null); do u=$(git -C "$a" remote get-url "$r" 2>/dev/null); [ "$(${NET_CASE("$u")})" = net ] && git -C "$a" for-each-ref --format="^%(refname)" "refs/remotes/$r/" >> "$T/neg" 2>/dev/null; done; fi; [ -s "$T/neg" ] || continue; ` +
    'git -C "$a" cat-file --batch-check="%(objectname) %(objecttype)" < "$T/want" 2>/dev/null | awk \'$2 == "commit" { print $1 }\' > "$T/have"; [ -s "$T/have" ] || continue; ' +
    'cat "$T/have" "$T/neg" | git -C "$a" rev-list --stdin > "$T/out" 2>/dev/null || continue; ' +
    'grep -vxF -f "$T/out" "$T/have" | while IFS= read -r s; do printf "tip\\t%s\\t%s\\t%s\\n" "$s" "$a" "$k"; done; done; ';
  const bundle = (b: { path: string; bundle: string; tips: string[] }) => `for _ in 1; do [ $stop = 0 ] || break; [ "$(date +%s)" -lt "$end" ] || { echo "#cut"; stop=1; break; }; d=${shq(b.path)}; f=${shq(b.bundle)}; ` +
    'if [ -f "$f" ] && sed -n "/^$/q;p" "$f" 2>/dev/null | head -1 | grep -q "^# v[23] git bundle" && ! sed -n "/^$/q;p" "$f" 2>/dev/null | grep -q "^-"; then ' +
    'git -C "$d" bundle list-heads "$f" 2>/dev/null | cut -d" " -f1 > "$T/heads"; all=1; ' +
    `for t in ${b.tips.map(shq).join(" ")}; do ok=0; while IFS= read -r h; do git -C "$d" merge-base --is-ancestor "$t" "$h" 2>/dev/null && { ok=1; break; }; done < "$T/heads"; [ $ok = 1 ] || { all=0; break; }; done; ` +
    '[ $all = 1 ] && [ -s "$T/heads" ] && printf "bundle\\t%s\\t%s\\n" "$d" "$f"; fi; done; ';
  return `${NO_FETCH}T=$(mktemp -d) || exit 1; end=$(( $(date +%s) + ${Math.max(5, budgetS)} )); printf '%s\\n' ${tips.map(shq).join(" ") || "''"} | grep . > "$T/want"; echo "#reach"; ` +
    `stop=0; ${anchors.map(anchor).join("")}stop=0; ${bundles.map(bundle).join("")}rm -rf "$T"; echo "#end"`;
}

export function parseReach(out: string, home: string | null): Reach & { cut: boolean } {
  const tips = new Map<string, Held[]>(), bundles = new Map<string, Held>();
  const show = (p: string) => (home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);
  for (const l of out.split("\n")) {
    const f = l.split("\t");
    if (f[0] === "tip" && f.length >= 4) (tips.get(f[1]) ?? tips.set(f[1], []).get(f[1])!).push({ where: `${show(f[2])} (${f[3] === "hub" ? "a bare hub's refs" : "its network remote's refs"})`, path: f[2] });
    if (f[0] === "bundle" && f.length >= 3) bundles.set(f[1], { where: `its bundle ${show(f[2])}`, path: f[2] });
  }
  return { tips, bundles, cut: /^#cut$/m.test(out) };
}

// ---- pass 3: sizes ----

/** du -sk of each folder, niced, stopping at the budget (the rest stay unmeasured). */
export function sizeScript(paths: string[], budgetS: number): string {
  return `end=$(( $(date +%s) + ${Math.max(5, budgetS)} )); echo "#sizes"; for d in ${paths.map(shq).join(" ") || "''"}; do [ -n "$d" ] || continue; [ "$(date +%s)" -lt "$end" ] || { echo "#cut"; break; }; ` +
    'k=$(nice -n 19 du -sk "$d" 2>/dev/null | cut -f1); [ -n "$k" ] && printf "size\\t%s\\t%s\\n" "$d" "$k"; done; echo "#end"';
}
export const parseSizes = (out: string) => new Map([...out.matchAll(/^size\t(.+)\t(\d+)$/gm)].map((m) => [m[1], Number(m[2]) * 1024]));

// ---- the rule ----

export interface Candidate extends Fact {
  display: string; // ~/… when under the home folder
  age_d: number | null; // days since the last commit or the last git use, whichever is newer
  in_use: { pid: number; pane: string | null }[];
  owner: string | null; // the pane whose process works in it
  unique: boolean; // holds work nothing else does: changes, untracked or own ignored files, a stash, commits no store holds
  held_by: string | null; // where its tips are kept when no pushed ref of its own holds them
  stores: string[]; // those stores' paths: apply asks them again
  action: "remove" | "keep";
  why: string[]; // why it is kept, or what makes it safe to remove
  recreate: string | null;
}

/** ~/.codex/…, ~/.gemini/…: a folder an app keeps for itself. */
const hidden = (display: string) => display.startsWith("~/") && display.slice(2).split("/").slice(0, -1).some((p) => p.startsWith("."));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const repoCount = (n: number) => (n === 1 ? "1 repository" : `${n} repositories`);
const norm = (p: string) => p.replace(/\/+$/, "").replace(/\/objects$/, "").replace(/\/\.$/, "").replace(/\/\.git$/, "");

/** Per repository path: who borrows its objects (alternates) and who clones from it (a local-path remote). */
function dependents(found: Found[]): Map<string, { borrowers: number; clones: number }> {
  const m = new Map<string, { borrowers: number; clones: number }>();
  const at = (p: string) => m.get(norm(p)) ?? m.set(norm(p), { borrowers: 0, clones: 0 }).get(norm(p))!;
  for (const f of found) {
    for (const a of f.alternates) if (norm(a) !== norm(f.path)) at(a).borrowers++;
    for (const r of f.remotes) if (r.url.startsWith("/") && !r.url.endsWith(".bundle") && norm(r.url) !== norm(f.path)) at(r.url).clones++;
  }
  return m;
}

/**
 * Each repository with its action. Removable: clean (no tracked changes, untracked files or stash), every tip
 * on a pushed ref or held by a store on the machine (`reach`), no process in it, no repository borrowing its
 * objects or cloning from it, no linked worktrees (a clone), and unused for minAgeD days. Anything else stays,
 * with why. A clone goes whole (rm -rf after the same checks again); a worktree with git worktree remove.
 */
export function classify(a: Audit, host: string, minAgeD: number, nowS = a.now ?? Math.floor(Date.now() / 1000), reach: Reach = NO_REACH, paneOfPid: (host: string, pid: number) => string | null = () => null, fleetqPaths: Set<string> = new Set()): Candidate[] {
  const deps = dependents(a.found);
  return a.repos.filter((r) => !r.gone).map((r) => {
    const display = a.home && (r.path === a.home || r.path.startsWith(`${a.home}/`)) ? `~${r.path.slice(a.home.length)}` : r.path;
    const in_use = a.cwd.filter((c) => c.path === r.path || c.path.startsWith(`${r.path}/`)).map((c) => ({ pid: c.pid, pane: paneOfPid(host, c.pid) }))
      .filter((u, i, all) => all.findIndex((x) => x.pid === u.pid) === i);
    const used = Math.max(r.last_commit_at ?? 0, r.active_at ?? 0) || null;
    const age_d = used == null ? null : Math.floor((nowS - used) / 86_400);
    const tips = [...new Set([r.head, ...r.tips].filter(Boolean))];
    const bundle = reach.bundles.get(r.path) ?? null;
    // A worktree's own repository holds its branch whatever it pushed: that one never counts.
    const own = norm(r.kind === "worktree" ? r.common_dir : r.path);
    const holder = (t: string) => (reach.tips.get(t) ?? []).find((x) => norm(x.path) !== own);
    const byTip = tips.length && tips.every((t) => holder(t)) ? tips.map((t) => holder(t)!) : null;
    const stores: Held[] = !r.unpushed ? [] : reach.all ? [{ where: "(assumed)", path: "" }] : bundle ? [bundle] : byTip ?? [];
    const held = stores.length ? [...new Set(stores.map((x) => x.where))].join(", ") : null;
    const d = deps.get(norm(r.path));
    const why: string[] = [];
    if (r.dirty) why.push(`${plural(r.dirty, "tracked change")}`);
    if (r.untracked) why.push(`${plural(r.untracked, "untracked file")}`);
    if (r.stash) why.push("a stash");
    if (r.ignored) why.push(`${r.ignored >= 200 ? "200+ ignored files" : plural(r.ignored, "ignored file")} no build makes again (${r.ignored_eg.join(", ")}${r.ignored > r.ignored_eg.length ? ", …" : ""})`);
    if (r.kind === "clone" && hidden(display)) why.push("inside a hidden folder: an app keeps it");
    if ([...fleetqPaths].some((p) => r.path === p || r.path.startsWith(`${p}/`))) why.push("a fleetq workspace: fleetq cleans it (a lane is archived, restorable)");
    if (r.unpushed == null) why.push("couldn't count commits on no pushed ref");
    else if (r.unpushed && !held) why.push(`no pushed ref or store on this machine holds ${tips.length > 1 ? "its branches" : "HEAD"} (${r.unpushed > 1000 ? "1000+ commits" : plural(r.unpushed, "commit")} on no network remote)`);
    if (r.kind === "clone" && r.linked) why.push(`${plural(r.linked, "linked worktree")} use it`);
    if (d?.borrowers) why.push(`${repoCount(d.borrowers)} borrow its objects (alternates)`);
    if (d?.clones) why.push(`the origin of ${repoCount(d.clones)}`);
    if (in_use.length) why.push(`in use: ${in_use.map((u) => `pid ${u.pid}${u.pane ? ` (${u.pane})` : ""}`).join(", ")}`);
    if (age_d != null && age_d < minAgeD) why.push(`last used ${age_d} d ago (under --min-age ${minAgeD} d)`);
    if (age_d == null) why.push("no commit to date it");
    const action = why.length ? "keep" : "remove";
    const detached = r.branch === "HEAD" || !r.branch;
    const repo = r.common_dir.replace(/\/\.git$/, "");
    const src = r.remotes.find((x) => x.name === "origin" && isNetworkUrl(x.url))?.url ?? r.remotes.find((x) => isNetworkUrl(x.url))?.url
      ?? bundle?.path ?? holder(r.head)?.path ?? r.remotes.find((x) => x.name === "origin")?.url ?? null;
    const recreate = r.kind === "worktree"
      ? (detached ? (r.head ? `git -C ${repo} worktree add --detach ${r.path} ${r.head}` : null) : `git -C ${repo} worktree add ${r.path} ${r.branch}`)
      : src ? (detached ? `git clone ${src} ${r.path} && git -C ${r.path} checkout --detach ${r.head}` : `git clone -b ${r.branch} ${src} ${r.path}`) : null;
    const how = r.kind === "clone" ? "a clone, removed whole" : "a worktree";
    return {
      ...r, display, age_d, in_use, owner: in_use.find((u) => u.pane)?.pane ?? null,
      unique: !!(r.dirty || r.untracked || r.stash || r.ignored || r.unpushed == null || (r.unpushed && !held)), held_by: held, stores: [...new Set(stores.map((x) => x.path).filter(Boolean))], action,
      why: action === "remove" ? [`${how}: clean, ${held ? `kept in ${held}` : "pushed"}, unused, last used ${age_d} d ago`] : why,
      recreate,
    };
  });
}

/** What a clone looked like when planned: HEAD and every branch tip. Removal checks it again on the machine. */
export const signature = (c: { head?: string; tips?: string[] }) => `${c.head ?? ""}:${[...(c.tips ?? [])].sort().join(",")}`;

/**
 * Remove one clone, only when it is still a clone (a .git folder, not a symlink) under the home folder, clean,
 * with no stash, and with the same HEAD and branch tips as planned. Prints "ok <path>" or "fail <path> <why>".
 */
export function removeCloneSnippet(c: { path: string; head: string; tips: string[] }): string {
  return `${NO_FETCH}for _ in 1; do d=${shq(c.path)}; want=${shq(signature(c))}; ` +
    'case "$d" in "$HOME"/?*) ;; *) echo "fail $d not under the home folder"; continue;; esac; ' +
    'if [ -L "$d" ] || [ ! -d "$d/.git" ]; then echo "fail $d not a clone any more"; continue; fi; ' +
    'h=$(git -C "$d" rev-parse -q --verify HEAD 2>/dev/null); t=$(git -C "$d" for-each-ref --format="%(objectname)" refs/heads 2>/dev/null | sort -u | tr "\\n" , | sed "s/,$//"); ' +
    'if [ "$h:$t" != "$want" ]; then echo "fail $d HEAD or a branch moved since the check"; continue; fi; ' +
    'if [ -n "$(git --no-optional-locks -C "$d" status --porcelain -unormal 2>/dev/null)" ] || git -C "$d" rev-parse -q --verify refs/stash >/dev/null 2>&1; then echo "fail $d changes, untracked files or a stash since the check"; continue; fi; ' +
    'if rm -rf -- "$d" 2>/dev/null && [ ! -e "$d" ]; then echo "ok $d"; else echo "fail $d rm -rf left some of it"; fi; done';
}
