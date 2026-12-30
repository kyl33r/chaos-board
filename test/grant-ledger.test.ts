// The grant ledger (grant-ledger.ts, docs/owner-approvals.md "Every grant goes to the ledger"): every grant-type write
// lands a ledger row in its own transaction or fails; the row names the pane, token, harness and class; a grant is
// bound to its holder; expiries are rows; the hook journals the writes it has no opinion on; and nothing turns it off.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import * as gl from "../grant-ledger";
import * as ledger from "../decisions";
import * as ops from "../ops";
import * as oa from "../owner-approvals";
import { editRules, editExternalRules, loadRules, admit, decide } from "../perms";
import { hook, writeClass } from "../perms-external";
import { SCHEMA } from "../settings";
import { grant as resourceGrant, ensureAlloc } from "../resource-alloc";
import { grantClean, liveCleanGrant } from "../storage-grants";
import { PIN } from "./ops-fixtures";

const dir = mkdtempSync(`${tmpdir()}/chaos-grant-ledger-`);
require("node:fs").mkdirSync(`${dir}/ops`);
process.env.CHAOS_OPS_DIR = `${dir}/ops`;
process.env.CHAOS_DATA_DIR = dir;
process.env.CHAOS_NO_NOTIFY = "1";
const db = open(`${dir}/t.db`);
// Every swap below is put back, so no other test file in the same process sees it.
const realProbe = { ...gl.probe }, realCheck = oa.terminal.check;
afterAll(() => { Object.assign(gl.probe, realProbe); oa.terminal.check = realCheck; closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const AGENT: Ctx = { actor: "cli:alpha", role: "agent" };
const PAGE: Ctx = { actor: "ui", role: "owner", browser: true, session: "owner-page:1" }; // the page with the owner's session (http-gate.ts)
const PAGE_TOKEN_ONLY: Ctx = { actor: "ui", role: "owner", browser: true }; // the page token alone: any process here can send it
const soon = () => new Date((Math.floor(Date.now() / 1000) + 3 * 86400) * 1000).toISOString().slice(0, 10);
type Probe = { tty: boolean; chain: string[]; env?: Record<string, string> };
const TERMINAL: Probe = { tty: true, chain: ["-/bin/zsh", "/usr/bin/login", "/Applications/Terminal.app/Contents/MacOS/Terminal"] };
const CLAUDE: Probe = { tty: false, chain: ["/bin/zsh", "claude bg-pty-host", "/opt/claude/bin/claude", "-/bin/zsh"], env: { OM_PANE: "alpha" } };
const PTY_UNDER_CODEX: Probe = { tty: true, chain: ["script", "/bin/sh", "/opt/homebrew/bin/codex", "-/bin/zsh"], env: { OM_PANE: "alpha" } };
const PTY_PLAIN: Probe = { tty: true, chain: ["script", "/bin/sh", "-/bin/zsh"], env: { OM_PANE: "alpha" } };
const as = (p: Probe) => { gl.probe.tty = () => p.tty; gl.probe.chain = () => p.chain; gl.probe.env = () => p.env ?? {}; };
const audits = () => ledger.auditRows(db);
const last = () => audits().at(-1)!;

beforeEach(() => {
  as(TERMINAL);
  ops.ensure(db);
  for (const t of ["ops_grants", "ops_runs", "ops_meta", "ops_versions"]) db.run(`DELETE FROM ${t}`);
  writeFileSync(`${dir}/ops/app-pin.op.toml`, PIN);
  db.exec("DROP TRIGGER IF EXISTS refuse_audit");
});

test("the caller's class: a real terminal is the owner; Claude, Codex, a pty wrapper, no tty or the page are not", () => {
  const cls = (p: Probe, ctx = OWNER) => { as(p); const c = gl.callerOf(db, ctx); return `${c.class}/${c.harness}${c.wrapper ? `/${c.wrapper}` : ""}`; };
  expect(cls(TERMINAL)).toBe("owner-terminal/shell");
  expect(cls(CLAUDE)).toBe("agent-self-grant/claude");
  expect(cls(PTY_UNDER_CODEX)).toBe("agent-self-grant/codex/script");
  expect(cls(PTY_PLAIN)).toBe("agent-self-grant/pty-wrapper/script");
  expect(cls({ tty: false, chain: ["-/bin/zsh"] })).toBe("agent-self-grant/shell");
  expect(cls({ ...TERMINAL, env: { CLAUDECODE: "1" } })).toBe("agent-self-grant/claude"); // the environment gives it away when the ancestors don't
  expect(cls(TERMINAL, { ...OWNER, granted: "allow ops *" })).toBe("agent-self-grant/shell"); // an agent running as the owner by a rule
  expect(cls(TERMINAL, PAGE)).toBe("owner-page/browser");
  // The page is the owner only with what proves it: the session the server checked, or a passkey signature.
  expect(cls(TERMINAL, PAGE_TOKEN_ONLY)).toBe("agent-self-grant/browser");
  expect(cls(TERMINAL, { actor: "ui", role: "owner" })).toBe("agent-self-grant/browser");
  expect(cls(TERMINAL, { ...PAGE, session: "owner-page:x" })).toBe("agent-self-grant/browser");
  expect(cls(TERMINAL, { actor: "passkey:owner", role: "owner", browser: true })).toBe("owner-page/browser");
  expect(cls(TERMINAL, { actor: "http:unknown", role: "agent", session: null })).toBe("agent-self-grant/http");
  as(PTY_PLAIN);
  expect(gl.callerOf(db, OWNER).pane).toBe("alpha"); // the pane comes from the environment even when the ctx says owner
  expect(gl.callerOf(db, { ...AGENT, token: 7 } as Ctx).agent_token).toBe("T7");
  expect(gl.callerOf(db, AGENT).agent_token).toBe("no token");
});

test("an ops grant lands its ledger row in the same transaction, or the grant fails", () => {
  const before = audits().length;
  const g = ops.grant(db, OWNER, { tty: true, op: "app-pin", until: soon() });
  const r = last();
  expect(audits().length).toBe(before + 1);
  expect(r.kind).toBe("grant");
  expect(r.audit).toMatchObject({ event: "grant", source: "ops", key: `ops:${g.id}`, class: "owner-terminal", harness: "shell", tty: true, holder: "any", agent_token: "no token" });
  expect(r.audit.command).toContain("ops grant app-pin");
  expect(ledger.verify(db).ok).toBe(true);
  // A ledger that refuses the row refuses the grant.
  db.exec("CREATE TRIGGER refuse_audit BEFORE INSERT ON decisions WHEN NEW.audit != '' BEGIN SELECT RAISE(ABORT, 'no ledger'); END;");
  const grants = db.query<{ n: number }, []>("SELECT count(*) AS n FROM ops_grants").get()!.n;
  expect(() => ops.grant(db, OWNER, { tty: true, op: "app-pin", until: soon(), holder: "beta" })).toThrow("no ledger");
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM ops_grants").get()!.n).toBe(grants);
  expect(() => ops.revoke(db, OWNER, "app-pin")).toThrow("no ledger");
  expect("grant" in ops.grantFor(db, ops.findOp(db, "app-pin"))).toBe(true); // the revoke rolled back too
});

test("a self-grant through a pty wrapper is recorded as one, bound to its pane, and refused for another pane with a journal row", async () => {
  as(PTY_UNDER_CODEX);
  const g = ops.grant(db, OWNER, { tty: true, op: "app-pin", until: soon() });
  expect(g.holder).toBe("alpha");
  const r = last();
  expect(r.audit).toMatchObject({ class: "agent-self-grant", harness: "codex", wrapper: "script", pane: "alpha", holder: "alpha" });
  expect(r.by).toBe("agent:alpha");
  const op = ops.findOp(db, "app-pin");
  expect("grant" in ops.grantFor(db, op, undefined, { pane: "alpha", agent_token: "no token" })).toBe(true);
  const other = ops.grantFor(db, op, undefined, { pane: "beta", agent_token: "no token" });
  expect("why" in other && other.why).toContain("is for alpha, not beta");
  // The run itself, as pane beta: refused, and the refusal is a journal row.
  as({ tty: false, chain: ["claude"], env: { OM_PANE: "beta" } });
  const ex: ops.Executor = { async run() { return { code: 0, out: "" }; }, async fleetqJobs() { return []; }, async cancel() {}, async ghLogin() { return null; } };
  const out = await ops.runOp(db, { actor: "cli:beta", role: "agent" }, "app-pin", { tag: "v1.2.3" }, { exec: ex });
  expect(out.outcome).toBe("refused");
  expect(out.why).toContain("is for alpha, not beta");
  const j = db.query<{ decision: string; by: string }, []>("SELECT decision, by FROM perm_journal ORDER BY id DESC LIMIT 1").get()!;
  expect(j.decision).toBe("refused");
  expect(j.by).toContain("is for alpha, not beta");
});

test("revokes and expiries are rows that point at the grant they end; a second sweep writes nothing", () => {
  const g = ops.grant(db, OWNER, { tty: true, op: "app-pin", until: soon() });
  const grantRow = last().id;
  ops.revoke(db, AGENT, "app-pin");
  expect(last().audit).toMatchObject({ event: "revoke", key: `ops:${g.id}`, of: grantRow });
  const g2 = ops.grant(db, OWNER, { tty: true, op: "app-pin", until: soon() });
  const later = Math.floor(Date.now() / 1000) + 30 * 86400;
  const wrote = gl.sweepExpiries(db, later);
  expect(wrote.length).toBeGreaterThanOrEqual(1);
  const exp = audits().filter((r) => r.audit.event === "expire" && r.audit.key === `ops:${g2.id}`);
  expect(exp.length).toBe(1);
  expect(exp[0].by).toBe("board");
  expect(gl.sweepExpiries(db, later)).toEqual([]);
  expect(audits().filter((r) => r.audit.event === "expire" && r.audit.key === `ops:${g.id}`).length).toBe(0); // revoked first: no expiry
});

test("identity, approval, cleanup, resource, perms, external, secrets and permission settings each write their row", async () => {
  const n0 = audits().length;
  const seen = () => audits().slice(n0).map((r) => `${r.audit.event}:${r.audit.source}`);
  await call(db, "identity.add", { provider: "github", name: "alt" }, OWNER);
  const ig = (await call(db, "identity.grant", { id: "github/alt", holder: "alpha", until: soon() }, OWNER)) as any;
  await call(db, "identity.revoke", { grant: ig.grant.id }, AGENT);
  oa.terminal.check = () => null;
  const a = (() => { try { return db.transaction(() => oa.approve(db, OWNER, { what: "go #1", for: "alpha" }))(); } finally { oa.terminal.check = realCheck; } })();
  oa.revoke(db, AGENT, a.id);
  ensureAlloc(db);
  resourceGrant(db, OWNER, "cpu", "build-1", { holder: "alpha", max: "2", until: soon() });
  const cg = grantClean(db, OWNER, "build-1", { kinds: ["ci-scratch"], olderThanD: 7, until: soon() });
  await editRules(db, OWNER, { tty: true }, "allow", "item done *");
  await editRules(db, OWNER, { tty: true }, "deny", "item purge *");
  await editRules(db, OWNER, { tty: true }, "mode", "audit");
  await editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "gh auth switch **" });
  await call(db, "secrets.allow", { name: "DEMO_KEY", command: JSON.stringify(["ls", "-l"]) }, OWNER);
  await call(db, "settings.set", { key: "perms.no_opinion_default", value: "deny" }, OWNER);
  await call(db, "settings.set", { key: "board.poll_ms", value: "5000" }, OWNER).catch(() => {}); // not a permission setting: no row
  expect(seen()).toEqual(["grant:identity", "revoke:identity", "grant:approval", "revoke:approval", "grant:resource", "grant:ledger", "grant:storage-clean",
    "grant:perms", "revoke:perms-deny", "grant:perms-mode", "revoke:external-deny", "grant:secrets", "grant:settings"]);
  expect(cg.grant.holder).toBe("any");
  await call(db, "settings.reset", { key: "perms.no_opinion_default" }, OWNER);
  expect(last().audit).toMatchObject({ event: "grant", source: "settings", key: "settings:perms.no_opinion_default" });
  await editRules(db, OWNER, { tty: true }, "mode", "explicit");
});

test("an agent's own allow rules and cleanup grants are bound to its pane; another pane doesn't get them", async () => {
  as(PTY_PLAIN);
  await editRules(db, OWNER, { tty: true }, "allow", "item note *");
  expect(loadRules(db).file.allow).toContain("@alpha item note *");
  expect(decide(loadRules(db).rules, "item note 3 hi", "alpha").decision).toBe("allow");
  expect(decide(loadRules(db).rules, "item note 3 hi", "beta").decision).toBe(null);
  expect(admit(db, { actor: "cli:beta", role: "agent" }, "item note 3 hi").ctx.role).toBe("agent"); // not run as the owner
  expect(admit(db, AGENT, "item note 3 hi").ctx.role).toBe("owner");
  expect(last().audit).toMatchObject({ source: "perms", holder: "alpha", class: "agent-self-grant", harness: "pty-wrapper" });
  const cg = grantClean(db, OWNER, "build-2", { kinds: ["ci-scratch"], olderThanD: 7, until: soon() });
  expect(cg.grant.holder).toBe("alpha");
  expect("grant" in liveCleanGrant(db, "build-2", undefined, { pane: "alpha", agent_token: "no token" })).toBe(true);
  const other = liveCleanGrant(db, "build-2", undefined, { pane: "beta", agent_token: "no token" });
  expect("why" in other && other.why).toContain("covers only its holder");
  as(TERMINAL);
  await editRules(db, OWNER, { tty: true }, "rm", "@alpha item note *");
  expect(last().audit).toMatchObject({ event: "revoke", source: "perms" });
});

test("the review surface: agent self-grants newest first, a count since the owner's last review, Revoke, and Mark reviewed", async () => {
  as(TERMINAL);
  gl.markReviewed(db, OWNER);
  expect(gl.selfGrantView(db).since_review).toBe(0);
  as(CLAUDE);
  const g1 = ops.grant(db, OWNER, { tty: true, op: "app-pin", until: soon(), holder: "alpha" });
  await editRules(db, OWNER, { tty: true }, "allow", "item tag *");
  const v = gl.selfGrantView(db);
  expect(v.since_review).toBe(2);
  expect(v.rows[0].source).toBe("perms"); // newest first
  expect(v.rows[1]).toMatchObject({ source: "ops", state: "live", can_revoke: true, harness: "claude", pane: "alpha" });
  // An agent can't mark them reviewed: refused as an agent, and from an agent's own shell the mark is recorded but doesn't count.
  await expect(call(db, "grants.reviewed", {}, AGENT)).rejects.toThrow("only the owner");
  const mark = (await call(db, "grants.reviewed", {}, OWNER)) as any;
  expect(mark.counts).toBe(false);
  expect(gl.selfGrantView(db).since_review).toBe(2);
  // Revoke from the row: the store's own revoke, and its row.
  as(TERMINAL);
  await call(db, "grants.revoke", { id: String(v.rows[1].id) }, PAGE);
  expect("why" in ops.grantFor(db, ops.findOp(db, "app-pin"))).toBe(true);
  expect(last().audit).toMatchObject({ event: "revoke", key: `ops:${g1.id}`, class: "owner-page" });
  await call(db, "grants.revoke", { id: String(v.rows[0].id) }, PAGE);
  expect(loadRules(db).file.allow.some((r) => r.includes("item tag"))).toBe(false);
  const mine = new Set([v.rows[0].id, v.rows[1].id]);
  expect(gl.selfGrantView(db).rows.filter((r) => mine.has(r.id)).map((r) => r.state)).toEqual(["revoked", "revoked"]);
  await expect(call(db, "grants.revoke", { id: String(v.rows[0].id) }, PAGE)).rejects.toThrow("already revoked");
  // The page token alone (an agent's curl can send it) records a mark that doesn't reset the count.
  expect(((await call(db, "grants.reviewed", {}, PAGE_TOKEN_ONLY)) as any).counts).toBe(false);
  expect(gl.selfGrantView(db).since_review).toBeGreaterThan(0);
  // The owner's mark, from the page with the owner's session, resets the count and is its own row.
  const done = (await call(db, "grants.reviewed", {}, PAGE)) as any;
  expect(done.counts).toBe(true);
  expect(gl.selfGrantView(db).since_review).toBe(0);
  const listed = (await call(db, "grants.review", {}, OWNER)) as any;
  expect(listed.compact).toContain("0 agent self-grants since your last review");
  const res = await gl.handle(db, new URL("http://x/api/grants/self"));
  expect((await res!.json()).rows.filter((r: { id: number }) => mine.has(r.id)).length).toBe(2);
});

test("the hook journals every write it has no opinion on, with the harness; reads aren't journaled; deny refuses them", () => {
  const n = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM perm_journal WHERE class = 'external-write'").get()!.n;
  const before = n();
  const push = hook(db, { tool_name: "Bash", tool_input: { command: "git push origin HEAD:main" }, cwd: dir, session_id: "s1" }, { harness: "codex", noOpinion: "allow" });
  expect(push.out).toBe("");
  expect(n()).toBe(before + 1);
  const row = db.query<{ actor: string; decision: string; by: string }, []>("SELECT actor, decision, by FROM perm_journal ORDER BY id DESC LIMIT 1").get()!;
  expect(row.actor).toStartWith("hook:codex:");
  expect(row.decision).toBe("passed");
  expect(row.by).toContain("codex, which doesn't prompt");
  hook(db, { tool_name: "Bash", tool_input: { command: "git status" }, cwd: dir }, { harness: "codex", noOpinion: "allow" });
  expect(n()).toBe(before + 1);
  const denied = hook(db, { tool_name: "Bash", tool_input: { command: "rm -rf build" }, cwd: dir }, { harness: "codex", noOpinion: "deny" });
  expect(JSON.parse(denied.out).hookSpecificOutput.permissionDecision).toBe("deny");
  expect(n()).toBe(before + 2);
  expect(writeClass("ls -la")).toBe(false);
  expect(writeClass("gh pr view 12")).toBe(false);
  expect(writeClass("gh pr merge 12")).toBe(true);
  expect(writeClass("find . -delete")).toBe(true);
  expect(writeClass("cat a > b")).toBe(true);
  expect(writeClass("git branch -D x")).toBe(true);
});

test("an external allow rule bound to a pane asks for any other pane, and the ask is journaled", async () => {
  const repo = `${dir}/repo`;
  require("node:fs").mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", repo]);
  Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-q", "--allow-empty", "-m", "t"]);
  await editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "make build", repo, until: "7d", holder: "alpha" });
  const rule = loadRules(db).file.external.find((r) => r.argv.join(" ") === "make build")!;
  expect(rule.holder).toBe("alpha");
  expect(last().audit).toMatchObject({ event: "grant", source: "external", holder: "alpha" });
  as({ ...TERMINAL, env: { OM_PANE: "alpha" } });
  expect(hook(db, { tool_name: "Bash", tool_input: { command: "make build" }, cwd: repo }).outcome.decision).toBe("allow");
  as({ ...TERMINAL, env: { OM_PANE: "beta" } });
  const o = hook(db, { tool_name: "Bash", tool_input: { command: "make build" }, cwd: repo });
  expect(o.outcome.decision).toBe("ask");
  expect(o.outcome.reason).toContain("is for alpha, not beta");
  expect(o.journal).not.toBeNull();
});

// ---- the audit log can't be turned off ----

test("no setting turns grant rows off: with every setting at another value, a grant still writes its row", async () => {
  const other = (s: (typeof SCHEMA)[string]): unknown => {
    const d = s.default as unknown;
    switch (s.kind) {
      case "bool": return !d;
      case "enum": return (s.values as string[]).find((v) => v !== d) ?? d;
      case "int": return typeof s.max === "number" ? s.max : Number(d) + 1;
      case "string": case "string?": return "off";
      case "string[]": return ["off"];
      case "record": return { off: "off" };
      default: return d === false ? true : "off";
    }
  };
  for (const [k, s] of Object.entries(SCHEMA)) db.run("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, 0, 'test') ON CONFLICT(key) DO UPDATE SET value = excluded.value", [k, JSON.stringify(other(s))]);
  try {
    const n = audits().length;
    ensureAlloc(db);
    resourceGrant(db, OWNER, "cpu", "build-3", { holder: "alpha", max: "1", until: soon() });
    expect(audits().length).toBe(n + 1);
    as(CLAUDE);
    await editRules(db, OWNER, { tty: true }, "allow", "item done 9");
    expect(audits().length).toBe(n + 2);
    expect(last().audit.class).toBe("agent-self-grant");
  } finally { db.run("DELETE FROM settings"); }
});

test("no command removes or edits a grant row, and every grant-type command is one the ledger covers", async () => {
  ops.grant(db, OWNER, { tty: true, op: "app-pin", until: soon() });
  const id = last().id;
  expect(() => db.run("DELETE FROM decisions WHERE id = ?", [id])).toThrow("append-only");
  expect(() => db.run("UPDATE decisions SET audit = '' WHERE id = ?", [id])).toThrow("append-only");
  await expect(call(db, "decide.supersede", { id, status: "reversed" }, OWNER)).rejects.toThrow("never changed");
  await expect(call(db, "decide", { title: "fake", project: "x", kind: "grant", basis: "default" }, AGENT)).rejects.toThrow("chaos decide grant");
  // A command that grants, revokes, allows or approves must be on the list of commands the ledger covers: a new one fails here until it writes rows.
  const { COMMANDS } = await import("../api");
  const grantish = COMMANDS.map((c) => c.name).filter((n) => /(^|\.)(grant|revoke|allow|disallow|deny|approve|relay|mint|retire|enroll|reviewed)$/.test(n)).sort();
  expect(grantish.filter((n) => !gl.LEDGERED_COMMANDS.includes(n))).toEqual([]);
  // The write path reads no setting and has no switch.
  const src = await Bun.file(`${import.meta.dir}/../grant-ledger.ts`).text();
  const recordFn = src.slice(src.indexOf("export function record("), src.indexOf("/** Run `fn` and write the rows"));
  expect(recordFn).not.toMatch(/getSetting|settings|process\.env|if \(!|return null/);
  expect(ledger.verify(db).ok).toBe(true);
});
