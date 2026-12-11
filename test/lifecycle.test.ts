// The work-item lifecycle (docs/work-items.md, step 1): one transition table for every kind, restorable
// flags (archived, trashed), an append-only item_events ledger, and the hard rules for agents.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, item, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { handle } from "../actions";
import { uiToken } from "../gate";
import { STORED_KINDS, VERBS } from "../lifecycle";

const dir = mkdtempSync(`${tmpdir()}/chaos-lifecycle-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const master: Ctx = { actor: "cli:master", role: "master" };
const agent: Ctx = { actor: "cli:worker", role: "agent", reason: "test" };
const other: Ctx = { actor: "cli:someone", role: "agent", reason: "test" };
const PAGE = { "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" };
const act = (body: object) => handle(db, new URL("http://x/api/act"), new Request("http://x/api/act", { method: "POST", headers: { "content-type": "application/json", ...PAGE }, body: JSON.stringify(body) }));

const add = async (title: string, more: Record<string, unknown> = {}, ctx: Ctx = UI) => ((await call(db, "item.add", { table: "Work", title, ...more }, ctx)) as any).item.id as number;
const verb = (v: string, id: number, ctx: Ctx = UI, more: Record<string, unknown> = {}) => call(db, `item.${v}`, { id, ...more }, ctx);
const shape = (id: number) => { const i = item(db, id) as any; return { status: i.status, archived: !!i.archived_at, trashed: !!i.trashed_at }; };
const ids = async (name: string, a: Record<string, unknown> = {}) => JSON.stringify(await call(db, name, a, UI));
const events = (id: number) => db.query<{ kind: string; actor: string }, [number]>("SELECT kind, actor FROM item_events WHERE item_id = ? ORDER BY id").all(id);

type Shape = ReturnType<typeof shape>;
const OPEN: Shape = { status: "open", archived: false, trashed: false };
const S = (status: string, f: Partial<Shape> = {}): Shape => ({ ...OPEN, status, ...f });

// Every (start, verb) for every kind: the resulting shape, or null when the verb is refused there.
const TABLE: [string, Shape, string, Shape | null][] = [
  ["open", OPEN, "done", S("done")],
  ["open", OPEN, "dismiss", S("dismissed")],
  ["open", OPEN, "reopen", null],
  ["open", OPEN, "archive", S("open", { archived: true })],
  ["open", OPEN, "trash", S("open", { trashed: true })],
  ["open", OPEN, "restore", null],
  ["open", OPEN, "purge", null],
  ["done", S("done"), "done", null],
  ["done", S("done"), "dismiss", null],
  ["done", S("done"), "reopen", OPEN],
  ["done", S("done"), "archive", S("done", { archived: true })],
  ["done", S("done"), "trash", S("done", { trashed: true })],
  ["dismissed", S("dismissed"), "reopen", OPEN],
  ["dismissed", S("dismissed"), "done", null],
  ["archived", S("open", { archived: true }), "restore", OPEN],
  ["archived", S("open", { archived: true }), "archive", null],
  ["archived", S("open", { archived: true }), "done", null],
  ["archived", S("open", { archived: true }), "trash", S("open", { archived: true, trashed: true })],
  ["trashed", S("open", { trashed: true }), "restore", OPEN],
  ["trashed", S("open", { trashed: true }), "done", null],
  ["trashed", S("open", { trashed: true }), "dismiss", null],
  ["trashed", S("open", { trashed: true }), "archive", null],
  ["trashed", S("open", { trashed: true }), "trash", null],
  ["trashed", S("done", { trashed: true }), "restore", S("done")],
];

/** Put a fresh item of this kind into a start shape through the verbs themselves. */
async function at(kind: string, start: Shape) {
  const id = await add(`${kind} ${start.status}`, kind === "needs-you" ? { kind, needs_you: true } : { kind });
  if (start.status !== "open") await verb(start.status === "done" ? "done" : "dismiss", id);
  if (start.archived) await verb("archive", id);
  if (start.trashed) await verb("trash", id);
  expect(shape(id)).toEqual(start);
  return id;
}

describe("one lifecycle for every kind", () => {
  test("the verbs and kinds under test are the registry's", () => {
    expect([...VERBS].sort()).toEqual(["archive", "dismiss", "done", "purge", "reopen", "restore", "trash"]);
    expect([...STORED_KINDS].sort()).toEqual(["goal", "idea", "needs-you", "pr", "run", "task"]);
  });
  for (const kind of ["task", "run", "idea", "pr", "needs-you", "goal"])
    for (const [name, start, v, end] of TABLE)
      test(`${kind}: ${name} --${v}--> ${end ? JSON.stringify(end) : "refused"}`, async () => {
        const id = await at(kind, start);
        const n = events(id).length;
        if (!end) {
          await expect(verb(v, id)).rejects.toThrow();
          expect(shape(id)).toEqual(start);
          expect(events(id).length).toBe(n);
        } else {
          await verb(v, id);
          expect(shape(id)).toEqual(end);
          expect(events(id).at(-1)).toEqual({ kind: v === "done" ? "done" : v === "dismiss" ? "dismissed" : v === "reopen" ? "reopened" : v === "archive" ? "archived" : v === "trash" ? "trashed" : "restored", actor: "ui" });
        }
      });
  test("purge deletes only a trashed item, for good, and only for the owner", async () => {
    const id = await add("to purge");
    await expect(verb("purge", id)).rejects.toThrow(/only a trashed item/);
    await verb("trash", id);
    await expect(verb("purge", id, master)).rejects.toThrow(/owner/);
    await verb("purge", id);
    expect(() => item(db, id)).toThrow();
    expect(db.query("SELECT COUNT(*) AS n FROM item_tags WHERE item_id = ?").get(id)).toEqual({ n: 0 });
  });
});

describe("hidden items leave every view", () => {
  test("trashed and archived items are gone from the board, Needs You, mine and tag counts; restore brings them back", async () => {
    const id = await add("hidden needs", { needs_you: true });
    await call(db, "item.tag", { id, tags: "+hidecheck" }, UI);
    const seen = async () => ({
      focus: (await ids("focus")).includes(`"hidden needs"`),
      needs: (await ids("needs")).includes(`"hidden needs"`),
      mine: ((await call(db, "mine", { text: "hidden needs" }, UI)) as any).entries.some((e: any) => e.title === "hidden needs"),
      tag: ((await call(db, "tag.list", {}, UI)) as any).tags.find((t: any) => t.name === "hidecheck")?.items,
    });
    expect(await seen()).toEqual({ focus: true, needs: true, mine: true, tag: 1 });
    for (const v of ["trash", "archive"]) {
      await verb(v, id);
      expect(await seen()).toEqual({ focus: false, needs: false, mine: false, tag: 0 });
      await verb("restore", id);
      expect(await seen()).toEqual({ focus: true, needs: true, mine: true, tag: 1 });
    }
  });
  test("chaos trash lists trashed and archived items so they can be restored", async () => {
    const a = await add("in the trash"), b = await add("in the archive");
    await verb("trash", a);
    await verb("archive", b);
    const r = (await call(db, "trash", {}, UI)) as any;
    expect(r.trashed.map((i: any) => i.id)).toContain(a);
    expect(r.archived.map((i: any) => i.id)).toContain(b);
    expect(r.trashed.map((i: any) => i.id)).not.toContain(b);
  });
});

describe("the hard rules", () => {
  test("an agent can't dismiss, archive or trash a needs-you item", async () => {
    const id = await add("owner decides", { needs_you: true, owner: "worker" }, agent);
    for (const v of ["dismiss", "archive", "trash"]) await expect(verb(v, id, agent)).rejects.toThrow(/needs-you/);
    expect(shape(id)).toEqual(OPEN);
  });
  test("an agent archives and restores its own items only, and never trashes or purges", async () => {
    const mine = await add("my task", { owner: "worker" }, agent);
    const theirs = await add("their task", { owner: "someone" }, other);
    await verb("archive", mine, agent);
    await verb("restore", mine, agent);
    await expect(verb("archive", theirs, agent)).rejects.toThrow(/outside worker's items/);
    await expect(verb("trash", mine, agent)).rejects.toThrow(/owner or the master/);
    await verb("trash", mine, master);
    await expect(verb("restore", mine, agent)).rejects.toThrow(/owner or the master/); // a trashed item comes back by the one who trashed it
    await expect(verb("purge", mine, agent)).rejects.toThrow(/owner/);
  });
  test("done on a needs-you item keeps its rule: an agent with no approval sent to it is refused", async () => {
    const id = await add("needs owner", { needs_you: true }, agent);
    await expect(verb("done", id, agent, { evidence: "x" })).rejects.toThrow(/needs-you/);
    await verb("done", id, master);
    expect(shape(id).status).toBe("done");
  });
});

describe("the ledger", () => {
  test("every transition appends one event with actor, session and data; nothing edits it", async () => {
    const id = await add("ledgered");
    await verb("done", id, { ...master, session: "s-1" }, { evidence: "MR !1 merged" });
    await verb("reopen", id);
    const rows = db.query<any, [number]>("SELECT actor, session, kind, data FROM item_events WHERE item_id = ? ORDER BY id").all(id);
    expect(rows.map((r) => [r.actor, r.session, r.kind, JSON.parse(r.data)])).toEqual([
      ["cli:master", "s-1", "done", { from: "open", evidence: "MR !1 merged" }],
      ["ui", null, "reopened", { from: "done" }],
    ]);
    expect(() => db.run("UPDATE item_events SET kind = 'x' WHERE item_id = ?", [id])).toThrow(/append-only/);
    expect(() => db.run("DELETE FROM item_events WHERE item_id = ?", [id])).toThrow(/append-only/);
  });
});

describe("the row actions", () => {
  test("dismiss, archive, trash and restore run on item rows from the page", async () => {
    const id = await add("row verbs");
    for (const [a, s] of [["dismiss", S("dismissed")], ["archive", S("dismissed", { archived: true })], ["restore", S("dismissed")], ["trash", S("dismissed", { trashed: true })], ["restore", S("dismissed")]] as const) {
      expect((await act({ action: a, item: id }))!.status).toBe(200);
      expect(shape(id)).toEqual(s);
    }
  });
});

describe("the kind registry", () => {
  test("says which row kinds take a reply (Yes / No and the reply box)", async () => {
    const k = ((await call(db, "kinds", {}, agent)) as any).kinds;
    const reply = Object.fromEntries(k.map((x: any) => [x.kind, x.reply]));
    expect(reply).toEqual({ task: true, run: true, idea: true, pr: true, "needs-you": true, goal: false, "pane-wait": true, permission: false });
  });
});
