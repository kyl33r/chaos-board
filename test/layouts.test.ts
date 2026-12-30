// Board layouts (docs/board-layouts.md): a layout is a diff from the default preset, so a widget added later still
// appears and reset is one step; each breakpoint keeps its own; versions undo and restore; presets save, switch and
// share; and a user writes only their own layout. Scratch board only.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import "../public/layout-core.js";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import * as layouts from "../layouts";

const L = (globalThis as any).LayoutCore;
const dir = mkdtempSync(`${tmpdir()}/chaos-layouts-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const UI: Ctx = { actor: "ui", role: "owner" };
const PANE: Ctx = { actor: "cli:web-ui", role: "agent" };
db.run("INSERT OR IGNORE INTO panes (name) VALUES ('web-ui')");
const place = (ps: any[], id: string) => ps.find((p) => p.id === id);
const op = (name: string, a: Record<string, unknown>, c: Ctx): Promise<any> => call(db, name, a, c) as Promise<any>;

describe("the diff from the default preset", () => {
  test("only what differs is stored, and merging it back gives the layout", () => {
    const defs = L.defaults("desktop");
    const mine = defs.map((p: any) => (p.id === "goals" ? { ...p, y: 0 } : p.id === "panes" ? { ...p, hidden: true } : p));
    const d = L.diff(defs, mine);
    expect(d).toEqual({ goals: { y: 0 }, panes: { hidden: true } });
    expect(L.merge(defs, d, 12)).toEqual(defs.map((p: any) => L.clamp(place(mine, p.id), 12)));
  });
  test("a widget added after the layout was saved appears in its default place; an id no longer built is dropped", () => {
    // Saved before Panes existed (it names none of it), plus a widget since retired.
    const saved = { goals: { y: 0 }, retired: { x: 1 } };
    const out = L.merge(L.defaults("desktop"), saved, 12);
    expect(place(out, "panes")).toMatchObject({ ...L.widget("panes").at, hidden: false });
    expect(place(out, "goals").y).toBe(0);
    expect(place(out, "retired")).toBeUndefined();
    expect(out.map((p: any) => p.id)).toEqual(L.WIDGETS.map((w: any) => w.id));
  });
  test("sizes are clamped to each widget's min and max and to the grid, and a clamped no-op is not stored", () => {
    const defs = L.defaults("desktop");
    const { diff, placements } = L.check({ review: { w: 99, h: 1, x: 11 } }, "desktop", defs);
    expect(place(placements, "review")).toMatchObject({ w: 12, h: 2, x: 0 });
    expect(diff.review).toEqual({ w: 12, h: 2, x: 0 });
    expect(L.check({ goals: { w: 12 } }, "desktop", defs).diff).toEqual({}); // the default already
  });
  test("a bad diff names what is wrong", () => {
    const defs = L.defaults("desktop");
    expect(() => L.check({ nope: {} }, "desktop", defs)).toThrow(/no widget "nope"/);
    expect(() => L.check({ goals: { x: 1.5 } }, "desktop", defs)).toThrow(/goals.x must be a whole number/);
    expect(() => L.check({ goals: { color: "red" } }, "desktop", defs)).toThrow(/unknown field "color"/);
    expect(() => L.check({ goals: { settings: { "Bad Key": 1 } } }, "desktop", defs)).toThrow(/settings/);
    expect(() => L.check([], "desktop", defs)).toThrow(/an object/);
  });
  test("the phone is one column in the desktop's reading order", () => {
    const desk = L.merge(L.defaults("desktop"), { goals: { y: 0 }, compute: { y: 7 } }, 12);
    const phone = L.defaults("phone", desk);
    expect(phone.every((p: any) => p.x === 0 && p.w === 1)).toBe(true);
    expect(L.order(phone)[0].id).toBe("goals");
    expect(L.breakpointFor(390).id).toBe("phone");
    expect(L.breakpointFor(1200).id).toBe("laptop");
    expect(L.breakpointFor(1920).id).toBe("desktop");
  });
});

describe("layouts in the board db", () => {
  test("save, show and reset: reset deletes the diff and the default comes back", async () => {
    const r = await op("layout.save", { breakpoint: "desktop", diff: JSON.stringify({ goals: { y: 0 }, panes: { hidden: true } }) }, OWNER);
    expect(r).toMatchObject({ user: "owner", custom: true, changes: 2 });
    const shown = await op("layout.show", { breakpoint: "desktop" }, UI); // the board page is the owner too
    expect(shown.diff).toEqual({ goals: { y: 0 }, panes: { hidden: true } });
    expect(place(shown.placements, "goals")).toMatchObject({ y: 0, changed: true });
    expect(await op("layout.reset", { breakpoint: "desktop" }, OWNER)).toEqual({ user: "owner", reset: ["desktop"] });
    expect((await op("layout.show", {}, OWNER)).custom).toBe(false);
  });
  test("each breakpoint keeps its own layout", async () => {
    await op("layout.save", { breakpoint: "laptop", diff: { spend: { hidden: true } } }, OWNER);
    await op("layout.save", { breakpoint: "phone", diff: { compute: { hidden: true } } }, OWNER);
    const list = await op("layout.list", {}, OWNER);
    expect(list.layouts.map((l: any) => [l.breakpoint, l.changes])).toEqual([["phone", 1], ["laptop", 1], ["desktop", 0]]);
    expect(layouts.layoutOf(db, "owner", "desktop").custom).toBe(false);
    expect(await op("layout.reset", {}, OWNER)).toEqual({ user: "owner", reset: ["phone", "laptop"] });
  });
  test("undo walks back through the versions, then to the default; restore puts a version back", async () => {
    const a = await op("layout.save", { breakpoint: "desktop", diff: { goals: { y: 0 } } }, OWNER);
    await op("layout.save", { breakpoint: "desktop", diff: { goals: { y: 0 }, review: { x: 3 } } }, OWNER);
    expect((await op("layout.undo", { breakpoint: "desktop" }, OWNER)).diff).toEqual({ goals: { y: 0 } });
    const u2 = await op("layout.undo", { breakpoint: "desktop" }, OWNER);
    expect(u2.diff).toEqual({}); // the reset before it in this test's history
    expect((await op("layout.restore", { version: a.version }, OWNER)).diff).toEqual({ goals: { y: 0 } });
    const h = await op("layout.history", { breakpoint: "desktop" }, OWNER);
    expect(h.versions[0]).toMatchObject({ what: `restore v${a.version}`, current: true });
  });
  test("a user writes only their own layout", async () => {
    expect(() => layouts.save(db, PANE, { breakpoint: "desktop", diff: {}, user: "owner" })).toThrow(/a layout is its user's own/);
    expect(() => layouts.save(db, OWNER, { breakpoint: "desktop", diff: {}, user: "pane:web-ui" })).toThrow(/you are owner/);
    const mine = layouts.save(db, PANE, { breakpoint: "desktop", diff: { health: { hidden: true } } });
    expect(mine.user).toBe("pane:web-ui");
    expect(layouts.layoutOf(db, "owner", "desktop").diff).toEqual({ goals: { y: 0 } }); // the owner's is untouched
    const ownerVersion = layouts.history(db, "owner", "desktop")[0].version;
    expect(() => layouts.restore(db, PANE, { version: ownerVersion })).toThrow(/owner's layout, not yours/);
    expect(() => layouts.reset(db, PANE, { user: "owner" })).toThrow(/forbidden|its user's own/);
    // An allow rule that runs a pane's command as the owner still writes the pane's own layout.
    expect(layouts.userOf({ actor: "cli:web-ui", role: "owner", granted: "layout *" })).toBe("pane:web-ui");
  });
  test("presets: save, share with another user, who switches to it; their own layout stays theirs", async () => {
    await op("layout.preset.save", { name: "focus" }, OWNER);
    expect(() => layouts.presetShare(db, OWNER, { name: "focus", with: "pane:nobody" })).toThrow(/no user/);
    expect(layouts.presetShare(db, OWNER, { name: "focus", with: "web-ui" })).toMatchObject({ shared_with: "pane:web-ui" });
    expect(layouts.presetList(db, "pane:web-ui")).toEqual([expect.objectContaining({ name: "focus", from: "owner" })]);
    expect(() => layouts.presetUse(db, PANE, { name: "focus" })).toThrow(/no preset/); // not theirs without --from
    const used = layouts.presetUse(db, PANE, { name: "focus", from: "owner" });
    expect(used).toMatchObject({ user: "pane:web-ui", from: "owner" });
    expect(layouts.layoutOf(db, "pane:web-ui", "desktop").diff).toEqual({ goals: { y: 0 } });
    expect(layouts.history(db, "pane:web-ui", "desktop")[0].what).toBe("preset focus from owner");
    expect(layouts.presetDelete(db, OWNER, { name: "focus" })).toEqual({ deleted: "focus" });
    expect(layouts.presetList(db, "pane:web-ui")).toEqual([]);
  });
});

describe("GET and PUT /api/layouts", () => {
  test("the page reads every breakpoint and saves one", async () => {
    const put = await layouts.handle(db, new URL("http://x/api/layouts"), new Request("http://x/api/layouts", { method: "PUT", body: JSON.stringify({ breakpoint: "laptop", diff: { moves: { w: 12 } } }) }));
    expect(put!.status).toBe(200);
    const got = await (await layouts.handle(db, new URL("http://x/api/layouts"), new Request("http://x/api/layouts")))!.json();
    expect(got.user).toBe("owner");
    expect(Object.keys(got.layouts)).toEqual(["phone", "laptop", "desktop"]);
    expect(got.layouts.laptop.diff).toEqual({ moves: { w: 12 } });
    const bad = await layouts.handle(db, new URL("http://x/api/layouts"), new Request("http://x/api/layouts", { method: "PUT", body: JSON.stringify({ breakpoint: "tv", diff: {} }) }));
    expect(bad!.status).toBe(400);
  });
  test("a preview takes the layout writes and nothing else", () => {
    expect([...layouts.PREVIEW_WRITES].every((n) => n.startsWith("layout."))).toBe(true);
    expect(layouts.PREVIEW_WRITES.has("layout.save")).toBe(true);
  });
});
