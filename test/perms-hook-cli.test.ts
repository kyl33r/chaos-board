// chaos perms migrate (the owner lines for Claude Code's Bash rules) and chaos perms hook as Claude Code runs it.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseUntil } from "../perms-external";
import { migrateOne } from "../perms-migrate";
import { CLI, tempBoard } from "./helpers";

const DAY = "2026-12-24";
const OTHER = realpathSync(mkdtempSync(`${tmpdir()}/chaos-perms-hook-`));
const BOARD = OTHER;
afterAll(() => rmSync(OTHER, { recursive: true, force: true }));

describe("migrating Claude Code rules", () => {
  test("the owner lines for an allow, a deny, and what stays in settings", () => {
    expect(migrateOne("allow", "git -C ~/code/app push origin HEAD:main").line).toBe("chaos perms allow --external \"git push origin HEAD:main\" --until 14d --repo ~/code/app --remote origin --branch main");
    expect(migrateOne("allow", "ssh -T git@example-host").line).toBe("chaos perms allow --external \"ssh -T git@example-host\" --class read --until 14d");
    expect(migrateOne("deny", "gh auth switch:*")).toMatchObject({ line: "chaos perms deny --external \"gh auth switch **\"", note: expect.stringContaining("keep the settings deny") });
    expect(migrateOne("allow", "git push --force-with-lease*").line).toBeNull();
    expect(migrateOne("allow", "git -C * push origin main").line).toBeNull();
  });
  test("parseUntil", () => {
    expect(parseUntil("14d", DAY)).toBe("2027-01-07");
    expect(parseUntil("2027-01-09", DAY, 14)).toBe("2027-01-07"); // past the maximum: clamped, never refused
    expect(parseUntil(undefined, DAY, 14)).toBe("2027-01-07"); // left out: the maximum
    expect(parseUntil("none", DAY, null)).toBe("9999-12-31");
  });
});

describe("the CLI hook", () => {
  test("stdin JSON in, Claude Code's JSON out; --dry decides without journaling", async () => {
    const b = tempBoard();
    try {
      const env = { ...b.env, CHAOS_CLAUDE_SETTINGS: `${b.dir}/none.json` };
      const run = async (args: string[], stdin?: string) => {
        const p = Bun.spawn(["bun", CLI, ...args], { env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
        return { out: await new Response(p.stdout).text(), code: await p.exited };
      };
      // the owner's file, written as the board would (a deny needs no trust to hold)
      writeFileSync(`${b.dir}/permissions.json`, JSON.stringify({ allow: [], ask: [], deny: [], external: [{ id: "x1", decision: "deny", argv: ["gh", "auth", "switch", "**"] }] }));
      const d = await run(["perms", "hook"], JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh auth switch -u x" }, cwd: OTHER }));
      expect(JSON.parse(d.out).hookSpecificOutput.permissionDecision).toBe("deny");
      const n = await run(["perms", "hook"], JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: OTHER }));
      expect([n.out, n.code]).toEqual(["", 0]);
      expect((await run(["perms", "hook", "--dry", "git push -f origin main", "--cwd", BOARD])).out).toContain("no opinion");
    } finally { b.cleanup(); }
  });
});
