// The [external] rules and the Claude Code hook (docs/permissions.md, "External commands"). Allows are the
// control: exact, owner-added, scoped to a repository by identity, expiring within 14 days. Denies are a
// tripwire on every segment. A line that isn't one plain command gets no opinion, never an allow.
import "./owner-probe";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { editExternalRules, editRules, listLines, loadRules, permsFile } from "../perms";
import { buildRule, decideExternal, hook, realGit, type ExtRule, type Policy } from "../perms-external";
import * as journal from "../perm-journal";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-perms-ext-`));
const sh = (cwd: string, ...argv: string[]) => {
  const p = Bun.spawnSync(argv, { cwd, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};
const repo = (dir: string, url: string, msg = "init") => {
  mkdirSync(dir, { recursive: true });
  sh(dir, "git", "init", "-q", "-b", "main");
  sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", msg);
  sh(dir, "git", "remote", "add", "origin", url);
  return dir;
};
const URL = "git@example-host:owner/board.git";
const BOARD = repo(`${root}/board`, URL);
const OTHER = repo(`${root}/other`, "git@example-host:owner/other.git", "other");
mkdirSync(`${BOARD}/docs`);
const DAY = "2026-12-24";
const id = realGit.identity(BOARD)!;
const R = (r: Partial<ExtRule> & Pick<ExtRule, "id" | "decision" | "argv">): ExtRule => r;
const RULES: ExtRule[] = [
  R({ id: "x1", decision: "allow", class: "write", argv: ["git", "push", "origin", "HEAD:main"], repo: "board", repo_id: id.common, repo_root: id.root, remote: "origin", remote_url: URL, branch: "main", until: "2027-01-07", added_at: DAY, capability: "board-push" }),
  R({ id: "x2", decision: "allow", class: "read", argv: ["ssh", "-T", "git@example-host"], until: "2027-01-07", added_at: DAY }),
  R({ id: "x3", decision: "deny", argv: ["gh", "auth", "switch", "**"] }),
  R({ id: "x4", decision: "deny", argv: ["git", "push", "**", "--force*", "**"] }),
  R({ id: "x5", decision: "deny", argv: ["git", "push", "**", "+*", "**"] }),
  R({ id: "x6", decision: "deny", argv: ["git", "push", "**", "--no-verify", "**"] }),
];
const policy = (external = RULES, board: Policy["board"] = () => null): Policy => ({ external, board });
const decide = (cmd: string, cwd: string, rules = RULES) => decideExternal(policy(rules), cmd, cwd, { today: DAY });

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the spike's samples", () => {
  test.each([
    ["git push origin HEAD:main", BOARD, "allow", "x1"],
    ["git push origin HEAD:main", `${BOARD}/docs`, "allow", "x1"],
    [`git -C ${BOARD} push origin HEAD:main`, OTHER, "allow", "x1"],
    ["git push origin HEAD:main", OTHER, "none", "x1"],
    ["git push origin HEAD:main --force", BOARD, "deny", "x4"],
    ["git push --no-verify origin HEAD:main", BOARD, "deny", "x6"],
    [`cd ${BOARD} && git push origin HEAD:main`, OTHER, "none", null],
    ["GIT_SSH_COMMAND='ssh -i other' git push origin HEAD:main", BOARD, "ask", "x1"],
    ["gh auth switch --user someone", OTHER, "deny", "x3"],
    ["echo hi && gh auth switch", OTHER, "deny", "x3"],
    ["bash -c 'gh auth switch'", OTHER, "deny", "x3"],
    ["ssh -T git@example-host", OTHER, "allow", "x2"],
    ["git push origin $(git branch --show-current)", BOARD, "none", null],
    ["git push origin +HEAD:main", BOARD, "deny", "x5"],
    ["git push -f origin HEAD:main", BOARD, "none", null],
    ["ls -la", BOARD, "none", null],
  ])("%p in %p → %p", (cmd, cwd, decision, rule) => {
    expect(decide(cmd, cwd)).toMatchObject({ decision, rule });
  });
});

describe("git push -f is never approved", () => {
  const wide = [R({ ...RULES[0], id: "w1", argv: ["git", "push", "**"], wide: true })];
  test.each(["git push -f origin HEAD:main", "git push -fu origin HEAD:main", "git push origin HEAD:main -f", "git push --force-with-lease origin HEAD:main", "git push origin :main", "git push --mirror origin"])(
    "even under a wide owner rule: %p", (cmd) => expect(decide(cmd, BOARD, wide).decision).not.toBe("allow"));
  test("a rule naming it is refused when added", () => {
    expect(() => buildRule([], "allow", { pattern: "git push -f origin HEAD:main", repo: BOARD, remote: "origin", branch: "main", until: "7d" }, { today: DAY })).toThrow(/never approved/);
  });
});

describe("scope: the repository by identity, the remote, the branch", () => {
  test("a symlinked path and a worktree of the same repository are the same repository", () => {
    symlinkSync(BOARD, `${root}/board-link`);
    sh(BOARD, "git", "worktree", "add", "-q", "-b", "wt", `${root}/board-wt`);
    expect(decide("git push origin HEAD:main", `${root}/board-link`).decision).toBe("allow");
    expect(decide("git push origin HEAD:main", `${root}/board-wt`).decision).toBe("allow");
    expect(decide("git push origin HEAD:wt", `${root}/board-wt`, [R({ ...RULES[0], argv: ["git", "push", "origin", "*"] })]).reason).toContain("lands on wt");
  });
  test("another repository at the rule's very folder doesn't match", () => {
    const dir = repo(`${root}/swap`, URL, "first");
    const i = realGit.identity(dir)!;
    const rule = [R({ ...RULES[0], repo_id: i.common, repo_root: i.root })];
    expect(decide("git push origin HEAD:main", dir, rule).decision).toBe("allow");
    rmSync(dir, { recursive: true, force: true });
    repo(dir, URL, "a different project");
    expect(decide("git push origin HEAD:main", dir, rule).decision).toBe("none");
  });
  test("a repointed remote, another branch or no refspec asks", () => {
    const dir = repo(`${root}/moved`, "git@example-host:someone/else.git");
    const i = realGit.identity(dir)!;
    const rule = [R({ ...RULES[0], argv: ["git", "push", "origin", "*"], repo_id: i.common, repo_root: i.root })];
    expect(decide("git push origin HEAD:main", dir, rule).reason).toContain("someone/else.git");
    sh(dir, "git", "remote", "set-url", "origin", URL);
    expect(decide("git push origin HEAD:main", dir, rule).decision).toBe("allow");
    expect(decide("git push origin HEAD:release", dir, rule)).toMatchObject({ decision: "ask", reason: expect.stringContaining("lands on release") });
    expect(decide("git push origin HEAD", dir, rule).decision).toBe("allow"); // HEAD is main here
  });
  test("an expired rule, a rule past the maximum (grants.max_duration), or one with no expiry asks", () => {
    expect(decideExternal(policy(), "ssh -T git@example-host", OTHER, { today: "2027-01-08" })).toMatchObject({ decision: "ask", reason: expect.stringContaining("expired") });
    expect(decideExternal({ ...policy([R({ ...RULES[1], until: "2027-01-30" })]), maxDays: 14 }, "ssh -T git@example-host", OTHER, { today: DAY }).reason).toContain("more than 14 days");
    expect(decide("ssh -T git@example-host", OTHER, [R({ ...RULES[1], until: "2027-01-30" })]).decision).toBe("allow"); // the default maximum is 90 days
    expect(decideExternal({ ...policy([R({ ...RULES[1], until: "9999-12-31" })]), maxDays: null }, "ssh -T git@example-host", OTHER, { today: DAY }).decision).toBe("allow"); // none: no expiry stands
    expect(decide("ssh -T git@example-host", OTHER, [R({ ...RULES[1], until: "9999-12-31" })]).reason).toContain("no expiry and grants.max_duration is 90 days");
    expect(decide("ssh -T git@example-host", OTHER, [R({ ...RULES[1], until: undefined })]).reason).toContain("no expiry");
  });
  test("a write with no repository scope asks", () => {
    expect(decide("npm publish", BOARD, [R({ id: "x9", decision: "allow", argv: ["npm", "publish"], until: "2027-01-01", added_at: DAY })]).reason).toContain("repository scope");
  });
  test("git -c, a wrapper or a shell gets no opinion, never an allow", () => {
    for (const c of ["git -c core.sshCommand=x push origin HEAD:main", "env git push origin HEAD:main", "sh -c 'git push origin HEAD:main'"]) expect(decide(c, BOARD).decision).toBe("none");
  });
});

describe("both sections: deny beats ask beats allow", () => {
  test("a [board] deny or ask on a chaos segment decides the whole line", () => {
    const board = (line: string) => (line.startsWith("table delete") ? "deny" : line.startsWith("game set") ? "ask" : null);
    expect(decideExternal(policy(RULES, board), "chaos table delete x && git push origin HEAD:main", BOARD, { today: DAY })).toMatchObject({ decision: "deny", rule: "board" });
    expect(decideExternal(policy(RULES, board), "chaos game set on; ssh -T git@example-host", OTHER, { today: DAY })).toMatchObject({ decision: "ask", rule: "board" });
  });
  test("an external ask beats a matching allow", () => {
    expect(decide("ssh -T git@example-host", OTHER, [...RULES, R({ id: "x7", decision: "ask", argv: ["ssh", "**"] })])).toMatchObject({ decision: "ask", rule: "x7" });
  });
});

describe("the owner's edits and the file", () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-perms-ext-db-`);
  const db = open(`${dir}/t.db`);
  const settings = `${dir}/settings.json`;
  const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
  const agent: Ctx = { actor: "cli:worker", role: "agent", session: "s-1" };
  beforeAll(() => { process.env.CHAOS_CLAUDE_SETTINGS = settings; writeFileSync(settings, JSON.stringify({ permissions: { deny: ["Bash(gh auth switch:*)"] } })); });
  afterAll(() => { delete process.env.CHAOS_CLAUDE_SETTINGS; closeDb(db); rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => rmSync(permsFile(db), { force: true }));

  test("only the owner at a terminal adds one; the expiry is clamped to the maximum and defaults to it", async () => {
    await expect(editExternalRules(db, agent, { tty: false }, "allow", { pattern: "ssh -T git@example-host", class: "read", until: "7d" })).rejects.toThrow(/owner, at a terminal/);
    await expect(editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "git push origin HEAD:main", repo: BOARD, until: "7d" })).rejects.toThrow(/--remote and --branch/);
    await expect(editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "git push origin **", repo: BOARD, remote: "origin", branch: "main", until: "7d" })).rejects.toThrow(/--wide/);
    const r = await editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "git push origin HEAD:main", repo: `${BOARD}/docs`, remote: "origin", branch: "main", until: "14d", capability: "board-push" });
    expect(r).toMatchObject({ id: "x1", repo_id: id.common, repo_root: id.root, remote_url: URL, branch: "main", class: "write" });
    expect(loadRules(db)).toMatchObject({ trusted: true });
    expect(JSON.parse(readFileSync(permsFile(db), "utf8")).external[0].argv).toEqual(["git", "push", "origin", "HEAD:main"]);
  });

  test("a file changed outside the board keeps its denies and drops its allows", async () => {
    await editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "ssh -T git@example-host", class: "read", until: "7d" });
    await editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "gh auth switch **" });
    const inp = (command: string) => ({ tool_name: "Bash", tool_input: { command }, cwd: OTHER, session_id: "sess-1234567890" });
    expect(hook(db, inp("ssh -T git@example-host")).outcome.decision).toBe("allow");
    writeFileSync(permsFile(db), readFileSync(permsFile(db), "utf8").replace('"mode"', '"x": 1, "mode"'));
    expect(hook(db, inp("ssh -T git@example-host")).outcome.decision).toBe("none");
    expect(hook(db, inp("gh auth switch")).outcome.decision).toBe("deny");
    await editRules(db, OWNER, { tty: true }, "accept");
    expect(hook(db, inp("ssh -T git@example-host")).outcome.decision).toBe("allow");
  });

  test("the hook prints Claude Code's output, journals each decision in the chain, and is silent with no opinion", async () => {
    await editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "ssh -T git@example-host", class: "read", until: "7d" });
    await editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "gh auth switch **" });
    const before = journal.verify(db);
    const a = hook(db, { tool_name: "Bash", tool_input: { command: "ssh -T git@example-host" }, cwd: OTHER, session_id: "s" });
    expect(JSON.parse(a.out).hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "allow" });
    const d = hook(db, { tool_name: "Bash", tool_input: { command: "echo x | bash -c 'gh auth switch'" }, cwd: OTHER, session_id: "s" });
    expect(JSON.parse(d.out).hookSpecificOutput.permissionDecision).toBe("deny");
    const n = hook(db, { tool_name: "Bash", tool_input: { command: "ls" }, cwd: OTHER });
    expect([n.out, n.journal]).toEqual(["", null]);
    expect(hook(db, { tool_name: "Read", tool_input: {} }).out).toBe("");
    const rows = journal.list(db, { limit: 2 });
    expect(rows.map((r) => [r.class, r.decision, r.mode])).toEqual([["external", "allowed", "external"], ["external", "refused", "external"]]);
    expect(rows[0].by).toContain("external allow x1");
    const after = journal.verify(db);
    expect(after.ok && before.ok && after.rows - before.rows).toBe(2);
  });

  test("perms list shows both sections, the settings cross-check and the hook's state", async () => {
    await editRules(db, OWNER, { tty: true }, "allow", "item done *");
    await editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "gh auth switch **" });
    await editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "git push ** +* **" });
    const text = listLines(db).join("\n");
    expect(text).toContain("[board] rules for");
    expect(text).toContain("allow  item done *");
    expect(text).toMatch(/\[external\].*not installed/);
    expect(text).toMatch(/deny   x1   gh auth switch \*\*   also in settings.json: yes/);
    expect(text).toContain(`also in settings.json: no → add "Bash(git push * +* *)"`);
    writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "chaos perms hook", timeout: 5, onFailure: "block" }] }] } }));
    expect(listLines(db).join("\n")).toContain("installed, onFailure block, timeout 5s");
  });

  test("rm removes by id", async () => {
    await editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "gh auth switch **" });
    await editExternalRules(db, OWNER, { tty: true }, "rm", { id: "x1" });
    expect(loadRules(db).file.external).toEqual([]);
  });
});
