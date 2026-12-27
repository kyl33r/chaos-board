// chaos perms migrate (docs/permissions.md, "Moving Claude Code rules into [external]"): reads the Bash
// rules in the owner's Claude Code settings and prints the `chaos perms … --external` line for each one
// that isn't a board command. It changes nothing: the owner types the lines, at a terminal, and edits
// their settings by hand. A settings deny stays (it holds even when the hook fails); an allow goes once
// its rule is in. It also prints the one settings allow the board needs, for `ops run`.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { env, PRODUCT } from "./config";
import { MAX_DAYS } from "./perms-external";
import { normalizeGit, readPush } from "./perms-shell";

const READS = new Set(["status", "log", "diff", "show", "fetch", "rev-parse", "remote", "branch", "ls-files", "blame"]);
const q = (s: string) => (/^[\w./:@~=+-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`);

/** A Claude Code Bash rule's text as an argv pattern: `:*` and a lone `*` mean any words. */
export function settingsToPattern(text: string): string[] {
  return text.replace(/:\*$/, " *").trim().split(/\s+/).map((w) => (w === "*" ? "**" : w));
}

/** The owner line for one Claude Code Bash rule, or why it stays in settings.json. */
export function migrateOne(list: "allow" | "ask" | "deny", text: string): { line: string | null; note: string } {
  const B = PRODUCT.cli;
  const argv = settingsToPattern(text);
  if ([B, "board", "chaos"].includes(argv[0])) return { line: null, note: argv[1] === "ops" && argv[2] === "run" ? "keep it: ops run checks each op's grant, digest, version and class itself" : "a board command: its [board] rules already cover it" };
  if (list !== "allow") return { line: `${B} perms ${list} --external ${q(argv.join(" "))}`, note: list === "deny" ? "keep the settings deny too: it holds when the hook can't" : "then remove the settings ask" };
  const g = normalizeGit(argv);
  if (g.other.length) return { line: null, note: `git ${g.other.join(" ")}: a rule never allows git with -c and the like; it stays in settings.json` };
  const dir = g.dirs[0];
  if (dir !== undefined && (dir.includes("*") || g.dirs.length > 1)) return { line: null, note: "its folder is a wildcard: no repository to scope it to; it stays in settings.json" };
  const push = readPush(g.argv);
  if (push?.never) return { line: null, note: `${push.never}: never approved by a rule; it stays in settings.json` };
  const read = (argv[0] === "ssh" && argv[1] === "-T") || (g.argv[0] === "git" && READS.has(g.argv[1] ?? "") && !push);
  const flags = [`--until ${MAX_DAYS}d`];
  if (read) flags.unshift("--class read");
  if (!read) flags.push(`--repo ${dir ?? "<checkout>"}`);
  if (push) {
    const dst = push.refspecs.length === 1 ? push.refspecs[0].split(":").pop()! : "<branch>";
    flags.push(`--remote ${push.remote ?? "<remote>"}`, `--branch ${dst === "HEAD" || dst.includes("*") ? "<branch>" : dst}`);
  }
  if (g.argv.includes("**") && !read) flags.push("--wide");
  const placeholder = flags.some((f) => f.includes("<"));
  return { line: `${B} perms allow --external ${q(g.argv.join(" "))} ${flags.join(" ")}`, note: `${placeholder ? "fill in the <…> first; " : ""}then remove the settings allow` };
}

/** This board's own checkout: the repository the starter push rule is scoped to. */
const BOARD_DIR = dirname(fileURLToPath(import.meta.url));
const tilde = (p: string) => { const h = process.env.HOME || homedir(); return p === h || p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p; };

/**
 * Starter rules for a new install, printed as suggestions (nothing is added): the hook itself when settings.json
 * lacks it, a push of the board's own repository scoped to its checkout, origin and main, and a force-push deny.
 */
export function starterLines(o: { hook: boolean; boardDir?: string }): string[] {
  const B = PRODUCT.cli, dir = o.boardDir ?? BOARD_DIR;
  const origin = Bun.spawnSync(["git", "-C", dir, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore" }).exitCode === 0;
  return [
    "Starter rules for a new install (suggestions; type the ones you want, at a terminal):",
    ...(o.hook ? [] : ["  the hook, in ~/.claude/settings.json (with chaos on your PATH: README, \"Install and run\"):",
      `    "hooks": { "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "${B} perms hook", "timeout": 5, "onFailure": "block" } ] } ] }`]),
    "  push this board's own repository, to main only, for 14 days:",
    `    ${B} perms allow --external "git push origin *" --repo ${q(tilde(dir))} --remote ${origin ? "origin" : "<remote>"} --branch main --until ${MAX_DAYS}d`,
    "  refuse a force push everywhere (rules never allow one; this also stops it where no rule matches):",
    `    ${B} perms deny --external "git push ** --force* **"`,
    `    ${B} perms deny --external "git push ** -f **"`,
    `    then add the same denies to settings.json: "Bash(git push --force:*)", "Bash(git push -f:*)"`,
  ];
}

export function migrateLines(path = env("CLAUDE_SETTINGS") ?? `${process.env.HOME || homedir()}/.claude/settings.json`): string[] {
  let perms: Record<string, unknown> = {}, hooked = false;
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    perms = j?.permissions ?? {};
    hooked = JSON.stringify(j?.hooks?.PreToolUse ?? []).includes("perms hook");
  } catch (e) { return [`Can't read ${path}: ${(e as Error).message}`, "", ...starterLines({ hook: false })]; }
  const out: string[] = [];
  for (const list of ["deny", "ask", "allow"] as const) {
    for (const r of Array.isArray(perms[list]) ? (perms[list] as unknown[]) : []) {
      const m = typeof r === "string" ? /^Bash\((.+)\)$/.exec(r.trim()) : null;
      if (!m) continue;
      const x = migrateOne(list, m[1]);
      out.push(`${list} ${r}`, x.line ? `  type: ${x.line}` : "  stays in settings.json", `  ${x.note}`);
    }
  }
  const allow = Array.isArray(perms.allow) ? (perms.allow as unknown[]) : [];
  const ops = [...new Set([PRODUCT.cli, "board", "chaos"])].map((b) => `Bash(${b} ops run:*)`).filter((l) => !allow.includes(l));
  if (ops.length) out.push(`add to your settings allow list: ${ops.map((l) => `"${l}"`).join(", ")}`, "  ops run checks the op's grant, digest, version and class itself, so one line saves a prompt per op");
  return [`From ${path} (nothing is changed; type each line at a terminal):`, ...(out.length ? out : ["No Bash rules there."]), "", ...starterLines({ hook: hooked })];
}
