import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { run, tempBoard } from "./helpers";

const board = tempBoard();
const cli = (args: string[], opts?: { stdin?: string; pane?: string }) => run(board.env, [...args, "--json"], opts);

beforeAll(async () => {
  expect((await cli(["table", "new", "Roadmap"])).code).toBe(0);
});
afterAll(() => board.cleanup());

const ITEM_KEYS = ["id", "title", "table", "position", "kind", "status", "needs_you", "pinned", "owner", "link", "note", "tags", "key", "updated_at", "priority", "run_state", "claimed_by", "closed_owner", "ask", "revision", "approval", "owner_runs", "goals", "machine"].sort();

describe("JSON shapes and exit codes", () => {
  test("item add returns ok, created and a full item with its id", async () => {
    const r = await cli(["item", "add", "Roadmap", "Write", "the", "spec"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ ok: true, created: true, changed: [] });
    expect(Object.keys(r.out.item).sort()).toEqual(ITEM_KEYS);
    expect(r.out.item).toMatchObject({ title: "Write the spec", table: "Roadmap", status: "open" });
  });

  test("focus and table list carry table ids", async () => {
    const f = await cli(["focus"]);
    expect(f.code).toBe(0);
    const t = f.out.tables.find((x: any) => x.name === "Roadmap");
    expect(t).toMatchObject({ rank: expect.any(Number), name: "Roadmap" });
    expect(typeof t.id).toBe("number");
    expect(f.out.inbox).toHaveProperty("total");
    const l = await cli(["table", "list"]);
    expect(l.out.tables.every((x: any) => typeof x.id === "number")).toBe(true);
  });

  test("not found exits 1 with code, message and fix", async () => {
    const r = await cli(["show", "9999"]);
    expect(r.code).toBe(1);
    expect(r.out.ok).toBe(false);
    expect(r.out.error.code).toBe("not_found");
    expect(r.out.error.fix).toBeTruthy();
  });

  test("invalid input exits 2", async () => {
    expect((await cli(["item", "pin", "abc"])).code).toBe(2);
    expect((await cli(["item", "add", "Roadmap", "x", "--bogus", "1"])).out.error.code).toBe("invalid");
    const unknown = await cli(["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.out.error.code).toBe("invalid");
  });

  test("--help prints usage from the registry and exits 0", async () => {
    const r = await run(board.env, ["item", "up", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("item reorder");
    expect(r.stdout).toContain("--reason");
  });
});

describe("item add --key", () => {
  test("upserts: same key twice is one item and no new event", async () => {
    const a = await cli(["item", "add", "Roadmap", "Review !123", "--key", "pr:repo!123"]);
    const before = (await cli(["history", String(a.out.item.id)])).out.events.length;
    const b = await cli(["item", "add", "Roadmap", "Review !123", "--key", "pr:repo!123"]);
    expect(b.out).toMatchObject({ ok: true, created: false, changed: [] });
    expect(b.out.item.id).toBe(a.out.item.id);
    expect((await cli(["history", String(a.out.item.id)])).out.events.length).toBe(before);
    const c = await cli(["item", "add", "Roadmap", "Review !123 (rebased)", "--key", "pr:repo!123"]);
    expect(c.out.changed).toEqual(["title"]);
    const hits = (await cli(["focus"])).out.tables.find((t: any) => t.name === "Roadmap").items.filter((i: any) => i.key === "pr:repo!123");
    expect(hits).toHaveLength(1);
  });
});

describe("hard rules", () => {
  test("a table with open items can't be deleted", async () => {
    await cli(["table", "new", "Scratch"]);
    const { out } = await cli(["item", "add", "Scratch", "temp"]);
    const r = await cli(["table", "delete", "Scratch"]);
    expect(r.code).toBe(1);
    expect(r.out.error.code).toBe("conflict");
    await cli(["item", "done", String(out.item.id), "not needed"]);
    const ok = await cli(["table", "delete", "Scratch"]);
    expect(ok.out).toMatchObject({ ok: true, deleted: true, name: "Scratch" });
  });

  test("needs-you items are marked done only by the owner or the master", async () => {
    const { out } = await cli(["item", "add", "Roadmap", "Approve the budget", "--needs-you"]);
    const id = String(out.item.id);
    const agent = await cli(["item", "done", id, "looks fine"], { pane: "pane:worker" });
    expect(agent.code).toBe(1);
    expect(agent.out.error.code).toBe("forbidden");
    const stillOpen = (await cli(["focus"])).out.tables.find((t: any) => t.name === "Roadmap").items.some((i: any) => String(i.id) === id);
    expect(stillOpen).toBe(true);
    const owner = await cli(["item", "done", id, "approved"]); // no pane: the owner's own shell
    expect(owner.code).toBe(0);
    expect(owner.out.item.status).toBe("done");
  });
});

describe("actor and reason", () => {
  test("events record the calling pane and the reason", async () => {
    const { out } = await cli(["item", "add", "Roadmap", "Tag me", "--reason", "filed my PR"], { pane: "pane:writer" });
    const ev = (await cli(["history", String(out.item.id)])).out.events;
    expect(ev.at(-1)).toMatchObject({ actor: "cli:pane:writer", reason: "filed my PR", item_id: out.item.id, table: "Roadmap" });
    expect(typeof ev.at(-1).id).toBe("number");
  });

  test("re-ranking a table from an agent pane needs a reason quoting the ask", async () => {
    const no = await cli(["table", "rank", "Roadmap", "1"], { pane: "pane:writer" });
    expect(no.code).toBe(2);
    const yes = await cli(["table", "rank", "Roadmap", "1", "--reason", 'owner: "put Roadmap first"'], { pane: "pane:writer" });
    expect(yes.out).toMatchObject({ ok: true, name: "Roadmap", rank: 1 });
  });
});

describe("batch input", () => {
  test("--json - reads a JSON array from stdin and reports each result", async () => {
    const stdin = JSON.stringify([{ table: "Roadmap", title: "Batch A" }, { table: "Nowhere", title: "Batch B" }, { table: "Roadmap", title: "Batch C" }]);
    const r = await run(board.env, ["item", "add", "--json", "-"], { stdin });
    expect(r.code).toBe(1);
    expect(r.out.ok).toBe(false);
    expect(r.out.results.map((x: any) => x.ok)).toEqual([true, false, true]);
    expect(r.out.results[1].error.code).toBe("not_found");
  });

  test("one object per line also works", async () => {
    const stdin = '{"table":"Roadmap","title":"Line 1"}\n{"table":"Roadmap","title":"Line 2"}\n';
    const r = await run(board.env, ["item", "add", "--json", "-"], { stdin });
    expect(r.code).toBe(0);
    expect(r.out.results.map((x: any) => x.item.title)).toEqual(["Line 1", "Line 2"]);
  });
});

describe("reorder", () => {
  test("up, down and top change the position inside the table", async () => {
    await cli(["table", "new", "Order"]);
    const ids: string[] = [];
    for (const t of ["one", "two", "three"]) ids.push(String((await cli(["item", "add", "Order", t])).out.item.id));
    const order = async () => (await cli(["focus"])).out.tables.find((t: any) => t.name === "Order").items.map((i: any) => i.title);
    expect((await cli(["item", "up", ids[2]])).out.position).toBe(2);
    expect(await order()).toEqual(["one", "three", "two"]);
    await cli(["item", "down", ids[0]]);
    expect(await order()).toEqual(["three", "one", "two"]);
    await cli(["item", "top", ids[1]]);
    expect(await order()).toEqual(["two", "three", "one"]);
    const moved = await cli(["item", "move", ids[0], "--table", "Roadmap", "--position", "top"]);
    expect(moved.out).toMatchObject({ table: "Roadmap", position: 1 });
  });

  test("shorthands map to the right fields", async () => {
    const id = String((await cli(["item", "add", "Order", "shorthand"])).out.item.id);
    expect((await cli(["item", "note", id, "see", "the", "doc"])).out.item.note).toBe("see the doc");
    expect((await cli(["item", "needs", id, "on"])).out.item.needs_you).toBe(true);
    expect((await cli(["item", "pin", id])).out.item.pinned).toBe(true);
    expect((await cli(["item", "unpin", id])).out.item.pinned).toBe(false);
    expect((await cli(["item", "edit", id, "--title", "renamed"])).out.item.title).toBe("renamed");
  });
});

describe("help on a group word", () => {
  test("board secrets --help lists every secrets command, the CLI-only set, push and run included; an unknown word still fails", async () => {
    for (const args of [["secrets", "--help"], ["help", "secrets"]]) {
      const r = await run(board.env, args);
      expect(r.code).toBe(0);
      for (const w of ["secrets set <NAME>", "secrets push", "secrets run NAME", "secrets allow", "secrets verify", "secrets need"]) expect(r.stdout).toContain(w);
    }
    expect((await run(board.env, ["nosuchgroup", "--help"])).code).not.toBe(0);
  });
});
