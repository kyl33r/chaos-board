// A view pushed from the CLI, in a tab (public/view.js, docs/views.md): consent decides whether the tab moves.
// The script runs in a bare context with the few page globals it calls, recorded.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function tab(opts: { follow?: boolean; newest?: boolean } = {}) {
  const body: any[] = [];
  const calls: string[] = [];
  const mk = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };
  const session = mk(), local = mk();
  if (opts.follow) session.setItem("chaos-follow-views", "1");
  const el = (tag: string, attrs: any, ...kids: any[]) => { const e: any = { tag, attrs, kids, remove: () => body.splice(body.indexOf(e), 1) }; return e; };
  const ctx: any = {
    sessionStorage: session, localStorage: local, h: el, performance: { timeOrigin: Date.now() }, addEventListener() {}, setTimeout,
    document: { addEventListener() {}, body: { append: (e: any) => body.push(e) }, querySelectorAll: () => [], querySelector: () => null, getElementById: () => null, hidden: false },
    location: { origin: "http://x", href: "http://x/work/board", search: "", hash: "" },
    history: { state: null, replaceState() {} }, URL,
    currentPage: () => "board", showPage: (p: string) => calls.push(`page ${p}`), toast: (t: string) => calls.push(`toast ${t}`),
    Filter: { setScope: (p: string[]) => calls.push(`scope ${p}`), setFilter: (f: string) => calls.push(`filter ${f}`) },
  };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(`${import.meta.dir}/../public/view.js`, "utf8"), ctx);
  if (opts.newest === false) local.setItem("chaos-tab-newest", "another-tab");
  return { View: ctx.View, body, calls };
}
const pushed = (id: number, extra: Record<string, unknown> = {}) => ({
  id, at: 0, by: "pane-alpha", tab: "newest", clear: false, label: "Approvals › Review", path: "/approvals#review",
  view: { page: "approvals", project: ["alpha"], filter: null, item: null, lane: null, decision: null, media: null, jump: null }, ...extra,
});
const bannerText = (b: any): string => (b?.kids ?? []).map((k: any) => (typeof k === "string" ? k : bannerText(k))).join("");

describe("a pushed view in a tab", () => {
  test("Follow agent views off (the default): a banner with Go, and nothing moves", () => {
    const t = tab();
    t.View.receive(pushed(1));
    expect(t.calls).toEqual([]);
    expect(t.body).toHaveLength(1);
    expect(bannerText(t.body[0])).toContain("pane-alpha suggests: Approvals › Review");
    expect(bannerText(t.body[0])).toContain("Go");
  });

  test("Follow on in this tab: the tab switches page and scope; no banner", () => {
    const t = tab({ follow: true });
    t.View.receive(pushed(1));
    expect(t.calls.slice(0, 2)).toEqual(["page approvals", "scope alpha"]);
    expect(t.body.filter((e) => e.attrs?.class === "view-banner")).toEqual([]);
  });

  test("--tab newest skips a tab used less recently; --tab all reaches it; --clear drops the banner", () => {
    const t = tab({ newest: false });
    t.View.receive(pushed(1));
    expect(t.body).toHaveLength(0);
    t.View.receive(pushed(2, { tab: "all" }));
    expect(t.body).toHaveLength(1);
    t.View.receive(pushed(3, { tab: "all", clear: true, view: null }));
    expect(t.body).toHaveLength(0);
  });

  test("the same push relayed twice (own stream and another tab's relay) shows once", () => {
    const t = tab();
    t.View.receive(pushed(5));
    t.body.length = 0;
    t.View.receive(pushed(5));
    expect(t.body).toHaveLength(0);
  });

  test("a replay (the stream just connected) counts only if it was pushed while this page loaded, not before a reload", () => {
    const t = tab();
    t.View.receive(pushed(7, { replay: true, at: Math.floor(Date.now() / 1000) - 60 }));
    expect(t.body).toHaveLength(0);
    t.View.receive(pushed(8, { replay: true, at: Math.floor(Date.now() / 1000) }));
    expect(t.body).toHaveLength(1);
  });
});
