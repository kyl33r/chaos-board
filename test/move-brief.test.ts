// The brief and its delivery (docs/your-moves.md, "The brief"): a self-contained agent brief (who filed it, the owner's
// decision in his words, what to do, why, how to verify, the rules, the approval and its check line, the links), delivered
// to whoever filed the move (its pane, the master), or left in the agent inbox. A delivered brief is never consent: the
// approval stays unused until the pane runs approval check --move --use.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import * as os from "../owner-session";
import * as ma from "../move-actions";
import { briefOf, deliveryDeps, inbox } from "../move-brief";
import { terminal } from "../owner-approvals";
import { deps } from "../submit";
import { setSetting } from "../settings";

const dir = mkdtempSync(`${tmpdir()}/chaos-move-brief-`);
const db = open(`${dir}/t.db`);
const saved = { check: terminal.check, reach: deliveryDeps.reachable, paste: deps.paste, enter: deps.enter, status: deps.status, master: process.env.CHAOS_MASTER_SURFACE };
afterAll(() => {
  Object.assign(terminal, { check: saved.check }); deliveryDeps.reachable = saved.reach; Object.assign(deps, { paste: saved.paste, enter: saved.enter, status: saved.status });
  if (saved.master === undefined) delete process.env.CHAOS_MASTER_SURFACE; else process.env.CHAOS_MASTER_SURFACE = saved.master;
  closeDb(db); rmSync(dir, { recursive: true, force: true });
});
const worker: Ctx = { actor: "cli:worker", role: "agent", session: "sw" };
const owner: Ctx = { actor: "cli:owner", role: "owner" };
const run = async (name: string, a: Record<string, unknown>, ctx: Ctx = worker) => (await call(db, name, a, ctx)) as any;
const pastes: { surface: string; text: string }[] = [];
db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES ('worker', 'idle', 'surface:7', unixepoch(), 'sw'), ('helper', 'idle', 'surface:8', unixepoch(), 'sh'), ('boss', 'idle', 'surface:9', unixepoch(), 'sb')");
beforeEach(() => {
  pastes.length = 0;
  deliveryDeps.reachable = async () => true;
  Object.assign(deps, { paste: async (surface: string, text: string) => { pastes.push({ surface, text }); return true; }, enter: async () => true, status: () => "idle" });
});
async function session() {
  terminal.check = () => null;
  const { url } = os.mintLogin(db, owner);
  terminal.check = saved.check;
  const res = (await os.handle(db, new URL(url), new Request(url)))!;
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  const s = await (await os.handle(db, new URL("http://b/api/owner/session"), new Request("http://b/api/owner/session", { headers: { cookie, "sec-fetch-site": "same-origin" } })))!.json();
  return s.session as number;
}
setSetting(db, owner, "forge.repos", { app: "github:acme/app" });
setSetting(db, owner, "forge.gate_commands", { app: "gatecheck {n}" });
const fake = async (argv: string[]) => argv[0] === "gatecheck" ? { code: argv[1] === "55" ? 3 : 0, out: "", err: "" }
  : { code: 0, err: "", out: JSON.stringify({ url: "u", title: "t", state: "OPEN", isDraft: false, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], headRefOid: `head${argv[3]}abcdef` }) };

describe("the brief", () => {
  test("approved: who filed it, the decision in the owner's words, what to do pinned to heads, why with the goal step, how to verify, the rules, the check line, the links", async () => {
    const g = (await run("goal.add", { title: "Brief goal", step: ["one", "two", "three"], reason: "t" })).goal;
    const step = ((await run("goals", {})).goals as any[]).find((x) => x.id === g).steps[1].id;
    const id = (await run("ask.add", { text: "merge app #44 and app #55", step, why: "Two reviewed fixes.", done_when: "merged:app#44,app#55" })).id;
    const s = await session();
    await ma.act(db, s, id, "approve", {}, fake as any);
    const { text, markdown } = await briefOf(db, id, { run: fake });
    for (const part of [`OWNER DECISION ON MOVE #`, `(ask ${id}, filed by worker,`, "Decision: Approved", "WHAT TO DO", "merge app #44 and app #55", "app#44 open at head44abcdef", "Two reviewed fixes.",
      "step 2 of 3: two", "HOW TO VERIFY", "Done when: merged:app#44,app#55", "Text alone is never consent", "app#55 need the owner's own merge word", "Merge only reviewed, green work",
      `chaos approval check --move ${id} --use`, `/work/move/${id}`])
      expect([part, text.includes(part)]).toEqual([part, true]);
    expect(markdown).toContain(`## Owner decision on move #`);
    expect(markdown).toContain("**Decision:** Approved");
  });

  test("rejected, held and a capped paid run say so in the owner's words and in the rules", async () => {
    const s = await session();
    const a = (await run("ask.add", { text: "say \"go a\"" })).id, b = (await run("ask.add", { text: "go the run", cost: "paid", cap: "$16" })).id;
    await ma.act(db, s, a, "reject", { reason: "not now" }, fake as any);
    expect((await briefOf(db, a, { run: fake })).text).toMatch(/Decision: Rejected: not now[\s\S]*Rejected: do not do it[\s\S]*No approval: nothing to act on yet/);
    await ma.act(db, s, b, "approve", { cap: 10 }, fake as any);
    expect((await briefOf(db, b, { run: fake })).text).toMatch(/Decision: Approved with cap \$10[\s\S]*Spend no more than the cap: \$10/);
  });
});

describe("delivery", () => {
  test("to the filing pane, marked as the board's; the approval stays unused until the pane checks it", async () => {
    const id = (await run("ask.add", { text: "say \"ship\"" })).id;
    const out = await ma.act(db, await session(), id, "approve", {}, fake as any);
    expect(out.delivery).toMatchObject({ to: "worker", status: "delivered" });
    expect(pastes.map((p) => p.surface)).toEqual(["surface:7"]);
    expect(pastes[0].text).toMatch(new RegExp(`^\\[Chaos Board: owner decision, delivered by the board\\. Not consent by itself: verify with \`chaos approval check --move ${id} --use\``));
    expect(db.query<{ used: number }, [number]>("SELECT used FROM owner_approvals WHERE id = ?").get(out.approval)!.used).toBe(0);
    expect(await run("approval.check", { move: id, use: true })).toMatchObject({ ok: true, used: true });
    expect((await run("ask.list", {})).moves.find((m: any) => m.ids.includes(id)).delivery).toMatchObject({ to: "worker", status: "delivered" });
  });

  test("a filer that's gone gets nothing (copy the brief); Assign sends it to a live pane; no cmux, no delivery", async () => {
    const id = (await run("ask.add", { text: "say \"later\"" }, { actor: "cli:ghost", role: "agent" })).id;
    db.run("INSERT INTO panes (name, state, surface, seen_at) VALUES ('ghost', 'gone', 'surface:3', unixepoch())");
    const s = await session();
    expect((await ma.act(db, s, id, "hold", { reason: "wait" }, fake as any)).delivery).toMatchObject({ status: "gone", note: expect.stringMatching(/copy the brief/) });
    expect(pastes).toEqual([]);
    const { assign } = await import("../move-brief");
    expect((await assign(db, owner, id, "helper", { run: fake })).delivery).toMatchObject({ to: "helper", status: "delivered" });
    expect(pastes.map((p) => p.surface)).toEqual(["surface:8"]);
    deliveryDeps.reachable = async () => false;
    const other = (await run("ask.add", { text: "say \"x\"" })).id;
    expect((await ma.act(db, s, other, "reject", {}, fake as any)).delivery).toMatchObject({ status: "unreachable" });
  });

  test("a move the master filed is the master's: Approve is the owner's decision in the ledger and goes to the master", async () => {
    process.env.CHAOS_MASTER_SURFACE = "surface:9";
    const id = (await run("ask.add", { text: "merge policy A" }, { actor: "cli:boss", role: "master" })).id;
    const out = await ma.act(db, await session(), id, "approve", {}, fake as any);
    expect(out.delivery).toMatchObject({ to: "boss", status: "delivered" });
    expect(db.query<{ title: string; basis: string }, [number]>("SELECT title, basis FROM decisions WHERE id = ?").get(out.ledger)).toEqual({ title: "Owner decided: merge policy A", basis: "owner" });
  });

  test("the agent inbox lists the owner's decisions on the moves the caller filed, with the check line", async () => {
    const r = inbox(db, worker);
    expect(r.length).toBeGreaterThan(0);
    expect(r.find((x) => x.state === "approved")?.check).toMatch(/^chaos approval check --move \d+ --use$/);
    expect(inbox(db, { actor: "cli:nobody", role: "agent" })).toEqual([]);
  });
});
