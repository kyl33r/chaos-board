// Read snapshots (snapshot.ts, docs/performance.md): an answer is handed out again until a table it read changes
// (from this connection or another process), its time runs out, or never for its own writes; a slow one is served
// stale while it rebuilds; the overview answers each source as its own URL does, and 304 when nothing changed.
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open } from "../store";
import { ensureVersions, onRebuilt, overview, snapshot, versions, OVERVIEW_SOURCES, type Spec } from "../snapshot";

const dir = mkdtempSync(`${tmpdir()}/chaos-snapshot-`);
process.env.CHAOS_DATA_DIR = dir;
const path = `${dir}/t.db`;
const db = open(path);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
db.exec("CREATE TABLE IF NOT EXISTS t_a (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE IF NOT EXISTS t_b (id INTEGER PRIMARY KEY, v TEXT); CREATE VIEW IF NOT EXISTS t_view AS SELECT v FROM t_a");

let builds = 0;
const readA = (ttlMs = 60_000): Spec => ({ ttlMs, build: () => { builds++; return JSON.stringify(db.query("SELECT v FROM t_a ORDER BY id").all()); } });

describe("table versions", () => {
  test("a write of any kind, from this connection or another, bumps its table's version and no other", () => {
    ensureVersions(db);
    const v0 = versions(db);
    db.run("INSERT INTO t_a (v) VALUES ('one')");
    db.run("UPDATE t_a SET v = 'uno'");
    const other = new Database(path); // another process: a CLI call, an agent, the importer
    other.run("DELETE FROM t_a WHERE v = 'nothing'"); // matches no row: no change
    other.run("INSERT INTO t_a (v) VALUES ('two')");
    other.close();
    const v1 = versions(db);
    expect((v1.get("t_a") ?? 0) - (v0.get("t_a") ?? 0)).toBe(3);
    expect(v1.get("t_b") ?? 0).toBe(v0.get("t_b") ?? 0);
  });
  test("a table created after the triggers went in gets them on the next read", async () => {
    ensureVersions(db);
    db.exec("CREATE TABLE t_late (id INTEGER PRIMARY KEY)");
    ensureVersions(db);
    db.run("INSERT INTO t_late DEFAULT VALUES");
    expect(versions(db).get("t_late")).toBe(1);
  });
});

describe("a snapshot", () => {
  test("is handed out again until a table it read changes; a write elsewhere leaves it", async () => {
    builds = 0;
    const a = await snapshot(db, "a1", readA());
    expect([a.state, builds]).toEqual(["built", 1]);
    expect((await snapshot(db, "a1", readA())).state).toBe("hit");
    db.run("INSERT INTO t_b (v) VALUES ('unrelated')");
    expect((await snapshot(db, "a1", readA())).state).toBe("hit");
    db.run("INSERT INTO t_a (v) VALUES ('three')");
    const c = await snapshot(db, "a1", readA());
    expect([c.state, builds]).toEqual(["built", 2]);
    expect(c.snap!.body).toContain("three");
    expect(c.snap!.deps).toEqual(["t_a"]);
  });
  test("sees another process's write", async () => {
    await snapshot(db, "a2", readA());
    const other = new Database(path);
    other.run("INSERT INTO t_a (v) VALUES ('from the cli')");
    other.close();
    const s = await snapshot(db, "a2", readA());
    expect(s.state).toBe("built");
    expect(s.snap!.body).toContain("from the cli");
  });
  test("a view depends on the tables under it", async () => {
    const spec: Spec = { ttlMs: 60_000, build: () => JSON.stringify(db.query("SELECT count(*) AS n FROM t_view").get()) };
    const s = await snapshot(db, "v1", spec);
    expect(s.snap!.deps).toEqual(["t_a"]);
    db.run("INSERT INTO t_a (v) VALUES ('via the view')");
    expect((await snapshot(db, "v1", spec)).state).toBe("built");
  });
  test("is rebuilt when its time runs out, whatever the database says", async () => {
    await snapshot(db, "a3", readA(30));
    expect((await snapshot(db, "a3", readA(30))).state).toBe("hit");
    await Bun.sleep(40);
    expect((await snapshot(db, "a3", readA(30))).state).toBe("built");
  });
  test("a lazy one whose time ran out is served stale while it rebuilds; after a write it is waited for", async () => {
    const spec: Spec = { ...readA(30), lazy: true };
    await snapshot(db, "lazy", spec);
    await Bun.sleep(40);
    expect((await snapshot(db, "lazy", spec)).state).toBe("stale");
    await Bun.sleep(5);
    expect((await snapshot(db, "lazy", spec)).state).toBe("hit");
    db.run("INSERT INTO t_a (v) VALUES ('lazy but written')");
    const s = await snapshot(db, "lazy", spec);
    expect(s.state).toBe("built");
    expect(s.snap!.body).toContain("lazy but written");
  });
  test("its own writes (a read that caches what it fetched) do not make it stale", async () => {
    let fetched = 0;
    const spec: Spec = { ttlMs: 60_000, build: () => {
      const row = db.query<{ v: string }, []>("SELECT v FROM t_b WHERE id = 1000").get();
      if (row) return row.v;
      fetched++;
      db.run("INSERT OR REPLACE INTO t_b (id, v) VALUES (1000, '\"fetched\"')");
      return '"fetched"';
    } };
    await snapshot(db, "own", spec);
    expect((await snapshot(db, "own", spec)).state).toBe("hit");
    expect(fetched).toBe(1);
  });
  test("a failed build keeps the last answer", async () => {
    let fail = false;
    const spec: Spec = { ttlMs: 60_000, build: () => (fail ? null : JSON.stringify(db.query("SELECT count(*) AS n FROM t_a").get())) };
    const first = (await snapshot(db, "f1", spec)).snap!.body;
    fail = true;
    db.run("INSERT INTO t_a (v) VALUES ('x')");
    expect((await snapshot(db, "f1", spec)).snap!.body).toBe(first);
  });
});

describe("a slow snapshot", () => {
  test("is pending at first, then served stale while it rebuilds in the background, and says when it changed", async () => {
    let n = 0;
    const heard: string[] = [];
    onRebuilt((k) => heard.push(k));
    const spec: Spec = { ttlMs: 60_000, slow: true, build: async () => { await Bun.sleep(20); db.query("SELECT 1 FROM t_a LIMIT 1").get(); return String(++n); } };
    expect((await snapshot(db, "slow", spec)).state).toBe("pending");
    await Bun.sleep(40);
    expect(heard).toContain("slow");
    const hit = await snapshot(db, "slow", spec);
    expect([hit.state, hit.snap!.body]).toEqual(["hit", "1"]);
    db.run("INSERT INTO t_a (v) VALUES ('slow change')");
    const t = performance.now();
    const stale = await snapshot(db, "slow", spec);
    expect(performance.now() - t).toBeLessThan(15); // not waited for
    expect([stale.state, stale.snap!.body]).toEqual(["stale", "1"]);
    await Bun.sleep(40);
    expect((await snapshot(db, "slow", spec)).snap!.body).toBe("2");
  });
});

describe("the overview", () => {
  // Each source answered by a stand-in for its URL that reads one table.
  const bodies: Record<string, () => string> = {};
  for (const k of Object.keys(OVERVIEW_SOURCES)) bodies[OVERVIEW_SOURCES[k].url] = () => JSON.stringify({ k, rows: db.query(`SELECT count(*) AS n FROM ${k === "goals" ? "t_a" : "t_b"}`).get() });
  const local = async (p: string) => new Response(bodies[p]?.() ?? "{}");
  const get = (have = "") => overview(db, new URL(`http://x/api/overview${have ? `?have=${encodeURIComponent(have)}` : ""}`), new Request("http://x/api/overview"), local);
  test("answers every source as its own URL does, then 304 for the same mark, then only what changed", async () => {
    let r = await get();
    for (let i = 0; i < 20 && (await r.clone().json()).pending.length; i++) { await Bun.sleep(25); r = await get(); } // the slow ones land
    const o = await r.json();
    expect(o.pending).toEqual([]);
    for (const [k, s] of Object.entries(OVERVIEW_SOURCES)) expect(JSON.stringify(o.sources[k])).toBe(bodies[s.url]());
    expect((await get(o.mark)).status).toBe(304);
    db.run("INSERT INTO t_a (v) VALUES ('a goal changed')");
    const d = await (await get(o.mark)).json();
    expect(Object.keys(d.sources)).toEqual(["goals"]);
    expect(d.mark).not.toBe(o.mark);
  });
});
