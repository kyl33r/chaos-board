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
  expect(K.layout(null).map((x: any) => [x.id, x.pages])).toEqual([["approvals", ["approvals"]], ["work", ["goals", "board", "schedules"]], ["fleet", ["fleet", "compute", "jobs", "stats"]], ["system", ["secrets", "settings"]], ["game", ["map"]]]);
  expect(K.NUMBERED).toEqual(["approvals", "goals", "board", "schedules", "fleet", "compute", "jobs", "stats", "secrets"]);
});

test("a saved layout is made safe: unknown sections and pages ignored, new ones appended in their built-in place", () => {
  const lay = K.layout({ sections: ["fleet", "retired", "work"], pages: { work: ["schedules", "gone", "goals"], fleet: ["stats"] } });
  expect(lay.map((x: any) => x.id)).toEqual(["fleet", "work", "approvals", "system", "game"]);
  expect(lay[0].pages).toEqual(["stats", "fleet", "compute", "jobs"]);
  expect(lay[1].pages).toEqual(["schedules", "goals", "board"]);
  expect(K.layout(["board", "goals"])[1].pages).toEqual(["board", "goals", "schedules"]); // the old flat list still orders pages
  expect(K.layout("junk").map((x: any) => x.id)).toEqual(["approvals", "work", "fleet", "system", "game"]);
});

test("after a reorder, each number key opens the page at that position", () => {
  const lay = K.layout({ sections: ["fleet"], pages: { fleet: ["stats", "compute", "jobs"] } });
  K.order(flat(lay));
  expect(key("1")).toBe("page.stats");
  expect(key("2")).toBe("page.compute");
  expect(key("3")).toBe("page.jobs");
  expect(key("4")).toBe("page.fleet");
  expect(key("5")).toBe("page.approvals");
  expect(K.keyFor("page.settings")).toBe(",");
});

test("a hidden page loses its number and the ones after it close up; N is the count shown", () => {
  K.order(K.NUMBERED.filter((p: string) => p !== "goals"));
  expect(K.keyFor("page.goals")).toBeNull();
  expect(key("2")).toBe("page.board");
  expect(key("8")).toBe("page.secrets");
  expect(key("9")).toBeNull();
});

test("an owner's own key for a page still wins over its position", () => {
  K.order(K.NUMBERED);
  K.use({ "page.stats": "S" });
  expect(key("S")).toBe("page.stats");
  expect(key("8")).toBeNull();
  K.use({});
});

test("moves: a page within its section, or its whole section, by one place; never past an end; the keys", () => {
  const lay = K.layout(null);
  expect(K.moveInLayout(lay, "board", -1, false)[1].pages).toEqual(["board", "goals", "schedules"]);
  expect(K.moveInLayout(lay, "goals", -1, false)).toEqual(lay);
  expect(K.moveInLayout(lay, "compute", -1, true).map((x: any) => x.id)).toEqual(["approvals", "fleet", "work", "system", "game"]);
  expect(K.toSaved(K.moveInLayout(lay, "compute", 1, false))).toMatchObject({ pages: { fleet: ["fleet", "jobs", "compute", "stats"] } });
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
  expect(K.topOrder(side)).toEqual(["goals", "board", "schedules", "stats", "compute", "jobs", "fleet", "approvals", "secrets", "map"]); // never dragged: the sidebar read flat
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
  expect(K.dropInOrder(moved, "approvals", "map", true).at(-1)).toBe("approvals");
  K.order(K.NUMBERED);
});

test("a saved top-bar order is read safely: unknown pages dropped, Settings never a tab, a new page after the one it follows", () => {
  expect(K.topOrder({ top: ["secrets", "gone", "settings", "approvals"] })).toEqual(["secrets", "map", "approvals", "goals", "board", "schedules", "fleet", "compute", "jobs", "stats"]);
  const o = K.topOrder({ top: ["secrets", "approvals", "compute", "stats"] });
  expect(o).not.toContain("settings");
  expect(o.indexOf("secrets")).toBeLessThan(o.indexOf("approvals")); // the saved order holds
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

// Needs and the Ledger are one page, Approvals (docs/permissions.md, "The Approvals page"). An order saved before
// the change still names them: it is read with each old id as Approvals, and nothing stored is rewritten.
test("a saved order naming needs or ledger still resolves: each reads as Approvals, in Needs' place", () => {
  const named = (top: string[]) => K.topOrder({ top }).filter((p: string) => top.map((x) => K.ALIASES[x] ?? x).includes(p)); // the saved pages, in the order read
  expect(named(["secrets", "needs", "ledger", "compute"])).toEqual(["secrets", "approvals", "compute"]);
  expect(K.topOrder({ top: ["secrets", "needs", "ledger"] }).filter((p: string) => p === "approvals")).toHaveLength(1); // one tab, not two
  expect(named(["ledger", "jobs", "needs"])).toEqual(["jobs", "approvals"]); // Needs' place wins over the Ledger's
  expect(named(["jobs", "ledger"])).toEqual(["jobs", "approvals"]); // no Needs: the Ledger's place
  const old = { sections: ["fleet", "needs", "system"], pages: { needs: ["needs"], system: ["ledger", "settings", "secrets"] } };
  expect(K.layout(old).map((x: any) => [x.id, x.pages])).toEqual([["fleet", ["fleet", "compute", "jobs", "stats"]], ["approvals", ["approvals"]], ["system", ["settings", "secrets"]], ["work", ["goals", "board", "schedules"]], ["game", ["map"]]]);
  expect(K.layout(["ledger", "board", "goals"])[0].pages).toEqual(["approvals"]); // an old flat list
  const o = K.topOrder({ top: ["jobs", "needs"] }).filter((p: string) => K.NUMBERED.includes(p));
  K.order(o);
  expect(key("1")).toBe("page.jobs");
  expect(key(String(o.indexOf("approvals") + 1))).toBe("page.approvals"); // the old id still gets its number key
  K.order(K.NUMBERED);
});

test("a saved keymap naming page.needs or page.ledger still works: it binds Approvals and passes the settings check", () => {
  K.use({ "page.needs": "N" });
  expect(key("N")).toBe("page.approvals");
  K.use({ "page.ledger": "L" });
  expect(key("L")).toBe("page.approvals");
  K.use({ "page.needs": "N", "page.ledger": "L" });
  expect(key("N")).toBe("page.approvals");
  expect(key("L")).toBeNull(); // page.needs wins; the Ledger's old key is free
  K.use({});
  expect(K.check({ "page.needs": "N", "page.ledger": "L" })).toEqual([]);
  expect(K.normalize({ "page.needs": "N" })).toEqual({ "page.approvals": "N" });
});

test("a saved order with needs and ledger is accepted by the setting and read back as Approvals", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-nava-`);
  const db = open(`${dir}/t.db`);
  const UI: Ctx = { actor: "ui", role: "owner" };
  try {
    const v = { sections: ["needs", "work"], pages: { system: ["ledger", "secrets"] }, top: ["ledger", "needs", "jobs"] };
    await call(db, "settings.set", { key: "ui.nav_order", value: JSON.stringify(v) }, UI);
    const back = ((await call(db, "settings.get", { key: "ui.nav_order" }, UI)) as any).value;
    expect(back).toEqual(v); // stored as it was: no migration
    expect(K.topOrder(back)[0]).toBe("approvals");
    expect(K.topOrder(back).indexOf("jobs")).toBeLessThan(K.topOrder(back).indexOf("secrets"));
    expect(K.layout(back)[0]).toMatchObject({ id: "approvals", pages: ["approvals"] });
  } finally { closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});
