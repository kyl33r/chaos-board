// Game mode (docs/game.md): XP math, levels, streaks, combos, quests, the boss; off is a no-op; reopening
// never scores twice; only the owner's dones score; state is a local file, not the database.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { drain, gameDeps, gameFile, levelOf, load, questsFor, rankOf, statusLines, statusRow, streakOf, xpFor } from "../game";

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
    expect([1, 3, 5, 8, 12, 16, 40].map(rankOf)).toEqual(["Rookie", "Fixer", "Closer", "Finisher", "Machine", "Legend", "Legend"]);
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
    expect(await call(db, "game.set", { on: "on" }, UI)).toEqual({ on: true, sound: false });
  });

  test("a done scores once; reopen and done again scores nothing", async () => {
    now = T0 + 86400 * 5;
    const id = await add("score me");
    const before = load(db).xp;
    await done(id);
    const gained = load(db).xp - before;
    expect(gained).toBeGreaterThanOrEqual(10);
    expect(drain().lines[0]).toMatch(new RegExp(`^\\+\\d+ XP  #${id} score me`));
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

  test("an agent's done doesn't score", async () => {
    const id = await add("agent's", { owner: "worker" });
    const before = load(db).xp;
    await done(id, { actor: "cli:master", role: "master" });
    expect(load(db).xp).toBe(before);
  });

  test("fast dones build a combo; a gap resets it; the oldest open item is the boss", async () => {
    now = T0 + 86400 * 20;
    const ids = [await add("c1"), await add("c2"), await add("c3")];
    const oldest = (db.query("SELECT id FROM live_items WHERE status = 'open' AND kind != 'goal' ORDER BY created_at, id LIMIT 1").get() as any).id;
    await done(oldest);
    expect(drain().lines.join("\n")).toMatch(/Boss down/);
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
