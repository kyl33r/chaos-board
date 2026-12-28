// chaos link and chaos view (docs/views.md): one view, a link that changes nothing, a push that is journaled and
// reaches open tabs over the live stream, and a tab that moves only when the owner turned on Follow agent views.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { PAGES } from "../deeplink";
import { handle as liveHandle } from "../live";

const root = mkdtempSync(`${tmpdir()}/chaos-views-`);
const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const pane: Ctx = { actor: "mcp:pane-alpha", role: "agent" };
const ID = ((await call(db, "item.add", { table: "Work", title: "Launch checklist", reason: "fixture" }, OWNER)) as any).item.id as number;
const path = async (a: Record<string, unknown>) => new URL(((await call(db, "link", a, pane)) as any).url).href.replace(/^http:\/\/[^/]+/, "");

describe("chaos link", () => {
  test("each flag lands in the URL the page reads; no flag, the board", async () => {
    expect(await path({})).toBe("/work/board");
    expect(await path({ page: "approvals", lane: "review" })).toBe("/approvals#review");
    expect(await path({ page: "Resources" })).toBe("/fleet/resources");
    expect(await path({ page: "goals", project: "alpha,beta", filter: "is:running", item: ID })).toBe(`/work/goals?p=alpha%2Cbeta&f=is%3Arunning&item=${ID}`);
  });

  test("--target names a jump-palette entry: the page part picks the page, the rest goes to the palette", async () => {
    expect(await path({ target: "Approvals > Review" })).toBe("/approvals?jump=Review");
    expect(await path({ page: "goals", target: "Launch" })).toBe("/work/goals?jump=Launch");
  });

  test("a flag that names nothing, or two pages at once, is refused with the fix", async () => {
    await expect(call(db, "link", { page: "nowhere" }, pane)).rejects.toThrow(/no page "nowhere"/);
    await expect(call(db, "link", { page: "board", lane: "review" }, pane)).rejects.toThrow(/--lane review is on Approvals, not Board/);
    await expect(call(db, "link", { item: 999_999 }, pane)).rejects.toThrow(/no item 999999/);
    await expect(call(db, "link", { d: 999_999 }, pane)).rejects.toThrow(/no decision D999999/);
    await expect(call(db, "link", { media: "zz" }, pane)).rejects.toThrow(/sha256/);
  });

  test("a link writes nothing, not even the push journal", async () => {
    const before = db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'view_pushes'").get() as any;
    await call(db, "link", { page: "approvals" }, pane);
    expect((db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'view_pushes'").get() as any).n).toBe(before.n);
  });
});

describe("chaos view", () => {
  test("a push is journaled (who, what, when, which tabs) and changes no board data", async () => {
    const events = () => (db.query("SELECT COUNT(*) AS n FROM events").get() as any).n;
    const n0 = events();
    const out = (await call(db, "view", { page: "approvals", lane: "decide", item: ID }, pane)) as any;
    expect(events()).toBe(n0);
    expect(out.push).toMatchObject({ by: "pane-alpha", tab: "newest", clear: false, label: `Approvals › Decide · item #${ID}`, path: `/approvals?item=${ID}#decide` });
    expect(out.compact).toContain("Undo: chaos view --clear");
    await call(db, "view", { clear: true, tab: "all" }, OWNER);
    const log = (await call(db, "view.log", {}, OWNER)) as any;
    expect(log.pushes.map((p: any) => [p.by, p.tab, p.clear])).toEqual([["owner", "all", true], ["pane-alpha", "newest", false]]);
  });

  test("the live stream carries a push to open tabs as a view event", async () => {
    const ac = new AbortController();
    const res = (await liveHandle(db, new URL("http://x/api/events"), new Request("http://x/api/events", { signal: ac.signal })))!;
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let text = dec.decode((await reader.read()).value);
    expect(text).toContain("event: hello");
    await call(db, "view", { page: "goals", item: ID }, pane);
    const t0 = Date.now();
    while (!text.includes("event: view") && Date.now() - t0 < 3000) text += dec.decode((await reader.read()).value);
    ac.abort();
    const data = JSON.parse(/event: view\ndata: (.+)\n/.exec(text)![1]);
    expect(data).toMatchObject({ by: "pane-alpha", path: `/work/goals?item=${ID}`, view: { page: "goals", item: ID } });
  });
});

test("a stream that connects gets the latest push as a replay, and nothing once a clear followed it", async () => {
  const first = async () => {
    const ac = new AbortController();
    const res = (await liveHandle(db, new URL("http://x/api/events"), new Request("http://x/api/events", { signal: ac.signal })))!;
    const reader = res.body!.getReader(), dec = new TextDecoder();
    let text = "";
    const until = Date.now() + 400; // the hello and a replay are separate chunks
    while (Date.now() < until) {
      const r = await Promise.race([reader.read(), new Promise<null>((ok) => setTimeout(() => ok(null), 100))]);
      if (r?.value) text += dec.decode(r.value);
    }
    ac.abort();
    return text;
  };
  await call(db, "view", { page: "approvals", lane: "grants" }, pane);
  expect(await first()).toMatch(/event: view\ndata: .*"lane":"grants".*"replay":true/);
  await call(db, "view", { clear: true }, pane);
  expect(await first()).not.toContain('"replay":true'); // the clear itself may arrive live; no view is replayed
});

test("the server's page list is the sidebar's (public/nav.js PAGE_META)", () => {
  const nav = readFileSync(`${import.meta.dir}/../public/nav.js`, "utf8");
  const meta = Object.fromEntries([...nav.matchAll(/^  (\w+): \{ path: "([^"]+)", label: "([^"]+)"/gm)].map((m) => [m[1], { path: m[2], label: m[3] }]));
  expect(meta).toEqual(JSON.parse(JSON.stringify(PAGES)));
});
