// Acting on a move from the page (docs/your-moves.md, "Acting on a move"): only the owner's browser session counts (a
// terminal login starts it; every write carries its CSRF token); anything else is refused and ledgered. An approval is an
// owner approval (channel page:owner) bound to the move's text, its PR heads and the cap; the pane checks it with
// approval check --move, which fails once the move changed. Terminal moves are never approved from the page.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import * as os from "../owner-session";
import * as ma from "../move-actions";
import { terminal, ensure as ensureApprovals } from "../owner-approvals";
import { uiToken } from "../gate";
import { deliveryDeps } from "../move-brief";

const dir = mkdtempSync(`${tmpdir()}/chaos-move-actions-`);
const db = open(`${dir}/t.db`);
const realCheck = terminal.check;
const realReach = deliveryDeps.reachable;
deliveryDeps.reachable = async () => false; // no pane gets anything from these tests (delivery: move-brief.test.ts)
afterAll(() => { terminal.check = realCheck; deliveryDeps.reachable = realReach; closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const worker: Ctx = { actor: "cli:worker", role: "agent" };
const owner: Ctx = { actor: "cli:owner", role: "owner" };
const run = async (name: string, a: Record<string, unknown>, ctx: Ctx = worker) => (await call(db, name, a, ctx)) as any;
const ledgerTitles = () => db.query<{ title: string }, []>("SELECT title FROM decisions ORDER BY id").all().map((r) => r.title);

/** A browser session: log in through the terminal link and keep the cookie and CSRF token. */
async function login() {
  terminal.check = () => null;
  const { url } = os.mintLogin(db, owner);
  terminal.check = realCheck;
  const res = (await os.handle(db, new URL(url), new Request(url)))!;
  expect(res.status).toBe(302);
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  const s = await (await os.handle(db, new URL("http://b/api/owner/session"), new Request("http://b/api/owner/session", { headers: { cookie, "sec-fetch-site": "same-origin" } })))!.json();
  expect(s.owner).toBe(true);
  return { cookie, csrf: s.csrf as string, session: s.session as number };
}
const post = async (id: number, body: Record<string, unknown>, headers: Record<string, string>) =>
  (await ma.handle(db, new URL(`http://b/api/moves/${id}/act`), new Request(`http://b/api/moves/${id}/act`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })))!;

describe("the owner's page session", () => {
  test("only the owner at a real terminal gets a login link; it works once and sets an HttpOnly, SameSite=Strict cookie", async () => {
    expect(() => os.mintLogin(db, worker)).toThrow(/only the owner/);
    terminal.check = () => "this command runs under a Claude session";
    expect(() => os.mintLogin(db, owner)).toThrow(/Claude session/);
    terminal.check = () => null;
    const { url } = os.mintLogin(db, owner);
    terminal.check = realCheck;
    const res = (await os.handle(db, new URL(url), new Request(url)))!;
    expect(res.headers.get("set-cookie")).toMatch(/^chaos_owner=[\w-]+; HttpOnly; SameSite=Strict; Path=\//);
    expect((await os.handle(db, new URL(url), new Request(url)))!.status).toBe(403); // used
  });
});

describe("acting on a move", () => {
  test("without the owner's session (no cookie, the page token alone, a wrong CSRF token) it is refused, and each refusal is a ledger row", async () => {
    const id = (await run("ask.add", { text: "say \"go\"" })).id;
    const { cookie } = await login();
    const tries: Record<string, string>[] = [{}, { "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" }, { cookie, "sec-fetch-site": "same-origin" }, { cookie, "sec-fetch-site": "same-origin", "x-chaos-csrf": "guess" }, { cookie, "x-chaos-csrf": "x" }];
    for (const h of tries) expect((await post(id, { action: "approve" }, h)).status).toBe(403);
    expect(ledgerTitles().filter((t) => t.startsWith(`Refused: approve on move ${id}`))).toHaveLength(tries.length);
    ensureApprovals(db);
    expect(db.query("SELECT COUNT(*) n FROM owner_approvals").get()).toEqual({ n: 0 });
  });

  test("Approve from the session: an owner approval (page:owner, one use, for the filing pane) bound to the move; the pane checks it with --move and uses it once", async () => {
    const id = (await run("ask.add", { text: "say \"ship it\"" })).id;
    const s = await login();
    const res = await post(id, { action: "approve" }, { cookie: s.cookie, "x-chaos-csrf": s.csrf, "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(200);
    const out = await res.json(), what = String(out.what);
    expect(what).toMatch(new RegExp(`^move ${id} at [0-9a-f]{16}$`));
    expect(out).toMatchObject({ ok: true, pane: "worker" });
    expect(db.query("SELECT by, pane, uses, proof FROM owner_approvals WHERE id = ?").get(out.approval)).toEqual({ by: "page:owner", pane: "worker", uses: 1, proof: `session:${s.session}` });
    expect((await run("ask.list", {})).moves.find((m: any) => m.ids.includes(id))).toMatchObject({ state: "approved", approval_id: out.approval });
    expect(ledgerTitles()).toContain(`Owner approved: ${what} (for worker)`);
    await expect(run("approval.check", { move: id, use: true }, { actor: "cli:other", role: "agent" })).rejects.toThrow(/not approved/);
    expect(await run("approval.check", { move: id, use: true })).toMatchObject({ ok: true, used: true });
    await expect(run("approval.check", { move: id, use: true })).rejects.toThrow(/used up/);
  });

  test("a move edited after the approval no longer counts", async () => {
    const id = (await run("ask.add", { text: "say \"merge it\"" })).id;
    const s = await login();
    expect((await post(id, { action: "approve" }, { cookie: s.cookie, "x-chaos-csrf": s.csrf, "sec-fetch-site": "same-origin" })).status).toBe(200);
    await run("ask.edit", { id, text: "say \"merge everything\"" });
    await expect(run("approval.check", { move: id })).rejects.toThrow(/changed since the owner approved/);
  });

  test("a paid move takes a cap: the move's own or lower; a higher one needs the second confirm; the PR heads are bound too", async () => {
    const { setSetting } = await import("../settings");
    setSetting(db, owner, "forge.repos", { app: "github:acme/app" });
    const id = (await run("ask.add", { text: "go the run with app #88", cost: "paid", cap: "$16" })).id;
    let head = "aaaa1111";
    const fake = async (argv: string[]) => ({ code: 0, err: "", out: JSON.stringify({ url: "u", title: "t", state: "OPEN", isDraft: false, statusCheckRollup: [], headRefOid: head, n: argv[3] }) });
    const s = await login();
    await expect(ma.act(db, s.session, id, "approve", { cap: 20 }, fake as any)).rejects.toThrow(/above the move's own cap/);
    const low = await ma.act(db, s.session, id, "approve", { cap: 10 }, fake as any);
    expect(low.what).toMatch(/ cap \$10$/);
    expect(await ma.checkMove(db, worker, id, {}, fake as any)).toMatchObject({ ok: true });
    head = "bbbb2222"; // the PR moved
    expect(await ma.checkMove(db, worker, id, {}, fake as any)).toMatchObject({ ok: false, why: expect.stringMatching(/changed since/) });
    expect((await ma.act(db, s.session, id, "approve", { cap: 20, over: true }, fake as any)).what).toMatch(/ cap \$20$/);
  });

  test("terminal moves (publishing, logins, credentials, lines typed at the terminal) are never approved from the page", async () => {
    const s = await login();
    for (const a of [{ text: "npm publish the kit" }, { text: "chaos identity grant github/acct", cost: "credential" }, { text: "chaos service install", where: "terminal" }]) {
      const id = (await run("ask.add", a)).id;
      expect((await run("ask.list", {})).moves.find((m: any) => m.ids.includes(id)).type).toBe("terminal");
      const res = await post(id, { action: "approve" }, { cookie: s.cookie, "x-chaos-csrf": s.csrf, "sec-fetch-site": "same-origin" });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/never approved from the page/);
    }
  });

  test("Reject and Hold record the owner's word (a ledger row); Ask why routes a question the agent answers on the move", async () => {
    const s = await login();
    const h = { cookie: s.cookie, "x-chaos-csrf": s.csrf, "sec-fetch-site": "same-origin" };
    const a = (await run("ask.add", { text: "say \"a\"" })).id, b = (await run("ask.add", { text: "say \"b\"" })).id, c = (await run("ask.add", { text: "say \"c\"" })).id;
    expect((await post(a, { action: "reject", reason: "not now" }, h)).status).toBe(200);
    expect((await post(b, { action: "hold" }, h)).status).toBe(200);
    expect((await post(c, { action: "ask", question: "what does it cost?" }, h)).status).toBe(200);
    const ms = (await run("ask.list", {})).moves;
    expect([a, b, c].map((x) => ms.find((m: any) => m.ids.includes(x)).state)).toEqual(["rejected", "held", "asked"]);
    expect(ledgerTitles().some((t) => /^Owner rejected move #\d+: say "a"$/.test(t))).toBe(true);
    await run("ask.answer", { id: c, text: "nothing" });
    const d = await run("ask.show", { id: c });
    expect(d.qa.map((x: any) => [x.kind, x.text])).toEqual([["question", "what does it cost?"], ["answer", "nothing"]]);
    expect(d.state).toBe("answered");
  });
});

describe("the rules every owner approval keeps", () => {
  test("once a passkey is enrolled, approvals are phone-only: a page session doesn't approve a move (Reject and Hold still work)", async () => {
    const { setSetting } = await import("../settings");
    const pk = await import("../passkey");
    const id = (await run("ask.add", { text: "say \"after the key\"" })).id;
    const s = await login();
    setSetting(db, owner, "approvals.passkey", true);
    pk.ensure(db);
    db.run("INSERT INTO passkeys (at, cred_id, jwk, rp_id, label, state, code, activated_at) VALUES (unixepoch(), 'cred-1', '{}', 'board', 'phone', 'active', 'c', unixepoch())");
    try {
      const h = { cookie: s.cookie, "x-chaos-csrf": s.csrf, "sec-fetch-site": "same-origin" };
      const res = await post(id, { action: "approve" }, h);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/phone-only/);
      expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM owner_approvals WHERE what LIKE ?").get(`move ${id} %`)!.n).toBe(0);
      expect((await post(id, { action: "hold" }, h)).status).toBe(200);
    } finally {
      db.run("DELETE FROM passkeys");
      setSetting(db, owner, "approvals.passkey", false);
    }
  });

  test("an approved move goes only to the pane its approval names: assigning it elsewhere is refused while the approval counts", async () => {
    const { assign } = await import("../move-brief");
    db.run("INSERT INTO panes (name, state, surface, seen_at) VALUES ('helper-2', 'working', 'surface:21', unixepoch())");
    const id = (await run("ask.add", { text: "say \"only worker\"" })).id;
    const s = await login();
    const out = await (await post(id, { action: "approve" }, { cookie: s.cookie, "x-chaos-csrf": s.csrf, "sec-fetch-site": "same-origin" })).json();
    expect(out.pane).toBe("worker");
    await expect(assign(db, owner, id, "helper-2")).rejects.toThrow(/approved for worker .* doesn't cover helper-2/);
    expect(db.query<{ filer_pane: string }, [number]>("SELECT filer_pane FROM asks WHERE id = ?").get(id)!.filer_pane).toBe("worker");
    await run("approval.revoke", { id: String(out.approval) }, owner);
    expect((await assign(db, owner, id, "helper-2")).assigned).toBe("helper-2");
  });
});
