// Game mode (docs/game.md): XP math, levels, streaks, combos, quests, the boss; off is a no-op; reopening
// never scores twice; only the owner's dones score; state is a local file, not the database.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { transition } from "../lifecycle";
import { BADGES, bossHp, digestLines, drain, notifyDeps, gameDeps, gameFile, layout, levelOf, load, lootFor, mapData, mapLines, MAP, questMet, QUESTS, questsFor, rankOf, status, statusLines, statusRow, streakOf, xpFor } from "../game";
import { loadTheme } from "../game-theme";
import { LOOT_SLOTS } from "../game-ids";
const plain = loadTheme("plain");

const dir = mkdtempSync(`${tmpdir()}/chaos-game-`);
const db = open(`${dir}/t.db`);
const origNow = gameDeps.now;
afterAll(() => { gameDeps.now = origNow; closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:worker", role: "agent", reason: "test" };
const T0 = Math.floor(Date.now() / 1000);
let now = T0;
beforeEach(() => { gameDeps.now = () => now; drain(); });

const add = async (title: string, more: Record<string, unknown> = {}) => ((await call(db, "item.add", { table: "Work", title, ...more }, UI)) as any).item.id as number;
const done = (id: number, ctx: Ctx = UI) => call(db, "item.done", { id }, ctx);
const reopen = (id: number) => call(db, "item.done", { id, on: false }, UI);

describe("the math", () => {
  test("base 10; +2 per day open (max 40); blocked +15; P0 +25, P1 +15, P2 +5; boss +50; streak +1/day (max 10); combo ×1.25 per step to ×2", () => {
    const o = { id: 1, created_at: T0, blocked: false, priority: null, boss: false, streak: 0, combo: 1, now: T0 };
    expect(xpFor(o).total).toBe(10);
    expect(xpFor({ ...o, now: T0 + 3 * 86400 }).total).toBe(16);
    expect(xpFor({ ...o, now: T0 + 90 * 86400 }).total).toBe(50);
    expect(xpFor({ ...o, blocked: true, priority: 0 }).total).toBe(50);
    expect(xpFor({ ...o, priority: 1 }).total).toBe(25);
    expect(xpFor({ ...o, boss: true }).total).toBe(60);
    expect(xpFor({ ...o, streak: 30 }).total).toBe(20);
    expect(xpFor({ ...o, combo: 3 }).total).toBe(15);
    expect(xpFor({ ...o, combo: 99 }).total).toBe(20);
  });

  test("levels start at 0, 100, 300, 600, 1000 XP; ranks by level", () => {
    expect([0, 99, 100, 299, 300, 600, 1000].map((x) => levelOf(x).level)).toEqual([1, 1, 2, 2, 3, 4, 5]);
    expect([1, 3, 5, 8, 12, 16, 40].map((l) => rankOf(l, plain))).toEqual(["Rookie", "Fixer", "Closer", "Finisher", "Machine", "Legend", "Legend"]);
    expect([1, 3, 5, 12].map((l) => rankOf(l))).toEqual(["Apprentice", "Adept", "Sorcerer", "Archmage"]); // the default theme
  });

  test("a streak counts consecutive days to today, survives until a day is missed", () => {
    const d = (t: number) => new Date(t * 1000).toLocaleDateString("en-CA");
    const days = [d(T0 - 2 * 86400), d(T0 - 86400), d(T0)];
    expect(streakOf(days, T0)).toBe(3);
    expect(streakOf(days.slice(0, 2), T0)).toBe(2); // today not yet played: still alive
    expect(streakOf(days.slice(0, 2), T0 + 86400)).toBe(0); // a day missed
  });

  test("three different quests a day, the same all day", () => {
    const q = questsFor("2026-12-10");
    expect(new Set(q).size).toBe(3);
    expect(questsFor("2026-12-10")).toEqual(q);
  });
});

describe("off is a no-op", () => {
  test("no file is written, nothing is printed, the op's result is the same", async () => {
    const a = await add("off one");
    const b = await add("off two");
    const ra = JSON.stringify(await done(a)).replace(/"id":\d+/g, "").replace(/off one|off two/g, "");
    await done(await add("an agent's, off", { owner: "worker" }), agent); // agents' dones reach the game too: still nothing while off
    expect(existsSync(gameFile(db))).toBe(false);
    expect(drain().lines).toEqual([]);
    await call(db, "game.set", { on: "on" }, UI);
    await call(db, "game.set", { on: "off" }, UI);
    const rb = JSON.stringify(await done(b)).replace(/"id":\d+/g, "").replace(/off one|off two/g, "");
    expect(rb.replace(/"(updated_at|created_at|age_s)":\d+/g, "")).toBe(ra.replace(/"(updated_at|created_at|age_s)":\d+/g, ""));
    expect(drain().lines).toEqual([]);
    expect(load(db).xp).toBe(0);
  });
});

describe("finding it", () => {
  test("chaos status gets one row saying it's off and how to turn it on; help names it", () => {
    expect(statusRow(db)).toBe("game mode: off, turn on with chaos game on");
    const help = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, "--help"], { env: { ...process.env, CHAOS_DB: `${dir}/t.db`, CHAOS_CONFIG: "/nonexistent" } }).stdout.toString();
    expect(help.split("\n").slice(0, 5).some((l) => /^Game mode: .*chaos game on .*G\.$/.test(l))).toBe(true);
  });
});

describe("on", () => {
  test("only the owner turns it on", async () => {
    await expect(call(db, "game.set", { on: "on" }, agent)).rejects.toThrow(/owner/);
    expect(await call(db, "game.set", { on: "on" }, UI)).toMatchObject({ on: true, sound: false, volume: 0.5, theme: "fantasy" });
    await call(db, "game.theme", { name: "plain" }, UI); // the tests below read the plain theme's words
  });

  test("a done scores once; reopen and done again scores nothing", async () => {
    now = T0 + 86400 * 5;
    const id = await add("score me");
    const before = load(db).xp;
    await done(id);
    const gained = load(db).xp - before;
    expect(gained).toBeGreaterThanOrEqual(10);
    expect(drain().lines.join("\n")).toMatch(new RegExp(`│ \\+\\d+ XP  #${id} score me │`));
    await reopen(id);
    await done(id);
    await reopen(id);
    await done(id);
    expect(load(db).xp - before).toBe(gained);
    expect(drain().lines).toEqual([]);
  });

  test("an item closed while the mode was off, then reopened, scores nothing when closed again", async () => {
    await call(db, "game.set", { on: "off" }, UI);
    const id = await add("closed earlier");
    await done(id);
    await reopen(id);
    await call(db, "game.set", { on: "on" }, UI);
    const before = load(db).xp;
    await done(id);
    expect(load(db).xp).toBe(before);
  });

  test("an agent's done scores once for the owner, saying who closed it; nothing prints in the agent's terminal", async () => {
    const id = await add("agent's", { owner: "worker" });
    const before = load(db).xp;
    await done(id, agent);
    const gained = load(db).xp - before;
    expect(gained).toBeGreaterThanOrEqual(10);
    expect(drain().lines).toEqual([]);
    const ev = status(db).events.filter((e) => e.kind === "score").at(-1)!;
    expect(ev).toMatchObject({ item: id, by: "worker" });
    expect(ev.text).toContain("(closed by worker)");
    await reopen(id);
    await done(id, agent);
    await reopen(id);
    await done(id);
    expect(load(db).xp - before).toBe(gained);
  });

  test("a rule's done (an adapter's resolve) scores too, closed by the board", async () => {
    const id = await add("merged elsewhere");
    db.transaction(() => transition(db, { actor: "import", role: "agent" } as Ctx, id, "done", "MR merged", "mr-merged"))();
    expect(load(db).scored[id]).toBeGreaterThan(0);
    expect(status(db).events.filter((e) => e.kind === "score").at(-1)).toMatchObject({ item: id, by: "the board" });
  });

  test("fast dones build a combo; a gap resets it; the oldest open item is the boss", async () => {
    now = T0 + 86400 * 20;
    const ids = [await add("c1"), await add("c2"), await add("c3")];
    const oldest = (db.query("SELECT id FROM live_items WHERE status = 'open' AND kind != 'goal' ORDER BY created_at, id LIMIT 1").get() as any).id;
    await done(oldest);
    expect(drain().lines.join("\n")).toMatch(/Boss down: #\d+/);
    for (const id of ids.filter((i) => i !== oldest)) { now += 60; await done(id); }
    expect(load(db).combo).toBe(1 + ids.filter((i) => i !== oldest).length);
    now += 3600;
    const x = await add("late");
    await done(x);
    expect(load(db).combo).toBe(1);
    expect(statusLines(db)[0]).toMatch(/^Level \d+ · \w+/);
  });

  test("status: one fact per row, with a bar per tag that still has open items", async () => {
    const a = await add("zone a"), b = await add("zone b");
    await call(db, "item.tag", { id: a, tags: "+zone" }, UI);
    await call(db, "item.tag", { id: b, tags: "+zone" }, UI);
    await done(a);
    const lines = statusLines(db);
    expect(lines).toContain("█████░░░░░ 1/2 #zone");
    expect(lines.some((l) => l.startsWith("Next: #"))).toBe(true);
    expect(lines.every((l) => l.length <= 80)).toBe(true);
  });

  test("state lives in the file next to the database, not in it", () => {
    expect(gameFile(db)).toBe(`${dir}/game.json`);
    expect(existsSync(gameFile(db))).toBe(true);
    expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE '%game%'").all()).toEqual([]);
  });
});

describe("the map, quests, badges, loot", () => {
  test("layout: zones in a 3-wide grid, nodes along a back-and-forth path inside their zone, never outside it", () => {
    const z = layout([{ name: "a", n: 7 }, { name: "b", n: 2 }, { name: "c", n: 0 }, { name: "d", n: 40 }]);
    expect(z.map((x) => [x.x, x.y])).toEqual([[12.5, 12.5], [337.5, 12.5], [662.5, 12.5], [12.5, 197.5]]);
    expect(z.map((x) => x.h)).toEqual([160, 160, 160, 240]); // as tall as the row's longest path (7 nodes: 2 rows), at most 240
    expect(z[0].nodes.slice(4, 7).map((n) => n.x)).toEqual([266.5, 266.5, 214.5]); // row 2 runs back
    expect(z[3].nodes.length).toBe(MAP.maxNodes);
    for (const zone of z) for (const n of zone.nodes) {
      expect(n.x).toBeGreaterThan(zone.x); expect(n.x).toBeLessThan(zone.x + zone.w);
      expect(n.y).toBeGreaterThan(zone.y); expect(n.y).toBeLessThan(zone.y + zone.h);
    }
  });

  test("map data: tags are zones, untagged last; the oldest open item is the zone's gate at the end; cleared zones say so", async () => {
    const a = await add("map one"), b = await add("map two"), c = await add("map three");
    for (const id of [a, b, c]) await call(db, "item.tag", { id, tags: "+mapzone" }, UI);
    db.run("UPDATE items SET created_at = created_at - 5 * 86400 WHERE id = ?", [a]);
    const m = mapData(db);
    const zone = m.zones.find((z) => z.name === "mapzone")!;
    expect(zone.nodes.at(-1)).toMatchObject({ id: a, boss: true, done: false });
    expect(zone.nodes.at(-1)!.hp).toBeGreaterThanOrEqual(5);
    expect(m.zones.at(-1)!.name).toBe("untagged");
    expect(m.zones.filter((z) => z.nodes.some((n) => n.here)).length).toBe(1);
    for (const id of [a, b, c]) await done(id);
    expect(mapData(db).zones.find((z) => z.name === "mapzone")).toMatchObject({ cleared: true, done: 3, total: 3 });
    expect(mapLines(db).join("\n")).toMatch(/mapzone +3\/3  ★ cleared\n   ●━●━●/);
  });

  test("quest progress counts toward each goal; a quest pays and drops loot once", () => {
    const t = { day: "d", done: 2, asks: 0, boss: false, high: false, combo: 2, quests: [], won: [] };
    expect(QUESTS.clear3.cur(t)).toBe(2);
    expect(questMet("clear3", t)).toBe(false);
    expect(questMet("clear3", { ...t, done: 3 })).toBe(true);
    expect(questMet("combo3", { ...t, combo: 3 })).toBe(true);
    expect(lootFor("2026-12-10:clear3", [])).toBeLessThan(LOOT_SLOTS);
    const all = Array.from({ length: LOOT_SLOTS }, (_, i) => i);
    const k = lootFor("k", []);
    expect(lootFor("k", [k])).not.toBe(k); // the first one not owned
    expect(lootFor("k", all.filter((i) => i !== 7))).toBe(7);
  });

  test("badges unlock by their rule and say how; the unlock is an event the page plays once", () => {
    const base = load(db);
    const got = (id: string, patch: object) => BADGES.find((b) => b.id === id)!.got({ ...base, ...patch }, T0);
    expect(got("first_blood", { xp: 0 })).toBe(false);
    expect(got("first_blood", { xp: 1 })).toBe(true);
    expect(got("frenzy", { best_combo: 4 })).toBe(false);
    expect(got("frenzy", { best_combo: 5 })).toBe(true);
    expect(got("closer", { xp: 999 })).toBe(false);
    expect(got("closer", { xp: 1000 })).toBe(true);
    expect(BADGES.every((b) => b.how.length > 0)).toBe(true);
    const s = status(db);
    expect(s.badges.find((b) => b.id === "first_blood")!.unlocked).toBe(true);
    const seqs = s.events.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(s.events.some((e) => e.kind === "badge" && e.badge === "first_blood")).toBe(true);
  });

  test("boss HP is days open, at least 1", () => {
    expect(bossHp(T0, T0)).toBe(1);
    expect(bossHp(T0 - 9 * 86400, T0)).toBe(9);
  });

  test("sound is off by default; volume is 0 to 1", async () => {
    expect(load({ filename: `${dir}/none/x.db` } as any).sound).toBe(false);
    await expect(call(db, "game.set", { volume: 3 }, UI)).rejects.toThrow(/volume is 0 to 1/);
    expect(await call(db, "game.set", { volume: 0.2 }, UI)).toMatchObject({ volume: 0.2 });
  });
});

describe("milestones, the digest, notifications and catch-up", () => {
  const milestones = () => status(db).events.filter((e) => e.kind === "milestone");
  const seqNow = () => load(db).seq;
  const since = (seq: number) => status(db).events.filter((e) => e.seq > seq);

  test("a goal fires its milestone once, when its last step is done; a phase goal says phase", async () => {
    await call(db, "game.set", { on: "on" }, UI);
    const goal = ((await call(db, "item.add", { table: "Work", title: "Ship it", kind: "goal" }, UI)) as any).item.id;
    const phase = ((await call(db, "item.add", { table: "Work", title: "Ship P1", kind: "goal" }, UI)) as any).item.id;
    await call(db, "item.tag", { id: phase, tags: "+ship-p1" }, UI);
    const [a, b] = [await add("step a"), await add("step b")];
    for (const g of [goal, phase]) for (const x of [a, b]) await call(db, "goal.link", { goal: g, item: x, contributes: "a step" }, UI);
    let mark = seqNow();
    await done(a, agent);
    expect(since(mark).filter((e) => e.kind === "milestone" && (e.what === "goal" || e.what === "phase"))).toEqual([]);
    mark = seqNow();
    await done(b, agent);
    const got = since(mark).filter((e) => e.kind === "milestone").map((e) => [e.what, e.item]);
    expect(got).toEqual(expect.arrayContaining([["goal", goal], ["phase", phase]]));
    await reopen(b);
    mark = seqNow();
    await done(b);
    expect(since(mark).filter((e) => e.kind === "milestone" && e.item === goal)).toEqual([]);
  });

  test("a merged PR item, the day's first done and a streak day are milestones, each once", async () => {
    now = T0 + 86400 * 40;
    const pr = await add("feat: a thing", { kind: "pr" });
    let mark = seqNow();
    await done(pr, agent);
    const first = since(mark).filter((e) => e.kind === "milestone").map((e) => e.what);
    expect(first).toEqual(expect.arrayContaining(["merged", "first"]));
    mark = seqNow();
    await done(await add("second today"));
    expect(since(mark).filter((e) => e.kind === "milestone")).toEqual([]);
    now += 86400;
    mark = seqNow();
    await done(await add("next day"));
    expect(since(mark).find((e) => e.kind === "milestone" && e.what === "streak")).toMatchObject({ streak: 2 });
    expect(milestones().filter((e) => e.what === "first").length).toBeGreaterThanOrEqual(2);
  });

  test("the digest: what scored since the terminal last looked, once for the owner", async () => {
    digestLines(db, true);
    const before = load(db).xp;
    for (const t of ["d1", "d2"]) await done(await add(t, { owner: "worker" }), agent);
    const lines = digestLines(db, false);
    expect(lines[0]).toBe(`Since you last looked: 2 done, +${load(db).xp - before} XP`);
    expect(lines.join("\n")).toContain("(closed by worker)");
    expect(digestLines(db, true)).toEqual(lines); // an agent's look (false) left them for the owner
    expect(digestLines(db, true)).toEqual([]);
  });

  test("notifications: off by default; on, a milestone or level-up notifies through cmux", async () => {
    const calls: string[][] = [];
    const orig = notifyDeps.spawn;
    notifyDeps.spawn = (argv) => calls.push(argv);
    try {
      now += 86400;
      await done(await add("quiet"));
      expect(calls).toEqual([]);
      await call(db, "game.set", { notify: "on" }, UI);
      now += 86400;
      await done(await add("loud"));
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0].slice(0, 3)).toEqual(["cmux", "notify", "--title"]);
    } finally { notifyDeps.spawn = orig; await call(db, "game.set", { notify: "off" }, UI); }
  });

  test("catch-up scores items whose first done nothing scored, once", async () => {
    await call(db, "game.set", { on: "off" }, UI);
    const id = await add("closed while off", { owner: "worker" });
    await done(id, agent);
    await call(db, "game.set", { on: "on" }, UI);
    const today = new Date().toLocaleDateString("en-CA"); // item_events.at is the real clock
    const r = (await call(db, "game.catchup", { since: today }, UI)) as any;
    expect(r.scored).toBeGreaterThanOrEqual(1);
    expect(load(db).scored[id]).toBeGreaterThan(0);
    expect(((await call(db, "game.catchup", { since: today }, UI)) as any).scored).toBe(0);
    await expect(call(db, "game.catchup", {}, agent)).rejects.toThrow(/owner/);
  });
});
