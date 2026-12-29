// Stats: synthetic transcripts in a temp dir under the worktree's tmp/, a temp board.db.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { open, ops, UI } from "../store";
import { transition } from "../lifecycle";
import { activity, biggestReloads, parseSpend, refresh, sparklines, spendFor, usageReport, type StatsOpts } from "../stats";
import type { Database } from "bun:sqlite";

const ROOT = `${import.meta.dir}/../tmp/stats-test-${process.pid}`;
const H = 3600;
const T0 = Math.floor(Date.now() / 1000);
const NOW = T0 - (T0 % H) + 30 * 60; // half past the current hour (file mtimes must look recent)
const iso = (t: number) => new Date(t * 1000).toISOString();
const SECRET = "do-not-store-this-text";

let n = 0;
let dir: string, db: Database, o: StatsOpts;

function line(at: number, u: { i?: number; o?: number; cw?: number; cr?: number }, opts: { id?: string; side?: boolean; type?: string } = {}) {
  return JSON.stringify({
    parentUuid: null, isSidechain: !!opts.side, type: opts.type ?? "assistant", sessionId: "x",
    message: {
      id: opts.id ?? `msg_${++n}`, type: "message", role: "assistant",
      content: [{ type: "text", text: `${SECRET} "usage":{"output_tokens":999999}` }],
      usage: { input_tokens: u.i ?? 0, output_tokens: u.o ?? 0, cache_creation_input_tokens: u.cw ?? 0, cache_read_input_tokens: u.cr ?? 0, cache_creation: { ephemeral_5m_input_tokens: u.cw ?? 0 } },
    },
    timestamp: iso(at),
  }) + "\n";
}

function transcript(sid: string, body: string, agent?: string) {
  const d = agent ? `${dir}/projects/proj/${sid}/subagents` : `${dir}/projects/proj`;
  mkdirSync(d, { recursive: true });
  const f = agent ? `${d}/agent-${agent}.jsonl` : `${d}/${sid}.jsonl`;
  writeFileSync(f, body);
  return f;
}

function session(pid: number, sid: string, name: string) {
  mkdirSync(`${dir}/sessions`, { recursive: true });
  writeFileSync(`${dir}/sessions/${pid}.json`, JSON.stringify({ pid, sessionId: sid, name, kind: "interactive" }));
}

const pane = (name: string, table?: string) => {
  db.run("INSERT INTO panes (name, state) VALUES (?, 'idle')", [name]);
  if (table) ops.paneTag(db, UI, name, table);
};

beforeEach(() => {
  dir = `${ROOT}/${++n}`;
  mkdirSync(dir, { recursive: true });
  db = open(`${dir}/board.db`);
  o = { claudeDir: dir, dataDir: `${dir}/data`, backfillDays: 8, runDirs: [], now: NOW };
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("transcript scan", () => {
  test("counts each response once, attributes subagents to the parent session, and keeps no text", () => {
    const t = NOW - 2 * H;
    transcript("s1",
      line(t, { i: 10, o: 100, cw: 1000, cr: 5000 }, { id: "msg_a" }) +
      line(t + 1, { i: 10, o: 120, cw: 1000, cr: 5000 }, { id: "msg_a" }) + // same response, later line: replaces
      line(t + 5, { i: 0, o: 0 }) + // all-zero usage: ignored
      JSON.stringify({ type: "user", message: { content: SECRET }, timestamp: iso(t) }) + "\n" +
      line(t + 60, { i: 1, o: 10, cw: 250_000, cr: 0 }));
    transcript("s1", line(t + 90, { i: 2, o: 30, cw: 50, cr: 700 }, { side: true }), "a1");
    session(11, "s1", "builder");
    pane("builder");

    refresh(db, o);
    const r = usageReport(db, "pane", "24h", o);
    expect(r.rows).toHaveLength(1);
    const b = r.rows[0];
    expect(b).toMatchObject({ name: "builder", calls: 3, sub_calls: 1, input: 13, output: 160, cache_write: 251_050, cache_read: 5700, reloads: 1, peak_ctx: 250_001 });
    expect(b.weighted).toBe(Math.round(160 * 5 + 13 + 251_050 * 1.25 + 5700 * 0.1));

    const dump = JSON.stringify(db.query("SELECT * FROM stats_files").all()) + JSON.stringify(db.query("SELECT * FROM stats_hourly").all());
    expect(dump).not.toContain(SECRET);
    expect(biggestReloads(db, "24h", o)).toEqual([{ at: t + 60, pane: "builder", size: 250_000, subagent: false }]);
  });

  test("a refresh reads only appended complete lines", () => {
    const t = NOW - H;
    const f = transcript("s2", line(t, { o: 10 }));
    expect(refresh(db, o).changed).toBe(1);
    const quiet = refresh(db, o);
    expect(quiet.changed).toBe(0);
    expect(quiet.bytes).toBe(0);

    const next = line(t + 10, { o: 20 });
    appendFileSync(f, next.slice(0, 40)); // a line still being written
    refresh(db, o);
    expect(usageReport(db, "pane", "24h", o).total.output).toBe(10);
    appendFileSync(f, next.slice(40));
    expect(refresh(db, o).bytes).toBe(Buffer.byteLength(next));
    expect(usageReport(db, "pane", "24h", o).total).toMatchObject({ output: 30, calls: 2 });
  });

  test("a repeated response line split across two refreshes still counts once", () => {
    const t = NOW - H;
    const f = transcript("s3", line(t, { o: 10, cr: 100 }, { id: "msg_z" }));
    refresh(db, o);
    appendFileSync(f, line(t + 1, { o: 40, cr: 100 }, { id: "msg_z" }));
    refresh(db, o);
    expect(usageReport(db, "pane", "24h", o).total).toMatchObject({ calls: 1, output: 40, cache_read: 100 });
  });

  test("the first scan skips transcripts older than the backfill window", () => {
    const f = transcript("old", line(NOW - 20 * 86400, { o: 10 }));
    const past = new Date((NOW - 20 * 86400) * 1000);
    require("node:fs").utimesSync(f, past, past);
    refresh(db, o);
    expect(usageReport(db, "pane", "7d", o).total.calls).toBe(0);
  });
});

describe("attribution", () => {
  test("by pane: unmatched sessions are other; by table: the sum of its tagged panes; windows cut by since", () => {
    ops.tableNew(db, UI, "Alpha");
    pane("p1", "Alpha");
    pane("p2", "Alpha");
    pane("p3");
    session(1, "s1", "p1");
    session(2, "s2", "p2");
    session(3, "s3", "nobody");
    transcript("s1", line(NOW - H, { o: 100 }));
    transcript("s2", line(NOW - H, { o: 10 }) + line(NOW - 3 * 86400, { o: 1000 }));
    transcript("s3", line(NOW - H, { o: 7 }));
    refresh(db, o);

    const byPane = Object.fromEntries(usageReport(db, "pane", "24h", o).rows.map((r) => [r.name, r.output]));
    expect(byPane).toEqual({ p1: 100, p2: 10, other: 7 });
    expect(usageReport(db, "table", "24h", o).rows.map((r) => [r.name, r.output])).toEqual([["Alpha", 110]]);
    expect(usageReport(db, "table", "7d", o).rows[0].output).toBe(1110);

    const spark = sparklines(db, o).find((s) => s.pane === "p1")!;
    expect(spark.points).toHaveLength(24);
    expect(spark.points[22]).toBe(500); // NOW - 1h sits in the second-to-last hour
  });

  test("by project: the sum of the panes in it now; a pane in two projects counts in both; the rest is no project", () => {
    ops.itemAdd(db, UI, "Work", "Atlas", { kind: "goal", key: "domain:atlas" });
    ops.itemAdd(db, UI, "Work", "Beacon", { kind: "goal", key: "domain:beacon" });
    for (const p of ["p1", "p2", "p3"]) pane(p);
    ops.paneTags(db, UI, "p1", ["atlas"], []);
    ops.paneTags(db, UI, "p2", ["atlas", "beacon"], []);
    session(1, "s1", "p1");
    session(2, "s2", "p2");
    session(3, "s3", "p3");
    transcript("s1", line(NOW - H, { o: 100 }));
    transcript("s2", line(NOW - H, { o: 10 }));
    transcript("s3", line(NOW - H, { o: 7 }));
    refresh(db, o);
    const rows = usageReport(db, "project", "24h", o).rows;
    expect(rows.map((r) => [r.name, r.project, r.output])).toEqual([["atlas", "atlas", 110], ["beacon", "beacon", 10], ["no project", null, 7]]);
  });

  test("by item: the owner's usage over the item's span, split evenly with a concurrent item; no owner is unknown", () => {
    ops.tableNew(db, UI, "Alpha");
    pane("w");
    session(1, "s1", "w");
    const h0 = NOW - (NOW % H) - 4 * H; // four whole hours ago
    transcript("s1", line(h0 + 100, { o: 100 }) + line(h0 + H + 100, { o: 200 }) + line(h0 + 2 * H + 100, { o: 400 }));
    refresh(db, o);
    const a = ops.itemAdd(db, UI, "Alpha", "solo then shared", { owner_pane: "w" });
    const b = ops.itemAdd(db, UI, "Alpha", "shared, done", { owner_pane: "w" });
    const c = ops.itemAdd(db, UI, "Alpha", "nobody's");
    db.run("UPDATE items SET created_at = ? WHERE id = ?", [h0, a]);
    db.run("UPDATE items SET created_at = ? WHERE id IN (?, ?)", [h0 + H, b, c]);
    transition(db, UI, b, "done");
    db.run("UPDATE events SET at = ? WHERE item_id = ? AND what LIKE 'marked done%'", [h0 + 2 * H, b]);

    const rows = new Map(usageReport(db, "item", "24h", o).rows.map((r) => [r.id, r]));
    expect(rows.get(a)).toMatchObject({ output: 100 + 100 + 400, approx: true, owner: "w" });
    expect(rows.get(b)).toMatchObject({ output: 100, approx: true });
    expect(rows.get(c)).toMatchObject({ owner: null, output: 0 });
    expect(usageReport(db, "item", "24h", o).rows.at(-1)!.id).toBe(c); // unknown sorts last
  });
});

describe("eval spend", () => {
  test("only from a spend.log already in a configured local run dir", () => {
    mkdirSync(`${o.dataDir}/runs/run-42`, { recursive: true });
    writeFileSync(`${o.dataDir}/runs/run-42/spend.log`, "2026-01-01 step 1 $1.25\n2026-01-01 step 2 $0.50\n");
    expect(spendFor("ssh://host/~/eval-runs/run-42", o)).toBeNull(); // runDirs not configured
    const cfg = { ...o, runDirs: ["runs"] };
    expect(spendFor("ssh://host/~/eval-runs/run-42", cfg)).toBe(1.75);
    expect(spendFor("host:~/eval-runs/run-42/", cfg)).toBe(1.75);
    expect(spendFor(`${o.dataDir}/runs/run-42`, o)).toBe(1.75); // a link straight into the data dir
    expect(spendFor("ssh://host/~/eval-runs/run-43", cfg)).toBeNull();
    expect(spendFor("/etc", cfg)).toBeNull();
  });

  test("spend.log totals win over per-line amounts", () => {
    expect(parseSpend('{"usd":0.5}\n{"usd":0.25}\n')).toBe(0.75);
    expect(parseSpend("$1\n$2\ntotal: $9.10\n$1\n")).toBe(9.1);
    expect(parseSpend('{"total_usd":3}\n')).toBe(3);
    expect(parseSpend("nothing here\n")).toBeNull();
  });
});

describe("board activity", () => {
  test("opened and closed per day, needs-you time, table throughput and PRs leaving the open list", () => {
    ops.tableNew(db, UI, "Alpha");
    const day = 86400;
    const x = ops.itemAdd(db, UI, "Alpha", "ask", { needs_you: 1 });
    const y = ops.itemAdd(db, UI, "Alpha", "pr", { kind: "pr", link: "https://example.test/pr/1" });
    ops.itemAdd(db, UI, "Alpha", "still open", { needs_you: 1 });
    db.run("UPDATE items SET created_at = ?", [NOW - 2 * day]);
    db.run("UPDATE items SET created_at = ? WHERE id = ?", [NOW - 2 * day - 3 * H, x]);
    transition(db, UI, x, "done");
    db.run("UPDATE events SET at = ? WHERE item_id = ? AND what LIKE 'marked done%'", [NOW - 2 * day, x]);
    db.run("UPDATE items SET status = 'dismissed' WHERE id = ?", [y]);
    db.run("INSERT INTO events (item_id, at, what) VALUES (?, ?, 'gone from pr source')", [y, NOW - day]);

    const a = activity(db, "7d", o);
    const byDay = (t: number) => a.per_day.find((d) => d.day === new Date(t * 1000).toLocaleDateString("en-CA"))!;
    expect(a.per_day).toHaveLength(14);
    expect(byDay(NOW - day).prs_left).toBe(1);
    expect(byDay(NOW - day).closed).toBe(1);
    expect(a.per_day.reduce((s, d) => s + d.opened, 0)).toBe(3);
    expect(a.needs_you).toMatchObject({ closed: 1, median_s: 3 * H, waiting: 1, oldest_waiting_s: 2 * day });
    expect(a.tables).toEqual([{ table: "Alpha", parked: false, opened: 3, closed: 2, open_now: 1 }]);
  });
});
