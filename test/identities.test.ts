// board identity (docs/identities.md): logins as references, run in isolation, the owner logs in, agents get
// grants, read-only checks raise Needs You, no fallback to another account or an API key.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify as permClass } from "../perm-classes";
import { decideExternal } from "../perms-external";
import { envFor, getIdentity, importProposals, prepareRun, repoHandle, setExec, type Exec } from "../identities";
import { hereName } from "../identities";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-ident-`));
process.env.CHAOS_DATA_DIR = root;
const db = open(`${root}/t.db`);
afterAll(() => { setExec(null); closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const PAGE: Ctx = { actor: "ui", role: "owner", browser: true };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const refusal = async (p: Promise<unknown> | unknown) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string }; } throw new Error("not refused"); };
const GH = "github.com"; // an ssh remote "git@<host>" reads as an email to the leak check, so the host is spliced in
const TOKEN = "ghp_PLANTEDplantedPLANTED0123456789abcd";
const until = () => new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

// The provider's tools, faked: what each status command prints, by the identity directory it was pointed at.
const answers = new Map<string, { code: number; out: string }>();
const seen: { argv: string[]; env: Record<string, string> }[] = [];
const fake: Exec = async (argv, env) => {
  seen.push({ argv, env });
  const key = env.GH_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME ?? argv.join(" ");
  return answers.get(key) ?? { code: 1, out: "not logged in" };
};
setExec(fake);
const ghOk = (handle: string) => ({ code: 0, out: `github.com\n  ✓ Logged in to github.com account ${handle} (keyring)\n  - Active account: true\n  - Token: ${TOKEN}\n` });
const dir = (id: string) => getIdentity(db, id).location.ref.replace(/^~\//, `${process.env.HOME}/`);

describe("identities as references", () => {
  test("only the owner at a terminal adds one; it gets its own 0700 directory; an API key needs a cap and lives in board secrets", async () => {
    for (const ctx of [agent, PAGE]) expect((await refusal(call(db, "identity.add", { provider: "github", name: "alt" }, ctx))).message).toBe("only the owner, at a terminal, adds an identity");
    const dry = (await call(db, "identity.add", { provider: "github", name: "alt", dry_run: true }, OWNER)) as any;
    expect(dry.dry_run).toBe(true);
    expect((await call(db, "identity.list", {}, agent) as any).identities).toEqual([]);
    const r = (await call(db, "identity.add", { provider: "github", name: "alt" }, OWNER)) as any;
    expect(r.login).toBe("board identity login github --name alt");
    expect(statSync(dir("github/alt")).mode & 0o777).toBe(0o700);
    expect(dir("github/alt")).toBe(`${root}/identities/github/alt`);
    expect((await refusal(call(db, "identity.add", { provider: "api", name: "search", location: "SEARCH_KEY" }, OWNER))).message).toBe("an API-key identity needs a spend cap");
    expect((await refusal(call(db, "identity.add", { provider: "claude", name: "k", route: "api-key" }, OWNER))).message).toContain("an API key is its own identity");
    await call(db, "identity.add", { provider: "api", name: "search", location: "SEARCH_KEY", cap_usd: 20 }, OWNER);
    await call(db, "identity.add", { provider: "ssh", name: "gh-alt", location: "github-alt", transport_of: "github/alt" }, OWNER);
    await call(db, "identity.add", { provider: "claude", name: "team-1", pool: "eval", seats: 1 }, OWNER);
    await call(db, "identity.add", { provider: "claude", name: "team-2", pool: "eval", seats: 1 }, OWNER);
    await call(db, "identity.add", { provider: "github", name: "shared", location: "default" }, OWNER);
  });

  test("a child's env: every credential variable unset, the identity's directory set, git over its own ssh key", () => {
    const env = envFor(db, getIdentity(db, "github/alt"), { PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "sk-x", GH_TOKEN: "t", GH_CONFIG_DIR: "/shared", OPENAI_API_KEY: "o", GIT_CONFIG_COUNT: "9" });
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/h", GH_CONFIG_DIR: dir("github/alt"), GIT_CONFIG_KEY_0: "url.git@github-alt:.insteadOf", GIT_CONFIG_VALUE_0: `git@${GH}:` });
    for (const k of ["ANTHROPIC_API_KEY", "GH_TOKEN", "OPENAI_API_KEY"]) expect(env[k]).toBeUndefined();
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(envFor(db, getIdentity(db, "claude/team-1"), { ANTHROPIC_API_KEY: "sk-x" })).toEqual({ CLAUDE_CONFIG_DIR: dir("claude/team-1") });
  });
});

describe("checks and Needs You", () => {
  test("a check keeps state and handle, never raw output; a wrong account is a mismatch; an API-key login on a subscription identity is a mismatch", async () => {
    answers.set(dir("github/alt"), ghOk("owner-alt"));
    const r = (await call(db, "identity.verify", { id: "github/alt" }, agent)) as any;
    expect(r.checked[0]).toMatchObject({ id: "github/alt", state: "ok", handle: "owner-alt" });
    const dump = JSON.stringify(db.query("SELECT * FROM identities").all()) + JSON.stringify(db.query("SELECT * FROM items").all()) + JSON.stringify(db.query("SELECT * FROM events").all());
    expect(dump).not.toContain(TOKEN);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    answers.set(dir("github/alt"), ghOk("someone-else"));
    expect(((await call(db, "identity.verify", { id: "github/alt" }, agent)) as any).checked[0]).toMatchObject({ state: "mismatch" });
    answers.set(dir("github/alt"), ghOk("owner-alt"));
    await call(db, "identity.verify", { id: "github/alt" }, agent);
    answers.set(dir("claude/team-1"), { code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "apiKey", email: "seat-a" }) });
    expect(((await call(db, "identity.verify", { id: "claude/team-1" }, agent)) as any).checked[0].state).toBe("mismatch");
    answers.set(dir("claude/team-1"), { code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "seat-a" }) });
    expect(((await call(db, "identity.verify", { id: "claude/team-1" }, agent)) as any).checked[0]).toMatchObject({ state: "ok", handle: "seat-a" });
  });

  test("logged out raises one Needs You item with the login line; the next ok check closes it", async () => {
    answers.set(dir("claude/team-2"), { code: 0, out: JSON.stringify({ loggedIn: false }) });
    await call(db, "identity.verify", { id: "claude/team-2" }, agent);
    await call(db, "identity.verify", { id: "claude/team-2" }, agent);
    const rows = db.query<{ id: number; status: string; needs_you: number; title: string; ask: string }, []>("SELECT id, status, needs_you, title, ask FROM items WHERE key = 'auto:identity:claude/team-2'").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "open", needs_you: 1, ask: "board identity login claude --name team-2" });
    answers.set(dir("claude/team-2"), { code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "seat-b" }) });
    await call(db, "identity.verify", { id: "claude/team-2" }, agent);
    expect(db.query<{ status: string }, []>("SELECT status FROM items WHERE key = 'auto:identity:claude/team-2'").get()!.status).toBe("done");
  });
});

describe("grants and run", () => {
  test("an agent runs only under a live, journal-bound grant whose scope covers the command; every attempt is logged", async () => {
    expect((await refusal(prepareRun(db, agent, "github/alt", ["gh", "pr", "view", "1"]))).message).toContain("no live grant lets pane-z run gh as github/alt");
    expect((await refusal(call(db, "identity.grant", { id: "github/alt", holder: "pane-z", until: until() }, agent))).message).toBe("only the owner, at a terminal, grants an identity");
    expect((await refusal(call(db, "identity.grant", { id: "github/shared", holder: "pane-z", until: until() }, OWNER))).message).toContain("shared default config");
    const g = (await call(db, "identity.grant", { id: "github/alt", holder: "pane-z", scope: ["gh pr view", "git push"], until: until() }, OWNER)) as any;
    const r = await prepareRun(db, agent, "github/alt", ["gh", "pr", "view", "1"], { base: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-x" } });
    expect(r.env).toEqual({ PATH: "/bin", GH_CONFIG_DIR: dir("github/alt"), GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "url.git@github-alt:.insteadOf", GIT_CONFIG_VALUE_0: `git@${GH}:`, GIT_CONFIG_KEY_1: "url.git@github-alt:.pushInsteadOf", GIT_CONFIG_VALUE_1: "https://github.com/" });
    expect(r.banner).toBe("identity: github/alt · owner-alt · route none");
    expect((await refusal(prepareRun(db, agent, "github/alt", ["gh", "pr", "merge", "1"]))).code).toBe("forbidden");
    expect((await refusal(prepareRun(db, agent, "github/alt", ["gh", "pr", "view", "1"], { holder: "pane-y" }))).message).toContain("--for is the owner's");
    db.run("UPDATE identity_grants SET scope = '[]' WHERE id = ?", [g.grant.id]); // a row edited outside the board stops counting
    expect((await refusal(prepareRun(db, agent, "github/alt", ["gh", "pr", "view", "1"]))).code).toBe("forbidden");
    const uses = db.query<{ decision: string; command: string }, []>("SELECT decision, command FROM identity_uses WHERE identity = 'github/alt' ORDER BY id").all();
    expect(uses.map((u) => u.decision)).toEqual(["refused", "allowed", "refused", "refused", "refused"]);
    await call(db, "identity.revoke", { grant: g.grant.id }, agent);
  });

  test("no fallback: an unhealthy identity is refused (no other account, no API key); gh auth switch is refused even for the owner", async () => {
    answers.set(dir("claude/team-2"), { code: 0, out: JSON.stringify({ loggedIn: false }) });
    await call(db, "identity.verify", { id: "claude/team-2" }, agent);
    const e = await refusal(prepareRun(db, OWNER, "claude/team-2", ["claude", "-p", "hi"], { base: { ANTHROPIC_API_KEY: "sk-x" } }));
    expect(e.message).toBe("refused: claude/team-2 is logged out (not logged in); no other account or key is used instead");
    expect((await refusal(prepareRun(db, OWNER, "github/alt", ["gh", "auth", "switch", "--user", "x"]))).message).toContain("logins are the owner's");
    expect((await refusal(prepareRun(db, OWNER, "api/search", ["curl", "x"]))).message).toContain("api/search is logged out (secret SEARCH_KEY isn't set)");
  });

  test("seats: a pool lease takes the first healthy identity with a free seat; full is refused; release frees it", async () => {
    expect((await refusal(call(db, "identity.lease", { pool: "eval", reason: "run" }, agent))).message).toContain("no live grant covers pane-z");
    const a = (await call(db, "identity.lease", { pool: "eval", reason: "eval run 88", for: "pane-q" }, OWNER)) as any;
    expect(a.identity).toBe("claude/team-1");
    expect((await refusal(call(db, "identity.lease", { pool: "eval", reason: "again", for: "pane-r" }, OWNER))).code).toBe("conflict"); // team-2 is logged out
    expect((await call(db, "identity.status", { id: "claude/team-1" }, agent) as any).identity.seats_used).toBe(1);
    await call(db, "identity.release", { lease: a.lease }, OWNER);
    expect((await call(db, "identity.status", { id: "claude/team-1" }, agent) as any).identity.seats_used).toBe(0);
  });
});

describe("repos, import, audit classes", () => {
  test("a repo binding is found from any remote spelling, aliases included, and gives the handle the push guard checks", async () => {
    expect((await refusal(call(db, "identity.repo", { repo: "git@github-alt:owner-alt/site.git", id: "github/alt" }, agent))).code).toBe("forbidden");
    await call(db, "identity.repo", { repo: "git@github-alt:owner-alt/site.git", id: "github/alt" }, OWNER);
    for (const url of ["git@github-alt:owner-alt/site.git", "https://github.com/owner-alt/site", `ssh://git@${GH}/owner-alt/site.git`])
      expect(repoHandle(db, url)).toEqual({ repo: "github.com/owner-alt/site", identity: "github/alt", handle: "owner-alt" });
    expect(repoHandle(db, `git@${GH}:other/repo.git`)).toBeNull();
  });

  test("import proposes lines for the owner from the shared gh config and ssh aliases; it adds nothing", async () => {
    const home = `${root}/home`;
    mkdirSync(`${home}/.ssh`, { recursive: true });
    writeFileSync(`${home}/.ssh/config`, "Host work-gl\n  HostName gitlab.com\n  User git\nHost box\n  HostName 10.0.0.2\n");
    answers.set("gh auth status --hostname github.com", { code: 0, out: "  ✓ Logged in to github.com account first (keyring)\n  ✓ Logged in to github.com account alt (keyring)\n" });
    const before = (db.query("SELECT count(*) AS n FROM identities").get() as any).n;
    const p = await importProposals(db, home);
    expect(p.map((x) => x.line)).toEqual(["board identity login github --name first", "board identity add ssh work-gl --location work-gl", "board identity add claude default --location default"]);
    expect(p[1].why).toContain("--transport-of gitlab/<name>");
    expect((db.query("SELECT count(*) AS n FROM identities").get() as any).n).toBe(before);
  });

  test("the perms hook denies an agent's shared-login commands, in any segment, by any path; other gh commands are untouched", () => {
    const pol = { external: [], board: () => null };
    for (const cmd of ["gh auth switch --user alt", "/opt/bin/gh auth token", "true && gh auth login --hostname github.com", "GH_CONFIG_DIR=/x glab auth logout"])
      expect(decideExternal(pol, cmd, root)).toMatchObject({ decision: "deny", rule: "identity" });
    expect(decideExternal(pol, "gh auth status", root).decision).not.toBe("deny");
    expect(decideExternal(pol, "gh pr view 1", root).decision).not.toBe("deny");
  });

  test("audit mode: reads are P2, run is A4, grant/add/login are secret-class exact rules", () => {
    expect(permClass("identity list")?.id).toBe("P2");
    expect(permClass("identity verify github/alt")?.id).toBe("P2");
    expect(permClass("identity run github/alt -- gh pr view 1")?.id).toBe("A4");
    for (const c of ["identity grant github/alt --holder p --until 2027-01-01", "identity add github x", "identity login github --name x", "identity import"]) expect(permClass(c)?.id).toBe("secret");
    expect(hereName()).toBe(hereName().toLowerCase());
  });
});
