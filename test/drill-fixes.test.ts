// What the perms drill (review/perms-drill-poc.md) found missing: Edit and Write decided by the owner's
// Edit rules inside worktrees, expiry dates in local time, a clock override that only moves a scratch
// board, and the settings line `perms migrate` prints for `ops run`.
import "./owner-probe";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open } from "../store";
import { buildRule, decideEdit, decideExternal, editNever, hook, realGit, type ExtRule, type Policy } from "../perms-external";
import { migrateLines } from "../perms-migrate";
import { editExternalRules } from "../perms";
import * as journal from "../perm-journal";
import { parseNow, scratchDb } from "../clock";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-drill-`));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sh = (cwd: string, ...argv: string[]) => {
  const p = Bun.spawnSync(argv, { cwd, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};
const MAIN = `${root}/app`;
mkdirSync(MAIN);
sh(MAIN, "git", "init", "-q", "-b", "main");
sh(MAIN, "git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
const WT = `${root}/wt-feature`;
sh(MAIN, "git", "worktree", "add", "-q", "-b", "feature", WT);
const OTHER = `${root}/other`;
mkdirSync(OTHER);
sh(OTHER, "git", "init", "-q", "-b", "main");
sh(OTHER, "git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "other");
const id = realGit.identity(MAIN)!;
const DAY = "2026-12-24";
const rule = (r: Partial<ExtRule>): ExtRule => ({ id: "x1", decision: "allow", class: "write", argv: ["Edit", "**"], wide: true, repo: "app", repo_id: id.common, repo_root: id.root, until: "2027-01-07", added_at: DAY, ...r });
const pol = (external: ExtRule[]): Policy => ({ external, board: () => null });
const edit = (file: string, rules = [rule({})], scope: "off" | "worktrees" | "checkouts" = "worktrees") => decideEdit(pol(rules), file, scope, { today: DAY });

describe("Edit and Write, by the owner's Edit rules", () => {
  test("allowed in a linked worktree of the rule's repository, new folders included", () => {
    expect(edit(`${WT}/src/new/deep.ts`)).toMatchObject({ decision: "allow", rule: "x1" });
    expect(edit(`${WT}/README.md`).decision).toBe("allow");
  });
  test("the main checkout only with checkouts; another repository never; off means no opinion", () => {
    expect(edit(`${MAIN}/README.md`)).toMatchObject({ decision: "none", reason: expect.stringContaining("main checkout") });
    expect(edit(`${MAIN}/README.md`, undefined, "checkouts").decision).toBe("allow");
    expect(edit(`${OTHER}/README.md`, undefined, "checkouts")).toMatchObject({ decision: "none", reason: expect.stringContaining("outside") });
    expect(edit(`${WT}/README.md`, undefined, "off").decision).toBe("none");
    expect(edit("README.md").decision).toBe("none");
  });
  test("a symlink out of the worktree is judged where it lands", () => {
    symlinkSync(OTHER, `${WT}/link`);
    expect(edit(`${WT}/link/README.md`, undefined, "checkouts").decision).toBe("none");
  });
  test("secrets, git's files, hooks and Claude Code's settings never get an allow", () => {
    for (const p of [".env", ".env.local", ".git/config", ".claude/settings.json", "CLAUDE.md", "scripts/hooks/pre-push", "keys/id_ed25519", "auth.json", "certs/a.pem"]) {
      expect(editNever(p)).not.toBeNull();
      expect(edit(`${WT}/${p}`).decision).toBe("none");
    }
    expect(editNever(".env.example")).toBeNull();
  });
  test("a prefix rule, an expired rule, and the owner's deny and ask", () => {
    expect(edit(`${WT}/docs/a.md`, [rule({ argv: ["Edit", "docs/*"], wide: undefined })]).decision).toBe("allow");
    expect(edit(`${WT}/src/a.ts`, [rule({ argv: ["Edit", "docs/*"], wide: undefined })]).decision).toBe("none");
    expect(edit(`${WT}/a.ts`, [rule({ until: "2026-12-20" })]).decision).toBe("ask");
    expect(edit(`${WT}/a.ts`, [rule({}), rule({ id: "x2", decision: "deny", argv: ["Edit", "**"] })])).toMatchObject({ decision: "deny", rule: "x2" });
    expect(edit(`${WT}/a.ts`, [rule({}), rule({ id: "x2", decision: "ask", argv: ["Edit", "vendor/*"] })]).decision).toBe("allow");
  });
  test("an Edit pattern is never a shell command, and needs a repository and one path", () => {
    expect(decideExternal(pol([rule({ class: "read" })]), "Edit a.ts", WT, { today: DAY }).decision).toBe("none");
    expect(() => buildRule([], "allow", { pattern: "Edit a.ts b.ts", repo: WT, until: "3d" })).toThrow("an edit rule");
    expect(() => buildRule([], "allow", { pattern: "Edit a.ts", class: "read", until: "3d" })).toThrow("an edit rule");
    expect(() => buildRule([], "allow", { pattern: "Edit **", until: "3d", wide: true })).toThrow("needs --repo");
    expect(buildRule([], "allow", { pattern: "Edit **", repo: WT, until: "3d", wide: true })).toMatchObject({ argv: ["Edit", "**"], repo_id: id.common });
  });
  test("the hook decides an Edit call when the setting is on, and journals it", async () => {
    const db = open(`${root}/h.db`);
    try {
      await editExternalRules(db, { actor: "cli:owner", role: "owner" }, { tty: true }, "allow", { pattern: "Edit **", repo: WT, until: "7d", wide: true });
      const input = { tool_name: "Write", tool_input: { file_path: `${WT}/x.ts` }, cwd: WT, session_id: "s" };
      expect(hook(db, input).out).toBe(""); // perms.edit_hook defaults to off
      const a = hook(db, input, { edits: "worktrees" });
      expect(JSON.parse(a.out).hookSpecificOutput.permissionDecision).toBe("allow");
      expect(journal.list(db, { limit: 1 })[0]).toMatchObject({ id: a.journal, decision: "allowed", command: expect.stringContaining("Write ") });
      expect(hook(db, { ...input, tool_input: { file_path: `${MAIN}/x.ts` } }, { edits: "worktrees" }).out).toBe("");
    } finally { closeDb(db); }
  });
});

describe("the clock", () => {
  test("CHAOS_NOW parses dates, local times and epoch seconds", () => {
    expect(parseNow("2027-01-09T14:05")).toBe(new Date(2027, 0, 9, 14, 5).getTime());
    expect(parseNow("2027-01-09")).toBe(new Date(2027, 0, 9).getTime());
    expect(parseNow("1800000000")).toBe(1800000000e3);
    expect(parseNow("next week")).toBeNull();
  });
  test("it moves only a scratch board: a database in the temp folder", () => {
    expect(scratchDb(`${root}/t.db`)).toBe(true);
    expect(scratchDb(":memory:")).toBe(true);
    expect(scratchDb(`${process.env.HOME}/.cache/chaos/board.db`)).toBe(false);
  });
  const run = (dbPath: string, code: string, tz = "Asia/Singapore") => Bun.spawnSync(["bun", "-e", code], { cwd: `${import.meta.dir}/..`, env: { ...process.env, TZ: tz, CHAOS_DB: dbPath, CHAOS_NOW: "2027-01-10T07:00" } }).stdout.toString().trim();
  test("an external rule's date ends at local midnight, and CHAOS_NOW reaches the hook's check end to end", () => {
    const code = `const { localDay } = await import("./clock"); const { decideExternal } = await import("./perms-external");
      const r = { id: "x2", decision: "allow", class: "read", argv: ["ssh", "-T", "git@h"], until: "2027-01-09", added_at: "2027-01-01" };
      console.log(localDay(), new Date().toISOString().slice(0, 10) === localDay() ? "real" : "moved", decideExternal({ external: [r], board: () => null }, "ssh -T git@h", "/").decision);`;
    // 07:00 in Singapore is 23:00 UTC the day before: by UTC the rule would still hold; locally it has expired
    expect(run(`${root}/c.db`, code)).toBe("2027-01-10 moved ask");
    expect(run(`${process.env.HOME}/.cache/not-scratch.db`, code)).not.toContain("2027-01-10");
  });
});

describe("perms migrate", () => {
  test("prints the settings allow for ops run, unless it's there", () => {
    const f = `${root}/settings.json`;
    writeFileSync(f, JSON.stringify({ permissions: { allow: ["Bash(git status)"] } }));
    const out = migrateLines(f).join("\n");
    expect(out).toContain('"Bash(chaos ops run:*)"');
    expect(out).toContain('"Bash(chaos ops run:*)"');
    writeFileSync(f, JSON.stringify({ permissions: { allow: ["Bash(chaos ops run:*)", "Bash(board ops run:*)"] } }));
    const kept = migrateLines(f).join("\n");
    expect(kept).not.toContain("add to your settings allow list");
    expect(kept).toContain("keep it: ops run checks");
  });
});
