// What the Settings page relies on, through the CLI: validation and round trips of settings,
// actors, backups (create, list, restore on a temp DB) and JSON export/import with a dry-run diff.
import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { run, tempBoard } from "./helpers";

const board = tempBoard();
afterAll(() => board.cleanup());
const cli = async (...args: string[]) => (await run(board.env, [...args, "--json"])).out;

describe("settings", () => {
  test("set then get round-trips through the CLI, typed", async () => {
    expect((await cli("settings", "set", "board.poll_ms", "5000")).value).toBe(5000);
    expect((await cli("settings", "get", "board.poll_ms")).value).toBe(5000);
    expect((await cli("settings", "set", "ui.density", "compact")).ok).toBe(true);
    expect((await cli("settings", "get", "ui.density")).value).toBe("compact");
    expect((await cli("settings", "set", "board.confirm", '["done","park"]')).value).toEqual(["done", "park"]);
    expect((await cli("settings", "set", "ui.keymap", '{"item.done":"x"}')).value).toEqual({ "item.done": "x" });
    expect((await cli("settings", "get", "ui.keymap")).value).toEqual({ "item.done": "x" });
  });

  test.each([
    ["ui.font_scale", "300", /ui.font_scale: must be 80-150/],
    ["ui.density", "huge", /must be one of comfortable, compact/],
    ["compute.host_ssh", "[1]", /must be an object of strings/],
    ["compute.host_ssh", "{bad json", /not valid JSON/],
    ["ui.keymap", '{"item.done":"j"}', /"j" is bound to both Move: next row and Selected item: done/],
    ["ui.keymap", '{"nope":"x"}', /unknown action "nope"/],
  ])("%s = %s is refused with the schema's message", async (key, value, msg) => {
    const r = await run(board.env, ["settings", "set", key, value, "--json"]);
    expect(r.code).toBe(2);
    expect(r.out.error.message).toMatch(msg);
  });

  test("ui.* settings are flagged display-only; data.backup_dir exists", async () => {
    const list = (await cli("settings", "list")).settings;
    expect(list.filter((s: any) => s.key.startsWith("ui.")).every((s: any) => s.display)).toBe(true);
    expect(list.find((s: any) => s.key === "data.backup_dir")).toMatchObject({ value: null, group: "data" });
  });

  test("actors.list counts writes per actor", async () => {
    const a = (await cli("actors", "list")).actors;
    const me = a.find((x: any) => x.actor === "cli");
    expect(me.writes).toBeGreaterThan(0);
    expect(typeof me.last_at).toBe("number");
  });
});

describe("backups", () => {
  test("create, list, and restore (confirm required, safety backup first)", async () => {
    const id = (await cli("item", "add", "Work", "before backup", "--key", "b:1")).item.id;
    const made = (await cli("backup", "create")).backup;
    expect(made.name).toMatch(/^backup-.*\.db$/);
    expect(readdirSync(`${board.dir}/backups`)).toContain(made.name);
    expect((await cli("backup", "list")).backups.map((b: any) => b.name)).toContain(made.name);

    await cli("item", "update", String(id), "--title", "after backup");
    await cli("item", "add", "Work", "only after");
    const refused = await run(board.env, ["backup", "restore", made.name, "--json"]);
    expect(refused.code).toBe(2);
    expect(refused.out.error.message).toMatch(/confirm/);

    const r = await cli("backup", "restore", made.name, "--confirm");
    expect(r.restored).toBe(made.name);
    expect(r.safety_backup).toMatch(/^pre-restore-/);
    const titles = (await cli("focus")).tables.flatMap((t: any) => t.items.map((i: any) => i.title));
    expect(titles).toContain("before backup");
    expect(titles).not.toContain("only after");
    expect((await cli("backup", "list")).backups.map((b: any) => b.name)).toContain(r.safety_backup);
  });

  test("restore refuses names outside the backups folder", async () => {
    const r = await run(board.env, ["backup", "restore", "../board.db", "--confirm", "--json"]);
    expect(r.code).toBe(2);
  });
});

describe("export and import", () => {
  test("export, change the board, dry-run shows the diff without writing, apply writes it", async () => {
    const id = (await cli("item", "add", "Work", "exported", "--key", "e:1")).item.id;
    await cli("item", "tag", String(id), "+keep");
    await cli("settings", "set", "board.group_by", "tag");
    const exp = await cli("export");
    expect(exp.items.find((i: any) => i.key === "e:1")).toMatchObject({ title: "exported", table: "Work", tags: ["keep"] });
    expect(exp.settings["board.group_by"]).toBe("tag");

    await cli("item", "update", String(id), "--title", "renamed");
    await cli("settings", "reset", "board.group_by");
    const data = JSON.stringify({ ...exp, tables: [...exp.tables, { name: "Fresh", parked: false, note: "" }], items: [...exp.items, { key: "e:2", title: "new one", table: "Fresh", tags: ["keep"] }] });

    const dry = await cli("import", "json", "--data", data);
    expect(dry.applied).toBe(false);
    expect(dry.errors).toEqual([]);
    expect(dry.tables).toEqual([{ name: "Fresh", action: "create" }]);
    expect(dry.items).toContainEqual({ ref: "key e:1", action: "update", changes: ["title"] });
    expect(dry.items).toContainEqual({ ref: "key e:2", action: "create" });
    expect(dry.settings).toEqual([{ key: "board.group_by", action: "update", from: "none", to: "tag" }]);
    expect((await cli("show", String(id))).item.title).toBe("renamed"); // dry run wrote nothing

    const done = await cli("import", "json", "--data", data, "--apply");
    expect(done.applied).toBe(true);
    expect((await cli("show", String(id))).item.title).toBe("exported");
    expect((await cli("settings", "get", "board.group_by")).value).toBe("tag");
    const fresh = (await cli("focus")).tables.find((t: any) => t.name === "Fresh");
    expect(fresh.items.map((i: any) => [i.title, i.tags])).toEqual([["new one", ["keep"]]]);

    const again = await cli("import", "json", "--data", data);
    expect([again.tables, again.tags, again.items, again.settings]).toEqual([[], [], [], []]);
  });

  test("a bad file is refused, and apply refuses when the diff has problems", async () => {
    expect((await run(board.env, ["import", "json", "--data", "{}", "--json"])).out.error.message).toMatch(/not a .* export/);
    const exp = await cli("export");
    const bad = JSON.stringify({ ...exp, items: [{ title: "x", table: "Nowhere" }], settings: { "ui.font_scale": 999 } });
    const dry = await cli("import", "json", "--data", bad);
    expect(dry.errors).toEqual(['item "x" in Nowhere: no table "Nowhere"', "ui.font_scale: must be 80-150"]);
    const r = await run(board.env, ["import", "json", "--data", bad, "--apply", "--json"]);
    expect(r.code).toBe(2);
    expect(r.out.error.message).toMatch(/import refused: 2 problems/);
  });

  test("bare `import` is still the built-in importer", async () => {
    const r = await run(board.env, ["import"]);
    expect(r.code).toBe(0);
  });
});
