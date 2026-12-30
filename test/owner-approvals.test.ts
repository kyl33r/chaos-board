// Owner approvals (docs/owner-approvals.md): one exact action for one pane, written only by an owner channel,
// checked and used by that pane, journaled, and refused once edited, used up, expired or revoked.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { approve as approveFn, parseAction, terminal } from "../owner-approvals";
import { grantsList } from "../grants";
import { handle as needsApi } from "../needs";

const root = mkdtempSync(`${tmpdir()}/chaos-oappr-`);
const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const alpha: Ctx = { actor: "mcp:pane-alpha", role: "agent" };
const beta: Ctx = { actor: "mcp:pane-beta", role: "agent" };
const realCheck = terminal.check;
/** chaos approve is a CLI built-in (no registry op, so no MCP path); the tests call what it calls. */
const approve = async (a: Record<string, unknown>, ctx: Ctx) => ({ approval: approveFn(db, ctx, a) });
beforeEach(() => { terminal.check = () => null; });
const ITEM = ((await call(db, "item.add", { table: "Work", title: "Launch checklist", reason: "fixture" }, OWNER)) as any).item.id as number;

describe("the action grammar", () => {
  test("--sha and --cap-usd join the text, and must agree with it when it already says them", () => {
    expect(parseAction("merge !123", { sha: "AA618261" }).what).toBe("merge !123 at aa618261");
    expect(parseAction("paid run evals via subscription login", { cap_usd: "20" }).what).toBe("paid run evals via subscription login cap $20");
    expect(() => parseAction("merge !123 at aa618261", { sha: "bb618261" })).toThrow(/the text says aa618261 but --sha says bb618261/);
    expect(() => parseAction("paid run evals via x cap $20", { cap_usd: "25" })).toThrow(/cap \$20 but --cap-usd says 25/);
  });

  test("each kind binds what it names; spacing and case of the sha don't matter", () => {
    expect(parseAction("merge  !123 at AA618261")).toEqual({ kind: "merge", what: "merge !123 at aa618261", binding: { ref: "!123", sha: "aa618261" } });
    expect(parseAction(`go ${ITEM}`).what).toBe(`go #${ITEM}`);
    expect(parseAction("release v0.24.0 at 5c01d9e2").binding).toEqual({ version: "v0.24.0", sha: "5c01d9e2" });
    expect(parseAction("paid run eval suite via subscription login cap $20").binding).toEqual({ run: "eval suite", route: "subscription login", cap_usd: 20 });
  });
  test("publishing, settings, logins, secrets, permissions and grants are never approvable; vague text isn't one action", () => {
    for (const s of ["npm publish 0.24.0", "settings set x 1", "login github", "secrets run KEY", "perms allow x", "grant full autonomy"]) expect(() => parseAction(s)).toThrow(/stay at the owner's terminal/);
    expect(() => parseAction("merge everything")).toThrow(/isn't one action/);
    expect(() => parseAction("paid run evals cap $20")).toThrow(/isn't one action/); // no billing route
  });
});

describe("who approves", () => {
  test("an agent can ask, never approve; the owner approves at a terminal", async () => {
    const r = (await call(db, "approval.request", { what: "merge !123", sha: "aa618261", why: "CI green" }, alpha)) as any;
    expect(r.compact).toContain("chaos view approvals --lane decide");
    expect(r.request).toMatchObject({ pane: "pane-alpha", state: "pending" });
    expect(r.compact).toContain(`chaos approve ${r.request.id}`);
    await expect(approve({ request: r.request.id }, alpha)).rejects.toThrow(/only the owner approves/);
    await expect(call(db, "approval.request", { what: `go #${ITEM}`, for: "pane-beta" }, alpha)).rejects.toThrow(/a pane asks for itself/);
    const a = (await approve({ request: r.request.id }, OWNER)) as any;
    expect(a.approval).toMatchObject({ what: "merge !123 at aa618261", pane: "pane-alpha", uses: 1, used: 0, by: "cli:owner" });
    expect(a.approval.until - a.approval.at).toBe(86_400);
  });

  test("the owner's actor isn't enough: under a Claude session (an agent's shell, a ! line) it is refused", async () => {
    terminal.check = () => "this command runs under a Claude session";
    await expect(approve({ what: `go #${ITEM}`, for: "pane-alpha" }, OWNER)).rejects.toThrow(/only the owner, at a real terminal, approves: this command runs under a Claude session/);
    expect(typeof realCheck()).toBe("string"); // the test runner has no terminal, so the real check refuses too
  });

  test("an approval names one pane: \"any\" is refused, and so is a week and a day", async () => {
    await expect(approve({ what: `go #${ITEM}`, for: "any" }, OWNER)).rejects.toThrow(/"any" isn't allowed/);
    await expect(approve({ what: `go #${ITEM}`, for: "pane-alpha", until: "2001-01-01" }, OWNER)).rejects.toThrow(/has passed/);
  });
});

describe("checking and using", () => {
  test("only the named pane, only the exact action; --use consumes it once and writes the ledger row", async () => {
    await expect(call(db, "approval.check", { what: "merge !123 at aa618261" }, beta)).rejects.toThrow(/no owner approval for "merge !123 at aa618261" for pane-beta/);
    await expect(call(db, "approval.check", { what: "merge !123 at bb000000" }, alpha)).rejects.toThrow(/not approved/);
    await expect(call(db, "approval.check", { pane: "pane-alpha", what: "merge !123 at aa618261" }, beta)).rejects.toThrow(/a pane checks its own approvals/);
    const dry = (await call(db, "approval.check", { what: "merge !123 at AA618261" }, alpha)) as any;
    expect(dry).toMatchObject({ ok: true, used: false });
    const used = (await call(db, "approval.check", { what: "merge !123 at aa618261", use: true }, alpha)) as any;
    expect(used).toMatchObject({ ok: true, used: true });
    const d = db.query<any, [number]>("SELECT basis, basis_ref, actor, title FROM decisions WHERE id = ?").get(used.ledger);
    expect(d).toEqual({ basis: "owner", basis_ref: `approval A${used.approval.id}`, actor: "mcp:pane-alpha", title: "merge !123 at aa618261" });
    await expect(call(db, "approval.check", { what: "merge !123 at aa618261", use: true }, alpha)).rejects.toThrow(/used up/);
  });

  test("a row edited in the database, or a row with no owner journal entry, doesn't count", async () => {
    const a = ((await approve({ what: `go #${ITEM}`, for: "pane-alpha", uses: 3 }, OWNER)) as any).approval;
    db.run("UPDATE owner_approvals SET uses = 5 WHERE id = ?", [a.id]);
    await expect(call(db, "approval.check", { what: `go #${ITEM}` }, alpha)).rejects.toThrow(/doesn't match its digest/);
    db.run("UPDATE owner_approvals SET uses = 3 WHERE id = ?", [a.id]);
    expect(((await call(db, "approval.check", { what: `go #${ITEM}` }, alpha)) as any).ok).toBe(true);
    db.run("INSERT INTO owner_approvals (at, kind, what, binding, pane, until, uses, by, digest, journal) SELECT at, kind, 'hold #' || ?, binding, pane, until, uses, by, digest, journal FROM owner_approvals WHERE id = ?", [ITEM, a.id]);
    await expect(call(db, "approval.check", { what: `hold #${ITEM}` }, alpha)).rejects.toThrow(/not approved/);
  });

  test("revoked by anyone (it only takes a permission away): the check then fails, and show says why", async () => {
    const a = ((await approve({ what: `hold #${ITEM}`, for: "pane-alpha" }, OWNER)) as any).approval;
    await call(db, "approval.revoke", { id: `A${a.id}` }, beta);
    await expect(call(db, "approval.check", { what: `hold #${ITEM}` }, alpha)).rejects.toThrow(/revoked/);
    expect(((await call(db, "approval.show", { id: `A${a.id}` }, OWNER)) as any)).toMatchObject({ counts: false, why: `A${a.id} was revoked` });
  });

  test("a different sha, a higher cap, or an expired approval is refused", async () => {
    await approve({ what: "merge !123", sha: undefined, for: "pane-alpha" } as any, OWNER).catch(() => null); // no sha: not one action
    await approve({ what: "merge !123 at 1234567a", for: "pane-alpha" }, OWNER);
    await expect(call(db, "approval.check", { what: "merge !123", sha: "1234567b" }, alpha)).rejects.toThrow(/no owner approval for "merge !123 at 1234567b"/);
    expect(((await call(db, "approval.check", { what: "merge !123", sha: "1234567A" }, alpha)) as any).ok).toBe(true);
    await approve({ what: "paid run evals via subscription login cap $20", for: "pane-alpha" }, OWNER);
    await expect(call(db, "approval.check", { what: "paid run evals via subscription login", cap_usd: "30" }, alpha)).rejects.toThrow(/not approved/);
    expect(((await call(db, "approval.check", { what: "paid run evals via subscription login", cap_usd: "20" }, alpha)) as any).ok).toBe(true);
    const old = approveFn(db, OWNER, { what: "release v2.0.0 at abcdef12", for: "pane-alpha" }, Math.floor(Date.now() / 1000) - 2 * 86_400);
    await expect(call(db, "approval.check", { what: "release v2.0.0 at abcdef12" }, alpha)).rejects.toThrow(new RegExp(`A${old.id} expired`));
  });
});

test("Approvals: a request waits in Decide with the owner's line; a live approval sits in Grants with its revoke line", async () => {
  const r = ((await call(db, "approval.request", { what: "release v1.2.0 at 5c01d9e2" }, beta)) as any).request;
  const j = await (await needsApi(db, new URL("http://x/api/needs")))!.json();
  expect(j.needs.find((x: any) => x.key === `approval:${r.id}`)).toMatchObject({ title: "Approve: release v1.2.0 at 5c01d9e2 (for pane-beta)", clean: { apply: `chaos approve ${r.id}` } });
  const a = ((await approve({ request: r.id }, OWNER)) as any).approval;
  expect(grantsList(db).find((g) => g.source === "approval" && g.id === `A${a.id}`)).toMatchObject({ title: "release v1.2.0 at 5c01d9e2", holder: "pane-beta", revoke: `chaos approval revoke ${a.id}` });
  const after = await (await needsApi(db, new URL("http://x/api/needs")))!.json();
  expect(after.needs.some((x: any) => x.key === `approval:${r.id}`)).toBe(false);
});
