// Page state (docs/layout.md, "Page state"): a list setting edited in two windows keeps both edits (PageState.update
// works its value out again from the server's just before it saves), and a preview board keeps what the viewer arranges
// (display settings, the layouts) in its own copy while it still refuses every other write. Fixtures only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { readOnlyOp } from "../server";

const src = readFileSync(`${import.meta.dir}/../public/uistate.js`, "utf8");

/** A window: the page's PageState over a shared settings store (the server), seeded with what the store held at load. */
function tab(store: Map<string, unknown>) {
  const seed = { settings: [{ key: "page.sidebar.folded", value: store.get("page.sidebar.folded"), kind: "string[]", default: [] }] };
  const op = async (name: string, a: any) => {
    if (name === "settings.get") return { ok: true, result: { key: a.key, value: structuredClone(store.get(a.key)) } };
    if (name === "settings.set") { store.set(a.key, JSON.parse(a.value)); return { ok: true, result: { key: a.key, value: structuredClone(store.get(a.key)) } }; }
    return { ok: false, error: "no" };
  };
  const ctx: any = vm.createContext({ JSON, console, Promise, CustomEvent: class { constructor(public type: string, public init: unknown) {} }, op, addEventListener() {},
    document: { getElementById: () => ({ textContent: JSON.stringify(seed) }), dispatchEvent() {} } });
  ctx.globalThis = ctx;
  vm.runInContext(src, ctx);
  return ctx.PageState;
}
const fold = (id: string) => (l: string[] = []) => [...l.filter((x) => x !== id), id];

describe("page state", () => {
  test("two windows folding sections of one list each keep their fold", async () => {
    const store = new Map<string, unknown>([["page.sidebar.folded", []]]);
    const a = tab(store), b = tab(store); // both loaded with no folds
    await a.update("page.sidebar.folded", fold("fleet"));
    await b.update("page.sidebar.folded", fold("system")); // b's page still holds [] from its load
    expect(store.get("page.sidebar.folded")).toEqual(["fleet", "system"]);
    expect(b.get("page.sidebar.folded")).toEqual(["fleet", "system"]); // b shows what was saved
  });
  test("a preview keeps the viewer's display settings and layouts, and refuses every other write", async () => {
    const req = (body: unknown, path = "/api/op", method = "POST") => new Request(`http://board.test${path}`, { method, body: JSON.stringify(body) });
    expect(await readOnlyOp(req({ op: "settings.set", args: { key: "page.sidebar.folded", value: "[]" } }))).toBe(true);
    expect(await readOnlyOp(req({ op: "settings.set", args: { key: "ui.theme", value: "dark" } }))).toBe(true);
    expect(await readOnlyOp(req({ op: "settings.reset", args: { key: "page.next.open" } }))).toBe(true);
    expect(await readOnlyOp(req({ placements: [] }, "/api/layouts", "PUT"))).toBe(true);
    expect(await readOnlyOp(req({ op: "settings.list", args: {} }))).toBe(true);
    expect(await readOnlyOp(req({ op: "settings.set", args: { key: "agents.tokens", value: "off" } }))).toBe(false);
    expect(await readOnlyOp(req({ op: "settings.reset", args: {} }))).toBe(false); // every setting at once is not page state
    expect(await readOnlyOp(req({ op: "item.add", args: { table: "Work", title: "x" } }))).toBe(false);
  });
});
