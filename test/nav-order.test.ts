// The sidebar's order (public/keymap.js, docs/layout.md "The sidebar"): sections and their pages, a saved
// layout made safe, the number keys following the shown pages top to bottom, and moves by one place. The
// same file the browser loads.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import "../public/keymap.js";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";

const K = (globalThis as any).Keymap;
const key = (k: string, mods: Record<string, boolean> = {}) => K.action({ key: k, ...mods });
const flat = (lay: any[]) => lay.flatMap((x) => x.pages).filter((p: string) => K.NUMBERED.includes(p));
afterAll(() => { K.order(K.NUMBERED); K.use({}); });

test("the built-in sections, and the numbered pages in their order (Settings and Map keep , and M)", () => {
  expect(K.layout(null).map((x: any) => [x.id, x.pages])).toEqual([["needs", ["needs"]], ["work", ["goals", "board", "schedules"]], ["fleet", ["compute", "jobs", "stats"]], ["system", ["secrets", "ledger", "settings"]], ["game", ["map"]]]);
  expect(K.NUMBERED).toEqual(["needs", "goals", "board", "schedules", "compute", "jobs", "stats", "secrets", "ledger"]);
});

test("a saved layout is made safe: unknown sections and pages ignored, new ones appended in their built-in place", () => {
  const lay = K.layout({ sections: ["fleet", "retired", "work"], pages: { work: ["schedules", "gone", "goals"], fleet: ["stats"] } });
  expect(lay.map((x: any) => x.id)).toEqual(["fleet", "work", "needs", "system", "game"]);
  expect(lay[0].pages).toEqual(["stats", "compute", "jobs"]);
  expect(lay[1].pages).toEqual(["schedules", "goals", "board"]);
  expect(K.layout(["board", "goals"])[1].pages).toEqual(["board", "goals", "schedules"]); // the old flat list still orders pages
  expect(K.layout("junk").map((x: any) => x.id)).toEqual(["needs", "work", "fleet", "system", "game"]);
});

test("after a reorder, each number key opens the page at that position", () => {
  const lay = K.layout({ sections: ["fleet"], pages: { fleet: ["stats", "compute", "jobs"] } });
  K.order(flat(lay));
  expect(key("1")).toBe("page.stats");
  expect(key("2")).toBe("page.compute");
  expect(key("3")).toBe("page.jobs");
  expect(key("4")).toBe("page.needs");
  expect(K.keyFor("page.settings")).toBe(",");
});

test("a hidden page loses its number and the ones after it close up; N is the count shown", () => {
  K.order(K.NUMBERED.filter((p: string) => p !== "goals"));
  expect(K.keyFor("page.goals")).toBeNull();
  expect(key("2")).toBe("page.board");
  expect(key("7")).toBe("page.secrets");
  expect(key("8")).toBe("page.ledger");
  expect(key("9")).toBeNull();
});

test("an owner's own key for a page still wins over its position", () => {
  K.order(K.NUMBERED);
  K.use({ "page.stats": "S" });
  expect(key("S")).toBe("page.stats");
  expect(key("7")).toBeNull();
  K.use({});
});

test("moves: a page within its section, or its whole section, by one place; never past an end; the keys", () => {
  const lay = K.layout(null);
  expect(K.moveInLayout(lay, "board", -1, false)[1].pages).toEqual(["board", "goals", "schedules"]);
  expect(K.moveInLayout(lay, "goals", -1, false)).toEqual(lay);
  expect(K.moveInLayout(lay, "compute", -1, true).map((x: any) => x.id)).toEqual(["needs", "fleet", "work", "system", "game"]);
  expect(K.toSaved(K.moveInLayout(lay, "compute", 1, false))).toMatchObject({ pages: { fleet: ["jobs", "compute", "stats"] } });
  K.order(K.NUMBERED);
  expect(key("ArrowUp", { altKey: true, shiftKey: true })).toBe("nav.up");
  expect(key("ArrowDown", { ctrlKey: true, altKey: true, shiftKey: true })).toBe("nav.section_down");
  expect(key("b")).toBe("nav.toggle");
});

test("the layout is a setting: saved, read back, refused when malformed, and reset", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-nav-`);
  const db = open(`${dir}/t.db`);
  const UI: Ctx = { actor: "ui", role: "owner" };
  try {
    const v = { sections: ["fleet", "work"], pages: { work: ["board"] } };
    await call(db, "settings.set", { key: "ui.nav_order", value: JSON.stringify(v) }, UI);
    expect(((await call(db, "settings.get", { key: "ui.nav_order" }, UI)) as any).value).toEqual(v);
    await expect(call(db, "settings.set", { key: "ui.nav_order", value: JSON.stringify({ sections: "fleet" }) }, UI)).rejects.toThrow(/sections/);
    await call(db, "settings.reset", { key: "ui.nav_order" }, UI);
    expect(((await call(db, "settings.get", { key: "ui.nav_order" }, UI)) as any).value).toEqual({});
  } finally { closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});

test("where the pages go is a setting: the top bar by default, or the sidebar; anything else is refused", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-navl-`);
  const db = open(`${dir}/t.db`);
  const UI: Ctx = { actor: "ui", role: "owner" };
  try {
    expect(((await call(db, "settings.get", { key: "ui.nav_layout" }, UI)) as any).value).toBe("top");
    await call(db, "settings.set", { key: "ui.nav_layout", value: "sidebar" }, UI);
    expect(((await call(db, "settings.get", { key: "ui.nav_layout" }, UI)) as any).value).toBe("sidebar");
    await expect(call(db, "settings.set", { key: "ui.nav_layout", value: "left" }, UI)).rejects.toThrow();
  } finally { closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});

test("the sidebar's labels are a setting: icons by default, or full names", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-navlb-`);
  const db = open(`${dir}/t.db`);
  const UI: Ctx = { actor: "ui", role: "owner" };
  try {
    expect(((await call(db, "settings.get", { key: "ui.nav_labels" }, UI)) as any).value).toBe("icons");
    await call(db, "settings.set", { key: "ui.nav_labels", value: "full" }, UI);
    expect(((await call(db, "settings.get", { key: "ui.nav_labels" }, UI)) as any).value).toBe("full");
    await expect(call(db, "settings.set", { key: "ui.nav_labels", value: "huge" }, UI)).rejects.toThrow();
  } finally { closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});

test("the top bar is one flat row: a tab dropped across a section boundary moves there, the keys follow, the sidebar's order is kept", () => {
  const side = { sections: ["work", "fleet"], pages: { fleet: ["stats", "compute", "jobs"] } };
  expect(K.topOrder(side)).toEqual(["goals", "board", "schedules", "stats", "compute", "jobs", "needs", "secrets", "ledger", "map"]); // never dragged: the sidebar read flat
  const moved = K.dropInOrder(K.topOrder(side), "jobs", "goals", false); // Fleet's Jobs before Work's Goals
  expect(moved.slice(0, 2)).toEqual(["jobs", "goals"]);
  const saved = K.withTop(side, moved);
  expect(K.topOrder(saved)).toEqual(moved);
  expect(K.layout(saved).map((x: any) => [x.id, x.pages])).toEqual(K.layout(side).map((x: any) => [x.id, x.pages]));
  expect(K.toSaved(K.moveInLayout(K.layout(saved), "board", -1, false), saved).top).toEqual(moved); // a sidebar move keeps the top bar's order
  K.order(K.topOrder(saved).filter((p: string) => K.NUMBERED.includes(p)));
  expect(key("1")).toBe("page.jobs");
  expect(key("2")).toBe("page.goals");
  expect(K.dropInOrder(moved, "jobs", "jobs", true)).toEqual(moved);
  expect(K.dropInOrder(moved, "needs", "map", true).at(-1)).toBe("needs");
  K.order(K.NUMBERED);
});

test("a saved top-bar order is read safely: unknown pages dropped, Settings never a tab, a new page after the one it follows", () => {
  expect(K.topOrder({ top: ["secrets", "gone", "settings", "needs"] })).toEqual(["secrets", "ledger", "map", "needs", "goals", "board", "schedules", "compute", "jobs", "stats"]);
  const o = K.topOrder({ top: ["secrets", "needs", "compute", "stats"] });
  expect(o).not.toContain("settings");
  expect(o.indexOf("secrets")).toBeLessThan(o.indexOf("needs")); // the saved order holds
  expect(o.indexOf("jobs")).toBe(o.indexOf("compute") + 1); // added after the page before it in the built-in order
  expect(K.topOrder(["board", "goals"])).toEqual(K.layout(["board", "goals"]).flatMap((x: any) => x.pages).filter((p: string) => p !== "settings"));
});

test("the top bar's order is saved with the sidebar's and refused when malformed", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-navt-`);
  const db = open(`${dir}/t.db`);
  const UI: Ctx = { actor: "ui", role: "owner" };
  try {
    const v = { sections: ["fleet"], pages: {}, top: ["jobs", "needs"] };
    await call(db, "settings.set", { key: "ui.nav_order", value: JSON.stringify(v) }, UI);
    expect(((await call(db, "settings.get", { key: "ui.nav_order" }, UI)) as any).value).toEqual(v);
    await expect(call(db, "settings.set", { key: "ui.nav_order", value: JSON.stringify({ top: "jobs" }) }, UI)).rejects.toThrow(/top/);
  } finally { closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});
