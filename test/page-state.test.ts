// Page state (docs/layout.md, "Page state"): the served page carries every setting and the Board's layouts, so the
// first paint is final, and the next page served after a save carries the new value. PageState (public/uistate.js)
// is the one client store: a change shows at once, a refused save puts the old value back with a toast, and a refresh
// tells listeners only about what changed.
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { run, tempBoard, CLI, ROOT } from "./helpers";

const board = tempBoard();
const spawned: { kill(): void }[] = [];
afterAll(() => { for (const p of spawned) try { p.kill(); } catch {} board.cleanup(); });
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
async function serve() {
  const port = freePort();
  const p = Bun.spawn(["bun", CLI, "serve", "--port", String(port)], { env: { ...board.env, CHAOS_PARENT_PID: String(process.pid) }, stdout: "ignore", stderr: "ignore" });
  spawned.push(p);
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/state`)).ok) return `http://127.0.0.1:${port}`; } catch {}
    await Bun.sleep(100);
  }
  throw new Error("server did not start");
}
const SEED = /<script id="page-seed" type="application\/json">([\s\S]*?)<\/script>/;

describe("the served page", () => {
  test("carries every saved setting and the Board's layouts before any page script, and the next page carries a new save", async () => {
    const order = { top: ["stats", "approvals", "goals"] };
    await run(board.env, ["settings", "set", "ui.nav_order", JSON.stringify(order)]);
    await run(board.env, ["settings", "set", "board.default_filter", "</script><script>alert(1)</script>"]);
    await run(board.env, ["game", "on"]);
    await run(board.env, ["item", "add", "Work", "Alpha", "--kind", "goal", "--key", "domain:alpha"]);
    const base = await serve();
    const res = await fetch(`${base}/work/goals`);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const html = await res.text();
    const m = SEED.exec(html)!;
    expect(m).not.toBeNull();
    expect(m[1]).not.toContain("<"); // nothing in a value can close the tag
    const seed = JSON.parse(m[1]);
    const val = (k: string) => seed.settings.find((s: any) => s.key === k)?.value;
    expect(val("ui.nav_order")).toEqual(order);
    expect(val("board.default_filter")).toBe("</script><script>alert(1)</script>");
    expect(seed.settings.find((s: any) => s.key === "page.sidebar.folded")).toMatchObject({ value: [], kind: "string[]", default: [] });
    expect(seed.layouts.user).toBe("owner");
    expect(seed.layouts.cards.length).toBeGreaterThan(0);
    expect(seed.projects.projects.map((p: any) => p.id)).toEqual(["alpha"]); // the scope row draws with the page
    expect(seed.game.state.on).toBe(true);
    expect(html.indexOf('id="page-seed"')).toBeLessThan(html.indexOf("<script src="));
    expect(html).toContain("<body>"); // game mode on: the Map tab shows from the first paint

    await run(board.env, ["settings", "set", "page.sidebar.folded", '["work"]']);
    await run(board.env, ["game", "off"]);
    const next = await (await fetch(`${base}/`)).text();
    expect(JSON.parse(SEED.exec(next)![1]).settings.find((s: any) => s.key === "page.sidebar.folded").value).toEqual(["work"]);
    expect(next).toContain('<body class="no-game">');
  }, 30_000);
});

/** public/uistate.js in a page of its own: a seed, a stub op (the board's answers) and toasts recorded. */
function page(rows: object[], answer: (name: string, args: any) => any, stored: Record<string, string> = {}) {
  const events: string[][] = [], toasts: string[] = [], calls: any[] = [];
  const listeners: Record<string, (() => void)[]> = {};
  const ctx: any = {
    document: {
      getElementById: (id: string) => (id === "page-seed" ? { textContent: JSON.stringify({ settings: rows, layouts: { cards: [1] } }) } : null),
      dispatchEvent: (e: any) => events.push(e.detail.keys),
    },
    CustomEvent: class { constructor(public type: string, o: any) { Object.assign(this, o); } },
    addEventListener: (t: string, f: () => void) => (listeners[t] ??= []).push(f),
    op: async (name: string, args: any) => { calls.push([name, args]); return answer(name, args); },
    toast: (m: string) => toasts.push(m),
    localStorage: Object.assign(Object.create({ getItem: (k: string) => stored[k] ?? null, removeItem: (k: string) => delete stored[k] }), stored),
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(`${ROOT}/public/uistate.js`, "utf8"), ctx);
  return { S: ctx.PageState, events, toasts, calls, stored, fire: (t: string) => listeners[t]?.forEach((f) => f()) };
}
const ROWS = [
  { key: "ui.nav_labels", value: "icons", kind: "enum", default: "icons" },
  { key: "page.sidebar.folded", value: ["fleet"], kind: "string[]", default: [] },
];
const ok = (_: string, a: any) => ({ ok: true, result: { key: a.key, value: a.value?.startsWith?.("[") ? JSON.parse(a.value) : a.value } });

describe("PageState", () => {
  test("reads the seed synchronously", () => {
    const { S } = page(ROWS, ok);
    expect(S.get("page.sidebar.folded")).toEqual(["fleet"]);
    expect(S.seed.layouts).toEqual({ cards: [1] });
  });

  test("a change shows before the save answers, and is saved through settings.set", async () => {
    // The board holds what the page was seeded with; update reads it again just before it saves (test/page-state-writes.test.ts).
    const { S, events, calls } = page(ROWS, (name, a) => (name === "settings.get" ? { ok: true, result: { key: a.key, value: ["fleet"] } } : ok(name, a)));
    const saving = S.update("page.sidebar.folded", (l: string[]) => [...l, "work"]);
    expect(S.get("page.sidebar.folded")).toEqual(["fleet", "work"]);
    expect(events).toEqual([["page.sidebar.folded"]]);
    expect((await saving).ok).toBe(true);
    expect(calls).toEqual([["settings.get", { key: "page.sidebar.folded" }], ["settings.set", { key: "page.sidebar.folded", value: '["fleet","work"]' }]]);
    expect(events.length).toBe(1); // the answer matched what was shown: no second redraw
  });

  test("a refused save puts the old value back and says why", async () => {
    const { S, events, toasts } = page(ROWS, () => ({ ok: false, error: "offline" }));
    const r = await S.set("ui.nav_labels", "full", { what: "the sidebar labels" });
    expect(r.ok).toBe(false);
    expect(S.get("ui.nav_labels")).toBe("icons");
    expect(events).toEqual([["ui.nav_labels"], ["ui.nav_labels"]]);
    expect(toasts).toEqual(["couldn't save the sidebar labels: offline"]);
  });

  test("a newer change wins over an older save that fails", async () => {
    let n = 0;
    const { S } = page(ROWS, (name, a) => (++n === 1 ? { ok: false, error: "busy" } : ok(name, a)));
    const first = S.set("ui.nav_labels", "full", { quiet: true });
    const second = S.set("ui.nav_labels", "icons");
    await Promise.all([first, second]);
    expect(S.get("ui.nav_labels")).toBe("icons");
  });

  test("setting the value it already has saves nothing; \"\" resets to the default", async () => {
    const { S, calls } = page(ROWS, (name) => (name === "settings.reset" ? { ok: true, result: { reset: ["page.sidebar.folded"] } } : { ok: false, error: "unexpected" }));
    expect((await S.set("ui.nav_labels", "icons")).ok).toBe(true);
    await S.set("page.sidebar.folded", "");
    expect(calls).toEqual([["settings.reset", { key: "page.sidebar.folded" }]]);
    expect(S.get("page.sidebar.folded")).toEqual([]);
  });

  test("a refresh tells listeners only about what changed", () => {
    const { S, events } = page(ROWS, ok);
    S.refresh(ROWS);
    expect(events).toEqual([]);
    S.refresh([ROWS[0], { ...ROWS[1], value: [] }]);
    expect(events).toEqual([["page.sidebar.folded"]]);
  });

  test("page state this browser kept is adopted once where the setting is still its default, then dropped", async () => {
    const rows = [...ROWS, { key: "page.next.open", value: [], kind: "string[]", default: [] }, { key: "page.spend.by", value: "item", kind: "enum", default: "pane" }];
    const stored = { "chaos.sidebar.folded": '["work"]', "chaos.next.open.alpha": "1", "stats.by": "table", "ui-prefs": "{}", "theme": "dark" };
    const p = page([{ ...rows[0] }, { ...rows[1], value: [] }, rows[2], rows[3]], ok, stored);
    p.fire("DOMContentLoaded");
    await Bun.sleep(0);
    expect(p.S.get("page.sidebar.folded")).toEqual(["work"]);
    expect(p.S.get("page.next.open")).toEqual(["alpha"]);
    expect(p.S.get("page.spend.by")).toBe("item"); // already chosen on the board: the browser's copy doesn't win
    expect(Object.keys(p.stored)).toEqual([]);
  });
});
