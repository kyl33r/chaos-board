// Reading a shell command line for the [external] rules (docs/permissions.md, "External commands").
// Two readers, on purpose:
//   plainWords   strict: one simple command of plain words, or null. Only its result can be allowed.
//   denySegments loose: every command a line might run, split too much rather than too little. Only deny
//                and ask rules see it, so splitting too much can add a denial, never an allow.
// And the argv patterns rules are written in: `*` one word, `**` any words (none too), `--flag*` a prefix.

/** One simple command of plain words, or null: no operators, expansions, globs, `~`, escapes or comments. */
export function plainWords(cmd: string): string[] | null {
  const out: string[] = [];
  let cur = "", q: string | null = null, started = false;
  for (const ch of cmd) {
    if (q) {
      if (ch === q) q = null;
      else if (q === '"' && (ch === "$" || ch === "`" || ch === "\\" || ch === "!")) return null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; started = true; continue; }
    if (ch === " " || ch === "\t") { if (started) out.push(cur); cur = ""; started = false; continue; }
    if (/[|;&<>`$(){}\[\]*?~\\!\n\r]/.test(ch)) return null;
    if (ch === "#" && !started) return null;
    cur += ch; started = true;
  }
  if (q) return null;
  if (started) out.push(cur);
  return out.length ? out : null;
}

/** Words for a deny check: quotes dropped, never fails. */
function looseWords(s: string): string[] {
  const out: string[] = [];
  let cur = "", q: string | null = null, started = false;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; started = true; continue; }
    if (/\s/.test(ch)) { if (started) out.push(cur); cur = ""; started = false; continue; }
    if (ch === "\\") continue;
    cur += ch; started = true;
  }
  if (started) out.push(cur);
  return out;
}

const WRAPPERS = new Set(["sudo", "env", "exec", "command", "nohup", "time", "nice", "xargs", "builtin", "doas"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const ENV_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Every command a line might run, as words, for deny and ask checks: split on `;`, `&&`, `||`, `|`, `&`,
 * newlines, `$(`, backticks and parentheses; environment prefixes and wrappers (`sudo`, `env`, `xargs` …)
 * dropped with their leading options; `git` global options normalized away; `sh -c '…'` and `eval '…'`
 * read again inside. Splitting inside a quote is fine here: it can only add a segment to check.
 */
export function denySegments(cmd: string, depth = 0): string[][] {
  const out: string[][] = [];
  for (const raw of cmd.split(/\|\||&&|\$\(|[|;&\n\r`(){}]/)) {
    let w = looseWords(raw);
    for (;;) {
      while (w.length && ENV_WORD.test(w[0])) w = w.slice(1);
      if (w.length && WRAPPERS.has(w[0])) { w = w.slice(1); while (w.length && w[0].startsWith("-")) w = w.slice(1); continue; }
      break;
    }
    if (!w.length) continue;
    out.push(normalizeGit(w).argv);
    // a shell running a string, or eval: read the string as a command line too
    if (depth < 3) {
      const c = SHELLS.has(base(w[0])) ? w.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(x)) : -1;
      const inner = c > 0 ? quotedTail(raw, w[c]) : w[0] === "eval" ? w.slice(1).join(" ") : null;
      if (inner) out.push(...denySegments(inner, depth + 1));
    }
  }
  return out;
}

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** What follows `-c` in the raw segment, quotes and all, so a quoted script stays one command line. */
function quotedTail(raw: string, flag: string): string {
  const i = raw.indexOf(` ${flag} `);
  return i < 0 ? "" : looseWords(raw.slice(i + flag.length + 2)).join(" ");
}

const GIT_VALUE_OPTS = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);

/** git's global options before the subcommand: `-C DIR` moves where it runs; the rest are reported. */
export function normalizeGit(argv: string[]): { argv: string[]; dirs: string[]; other: string[] } {
  if (base(argv[0] ?? "") !== "git") return { argv, dirs: [], other: [] };
  const dirs: string[] = [], other: string[] = [];
  let i = 1;
  while (i < argv.length && argv[i].startsWith("-")) {
    const a = argv[i];
    if (a === "-C") { dirs.push(argv[i + 1] ?? ""); i += 2; }
    else if (GIT_VALUE_OPTS.has(a)) { other.push(`${a} ${argv[i + 1] ?? ""}`); i += 2; }
    else { other.push(a); i += 1; }
  }
  return { argv: ["git", ...argv.slice(i)], dirs, other };
}

/** An argv pattern against words: `*` one word, `**` any number of words, `x*` a word starting with x. */
export function matchArgv(pat: string[], argv: string[]): boolean {
  const go = (i: number, j: number): boolean => {
    if (i === pat.length) return j === argv.length;
    if (pat[i] === "**") { for (let k = j; k <= argv.length; k++) if (go(i + 1, k)) return true; return false; }
    if (j === argv.length) return false;
    const p = pat[i], a = argv[j];
    const ok = p === "*" || p === a || (p.length > 1 && p.endsWith("*") && a.startsWith(p.slice(0, -1)));
    return ok && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/** A rule's pattern as words: the owner writes it as a command line; quotes group, nothing expands. */
export function patternWords(p: string): string[] {
  return looseWords(p.trim());
}

// --- git push, read closely enough to refuse what it must never approve ------------------------------

const PUSH_VALUE_FLAGS = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option", "--signed"]);

/**
 * A `git push` argv (after normalizeGit): the remote, the refspecs, and why it can never be approved, if it
 * can't. Any force (`-f`, a short-flag cluster with f, `--force*`, a `+refspec`), a delete (`-d`,
 * `--delete`, `:branch`), `--mirror`, `--all`, `--tags` or `--no-verify` is never approved by a rule.
 */
export function readPush(argv: string[]): { remote: string | null; refspecs: string[]; never: string | null } | null {
  if (argv[0] !== "git" || argv[1] !== "push") return null;
  const pos: string[] = [];
  let never: string | null = null;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const name = a.split("=")[0];
      if (name.startsWith("--force")) never ??= `${a} forces the push`;
      else if (name === "--delete" || name === "--mirror" || name === "--all" || name === "--tags" || name === "--prune") never ??= `${a} pushes more than named refs`;
      else if (name === "--no-verify") never ??= "--no-verify skips the push guard";
      if (PUSH_VALUE_FLAGS.has(name) && !a.includes("=")) i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (/f/.test(a.slice(1))) never ??= `${a} forces the push`;
      else if (/d/.test(a.slice(1))) never ??= `${a} deletes a ref`;
      if (a === "-o") i++;
      continue;
    }
    pos.push(a);
  }
  const [remote = null, ...refspecs] = pos;
  for (const r of refspecs) {
    if (r.startsWith("+")) never ??= `${r} forces the push`;
    else if (r.startsWith(":")) never ??= `${r} deletes a ref`;
  }
  return { remote, refspecs, never };
}
