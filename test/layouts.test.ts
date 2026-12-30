// Board cards and layouts (docs/board-layouts.md): the cards are db rows (built-ins seeded, a card per table kept in
// step, generic cards added from the CLI idempotently, each change a ledger row), a viewer's layout is a diff from the
// cards' default places (a card added later still appears; reset is one step), each breakpoint keeps its own, versions
// undo and restore, presets save, switch and share, and a user writes only their own layout. Scratch board only.
import { afterAll, describe, expect, test } from "bun:test";
import { uiToken } from "../gate";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import "../public/layout-core.js";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import * as cards from "../cards";
import * as layouts from "../layouts";
import * as ledger from "../decisions";

const L = (globalThis as any).LayoutCore;
const dir = mkdtempSync(`${tmpdir()}/chaos-layouts-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const UI: Ctx = { actor: "ui", role: "owner" };
const PANE: Ctx = { actor: "cli:web-ui", role: "agent" };
const OTHER: Ctx = { actor: "cli:docs-bot", role: "agent" };
db.run("INSERT OR IGNORE INTO panes (name) VALUES ('web-ui'), ('docs-bot')");
const place = (ps: any[], id: string) => ps.find((p) => p.id === id);
const op = (name: string, a: Record<string, unknown>, c: Ctx): Promise<any> => call(db, name, a, c) as Promise<any>;
const hit = (a: any, b: any) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const noOverlap = (ps: any[]) => { const v = ps.filter((p) => !p.hidden); return v.every((a, i) => v.slice(i + 1).every((b) => !hit(a, b))); };
const CARDS = [
  { key: "a", x: 0, y: 0, w: 12, h: 2, min: { w: 4, h: 1 }, max: { w: 12, h: 6 } },
  { key: "b", x: 0, y: 2, w: 6, h: 4, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
  { key: "c", x: 6, y: 2, w: 6, h: 4, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
];

describe("the diff from the default places", () => {
  test("only what differs is stored, merging it back gives the layout, and nothing overlaps", () => {
    const defs = L.defaults("desktop", CARDS);
    const d = L.diff(defs, L.merge(defs, { c: { x: 0, y: 0 } }, 12));
    expect(d.c).toEqual({ y: 0, x: 0 });
    const back = L.merge(defs, d, 12);
    expect(place(back, "c")).toMatchObject({ x: 0, y: 0 });
    expect(noOverlap(back)).toBe(true);
  });
  test("a card added after the layout was saved appears in its default place; a removed card drops out", () => {
    const saved = { b: { hidden: true }, gone: { x: 1 } };
    const out = L.merge(L.defaults("desktop", [...CARDS, { key: "new", x: 0, y: 6, w: 4, h: 3, min: { w: 2, h: 2 }, max: { w: 12, h: 8 } }]), saved, 12);
    expect(place(out, "new")).toMatchObject({ x: 0, w: 4, h: 3, hidden: false });
    expect(place(out, "b").hidden).toBe(true);
    expect(place(out, "gone")).toBeUndefined();
    expect(noOverlap(out)).toBe(true);
  });
  test("sizes are clamped to each card's min and max and to the grid; a clamped no-op is not stored", () => {
    const defs = L.defaults("desktop", CARDS);
    const { diff, placements } = L.check({ b: { w: 99, h: 1 } }, "desktop", defs);
    expect(place(placements, "b")).toMatchObject({ w: 12, h: 2 });
    expect(diff.b).toMatchObject({ w: 12, h: 2 });
    expect(L.check({ a: { w: 12 } }, "desktop", defs).diff).toEqual({});
  });
  test("a bad diff names what is wrong", () => {
    const defs = L.defaults("desktop", CARDS);
    expect(() => L.check({ nope: {} }, "desktop", defs)).toThrow(/no card "nope"/);
    expect(() => L.check({ a: { x: 1.5 } }, "desktop", defs)).toThrow(/a.x must be a whole number/);
    expect(() => L.check({ a: { color: "red" } }, "desktop", defs)).toThrow(/unknown field "color"/);
    expect(() => L.check({ a: { settings: { "Bad Key": 1 } } }, "desktop", defs)).toThrow(/settings/);
    expect(() => L.check([], "desktop", defs)).toThrow(/an object/);
  });
  test("move before another card takes its place and the rest make room", () => {
    const defs = L.defaults("desktop", CARDS);
    const out = L.move(defs, "c", { before: "a" }, 12);
    expect(place(out, "c")).toMatchObject({ x: 0, y: 0 });
    expect(place(out, "a").y).toBeGreaterThanOrEqual(4);
    expect(noOverlap(out)).toBe(true);
  });
  test("the phone is one column in the desktop's reading order", () => {
    const desk = L.merge(L.defaults("desktop", CARDS), { c: { x: 0, y: 0 } }, 12);
    const phone = L.defaults("phone", CARDS, desk);
    expect(phone.every((p: any) => p.x === 0 && p.w === 1)).toBe(true);
    expect(L.order(phone)[0].id).toBe("c");
    expect([390, 1200, 1920].map((w) => L.breakpointFor(w).id)).toEqual(["phone", "laptop", "desktop"]);
  });
});

describe("the cards are rows", () => {
  test("the built-in cards are seeded once each, and there is a card per unparked table and the Inbox", () => {
    const keys = cards.cardsFor(db, "owner").map((c) => c.key);
    for (const k of ["compute", "moves", "running", "goals", "spend", "schedules", "review", "health", "panes"]) expect(keys).toContain(k);
    const inbox = db.query<{ id: number }, []>("SELECT id FROM tables WHERE name = 'Inbox'").get()!;
    expect(keys).toContain(`table:${inbox.id}`);
    cards.ensure(db);
    expect(cards.cardsFor(db, "owner").filter((c) => c.key === "goals")).toHaveLength(1);
  });
  test("a new table gets a card; a parked one's card is set aside and comes back with it", async () => {
    await op("table.new", { name: "Launch" }, OWNER);
    const t = db.query<{ id: number }, []>("SELECT id FROM tables WHERE name = 'Launch'").get()!;
    expect(cards.cardsFor(db, "owner").map((c) => c.key)).toContain(`table:${t.id}`);
    await op("table.park", { name: "Launch" }, OWNER);
    expect(cards.cardsFor(db, "owner").map((c) => c.key)).not.toContain(`table:${t.id}`);
    await op("table.unpark", { name: "Launch" }, OWNER);
    expect(cards.cardsFor(db, "owner").map((c) => c.key)).toContain(`table:${t.id}`);
  });
  test("an agent adds a query card under a stable key: the same call again changes nothing; each change is a ledger row", async () => {
    await op("item.add", { table: "Inbox", title: "Ship the release", kind: "goal" }, OWNER);
    const goal = db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM items WHERE kind = 'goal'").get()!.id;
    ledger.start(db, PANE, { title: "web-ui: fix the login form", project: "alpha", link: goal });
    const add = { kind: "query", title: "Release fixes", source: `ledger link:${goal} status:"in progress"`, key: "track:release-fixes", size: "6x5", goal };
    const first = cards.add(db, PANE, add);
    expect(first).toMatchObject({ changed: true, card: { key: "track:release-fixes", kind: "query", w: 6, h: 5, created_by: "cli:web-ui", builtin: false } });
    expect(ledger.get(db, (first as any).decision)).toMatchObject({ kind: "card", actor: "cli:web-ui", basis: "judgment", links: [goal] });
    expect(cards.add(db, PANE, add)).toMatchObject({ changed: false });
    const data = await cards.dataOf(db, first.card, PANE);
    expect(data).toMatchObject({ headline: "1 row", count: 1 });
    expect(data.rows[0].text).toBe("web-ui: fix the login form");
  });
  test("generic kinds take their own params; a bad source fails at add, not on the page", async () => {
    expect(() => cards.add(db, OWNER, { kind: "query", title: "x", source: "nonsense here" })).toThrow(/starts with items, ledger, runs or asks/);
    expect(() => cards.add(db, OWNER, { kind: "query", title: "x", source: "ledger color:red" })).toThrow(/a ledger filter is/);
    expect(() => cards.add(db, OWNER, { kind: "metric", title: "x", source: "ledger" })).toThrow(/count <query source>/);
    expect(() => cards.add(db, OWNER, { kind: "link", title: "x" })).toThrow(/needs --link/);
    expect(() => cards.add(db, OWNER, { kind: "link", title: "x", link: "https://elsewhere.example" })).toThrow(/a path on this board/);
    expect(() => cards.add(db, OWNER, { kind: "compute", title: "x" })).toThrow(/query, metric, note, link, canvas/);
    expect(() => cards.add(db, OWNER, { kind: "note", title: "x", size: "1x1" })).toThrow(/2x2 to 12x14/);
    const m = cards.add(db, OWNER, { kind: "metric", title: "In flight", source: 'count ledger status:"in progress"' });
    expect((await cards.dataOf(db, m.card, OWNER)).headline).toMatch(/^\d+$/);
    const n = cards.add(db, OWNER, { kind: "note", title: "Read me", text: "**bold** words" });
    expect(n.card).toMatchObject({ key: `card-${n.card.id}`, text: "**bold** words" });
    expect(cards.add(db, OWNER, { kind: "link", title: "Ledger", link: "/approvals#ledger" }).card.link).toBe("/approvals#ledger");
  });
  test("removing: the owner or whoever added it; never a built-in; another agent is refused", () => {
    expect(() => cards.remove(db, OTHER, { card: "track:release-fixes" })).toThrow(/cli:web-ui's/);
    expect(() => cards.remove(db, OWNER, { card: "goals" })).toThrow(/built-in card/);
    expect(() => cards.edit(db, OTHER, { card: "track:release-fixes", title: "mine now" })).toThrow(/cli:web-ui's/);
    expect(cards.edit(db, PANE, { card: "track:release-fixes", rows: 3 })).toMatchObject({ changed: true, card: { rows: 3 } });
    const r = cards.remove(db, PANE, { card: "track:release-fixes" });
    expect(ledger.get(db, r.decision)).toMatchObject({ kind: "card", title: 'card: removed "Release fixes" (query)' });
    expect(cards.cardsFor(db, "owner").map((c) => c.key)).not.toContain("track:release-fixes");
    // The same key again brings it back (the agent's tracking card for its next run).
    expect(cards.add(db, PANE, { kind: "query", title: "Release fixes", source: "asks", key: "track:release-fixes" })).toMatchObject({ changed: true });
    expect(cards.remove(db, OWNER, { card: "track:release-fixes" }).removed).toBe("track:release-fixes");
  });
  test("a card for one user shows only on their Board", () => {
    cards.add(db, PANE, { kind: "note", title: "Just for the owner", text: "hi", for: "owner", key: "note:owner-only" });
    expect(cards.cardsFor(db, "owner").map((c) => c.key)).toContain("note:owner-only");
    expect(cards.cardsFor(db, "pane:docs-bot").map((c) => c.key)).not.toContain("note:owner-only");
    expect(() => cards.add(db, PANE, { kind: "note", title: "x", for: "pane:nobody" })).toThrow(/--for is all, owner or a pane/);
  });
});

describe("layouts in the board db", () => {
  test("save, show and reset: reset deletes the diff and the default comes back", async () => {
    const r = await op("layout.save", { breakpoint: "desktop", diff: JSON.stringify({ goals: { y: 0 }, panes: { hidden: true } }) }, OWNER);
    expect(r).toMatchObject({ user: "owner", custom: true, saved: true });
    const shown = await op("layout.show", { breakpoint: "desktop" }, UI); // the board page is the owner too
    expect(place(shown.placements, "goals")).toMatchObject({ y: 0, changed: true });
    expect(noOverlap(shown.placements)).toBe(true);
    expect(await op("layout.reset", { breakpoint: "desktop" }, OWNER)).toEqual({ user: "owner", reset: ["desktop"] });
    expect((await op("layout.show", {}, OWNER)).custom).toBe(false);
  });
  test("the page's autosave sends the whole layout; an unchanged one writes no version", () => {
    const lay = layouts.layoutOf(db, "owner", "desktop");
    const ps = lay.placements.map((p: any) => ({ id: p.id, x: p.x, y: p.y, w: p.w, h: p.h, hidden: p.id === "spend" ? true : p.hidden }));
    const a = layouts.save(db, UI, { breakpoint: "desktop", placements: ps });
    expect(a).toMatchObject({ saved: true, diff: { spend: { hidden: true } } });
    expect(layouts.save(db, UI, { breakpoint: "desktop", placements: ps })).toMatchObject({ saved: false, version: null });
    layouts.reset(db, OWNER, {});
  });
  test("each breakpoint keeps its own layout", async () => {
    await op("layout.save", { breakpoint: "laptop", diff: { spend: { hidden: true } } }, OWNER);
    await op("layout.save", { breakpoint: "phone", diff: { compute: { hidden: true } } }, OWNER);
    const list = await op("layout.list", {}, OWNER);
    expect(list.layouts.map((l: any) => [l.breakpoint, l.custom])).toEqual([["phone", true], ["laptop", true], ["desktop", false]]);
    expect(layouts.layoutOf(db, "owner", "laptop").diff.spend).toEqual({ hidden: true });
    expect(layouts.layoutOf(db, "owner", "laptop").diff.compute).toBeUndefined();
    expect(layouts.layoutOf(db, "owner", "phone").diff.compute).toEqual({ hidden: true });
    expect(await op("layout.reset", {}, OWNER)).toEqual({ user: "owner", reset: ["phone", "laptop"] });
  });
  test("undo walks back through the versions, then to the default; restore puts a version back", async () => {
    const a = await op("layout.save", { breakpoint: "desktop", diff: { goals: { y: 0 } } }, OWNER);
    await op("layout.save", { breakpoint: "desktop", diff: { goals: { y: 0 }, review: { hidden: true } } }, OWNER);
    expect((await op("layout.undo", { breakpoint: "desktop" }, OWNER)).diff).toEqual(a.diff);
    expect((await op("layout.undo", { breakpoint: "desktop" }, OWNER)).diff).toEqual({});
    expect((await op("layout.restore", { version: a.version }, OWNER)).diff).toEqual(a.diff);
    expect((await op("layout.history", { breakpoint: "desktop" }, OWNER)).versions[0]).toMatchObject({ what: `restore v${a.version}`, current: true });
  });
  test("card move, resize, hide and unhide edit the caller's own layout, each a ledger row", async () => {
    const was = place(layouts.layoutOf(db, "owner", "desktop").placements, "compute");
    const m = await op("card.move", { card: "review", before: "compute" }, OWNER);
    expect(place(m.placements, "review")).toMatchObject({ x: was.x, y: was.y });
    const order = L.order(m.placements.filter((p: any) => !p.hidden)).map((p: any) => p.id);
    expect(order.indexOf("review")).toBeLessThan(order.indexOf("compute"));
    expect(ledger.get(db, m.decision)).toMatchObject({ kind: "card", title: 'card: moved "Review" before "Compute" (desktop)' });
    const r = await op("card.resize", { card: "review", size: "6x6" }, OWNER);
    expect(place(r.placements, "review")).toMatchObject({ w: 6, h: 6 });
    expect(place((await op("card.hide", { card: "health" }, OWNER)).placements, "health").hidden).toBe(true);
    expect(place((await op("card.unhide", { card: "health" }, OWNER)).placements, "health").hidden).toBe(false);
    const t = await op("card.move", { card: "goals", to: "0,0" }, OWNER);
    expect(place(t.placements, "goals")).toMatchObject({ x: 0, y: 0 });
    expect(noOverlap(t.placements)).toBe(true);
    await expect(op("card.move", { card: "goals" }, OWNER)).rejects.toThrow(/--before <card> or --to x,y/);
  });
  test("a user writes only their own layout", () => {
    expect(() => layouts.save(db, PANE, { breakpoint: "desktop", diff: {}, user: "owner" })).toThrow(/a layout is its user's own/);
    const before = layouts.layoutOf(db, "owner", "desktop").diff;
    const mine = layouts.save(db, PANE, { breakpoint: "desktop", diff: { health: { hidden: true } } });
    expect(mine.user).toBe("pane:web-ui");
    expect(layouts.layoutOf(db, "owner", "desktop").diff).toEqual(before);
    const ownerVersion = layouts.history(db, "owner", "desktop")[0].version;
    expect(() => layouts.restore(db, PANE, { version: ownerVersion })).toThrow(/owner's layout, not yours/);
    expect(() => layouts.reset(db, PANE, { user: "owner" })).toThrow(/its user's own/);
    expect(cards.userOf({ actor: "cli:web-ui", role: "owner", granted: "card *" })).toBe("pane:web-ui");
  });
  test("presets: save, share with another user, who switches to it; their own layout stays theirs", async () => {
    await op("layout.preset.save", { name: "focus" }, OWNER);
    expect(() => layouts.presetShare(db, OWNER, { name: "focus", with: "pane:nobody" })).toThrow(/no user/);
    expect(layouts.presetShare(db, OWNER, { name: "focus", with: "web-ui" })).toMatchObject({ shared_with: "pane:web-ui" });
    expect(layouts.presetList(db, "pane:web-ui")).toEqual([expect.objectContaining({ name: "focus", from: "owner" })]);
    expect(() => layouts.presetUse(db, PANE, { name: "focus" })).toThrow(/no preset/);
    expect(layouts.presetUse(db, PANE, { name: "focus", from: "owner" })).toMatchObject({ user: "pane:web-ui", from: "owner" });
    expect(layouts.history(db, "pane:web-ui", "desktop")[0].what).toBe("preset focus from owner");
    expect(layouts.layoutOf(db, "pane:web-ui", "desktop").diff.goals).toEqual(layouts.layoutOf(db, "owner", "desktop").diff.goals);
    expect(layouts.presetDelete(db, OWNER, { name: "focus" })).toEqual({ deleted: "focus" });
    expect(layouts.presetList(db, "pane:web-ui")).toEqual([]);
  });
});

describe("GET and PUT /api/layouts, GET /api/cards/data", () => {
  const req = (method: string, body?: unknown) => new Request("http://x/api/layouts", { method, headers: { "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" }, ...(body ? { body: JSON.stringify(body) } : {}) }); // the board page
  test("the page reads the cards and every breakpoint, and saves one", async () => {
    const put = await layouts.handle(db, new URL("http://x/api/layouts"), req("PUT", { breakpoint: "laptop", diff: { moves: { w: 12 } } }));
    expect(put!.status).toBe(200);
    const got = await (await layouts.handle(db, new URL("http://x/api/layouts"), req("GET")))!.json();
    expect(got.user).toBe("owner");
    expect(got.cards.map((c: any) => c.key)).toContain("goals");
    expect(Object.keys(got.layouts)).toEqual(["phone", "laptop", "desktop"]);
    expect(got.layouts.laptop.diff.moves).toEqual({ w: 12 });
    expect((await layouts.handle(db, new URL("http://x/api/layouts"), req("PUT", { breakpoint: "tv", diff: {} })))!.status).toBe(400);
  });
  test("the query and metric cards' data in one answer", async () => {
    const j = await (await layouts.handle(db, new URL("http://x/api/cards/data")))!.json();
    expect(j.cards.some((d: any) => d.key.startsWith("card-") && /^\d+$/.test(d.headline))).toBe(true);
  });
  test("a preview takes the card and layout writes and nothing else", () => {
    expect([...layouts.PREVIEW_WRITES].every((n) => n.startsWith("layout.") || n.startsWith("card."))).toBe(true);
    expect(layouts.PREVIEW_WRITES.has("card.add")).toBe(true);
  });
});
