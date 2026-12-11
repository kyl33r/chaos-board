// Sources are adapters (docs/work-items.md, step 2): one upsertItems writes what an adapter sees.
// It is idempotent, never overwrites a field someone edited, resolves through the lifecycle with an
// `auto` event, and never brings back an archived or trashed item.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, item, open, UI } from "../store";
import { call } from "../api";
import { ADAPTERS, upsertItems, type Upsert } from "../sources";

const dir = mkdtempSync(`${tmpdir()}/chaos-sources-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const row = (o: Partial<Upsert> = {}): Upsert => ({ key: `pr:repo!${++n}`, title: `repo !${n} fix`, kind: "pr", link: `https://example.com/repo/merge_requests/${n}`, needs_you: 0, meta: "ready · success", done: false, source: "auto:pr:repo", ...o });
const idOf = (key: string) => db.query<{ id: number }, [string]>("SELECT id FROM items WHERE key = ?").get(key)!.id;
const evs = (id: number) => db.query<{ kind: string; data: string }, [number]>("SELECT kind, data FROM item_events WHERE item_id = ? ORDER BY id").all(id).map((e) => ({ kind: e.kind, ...JSON.parse(e.data) }));
const snapshot = () => JSON.stringify([
  db.query("SELECT * FROM items ORDER BY id").all(),
  db.query("SELECT COUNT(*) AS n FROM item_events").get(),
  db.query("SELECT COUNT(*) AS n FROM events").get(),
]);

describe("upsertItems", () => {
  test("the adapters are needs.d and the PR cache", () => {
    expect(ADAPTERS.map((a) => a.source)).toEqual(["needs", "pr"]);
  });

  test("is idempotent: the same input twice changes nothing the second time", () => {
    const rows = [row(), row(), row({ done: true })];
    upsertItems(db, "pr", rows);
    const before = snapshot();
    expect(upsertItems(db, "pr", rows)).toEqual({ added: 0, updated: 0, done: 0, dismissed: 0, reopened: 0 });
    expect(snapshot()).toBe(before);
  });

  test("never overwrites a field someone edited; untouched fields follow the source", async () => {
    const r = row();
    upsertItems(db, "pr", [r]);
    const id = idOf(r.key);
    await call(db, "item.update", { id, title: "my own title" }, UI);
    upsertItems(db, "pr", [{ ...r, title: "repo fix (rebased)", meta: "ready · running" }]);
    expect(item(db, id)).toMatchObject({ title: "my own title", meta: "ready · running" });
  });

  test("done in the source closes it through the lifecycle, as an auto event with its rule", () => {
    const r = row();
    upsertItems(db, "pr", [r]);
    upsertItems(db, "pr", [{ ...r, done: true }]);
    const id = idOf(r.key);
    expect(item(db, id).status).toBe("done");
    expect(evs(id).at(-1)).toEqual({ kind: "auto", to: "done", from: "open", rule: "done in auto:pr:repo" });
  });

  test("a row that leaves its source is dismissed (auto); it reopens when the row comes back", () => {
    const r = row();
    upsertItems(db, "pr", [r]);
    const id = idOf(r.key);
    upsertItems(db, "pr", []);
    expect(item(db, id).status).toBe("dismissed");
    expect(evs(id).at(-1)).toEqual({ kind: "auto", to: "dismissed", from: "open", rule: "gone from the pr source" });
    upsertItems(db, "pr", [r]);
    expect(item(db, id).status).toBe("open");
    expect(evs(id).at(-1)).toEqual({ kind: "auto", to: "open", from: "dismissed", rule: "back in auto:pr:repo" });
  });

  test("a person's done or dismiss stays, even while the source still lists the row", async () => {
    const a = row(), b = row();
    upsertItems(db, "pr", [a, b]);
    await call(db, "item.done", { id: idOf(a.key) }, UI);
    await call(db, "item.dismiss", { id: idOf(b.key) }, UI);
    upsertItems(db, "pr", [a, b]);
    upsertItems(db, "pr", []);
    upsertItems(db, "pr", [a, b]);
    expect([item(db, idOf(a.key)).status, item(db, idOf(b.key)).status]).toEqual(["done", "dismissed"]);
  });

  test("never brings back an archived or trashed item, and leaves its state alone", async () => {
    const a = row(), b = row();
    upsertItems(db, "pr", [a, b]);
    await call(db, "item.archive", { id: idOf(a.key) }, UI);
    await call(db, "item.trash", { id: idOf(b.key) }, UI);
    upsertItems(db, "pr", []);
    upsertItems(db, "pr", [{ ...a, done: true }, b]);
    expect(item(db, idOf(a.key))).toMatchObject({ status: "open", archived_at: expect.any(Number) });
    expect(item(db, idOf(b.key))).toMatchObject({ status: "open", trashed_at: expect.any(Number) });
  });

  test("a done row it never saw is not created", () => {
    const r = row({ done: true });
    upsertItems(db, "pr", [r]);
    expect(db.query("SELECT 1 FROM items WHERE key = ?").get(r.key)).toBeNull();
  });
});

describe("the old gone state", () => {
  test("is migrated to dismissed with an auto event, once", () => {
    const d2 = mkdtempSync(`${tmpdir()}/chaos-gone-`);
    const a = open(`${d2}/t.db`);
    upsertItems(a, "pr", [row({ key: "pr:legacy" })]);
    const id = a.query<{ id: number }, []>("SELECT id FROM items WHERE key = 'pr:legacy'").get()!.id;
    a.run("UPDATE items SET status = 'gone' WHERE id = ?", [id]);
    closeDb(a);
    const b = open(`${d2}/t.db`);
    expect(b.query<{ status: string }, [number]>("SELECT status FROM items WHERE id = ?").get(id)!.status).toBe("dismissed");
    expect(b.query<{ kind: string; data: string }, [number]>("SELECT kind, data FROM item_events WHERE item_id = ?").all(id).map((e) => [e.kind, JSON.parse(e.data).rule])).toEqual([["auto", "gone from its source (before the lifecycle)"]]);
    upsertItems(b, "pr", [row({ key: "pr:legacy" })]);
    expect(b.query<{ status: string }, [number]>("SELECT status FROM items WHERE id = ?").get(id)!.status).toBe("open"); // it came back
    closeDb(b);
    rmSync(d2, { recursive: true, force: true });
  });
});
