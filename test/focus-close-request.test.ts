// Agents and a focus close (docs/work-items.md, "Agents and a close"): the preview is free to call, a request
// waits as one needs-you row that only the owner applies, an out-of-date request is refused with a fresh
// preview, and after an apply or a reopen each owning pane gets one report with its table.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify } from "../perm-classes";
import { needsList } from "../needs";
import { mineList } from "../mine";
import { goalsView } from "../views";
import { request } from "../focus-close";

const dir = mkdtempSync(`${tmpdir()}/chaos-close-req-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const MASTER: Ctx = { actor: "cli:master", role: "master" };
const caller: Ctx = { actor: "mcp:pane-z", role: "agent" };
const paneX: Ctx = { actor: "cli:pane-x", role: "agent" };
const ids: Record<string, number> = {};
const reportsOn = (id: number) => db.query<{ text: string }, [number]>("SELECT text FROM item_reports WHERE item_id = ? ORDER BY id").all(id).map((r) => r.text);
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string; data?: any }; } throw new Error("not refused"); };

beforeAll(async () => {
  const add = async (table: string, title: string, f: Record<string, unknown> = {}) => ((await call(db, "item.add", { table, title, ...f }, OWNER)) as any).item.id as number;
  const tag = (id: number, t: string) => call(db, "item.tag", { id, tags: t }, OWNER);
  await call(db, "table.new", { name: "Demo A" }, OWNER);
  await call(db, "table.new", { name: "Demo B" }, OWNER);
  await call(db, "table.rank", { name: "Demo B", to: "1" }, OWNER);
  await call(db, "table.new", { name: "Parked", parked: true }, OWNER);
  ids.ga = await add("Demo A", "Demo A: the old focus", { kind: "goal" }); await tag(ids.ga, "+alpha");
  ids.gb = await add("Demo B", "Demo B: the new focus", { kind: "goal", pinned: true }); await tag(ids.gb, "+beta");
  ids.live = await add("Demo A", "Live work", { owner: "pane-x" }); await tag(ids.live, "+alpha");
  ids.idle = await add("Demo A", "Idle follow-up", { owner: "pane-x" }); await tag(ids.idle, "+alpha");
  ids.other = await add("Demo A", "Other lane", { owner: "pane-y" }); await tag(ids.other, "+alpha");
  ids.loose = await add("Demo A", "Loose end"); await tag(ids.loose, "+alpha");
  const old = Math.floor(Date.now() / 1000) - 10 * 86_400;
  db.run(`UPDATE items SET updated_at = ? WHERE id IN (${ids.idle}, ${ids.loose})`, [old]);
});

describe("the agent surface", () => {
  test("an agent previews through the same path: the same table and text as focus close, nothing changed", async () => {
    const before = JSON.stringify(db.query("SELECT id, status, table_id, updated_at FROM items ORDER BY id").all());
    const a = (await call(db, "focus.close.preview", { tag: "alpha" }, caller)) as any;
    const b = (await call(db, "focus.close", { tag: "alpha" }, OWNER)) as any;
    expect(a.compact).toBe(b.compact);
    expect(a.preview.rows).toEqual(b.preview.rows);
    expect(a.preview.rows.map((r: any) => [r.id, r.action])).toEqual([[ids.live, "carry"], [ids.idle, "park"], [ids.other, "carry"], [ids.loose, "park"]]);
    const o = (await call(db, "focus.close.preview", { tag: "alpha", overrides: { [ids.other]: "park" } }, caller)) as any;
    const t = (await call(db, "focus.close.preview", { tag: "alpha", overrides: `${ids.other}=park` }, caller)) as any;
    expect(o.preview.rows.find((r: any) => r.id === ids.other)).toMatchObject({ action: "park", choice: "yours" });
    expect(t.preview.rows).toEqual(o.preview.rows);
    expect((await refusal(call(db, "focus.close.preview", { tag: "alpha", overrides: `${ids.other}=burn` }, caller))).code).toBe("invalid");
    expect(JSON.stringify(db.query("SELECT id, status, table_id, updated_at FROM items ORDER BY id").all())).toBe(before);
  });

  test("audit mode: previewing, requesting and reading notices are P-go; applying stays A-gate", () => {
    for (const c of ["focus close preview alpha", "focus close request alpha --overrides 1=park", "focus close notices alpha", "focus close notify alpha"]) expect(classify(c)?.id).toBe("P2");
    expect(classify("focus close alpha --apply true")?.id).toBe("A7");
    expect(classify("focus reopen alpha")?.id).toBe("A7");
  });
});

describe("a request", () => {
  test("waits as one needs-you row and one Focus page row; an agent or the master can't apply it", async () => {
    const r = (await call(db, "focus.close.request", { tag: "alpha", overrides: { [ids.other]: "park" }, reason: "alpha shipped" }, caller)) as any;
    ids.req = r.request.id;
    expect(r.compact).toContain(`--request ${ids.req} --apply`);
    const rows = needsList(db).filter((x) => x.source === "close");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Close Demo A: the old focus: 4 items, defaults pre-selected", pane: "pane-z", key: `close:${ids.req}` });
    expect(rows[0].brief).toBe("mcp:pane-z asks: alpha shipped · 1 row changed by the caller");
    expect(mineList(db).entries[0]).toMatchObject({ kind: "close", ask: `Apply defaults on Needs You or the Focus page, or: board focus close alpha --request ${ids.req} --apply` });
    expect(goalsView(db).requests.map((q: any) => q.id)).toEqual([ids.req]);
    for (const who of [caller, MASTER]) expect((await refusal(call(db, "focus.close", { tag: "alpha", request: ids.req, apply: true }, who))).message).toBe("only the owner applies a close");
    expect(await refusal(call(db, "focus.close.request", { tag: "alpha" }, caller))).toMatchObject({ code: "invalid" });
  });

  test("an item moved since the request: the owner's apply is refused with a fresh preview, and nothing changes", async () => {
    await call(db, "item.move", { id: ids.loose, table: "Demo B" }, OWNER);
    const e = await refusal(call(db, "focus.close", { tag: "alpha", request: ids.req, apply: true }, OWNER));
    expect(e.code).toBe("conflict");
    expect(e.message).toContain(`#${ids.loose} changed since it was made`);
    expect(e.data.compact).toContain('Close focus "Demo A: the old focus" (tag alpha): preview, nothing changed yet');
    expect(db.query("SELECT state FROM focus_close_requests WHERE id = ?").get(ids.req)).toEqual({ state: "pending" });
    expect(db.query("SELECT count(*) AS n FROM focus_closes").get()).toEqual({ n: 0 });
  });

  test("an expired request is refused too", async () => {
    const r = request(db, caller, "alpha", { reason: "old ask" }, Math.floor(Date.now() / 1000) - 2 * 86_400);
    expect(db.query("SELECT state FROM focus_close_requests WHERE id = ?").get(ids.req)).toEqual({ state: "superseded" });
    const e = await refusal(call(db, "focus.close", { tag: "alpha", request: r.request.id, apply: true }, OWNER));
    expect(e.message).toMatch(/is out of date: it expired /);
  });
});

describe("apply, then the notices", () => {
  test("the owner applies as asked; each owning pane gets one report with its table, the caller and the master the summary", async () => {
    const r = (await call(db, "focus.close.request", { tag: "alpha", overrides: `${ids.other}=park`, reason: "alpha shipped" }, caller)) as any;
    const out = (await call(db, "focus.close", { tag: "alpha", request: r.request.id, apply: true }, OWNER)) as any;
    expect(out.applied.summary).toContain("2 carried to Demo B: the new focus · 2 parked");
    expect(db.query("SELECT state FROM focus_close_requests WHERE id = ?").get(r.request.id)).toEqual({ state: "applied" });
    expect(needsList(db).filter((x) => x.source === "close")).toEqual([]);
    expect(out.applied.notices.map((n: any) => [n.pane, n.item])).toEqual([["pane-x", ids.live], ["pane-y", ids.other], ["master", ids.ga], ["pane-z", ids.ga]]);

    const x = reportsOn(ids.live).at(-1)!;
    expect(x.split("\n")[0]).toMatch(/^To pane-x: focus "Demo A: the old focus" closed \d{4}-\d\d-\d\d by cli:owner \(asked by mcp:pane-z\)\. Your 2 items:$/);
    expect(x.split("\n").slice(1)).toEqual([
      "item  title           action                          choice   reopen line",
      `#${ids.live}    Live work       carry to Demo B: the new focus  default  board focus reopen alpha`,
      `#${ids.idle}    Idle follow-up  park                            default  board focus reopen alpha`,
    ]);
    expect(reportsOn(ids.other).at(-1)).toMatch(/park +caller's choice, owner applied  board focus reopen alpha$/);
    const sum = reportsOn(ids.ga).at(-1)!;
    expect(sum.split("\n")[0]).toContain(": 2 carry, 2 park. Reopen: board focus reopen alpha");
    expect(sum).toContain("(no owner)");
    const notices = (await call(db, "focus.close.notices", { tag: "alpha" }, caller)) as any;
    expect(notices.notices.map((n: any) => n.pane)).toEqual(["pane-x", "pane-y", "master", "pane-z"]);
    expect(notices.notices[0].md).toContain("| item | title | action | choice | reopen line |");
  });

  test("idempotent: one notice per pane per close, a rerun sends nothing", async () => {
    const before = db.query("SELECT count(*) AS n FROM item_reports").get();
    const again = (await call(db, "focus.close.notify", { tag: "alpha" }, MASTER)) as any;
    expect(again.sent).toEqual([]);
    expect(db.query("SELECT count(*) AS n FROM item_reports").get()).toEqual(before);
  });

  test("the pane reads it in mine, and once with its next report", async () => {
    expect(mineList(db, {}, paneX).notices?.[0].plain).toStartWith("To pane-x:");
    expect(mineList(db, {}, MASTER).notices?.[0].plain).toStartWith('Focus "Demo A: the old focus" closed');
    const first = (await call(db, "item.report", { id: ids.live, text: "picked it up in Demo B" }, paneX)) as any;
    expect(first.notices).toHaveLength(1);
    const second = (await call(db, "item.report", { id: ids.live, text: "still going" }, paneX)) as any;
    expect(second.notices).toBeUndefined();
  });

  test("reopen sends the mirror notice", async () => {
    await call(db, "focus.reopen", { tag: "alpha" }, OWNER);
    const y = reportsOn(ids.other).at(-1)!;
    expect(y.split("\n")[0]).toMatch(/^To pane-y: focus "Demo A: the old focus" reopened \d{4}-\d\d-\d\d by cli:owner\. Your 1 item:$/);
    expect(y).toContain("restored to Demo A");
    expect(y).toContain("board focus close alpha");
    const x = reportsOn(ids.live).at(-1)!;
    expect(x).toContain("left as it is: changed since the close"); // pane-x reported on it after the close
  });
});
