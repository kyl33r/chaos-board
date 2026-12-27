// find by title, and one id convention: the id is the word after the command; --id and --title name it too.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { run, tempBoard } from "./helpers";

const board = tempBoard();
const cli = (args: string[], json = true) => run(board.env, json ? [...args, "--json"] : args);
afterAll(() => board.cleanup());

let goal = 0, step = 0, task = 0;
beforeAll(async () => {
  const g = await cli(["goal", "add", "Ship the widget", "--gate", "write the widget audit"]);
  expect(g.code).toBe(0);
  goal = (await cli(["find", "ship widget"])).out.results[0].id;
  step = (await cli(["find", "widget audit"])).out.results[0].id;
  task = (await cli(["item", "add", "Work", "Unrelated chore"])).out.item.id;
});

describe("find", () => {
  test("every word in the title, any order and case: id, kind, table, title", async () => {
    const r = await cli(["find", "WIDGET", "ship"]);
    expect(r.out.results).toEqual([{ id: goal, kind: "goal", table: "Work", title: "Ship the widget", status: "open" }]);
    expect((await cli(["find", "widget", "--kind", "task"])).out.results.map((x: any) => x.id)).toEqual([step]);
  });

  test("text output is one line per item; done items only with --all", async () => {
    expect((await cli(["find", "chore"], false)).stdout.trim()).toBe(`#${task} task · Work · Unrelated chore`);
    await cli(["item", "done", String(task), "did it"]);
    expect((await cli(["find", "chore"])).out.results).toEqual([]);
    expect((await cli(["find", "chore", "--all"])).out.results[0]).toMatchObject({ id: task, status: "done" });
  });
});

describe("ids", () => {
  test("goal show <id>, goal <id> and goal --id <id> read the same goal", async () => {
    const a = (await cli(["goal", String(goal)])).out;
    expect((await cli(["goal", "show", String(goal)])).out).toEqual(a);
    expect((await cli(["goal", "--id", String(goal)])).out).toEqual(a);
  });

  test("--id fills a command's first id word and the words go to the next one", async () => {
    const r = await cli(["step", "done", "--id", String(step), "audit", "written"]);
    expect(r.code).toBe(0);
    expect((await cli(["show", String(step)])).out.item.status).toBe("done");
  });

  test("--title finds the record by title; an ambiguous title lists the matches", async () => {
    expect((await cli(["goal", "--title", "ship the"])).out.goal.id).toBe(goal);
    expect((await cli(["show", "--title", "ship the"])).out.item.id).toBe(goal);
    await cli(["item", "add", "Work", "Ship the docs"]);
    const amb = await cli(["show", "--title", "ship"]);
    expect(amb.code).toBe(2);
    expect(amb.out.error.message).toContain(`#${goal} Ship the widget`);
  });

  test("item edit --title still sets the title", async () => {
    const id = (await cli(["item", "add", "Work", "old name"])).out.item.id;
    expect((await cli(["item", "edit", String(id), "--title", "new name"])).out.item.title).toBe("new name");
  });

  test("a word where the id goes names the positional form", async () => {
    const r = await cli(["goal", "show", "abc"]);
    expect(r.code).toBe(2);
    expect(r.out.error.fix).toContain("the id is the word after the command");
  });
});
