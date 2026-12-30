// Map snapshots (canvas-snapshots.ts): one per map when it changed, kept by the retention settings, a map rendered as
// it was at a time with what changed since, and a snapshot right before a destructive action.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { at, list, prune, snapshotAll } from "../canvas-snapshots";
import { render } from "../canvas";

const dir = mkdtempSync(`${tmpdir()}/chaos-snaps-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const pane: Ctx = { actor: "cli:builder", role: "agent" };
const goal = ((await call(db, "item.add", { table: "Work", title: "Ship the beta", kind: "goal" }, UI)) as any).item.id as number;
const decide = async (title: string, more: Record<string, unknown> = {}) => ((await call(db, "decide", { title, project: "alpha", kind: "design", basis: "judgment", recommended: "x", chosen: "x", link: [String(goal)], ...more }, pane)) as any).decision;
const NOW = Math.floor(Date.now() / 1000), DAY = 86400;

describe("taking snapshots", () => {
  test("each map once, then nothing until it changes", async () => {
    await decide("first call");
    expect(snapshotAll(db, "schedule", NOW - 3600)).toEqual({ taken: 2, skipped: 0 }); // the ledger and the goal's ledger
    expect(snapshotAll(db, "schedule", NOW - 3500)).toEqual({ taken: 0, skipped: 2 });
    await decide("second call");
    expect(snapshotAll(db, "schedule", NOW - 3400).taken).toBe(2);
    const snaps = list(db, "ledger", { goal: String(goal) });
    expect(snaps.map((s) => s.at)).toEqual([NOW - 3600, NOW - 3400]);
    expect(snaps[0].hash).not.toBe(snaps[1].hash);
    expect(snaps[0].bytes).toBeGreaterThan(50);
  });

  test("the map as it was at a time, with what changed, was added or is gone since", async () => {
    const before = list(db, "ledger", { goal: String(goal) })[1];
    const later = await decide("third call");
    const r = at(db, "ledger", { goal: String(goal) }, before.at + 10);
    expect(r.snapshot.id).toBe(before.id);
    expect(r.added).toContain(`d${later.id}`);
    expect(r.spec.nodes.some((n) => n.label === "third call")).toBe(false); // the map as it was
    expect(r.changes.root).toBe("changed"); // its row count moved
    expect(r.now.nodes.find((n) => n.id === `d${later.id}`)?.diff).toBe("added");
    expect(render(r.now, "svg")).toContain(" d-added ");
    const text = ((await call(db, "canvas.at", { view: "ledger", goal: String(goal), time: String(before.at + 10) }, UI)) as any).compact as string;
    expect(text.split("\n")[0]).toMatch(/^as of .* \(schedule\): 1 changed, 0 gone, 1 added since$/);
    expect(() => at(db, "ledger", { goal: String(goal) }, NOW - 10 * DAY)).toThrow(/no snapshot/);
  });

  test("a destructive action snapshots the maps first", async () => {
    await decide("fourth call");
    await call(db, "canvas.state", { view: "ledger", reset: true }, pane);
    expect(list(db, "ledger").at(-1)?.reason).toBe("before canvas.state");
  });
});

describe("retention", () => {
  test("every snapshot for a week, then one a day, nothing past 90 days, and a size cap", async () => {
    const d = mkdtempSync(`${tmpdir()}/chaos-snaps-ret-`), r = open(`${d}/t.db`);
    try {
      const g = ((await call(r, "item.add", { table: "Work", title: "G", kind: "goal" }, UI)) as any).item.id;
      const add = async (t: string) => call(r, "decide", { title: t, project: "a", kind: "design", basis: "judgment", recommended: "x", chosen: "x", link: [String(g)] }, pane);
      const noon = (daysAgo: number) => { const x = new Date((NOW - daysAgo * DAY) * 1000); x.setHours(12, 0, 0, 0); return Math.floor(x.getTime() / 1000); };
      for (const [i, t] of [noon(100), noon(10), noon(10) + 600, noon(10) + 1200, noon(2), noon(2) + 600].entries()) { await add(`row ${i}`); snapshotAll(r, "schedule", t); }
      prune(r, NOW);
      const ats = list(r, "ledger").map((s) => s.at);
      expect(ats).toEqual([noon(10) + 1200, noon(2), noon(2) + 600]); // 100 days: gone; 10 days: the day's last; 2 days: all
      await call(r, "settings.set", { key: "canvas.snapshot_cap_mb", value: "1" }, { actor: "cli:owner", role: "owner" });
      r.run("UPDATE canvas_snapshots SET bytes = 600000");
      prune(r, NOW);
      expect(list(r, "ledger").length + list(r, "ledger", { goal: String(g) }).length).toBe(1); // under 1 MB: the newest stays
    } finally { closeDb(r); rmSync(d, { recursive: true, force: true }); }
  });
});
