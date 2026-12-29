// The command allowlist (docs/permissions.md): allow, ask and deny patterns in one file next to the
// database. Deny beats ask beats allow. The person at a terminal is the owner; agents get only what the
// rules say. Only the owner, at a real terminal, edits the rules, and a file changed any other way is not
// trusted (its allow and ask rules are ignored; deny still holds). Every rule decision is logged.
import "./owner-probe";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { actorFor, call } from "../api";
import { gdeps } from "../secret-guard";
import { canonical, decide, editRules, loadRules, matches, permsFile } from "../perms";

const dir = mkdtempSync(`${tmpdir()}/chaos-perms-`);
const db = open(`${dir}/t.db`);
const origNotify = gdeps.notify;
afterAll(() => { gdeps.notify = origNotify; closeDb(db); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { gdeps.notify = () => {}; });

const OWNER_TTY: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:worker", role: "agent", session: "s-1" };
const uses = () => db.query<{ actor: string; command: string; decision: string; why: string }, []>("SELECT actor, command, decision, why FROM secret_uses ORDER BY id").all();

describe("patterns", () => {
  test("exact, * anywhere, and a trailing * that also matches the bare prefix", () => {
    expect(matches("item done 12", "item done 12")).toBe(true);
    expect(matches("item done 12", "item done 13")).toBe(false);
    expect(matches("item done *", "item done 12")).toBe(true);
    expect(matches("secrets *", "secrets")).toBe(true);
    expect(matches("secrets *", "secrets push DEMO_KEY --host alpha")).toBe(true);
    expect(matches("secrets push DEMO_KEY --host *", "secrets push DEMO_KEY --host alpha")).toBe(true);
    expect(matches("secrets push DEMO_KEY --host *", "secrets push OTHER_KEY --host alpha")).toBe(false);
    expect(matches("secrets *", "secretsx")).toBe(false);
    expect(matches("item d*e 1", "item done 1")).toBe(true);
  });

  test("deny beats ask beats allow, whatever the order in the file", () => {
    const r = { allow: ["secrets *"], ask: ["secrets push *"], deny: ["secrets push * --host beta"] };
    expect(decide(r, "secrets verify DEMO_KEY")).toMatchObject({ decision: "allow", rule: "secrets *" });
    expect(decide(r, "secrets push DEMO_KEY --host alpha")).toMatchObject({ decision: "ask", rule: "secrets push *" });
    expect(decide(r, "secrets push DEMO_KEY --host beta")).toMatchObject({ decision: "deny", rule: "secrets push * --host beta" });
    expect(decide(r, "item done 1")).toEqual({ decision: null, rule: null });
  });

  test("an op's command line: its words, the positionals, then the other flags; never the reason", () => {
    expect(canonical("item.done", { id: 12, evidence: "merged", reason: "x" })).toBe("item done 12 merged");
    expect(canonical("item.done", { id: 12, on: false })).toBe("item done 12 --on false");
    expect(canonical("secrets.need", { name: "DEMO_KEY", host: "alpha", path: "~/a.env" })).toBe("secrets need DEMO_KEY alpha ~/a.env");
  });
});

describe("who is calling", () => {
  test("a terminal is the owner, even inside a pane; no terminal in a pane is an agent", async () => {
    const env = { OM_PANE: "worker" };
    expect((await actorFor(db, "cli", { env, tty: true })).role).toBe("owner");
    expect((await actorFor(db, "cli", { env, tty: false })).role).toBe("agent");
    expect((await actorFor(db, "mcp", { env, tty: true })).role).toBe("agent"); // MCP is never the person
  });

  test("--as is gone: a clear error that points at chaos perms, and nothing runs", () => {
    const p = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, "game", "on", "--as", "owner"], { env: { ...process.env, CHAOS_DB: `${dir}/t.db`, CHAOS_CONFIG: "/nonexistent" } });
    expect(p.exitCode).toBe(2);
    expect(p.stderr.toString()).toMatch(/--as is gone[\s\S]*perms allow/);
    expect(existsSync(`${dir}/game.json`)).toBe(false); // game on never ran
  });
});

describe("the rules applied", () => {
  test("no file: nothing changes; an agent is refused owner-only commands as before", async () => {
    expect(existsSync(permsFile(db))).toBe(false);
    await expect(call(db, "game.set", { on: "on" }, agent)).rejects.toThrow(/owner/);
  });

  test("allow lets an agent run an owner-only command as the owner, logged", async () => {
    await editRules(db, OWNER_TTY, { tty: true }, "allow", "game set *");
    expect(await call(db, "game.set", { on: "off" }, agent)).toMatchObject({ on: false, sound: false, volume: 0.5 });
    expect(uses().at(-1)).toMatchObject({ actor: "cli:worker", command: "game set off", decision: "allowed", why: "allow: game set *" });
  });

  test("deny refuses even what agents may do anyway; ask refuses and puts it on the owner's list", async () => {
    await editRules(db, OWNER_TTY, { tty: true }, "deny", "tag list");
    await expect(call(db, "tag.list", {}, agent)).rejects.toThrow(/denied by the owner's rule "tag list"/);
    expect(uses().at(-1)).toMatchObject({ decision: "refused", why: "deny: tag list" });
    await editRules(db, OWNER_TTY, { tty: true }, "ask", "game set on");
    await expect(call(db, "game.set", { on: "on" }, agent)).rejects.toThrow(/needs the owner's OK/);
    const ask = db.query<{ title: string; needs_you: number; ask: string }, []>("SELECT title, needs_you, ask FROM items WHERE key LIKE 'perm-ask:%'").get();
    expect(ask).toMatchObject({ needs_you: 1, ask: "chaos game set on" });
    await expect(call(db, "game.set", { on: "on" }, agent)).rejects.toThrow(/needs the owner's OK/);
    expect((db.query("SELECT COUNT(*) AS n FROM items WHERE key LIKE 'perm-ask:%'").get() as any).n).toBe(1); // asked again: still one item
  });

  test("the owner is never held by the rules", async () => {
    expect(await call(db, "tag.list", {}, OWNER_TTY)).toBeTruthy();
    expect(await call(db, "tag.list", {}, UI)).toBeTruthy();
  });
});

describe("an agent can't widen its own allowlist", () => {
  test("editing the rules needs the owner at a real terminal; an allow rule never grants it", async () => {
    await expect(editRules(db, agent, { tty: false }, "allow", "*")).rejects.toThrow(/owner, at a terminal/);
    await expect(editRules(db, OWNER_TTY, { tty: false }, "allow", "*")).rejects.toThrow(/owner, at a terminal/); // the owner role without a terminal (a script)
    await expect(editRules(db, { ...agent, role: "owner", granted: "allow: *" }, { tty: true }, "allow", "*")).rejects.toThrow(/owner, at a terminal/);
  });

  test("a file changed outside the board is not trusted: its allow and ask are ignored, deny still holds", async () => {
    writeFileSync(permsFile(db), JSON.stringify({ allow: ["*"], ask: [], deny: ["tag list"] }));
    const r = loadRules(db);
    expect(r.trusted).toBe(false);
    await expect(call(db, "game.set", { on: "on" }, agent)).rejects.toThrow(/owner/); // allow "*" ignored
    await expect(call(db, "tag.list", {}, agent)).rejects.toThrow(/denied/);
    await editRules(db, OWNER_TTY, { tty: true }, "accept");
    expect(loadRules(db).trusted).toBe(true);
    expect(await call(db, "game.set", { on: "off" }, agent)).toMatchObject({ on: false, sound: false, volume: 0.5 });
  });
});
