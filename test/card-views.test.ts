// Every built-in card on the Board opens its own view with its data (docs/board-glance.md, "Card views"). The page's
// own scripts run in one vm context over a stand-in DOM (test/fake-dom.ts) at /work/board/<card>, against a fictional
// overview: each view must draw its own frame (not the overview's cards, not a placeholder) and throw nothing. A name
// the views' context handed over after its helper was removed threw on every view, so every card opened an empty
// Board. A real browser runs the same check cold and warm: scripts/card-views-e2e.ts. Fixtures only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { compute, runs } from "../scripts/media/resources-world";
import { El, fakeClock, fakeDocument } from "./fake-dom";

const root = `${import.meta.dir}/..`;
const src = (f: string) => readFileSync(`${root}/${f}`, "utf8");
const NOW = Math.floor(Date.now() / 1000);

/** The overview answer the page reads (GET /api/overview), every source fictional. */
function overview() {
  return {
    mark: "m1", at: NOW, known: ["compute", "runs", "failed", "active", "goals", "schedules", "review", "selfgrants", "grants", "secrets", "health", "spend", "spend7"], pending: [], stale: [],
    sources: {
      compute: compute(), runs: runs(), failed: { runs: [] },
      active: { rows: [{ id: 7, at: NOW - 300, title: "docs-bot: rewrite the guide", by: "docs-bot", age_s: 300, status: "in progress" }], stale_h: 4, count: 1, stale: 0 },
      goals: { goals: [{ id: 11, title: "Ship the radar tiles", status: "open", progress: { done: 1, total: 3 }, steps: [] }] },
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
/** The page's scripts at `path`, after their first read. */
async function pageAt(path: string) {
  const document = fakeDocument(["glance", "toast", "top", "customize-btn"]);
  const glance = document.getElementById("glance");
  const clock = fakeClock();
  const errors: string[] = [];
  const fetch = async (u: string) => {
    const url = String(u);
    const json = url.startsWith("/api/overview") ? overview() : url.startsWith("/api/ops") ? { ops: [] } : null;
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
  run("public/app.js", /^function h\(tag[\s\S]*?\n}\n/m.exec(src("public/app.js"))![0]); // app.js's own element builder
  for (const f of ["route.js", "machines.js", "glance-core.js"]) run(`public/${f}`);
  ctx.PageState = { set() {}, seed: {} };
  for (const f of ["cardviews.js", "glance.js"]) run(`public/${f}`);
  try { await ctx.Glance.tick(true); } catch (e) { errors.push(`tick: ${(e as Error).message}`); }
  return { glance, errors };
}
const find = (n: any, f: (e: El) => boolean): El | null => {
  if (!(n instanceof El)) return null;
  if (f(n)) return n;
  for (const c of n.children) { const r = find(c, f); if (r) return r; }
  return null;
};

const VIEWS: Record<string, string> = { compute: "build-1", moves: "Approve the tile budget", running: "e2e web", goals: "Ship the radar tiles", spend: "radar tiles", schedules: "nightly tiles", review: "2", health: "Board service" };

describe("each built-in card opens its own view with its data", () => {
  test("every card Route knows has a case here", () => {
    const ctx = vm.createContext({}); vm.runInContext(src("public/route.js"), ctx);
    expect(Object.keys((ctx as any).Route.CARDS).sort()).toEqual(Object.keys(VIEWS).sort());
  });
  for (const [view, shows] of Object.entries(VIEWS)) {
    test(`/work/board/${view}: its own frame, its data, nothing thrown`, async () => {
      const { glance, errors } = await pageAt(`/work/board/${view}`);
      expect(errors).toEqual([]);
      const frame = find(glance, (e) => e.tag === "section" && e.classList.contains("cv"));
      expect(frame).not.toBeNull(); // the card's view, not the overview's cards
      expect(find(glance, (e) => e.hasAttribute("data-widget"))).toBeNull();
      expect(frame!.textContent).toContain(shows);
      expect(frame!.textContent).not.toMatch(/reading (machines|usage|schedules)…/);
    });
  }
});
