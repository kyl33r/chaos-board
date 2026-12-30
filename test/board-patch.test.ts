// The Board's cards on a live board (docs/board-glance.md, docs/performance.md "Live updates patch in place"). The page's
// own scripts run in one vm context over a stand-in DOM (test/fake-dom.ts) against a fictional overview:
//   - every card and every row link on the Board is the one mapping's (public/card-routes.js), and nothing throws;
//   - five minutes of the live stream's pushes, on a fake clock, patch the grid's cards in place: the same elements
//     stay on the page (so a card's scroll, focus and an open popover survive), new data shows in them, and a read
//     that changed nothing writes nothing;
//   - the project index, read again every 30 s, redraws the pages only when it changed.
// Fixtures only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { compute, runs } from "../scripts/media/resources-world";
import { El, fakeClock, fakeDocument } from "./fake-dom";

const root = `${import.meta.dir}/..`;
const src = (f: string) => readFileSync(`${root}/${f}`, "utf8");
const NOW = Math.floor(Date.now() / 1000);

/** The overview answer the page reads (GET /api/overview), every source fictional; `goal` names the one open goal. */
function overview(o: { goal?: string; probeAt?: number } = {}) {
  const c = compute();
  if (o.probeAt) for (const r of (c as any).reads ?? []) r.at = o.probeAt; // a probe's time moves on every read
  return {
    mark: `m${o.probeAt ?? 0}${o.goal ?? ""}`, at: NOW, known: ["compute", "runs", "failed", "active", "goals", "schedules", "review", "selfgrants", "grants", "secrets", "health", "spend", "spend7"], pending: [], stale: [],
    sources: {
      compute: c, runs: runs(), failed: { runs: [] },
      active: { rows: [{ id: 7, at: NOW - 300, title: "docs-bot: rewrite the guide", by: "docs-bot", age_s: 300, status: "in progress" }], stale_h: 4, count: 1, stale: 0 },
      goals: { goals: [{ id: 11, title: o.goal ?? "Ship the radar tiles", status: "open", progress: { done: 1, total: 3 }, steps: [] }] },
      schedules: { schedules: [{ key: "s1", name: "nightly tiles", origin: "ours", where: "build-1", words: "every day at 02:00", next_at: NOW + 3600, first_seen: NOW - 100, enabled: true }] },
      review: { count: 2, goals: { 11: 2 } }, selfgrants: { rows: [], since_review: 0 },
      grants: { grants: [] }, secrets: { secrets: [] }, health: { ok: true, service: "service", started_at: NOW - 60 },
      spend: { usage: { rows: [{ name: "radar tiles", id: 48, spend_usd: 3.2, weighted: 2_000_000 }], total: { weighted: 2_000_000 } }, sparklines: [] },
      spend7: { usage: { rows: [{ name: "radar tiles", id: 48, spend_usd: 9.5, weighted: 6_000_000 }], total: { weighted: 6_000_000 } }, sparklines: [] },
    },
  };
}
/** The Board's state as the page holds it (S in app.js): one needs-you item, for Your moves. */
const BOARD = { focus: [{ id: 1, name: "Work", items: [{ id: 21, n: 1, title: "Approve the tile budget", needs_you: true, ask: "say go", updated_at: NOW - 60 }], panes: [] }], parked: [], inbox: { id: 2, name: "Inbox", items: [], panes: [] } };
/** The built-in cards as the server seeds them (cards.ts), from the kinds layout-core.js declares. */
function seedCards(ctx: any) {
  return ctx.LayoutCore.KINDS.filter((k: any) => k.builtin && !k.per && k.kind !== "panes").map((k: any, i: number) =>
    ({ id: i + 1, key: k.kind, kind: k.kind, title: k.title, x: k.at.x, y: k.at.y, w: k.size.w, h: k.size.h, min: k.min, max: k.max, builtin: true, updated_at: NOW }));
}

/** The page's scripts at `path`, after their first read. `answer` is what /api/overview says, read by read. */
async function pageAt(path: string, o: { grid?: boolean; answer?: (n: number) => unknown } = {}) {
  const document = fakeDocument(["glance", "toast", "top", "customize-btn"]);
  const glance = document.getElementById("glance");
  const clock = fakeClock();
  const errors: string[] = [];
  let reads = 0;
  const fetch = async (u: string) => {
    const url = String(u);
    const json = url.startsWith("/api/overview") ? (o.answer ?? (() => overview()))(reads++) : url.startsWith("/api/ops") ? { ops: [] } : null;
    return json ? new Response(JSON.stringify(json), { headers: { "content-type": "application/json" } }) : new Response("{}", { status: 404 });
  };
  const ctx: any = vm.createContext({
    document, fetch, Response, URLSearchParams, URL, console, Date: clock.Date, Math, JSON, Promise, Map, Set, Object, Array, Number, String, Intl, Error,
    location: { pathname: path, search: "", hash: "", href: path, origin: "http://board.test" },
    navigator: {}, innerWidth: 1600, scrollX: 0, scrollY: 0, CSS: { escape: (s: string) => s }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    addEventListener() {}, removeEventListener() {},
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    SETTINGS: {}, S: BOARD, currentPage: () => "board", toast() {}, op: async () => ({ ok: false }),
    BoardTables: { card: () => null },
  });
  ctx.globalThis = ctx;
  const run = (f: string, code = src(f)) => { try { vm.runInContext(code, ctx, { filename: f }); } catch (e) { errors.push(`${f}: ${(e as Error).message}`); } };
  run("public/morph.js");
  run("public/app.js", /^function h\(tag[\s\S]*?\n}\n/m.exec(src("public/app.js"))![0]); // app.js's own element builder
  for (const f of ["route.js", "card-routes.js", "machines.js", "glance-core.js", "layout-core.js"]) run(`public/${f}`);
  if (o.grid) {
    // GridStack's part the Board's grid calls: its items are the grid element's children.
    ctx.GridStack = { init: (_: unknown, el: El) => ({ getGridItems: () => el.children.filter((c) => c.classList.contains("grid-stack-item")), on() {}, destroy() {}, removeWidget() {}, makeWidget() {} }) };
    ctx.PageState = { set() {}, seed: { layouts: { user: null, cards: seedCards(ctx), layouts: {}, presets: [] } } };
    run("public/layout.js");
  } else ctx.PageState = { set() {}, seed: {} };
  for (const f of ["cleanup-page.js", "glance.js"]) run(`public/${f}`);
  try { await ctx.Glance.tick(true); } catch (e) { errors.push(`tick: ${(e as Error).message}`); }
  return { glance, errors, ctx, clock, document, reads: () => reads };
}
const find = (n: any, f: (e: El) => boolean): El | null => {
  if (!(n instanceof El)) return null;
  if (f(n)) return n;
  for (const c of n.children) { const r = find(c, f); if (r) return r; }
  return null;
};
const card = (g: El, id: string) => find(g, (e) => e.getAttribute("data-widget") === id);

describe("the Board's doors", () => {
  test("every built-in card opens the page the mapping names, and every row link in it is the mapping's", async () => {
    const p = await pageAt("/work/board", { grid: true });
    expect(p.errors).toEqual([]);
    const R = p.ctx.CardRoutes;
    for (const key of R.CARDS.filter((k: string) => k !== "panes")) { // Panes draws only on a board with `chaos panes audit`
      const el = card(p.glance, key);
      expect(el, key).not.toBeNull();
      const want = key === "health" ? el!.getAttribute("data-card") : R.card(key);
      expect(el!.getAttribute("data-card"), key).toBe(want);
      expect(want!.startsWith("/work/board/") && !want!.startsWith("/work/board/t/"), key).toBe(false); // never a card-only path
    }
    // Rows: a machine chip, a move, a goal, a spend row, a schedule, a goal's rows to review.
    const hrefs = (n: any, out: string[] = []): string[] => { if (n instanceof El) { if (n.tag === "a" && n.getAttribute("href")) out.push(n.getAttribute("href")!); n.children.forEach((c) => hrefs(c, out)); } return out; };
    const all = new Set(R.CARDS.flatMap((k: string) => hrefs(card(p.glance, k))));
    for (const want of ["/fleet/resources?m=", "/work/item/21", "/work/goals#g-11", "/fleet/spend?item=48", "/work/schedules?item=s1", "/work/goals#g-11-ledger"])
      expect([...all].some((x) => x.startsWith(want)), want).toBe(true);
    expect([...all].filter((x) => x === "#" || /^\/work\/board\/(?!t\/)[a-z]+/.test(x))).toEqual([]);
  });
});

describe("live updates patch the Board in place", () => {
  test("five minutes of pushes keep every card's element; new data shows in it; an unchanged read writes nothing", async () => {
    // The server pushes `overview` about every 1.5 s (a probe's time moves on each read); at 2 minutes a goal is renamed.
    let renamed = false;
    const p = await pageAt("/work/board", { grid: true, answer: () => overview({ probeAt: Date.now(), goal: renamed ? "Ship the radar tiles v2" : undefined }) });
    expect(p.errors).toEqual([]);
    const grid = find(p.glance, (e) => e.classList.contains("grid-stack"))!;
    expect(grid).not.toBeNull(); // the grid draws the cards
    const ids = ["compute", "moves", "running", "goals", "spend", "schedules", "review", "health"];
    const before = new Map(ids.map((id) => [id, card(p.glance, id)]));
    for (const [id, el] of before) expect(el, id).not.toBeNull();
    // What a person has open: a machine chip (hovered, or focused), and the goals card scrolled.
    const chip = find(before.get("compute")!, (e) => e.classList.contains("gachip"))!;
    before.get("goals")!.scrollTop = 120;
    let writes = 0;
    const count = (n: El) => { const ins = n.insertBefore.bind(n); n.insertBefore = (a: any, b: any) => { writes++; return ins(a, b); }; for (const c of n.children) count(c); };
    const reads0 = p.reads();
    for (let s = 0; s < 300; s += 1.5) {
      if (s >= 120) renamed = true;
      p.document.dispatchEvent({ type: "live:overview" });
      await p.clock.advance(1500);
      if (s === 60) count(p.glance); // from here on, count every node the page puts in
    }
    expect(p.reads() - reads0).toBeGreaterThan(150); // the pushes were read
    expect(p.errors).toEqual([]);
    for (const [id, el] of before) { expect(card(p.glance, id), id).toBe(el); expect(el!.isConnected, id).toBe(true); }
    expect(chip.isConnected).toBe(true);
    expect(before.get("goals")!.scrollTop).toBe(120);
    expect(before.get("goals")!.textContent).toContain("Ship the radar tiles v2"); // the rename patched into the same card
    expect(writes).toBeLessThan(10); // only the renamed goal's text, not 15 cards every push
  });
});

describe("a form control in a patched page", () => {
  test("follows the build (tick every row ticks a box the person unticked), except the control the person is in", () => {
    const document = fakeDocument(["root"]);
    const ctx: any = vm.createContext({ document });
    ctx.globalThis = ctx;
    vm.runInContext(src("public/morph.js"), ctx);
    vm.runInContext(/^function h\(tag[\s\S]*?\n}\n/m.exec(src("public/app.js"))![0], ctx);
    const root = document.getElementById("root"), box = (on: boolean, id: string) => ctx.h("input", { type: "checkbox", id, checked: on });
    ctx.Morph.children(root, [box(true, "a"), box(true, "b")]);
    const [a, b] = root.children;
    a.checked = false; b.checked = false; // the person unticks both, then is still in b
    document.activeElement = b;
    ctx.Morph.children(root, [box(true, "a"), box(true, "b")]); // "tick every row" redraws them ticked
    expect([root.children[0], root.children[1]]).toEqual([a, b]); // the same nodes
    expect([a.checked, b.checked]).toEqual([true, false]);
  });
});

describe("the project index", () => {
  test("read again every 30 s, it redraws the pages only when it changed", () => {
    const calls: string[] = [];
    const ctx: any = vm.createContext({ console, URL, URLSearchParams, JSON, Map, Set, location: { search: "", href: "http://board.test/work/board" }, history: { state: null, replaceState() {} },
      localStorage: { getItem: () => null, setItem() {} }, document: { getElementById: () => null, activeElement: null, addEventListener() {} }, fetch: async () => new Response("{}"), currentPage: () => "board" });
    ctx.globalThis = ctx;
    vm.runInContext(src("filter/core.js"), ctx);
    vm.runInContext(src("public/filterbar.js"), ctx);
    ctx.Filter.subscribe("board", () => calls.push("board"));
    const index = { items: { 21: ["alpha"] }, panes: {}, names: { alpha: "Alpha" } };
    for (let i = 0; i < 10; i++) ctx.Filter.projectsLoaded(JSON.parse(JSON.stringify(index)));
    expect(calls.length).toBe(1);
    ctx.Filter.projectsLoaded({ ...index, items: { 21: ["alpha"], 22: ["alpha"] } });
    expect(calls.length).toBe(2);
  });
});
