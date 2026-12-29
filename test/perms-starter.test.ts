// perms migrate's starter rules for a new install: suggestions only, and each one, typed as printed, is a rule
// the board accepts that does what it says: a push of the board's repository to main is allowed, a force push is
// refused everywhere, and the hook line shows only when settings.json lacks it.
import "./owner-probe";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { editExternalRules } from "../perms";
import { decideExternal, policyOf } from "../perms-external";
import { migrateLines, starterLines } from "../perms-migrate";
import { patternWords } from "../perms-shell";

const dir = realpathSync(mkdtempSync(`${tmpdir()}/chaos-starter-`));
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const repo = `${dir}/board`;
const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "init.defaultBranch=main", ...a], { stdout: "pipe", stderr: "pipe" });
git("init", "-q", repo);
git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first");
git("-C", repo, "remote", "add", "origin", "https://example.com/owner/board.git");

/** One printed `chaos perms allow|deny --external "<pattern>" [--flag value]…` line, typed. */
async function type(line: string) {
  const [, verb, rest] = /^chaos perms (allow|deny) --external (.*)$/.exec(line.trim())!;
  const w = patternWords(rest);
  const spec: Record<string, string> = { pattern: w[0] };
  for (let i = 1; i < w.length; i += 2) spec[w[i].slice(2)] = w[i + 1];
  await editExternalRules(db, OWNER, { tty: true }, verb as "allow", spec);
}

describe("starter rules", () => {
  test("typed as printed: a push of the board to main is allowed, to another branch it isn't, a force push is denied", async () => {
    const lines = starterLines({ hook: true, boardDir: repo }).filter((l) => /^\s+chaos perms (allow|deny)/.test(l));
    expect(lines).toHaveLength(3);
    for (const l of lines) await type(l);
    const p = policyOf(db);
    expect(decideExternal(p, "git push origin main", repo).decision).toBe("allow");
    expect(decideExternal(p, "git push origin other", repo).decision).not.toBe("allow");
    expect(decideExternal(p, "git push origin main", dir).decision).not.toBe("allow");
    for (const f of ["git push --force origin main", "git push origin main --force-with-lease", "git push -f origin main"]) expect(decideExternal(p, f, "/").decision).toBe("deny");
  });

  test("migrate prints them after the settings lines; the hook line only when settings.json has no hook", () => {
    const f = `${dir}/settings.json`;
    writeFileSync(f, JSON.stringify({ permissions: { allow: [] } }));
    const bare = migrateLines(f).join("\n");
    expect(bare).toContain("Starter rules for a new install");
    expect(bare).toContain('"command": "chaos perms hook"');
    writeFileSync(f, JSON.stringify({ permissions: {}, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "chaos perms hook" }] }] } }));
    expect(migrateLines(f).join("\n")).not.toContain('"command": "chaos perms hook"');
  });
});
