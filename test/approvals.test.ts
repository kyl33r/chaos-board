// Approvals: the owner approves (or declines) a needs-you item's exact ask; the approval binds to that
// ask and its revision, an edited ask voids it, item done closes it; deciding is the owner's (human
// only through the action registry), agents read chaos approvals --pending.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { handle } from "../actions";
import { uiToken } from "../gate";
import { askFor } from "../ask";

const dir = mkdtempSync(`${tmpdir()}/chaos-approvals-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const master: Ctx = { actor: "cli:master", role: "master" };
const agent: Ctx = { actor: "cli:worker", role: "agent", reason: "test" };
const PAGE = { "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" };
const act = (body: object, h: Record<string, string> = PAGE) => handle(db, new URL("http://x/api/act"), new Request("http://x/api/act", { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) }));
const pending = async () => ((await call(db, "approvals", { pending: true }, agent)) as any).approvals;

test("the ask: the ask field, else the note's say / command", async () => {
  expect(askFor({ title: "t", meta: 'say "merge 507"' })).toBe('say "merge 507"');
  expect(askFor({ title: "t", meta: "x", ask: "merge eval !512 at sha 232e7a10" })).toBe("merge eval !512 at sha 232e7a10");
});

test("approve binds to the exact ask and revision; agents read it as pending; only the owner decides", async () => {
  const id = ((await call(db, "item.add", { table: "Work", title: "merge 512", needs_you: true, ask: "merge eval !512 at sha 232e7a10" }, agent)) as any).item.id;
  expect((await act({ action: "approve", item: id }, {}))!.status).toBe(403); // not the page: refused
  expect((await act({ action: "approve", item: id }))!.status).toBe(200);
  expect(await pending()).toEqual([expect.objectContaining({ item: id, ask_text: "merge eval !512 at sha 232e7a10", item_revision: 1, actor: "ui", state: "pending" })]);
  const show = ((await call(db, "focus", {}, agent)) as any).tables.flatMap((t: any) => t.items).find((i: any) => i.id === id);
  expect(show.approval).toMatchObject({ decision: "approved", actor: "ui" });
});

test("an agent editing the ask voids the approval: the item needs the owner again", async () => {
  const id = (await pending())[0].item;
  await call(db, "item.update", { id, ask: "merge eval !512 at sha ffff0000" }, agent);
  expect(await pending()).toEqual([]);
  const all = ((await call(db, "approvals", {}, agent)) as any).approvals;
  expect(all[0]).toMatchObject({ item: id, state: "void" });
  const show = ((await call(db, "focus", {}, agent)) as any).tables.flatMap((t: any) => t.items).find((i: any) => i.id === id);
  expect(show).toMatchObject({ approval: null, revision: 2, needs_you: true });
});

test("decline records the reason; item done (by the master) closes an approval", async () => {
  const id = ((await call(db, "item.add", { table: "Work", title: "deploy", needs_you: true, ask: "deploy web 1.2" }, agent)) as any).item.id;
  expect((await act({ action: "decline", item: id, text: "not today" }))!.status).toBe(200);
  expect(((await call(db, "approvals", {}, agent)) as any).approvals[0]).toMatchObject({ item: id, decision: "declined", reason: "not today", state: "declined" });
  const other = ((await call(db, "item.add", { table: "Work", title: "tag", needs_you: true, ask: "tag v1" }, agent)) as any).item.id;
  await act({ action: "approve", item: other });
  await call(db, "item.report", { id: other, text: "tagged v1" }, master);
  await call(db, "item.done", { id: other, evidence: "tag v1 pushed" }, master);
  expect((await pending()).some((r: any) => r.item === other)).toBe(false);
  expect(((await call(db, "approvals", {}, agent)) as any).approvals.find((r: any) => r.item === other).state).toBe("closed");
  const noAsk = ((await call(db, "item.add", { table: "Work", title: "no ask here", needs_you: true }, agent)) as any).item.id;
  expect((await act({ action: "approve", item: noAsk }))!.status).toBe(200); // no ask: the title is what's approved
  expect(((await call(db, "approvals", {}, agent)) as any).approvals[0]).toMatchObject({ item: noAsk, ask_text: "no ask here" });
});

test("LGTM on an item with no pane goes to the master, naming #id and the ask, with the agent footer", async () => {
  const { cmux } = await import("../jump");
  const { deps } = await import("../submit");
  const { setSetting } = await import("../settings");
  const calls: string[] = [];
  const orig = { run: cmux.run, status: deps.status };
  cmux.run = async (c) => { calls.push(c.join(" ")); return true; };
  deps.status = () => "idle";
  try {
    db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, pid) VALUES ('the-master', 'idle', 'MMMMMMMM-0000-4000-8000-000000000001', unixepoch(), 'sess-m', 77)");
    setSetting(db, { actor: "ui", role: "owner" }, "cmux.master_session", "sess-m");
    const id = ((await call(db, "item.add", { table: "Work", title: "remove code_run", needs_you: true, ask: "remove code_run (no consumers)" }, agent)) as any).item.id;
    const r = await (await act({ action: "approve", item: id }))!.json();
    expect(r).toMatchObject({ ok: true, to: "the-master", submitted: true });
    const paste = calls.find((c) => c.includes("send --paste"))!;
    expect(paste).toContain(`approve, go with recommended: #${id} remove code_run (no consumers) — after: board item done ${id} "<evidence>"`);
  } finally { cmux.run = orig.run; deps.status = orig.status; }
});
