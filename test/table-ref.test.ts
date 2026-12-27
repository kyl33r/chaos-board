// A table is taken by name or by the id the board prints (12 or #12), everywhere a table is taken.
import { afterAll, describe, expect, test } from "bun:test";
import { run, tempBoard } from "./helpers";

const board = tempBoard();
const cli = (args: string[]) => run(board.env, [...args, "--json"]);
afterAll(() => board.cleanup());

describe("table by id", () => {
  test("item add, item move, history, pane tag and table verbs take the id", async () => {
    const t = (await cli(["table", "new", "Roadmap"])).out;
    const other = (await cli(["table", "new", "Later"])).out;
    const add = await cli(["item", "add", String(t.id), "by id"]);
    expect(add.code).toBe(0);
    expect(add.out.item.table).toBe("Roadmap");
    expect((await cli(["item", "add", `#${t.id}`, "by hash"])).out.item.table).toBe("Roadmap");
    const moved = await cli(["item", "move", String(add.out.item.id), String(other.id)]);
    expect(moved.out.item?.table ?? moved.out.table).toBe("Later");
    expect((await cli(["history", "--table", String(t.id)])).out.events.length).toBeGreaterThan(0);
    expect((await cli(["pane", "tag", "worker", String(t.id)])).out).toMatchObject({ table: "Roadmap", table_id: t.id });
    expect((await cli(["table", "rename", String(other.id), "Someday"])).out).toMatchObject({ id: other.id, name: "Someday" });
    expect((await cli(["table", "park", String(other.id)])).out).toMatchObject({ name: "Someday", parked: true });
  });

  test("a name made of digits still wins over an id", async () => {
    const t = (await cli(["table", "new", "2027"])).out;
    expect((await cli(["item", "add", "2027", "named"])).out.item.table).toBe("2027");
    expect(t.id).not.toBe(2027);
  });

  test("an unknown ref names each table with its id", async () => {
    const r = await cli(["item", "add", "9999", "x"]);
    expect(r.code).toBe(1);
    expect(r.out.error.fix).toMatch(/Roadmap \(\d+\)/);
  });
});
