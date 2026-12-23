// The nav's page order (public/keymap.js, docs/layout.md "Page tabs"): a stored order made safe, the number
// keys following the shown tabs left to right, and a move by one place. The same file the browser loads.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import "../public/keymap.js";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";

const K = (globalThis as any).Keymap;
const key = (k: string, mods: Record<string, boolean> = {}) => K.action({ key: k, ...mods });
afterAll(() => { K.order(K.NUMBERED); K.use({}); });

test("a stored order is made safe: unknown pages ignored, duplicates dropped, new pages appended", () => {
  expect(K.pageOrder(["compute", "retired-page", "board", "compute"])).toEqual(["compute", "board", "goals", "stats", "secrets", "needs", "schedules"]);
  expect(K.pageOrder(null)).toEqual(K.NUMBERED);
  expect(K.pageOrder("not a list")).toEqual(K.NUMBERED);
});

test("after a reorder, each number key opens the page at that position", () => {
  const order = K.pageOrder(["compute", "board"]);
  K.order(order);
  expect(key("1")).toBe("page.compute");
  expect(key("2")).toBe("page.board");
  expect(key("3")).toBe("page.goals");
  expect(K.keyFor("page.compute")).toBe("1");
});

test("a hidden page loses its number and the ones after it close up; N is the count shown", () => {
  K.order(K.NUMBERED.filter((p: string) => p !== "secrets"));
  expect(K.keyFor("page.secrets")).toBeNull();
  expect(key("5")).toBe("page.needs");
  expect(key("6")).toBe("page.schedules");
  expect(key("7")).toBeNull();
});

test("an owner's own key for a page still wins over its position", () => {
  K.order(K.NUMBERED);
  K.use({ "page.stats": "S" });
  expect(key("S")).toBe("page.stats");
  expect(key("4")).toBeNull();
  K.use({});
});

test("move left and right by one place; nothing moves past either end; the keys are Alt+Shift+arrows", () => {
  expect(K.movePage(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
  expect(K.movePage(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
  K.order(K.NUMBERED);
  expect(key("ArrowLeft", { altKey: true, shiftKey: true })).toBe("nav.left");
  expect(key("ArrowRight", { altKey: true, shiftKey: true })).toBe("nav.right");
});

test("the order is a setting: saved, read back, and reset", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-nav-`);
  const db = open(`${dir}/t.db`);
  const UI: Ctx = { actor: "ui", role: "owner" };
  try {
    await call(db, "settings.set", { key: "ui.nav_order", value: JSON.stringify(["needs", "board"]) }, UI);
    expect(((await call(db, "settings.get", { key: "ui.nav_order" }, UI)) as any).value).toEqual(["needs", "board"]);
    await call(db, "settings.reset", { key: "ui.nav_order" }, UI);
    expect(((await call(db, "settings.get", { key: "ui.nav_order" }, UI)) as any).value).toEqual([]);
  } finally { closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});
