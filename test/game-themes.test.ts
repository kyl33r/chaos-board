// Game themes are data (docs/game-themes.md): every theme defines every key; a theme changes words, art
// and sounds, never XP, levels or the map; every scored item gets an announcement; a level-up fires once.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI } from "../store";
import { call } from "../api";
import { BELLS, drain, load, mapData, SOUND_OF, status } from "../game";
import { DEFAULT_THEME, loadTheme, themeIds, validate } from "../game-theme";

const dir = mkdtempSync(`${tmpdir()}/chaos-gthemes-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const add = async (title: string) => ((await call(db, "item.add", { table: "Work", title }, UI)) as any).item.id as number;

describe("the theme files", () => {
  test("every theme defines every required key; the default is the fantasy one", () => {
    expect(themeIds()).toEqual(expect.arrayContaining(["fantasy", "plain"]));
    expect(DEFAULT_THEME).toBe("fantasy");
    for (const id of themeIds()) expect([id, validate(loadTheme(id))]).toEqual([id, []]);
  });

  test("the validator names what's missing or unsafe", () => {
    const t = structuredClone(loadTheme("plain")) as any;
    delete t.copy.score; delete t.sounds.coin.notes; t.loot.pop();
    t.font = "x, url(https://fonts.example/x.woff)"; t.art.node = "<svg onload='x()'></svg>"; t.ranks["5"] = "";
    const bad = validate(t).join(" | ");
    for (const want of ["copy.score", "sounds.coin", "loot: exactly 10", "font: system fonts only", "art.node: plain shapes only", "ranks.5"]) expect(bad).toContain(want);
  });
});

describe("switching themes", () => {
  test("changes the words and the sound palette, never XP, levels or the map", async () => {
    await call(db, "game.set", { on: "on" }, UI);
    for (const t of ["a", "b", "c"]) await add(`switch ${t}`);
    await call(db, "item.done", { id: 1 }, UI);
    drain();
    const strip = (m: ReturnType<typeof mapData>) => ({ ...m, zones: m.zones.map(({ label: _l, ...z }) => z) });
    const before = { s: status(db), m: mapData(db), sound: loadTheme(load(db).theme).sounds };
    await call(db, "game.theme", { name: "plain" }, UI);
    const after = { s: status(db), m: mapData(db), sound: loadTheme(load(db).theme).sounds };
    expect(after.s.xp).toBe(before.s.xp);
    expect(after.s.level).toBe(before.s.level);
    expect(strip(after.m)).toEqual(strip(before.m));
    expect(after.s.rank).not.toBe(before.s.rank);
    expect(after.s.quests.map((q) => q.label)).not.toEqual(before.s.quests.map((q) => q.label));
    expect(after.s.events.at(-1)!.text).not.toBe(before.s.events.at(-1)!.text);
    expect(after.sound).not.toEqual(before.sound);
    await expect(call(db, "game.theme", { name: "nope" }, UI)).rejects.toThrow(/no game theme "nope"/);
    await call(db, "game.theme", { name: "fantasy" }, UI);
  });
});

describe("announcements", () => {
  test("every scored item gets one, boxed in the terminal; a level-up fires once per level", async () => {
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await add(`deed ${i}`));
    const boxes: string[] = [];
    for (const id of ids) {
      await call(db, "item.done", { id }, UI);
      const out = drain().lines.join("\n");
      boxes.push(out);
      expect(out).toMatch(new RegExp(`│ ✦+ .*deed ${ids.indexOf(id)}  \\+\\d+ XP │`));
    }
    const ev = status(db).events;
    const scored = ev.filter((e) => e.kind === "score").map((e) => e.item);
    expect(scored.slice(-ids.length)).toEqual(ids.slice(-scored.slice(-ids.length).length));
    const levels = ev.filter((e) => e.kind === "level").map((e) => e.level);
    expect(levels.length).toBeGreaterThan(0);
    expect(new Set(levels).size).toBe(levels.length);
    expect(boxes.join("\n")).toMatch(/╔═+╗\n║ +● ◉ ✧ ASCENSION ✧ ◉ ● +║/);
    expect(boxes.filter((b) => b.includes("ASCENSION")).length).toBe(levels.length);
  });
});

describe("sounds", () => {
  test("every event kind has a sound every theme defines, and a terminal bell pattern", () => {
    for (const id of themeIds()) for (const name of Object.values(SOUND_OF)) expect([id, name, !!loadTheme(id).sounds[name as "coin"]]).toEqual([id, name, true]);
    for (const name of Object.values(SOUND_OF)) expect(BELLS[name]?.length).toBeGreaterThan(0);
  });

  test("off by default: no bell; on: a score rings the coin pattern, a level-up the level pattern", async () => {
    const a = await add("bell a");
    await call(db, "item.done", { id: a }, UI);
    expect(drain().bell).toBeNull();
    await call(db, "game.set", { sound: "on" }, UI);
    let rang: (number[] | null)[] = [];
    for (let i = 0; i < 25; i++) { const id = await add(`bell ${i}`); await call(db, "item.done", { id }, UI); rang.push(drain().bell); }
    expect(rang).toContainEqual(BELLS.coin);
    expect(rang).toContainEqual(BELLS.level);
    expect((await call(db, "game.sounds", {}, UI) as any).sounds.find((x: any) => x.name === "zone")).toMatchObject({ events: ["zone"], bells: BELLS.zone, synth: loadTheme(load(db).theme).sounds.zone });
  });
});
