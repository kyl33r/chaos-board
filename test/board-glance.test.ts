// The Board's glance (docs/board-glance.md): the machine chip on every row (its field, its run's host, its pane's
// machine, else unassigned), the row numbers (its place in its table's order, whatever the sort, and a reorder shows
// and is in the history), the compute strip from a fictional fleet's probes, and the widgets' folding. Scratch board
// and fixtures only.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import "../public/machines.js";
import "../public/glance-core.js";
import "../public/route.js";
import { closeDb, open, type Ctx } from "../store";
import { boardState, call } from "../api";
import { chipFor, keyer, pickRun, runHost, type RunLite } from "../machine-chip";
import { ensure as ensureRuns } from "../runs";
import { compute, runs as worldRuns } from "../scripts/media/resources-world";

const G = (globalThis as any).GlanceCore, M = (globalThis as any).Machines, R = (globalThis as any).Route;
const dir = mkdtempSync(`${tmpdir()}/chaos-glance-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const T = 1_800_000_000;
const run = (o: Partial<RunLite>): RunLite => ({ id: 1, source: "pane", ext: null, machine: "studio", label: "work", state: "running", started_at: T - 600, ended_at: null, items: [1], ...o });
const key = (n: string) => n.toLowerCase();

describe("the machine chip", () => {
  test("in order: the item's field, its active run's host, its latest run's host, its pane's machine, else unassigned", () => {
    expect(chipFor({ id: 1, machine: "Build-1" }, [run({ machine: "gpu-box" })], key, "studio")).toMatchObject({ machine: "build-1", src: "item" });
    expect(chipFor({ id: 1 }, [run({ source: "fleetq", ext: "fd0ba886", machine: "build-1" })], key, "studio")).toMatchObject({ machine: "build-1", src: "run", here: false });
    const ended = [run({ id: 2, state: "done", machine: "gpu-box", started_at: T - 900, ended_at: T - 100 }), run({ id: 3, state: "failed", machine: "nas", started_at: T - 800, ended_at: T - 500 })];
    expect(chipFor({ id: 1, owner_pane: "web-ui" }, ended, key, "studio")).toMatchObject({ machine: "gpu-box", src: "run" }); // the one that ended last
    expect(chipFor({ id: 1, owner_pane: "web-ui" }, [], key, "studio")).toMatchObject({ machine: "studio", src: "pane", here: true });
    expect(chipFor({ id: 1, claimed_by: "ios-app" }, [], key, "studio").why).toContain("ios-app");
    expect(chipFor({ id: 1 }, [], key, "studio")).toEqual({ machine: null, src: "none", why: "no machine set, no run and no pane", here: false });
  });
  test("a run's host: a fleetq job's host, the host its command sends work to, else where it was recorded", () => {
    expect(runHost({ source: "fleetq", machine: "build-1", label: "fleetq job a1b2c3d4" }).host).toBe("build-1");
    expect(runHost({ source: "pane", machine: "studio", label: "remote-run --host build-1 --heavy run -- bun test" }).host).toBe("build-1");
    expect(runHost({ source: "pane", machine: "studio", label: "fleetq submit --host=gpu-box -- train" }).host).toBe("gpu-box");
    expect(runHost({ source: "pane", machine: "studio", label: "bun test --hostname x" }).host).toBe("studio");
  });
  test("an active run wins over a newer ended one, and running over stale", () => {
    const pick = pickRun([run({ id: 4, state: "done", started_at: T, ended_at: T + 10 }), run({ id: 5, state: "stale", started_at: T - 50 }), run({ id: 6, state: "running", started_at: T - 99 })]);
    expect(pick?.id).toBe(6);
  });
  test("spellings fold the way the Resources page folds them: local names and aliases", () => {
    const { key: k, here } = keyer(["localhost", "studio.lan", "ci-box"], "studio", { "ci-box": "build-1" });
    expect(["localhost", "studio.lan", "This Mac", "ci-box"].map(k)).toEqual(["studio", "studio", "studio", "build-1"]);
    expect(here).toBe("studio");
  });
  test("on the board: item add|edit --machine sets it, '-' clears it, a bad name is refused, runs fill it in", async () => {
    ensureRuns(db);
    const a = ((await call(db, "item.add", { table: "Work", title: "set by hand", machine: "build-1" }, OWNER)) as any).item;
    expect(a.machine).toBe("build-1");
    const b = ((await call(db, "item.add", { table: "Work", title: "from its run", owner: "web-ui" }, OWNER)) as any).item;
    db.run("INSERT INTO runs (source, ext, machine, label, item, pane, started_at, last_beat) VALUES ('fleetq', 'c3d4e5f6', 'gpu-box', 'fleetq job c3d4e5f6', ?, 'web-ui', unixepoch(), unixepoch())", [b.id]);
    const c = ((await call(db, "item.add", { table: "Work", title: "nobody's" }, OWNER)) as any).item;
    const chips = () => new Map(boardState(db).focus.flatMap((t: any) => t.items).map((i: any) => [i.id, i.machine_chip]));
    expect([chips().get(a.id).src, chips().get(b.id).machine, chips().get(b.id).src, chips().get(c.id).src]).toEqual(["item", "gpu-box", "run", "none"]);
    await call(db, "item.update", { id: a.id, machine: "-" }, OWNER);
    expect(chips().get(a.id).src).toBe("none");
    await expect(call(db, "item.update", { id: a.id, machine: "two words" }, OWNER)).rejects.toThrow(/isn't a machine name/);
  });
});

/** The Glance table's open items, as /api/state sends them (with n, moved and machine_chip). */
const glanceItems = (): any[] => boardState(db).focus.find((x: any) => x.name === "Glance")!.items;

describe("numbers", () => {
  test("each item carries its place in its table's order (pinned, then position), whatever the board sorts by", async () => {
    const t = ((await call(db, "table.new", { name: "Glance" }, OWNER)) as any);
    expect(t).toBeTruthy();
    const ids: number[] = [];
    for (const title of ["alpha", "bravo", "charlie", "delta"]) ids.push(((await call(db, "item.add", { table: "Glance", title }, OWNER)) as any).item.id);
    const numbers = () => Object.fromEntries(glanceItems().map((i) => [i.title, i.n]));
    expect(numbers()).toEqual({ alpha: 1, bravo: 2, charlie: 3, delta: 4 });
    expect(numbers()).toEqual(numbers()); // stable: the same answer every read
    const items = glanceItems();
    const byTitleDesc = [...items].sort((a: any, b: any) => b.title.localeCompare(a.title));
    expect([...G.numbering(byTitleDesc)].sort((a, b) => a[1] - b[1]).map(([id]) => id)).toEqual(ids); // a sort shows them in another order, each keeps its number
  });
  test("a reorder renumbers, shows on the moved row (from → to, who, why) and is in the history", async () => {
    const delta = glanceItems().find((i) => i.title === "delta");
    await call(db, "item.move", { id: delta.id, position: "top", reason: 'owner: "delta first"' }, OWNER);
    const items = glanceItems();
    expect(items.map((i) => [i.title, i.n])).toEqual([["delta", 1], ["alpha", 2], ["bravo", 3], ["charlie", 4]]);
    expect(items[0].moved).toMatchObject({ from: 4, to: 1, actor: "cli:owner", reason: 'owner: "delta first"' });
    expect(items[1].moved).toBeNull();
    const h = (await call(db, "history", { id: delta.id }, OWNER)) as any;
    expect(h.events.some((e: any) => e.what === "reordered in Glance: 4 → 1")).toBe(true);
  });
  test("pinned items count first, as the table shows them", async () => {
    const charlie = glanceItems().find((i) => i.title === "charlie");
    await call(db, "item.pin", { id: charlie.id }, OWNER);
    expect(glanceItems()[0]).toMatchObject({ title: "charlie", n: 1 });
  });
});

describe("the compute strip", () => {
  test("one card per machine from the fictional fleet's probes: this machine first, its facts, its state", () => {
    const c = compute();
    c.hosts[0].machine.cpu = 300; // build-mac: 300 %CPU summed over 12 cores
    c.hosts[1].disk.min_free_bytes = 200 * 2 ** 30; // build-1 keeps 200 GB free, has 180
    const cards = G.strip(M.merge(c, worldRuns()));
    expect(cards.map((x: any) => x.key)).toEqual(["build-mac", "build-1", "gpu-box", "nas"]);
    const [mac, b1, gpu] = cards;
    expect(mac).toMatchObject({ here: true, cpu: 25, state: "green", jobs: { running: 0, queued: 1, reserved: 6 * 2 ** 30 } });
    expect(mac.mem).toEqual({ used: 21 * 2 ** 30, total: 32 * 2 ** 30, pressure: "normal" });
    expect(mac.swap).toEqual({ used: 2 ** 30, total: 4 * 2 ** 30 });
    expect(b1.state).toBe("red"); // under its disk floor
    expect(b1.causes.join(" ")).toContain("under the 200G floor");
    expect(b1.cpu).toBeNull(); // the poller has no summed CPU for it: the card shows load instead
    expect(G.cardFacts(b1)[0]).toEqual(["load", "7.8/16"]);
    expect(gpu.state).toBe("amber"); // storage warning
  });
  test("red is rare: swap nearly full alone is amber, with memory nearly gone it is red, and so is critical pressure", () => {
    const c = compute();
    const mac = c.hosts[0];
    mac.storage.swap = { used: 3.9 * 2 ** 30, total: 4 * 2 ** 30 }; // 98% swap, 11 of 32 GB still free
    const one = () => G.strip(M.merge(c, worldRuns()))[0];
    expect([one().state, one().causes]).toEqual(["amber", ["swap 98% (memory still free)"]]);
    mac.mem.stats.available = 2 * 2 ** 30; // and now memory is nearly gone
    expect([one().state, one().causes[0]]).toEqual(["red", "swap 98% with memory nearly gone (thrashing)"]);
    mac.storage.swap = { used: 0, total: 4 * 2 ** 30 };
    mac.mem.stats.pressure = { level: "critical", detail: null };
    expect([one().state, one().causes]).toEqual(["red", ["memory pressure critical"]]);
    expect(G.cardTitle(one())).toContain("red, act now: memory pressure critical");
  });
  test("the attention line: every alert across machines, red first, each in a few words with its cause beside it", () => {
    const c = compute();
    c.hosts[1].disk.min_free_bytes = 200 * 2 ** 30; // build-1 under its floor: red
    const list = G.attention(G.strip(M.merge(c, worldRuns())));
    expect(list.map((a: any) => [a.key, a.state, a.short])).toEqual([["build-1", "red", "disk 180G free · under floor"], ["gpu-box", "amber", "disk 94% full"]]);
    expect(list[0].why).toContain("under the 200G floor");
    expect(G.attention(G.strip(M.merge(compute(), worldRuns())))).toEqual([{ key: "gpu-box", name: "gpu-box", here: false, state: "amber", why: "storage 6.2% free", short: "disk 94% full" }]);
  });
  test("with no poller read, CPU comes from the last probe's top processes and says so", () => {
    const card = G.strip(M.merge(compute(), worldRuns()))[0]; // build-mac: no summed CPU; ps saw node 88% and chromium 31%
    expect([card.cpu, card.cpu_src]).toEqual([10, "top processes"]); // 119 over 12 cores
    expect(G.cardTitle(card)).toContain("the last probe's top processes");
  });
  test("a probe that fails turns its machine red; a machine with no fact is left out", () => {
    const c = compute();
    c.hosts[2].probe = { ok: false, error: "ssh: timed out" };
    c.hosts.push({ ...c.hosts[4], name: "empty", role: "probe", memory: { ...c.hosts[4].memory, available_bytes: null, physical_bytes: null }, mem: null, storage: null, machine: null });
    const cards = G.strip(M.merge(c, worldRuns()));
    expect(cards.find((x: any) => x.key === "gpu-box")).toMatchObject({ state: "red" });
    expect(cards.some((x: any) => x.key === "empty")).toBe(false);
  });
});

describe("the widgets' folding", () => {
  const now = T;
  test("Running now: runs and agent start rows numbered, live first; machine, cost of cap, step, and the line that stops each", () => {
    const rows = G.running([
      { id: 7, source: "pane", machine: "studio", pid: 4242, label: "remote-run --host build-1 run -- eval", note: "24 case-runs, cap $500, cost 12.5 USD, 3/24 case-runs", item: 9, pane: "eval", started_at: now - 1800, state: "running", ended_at: null },
      { id: 8, source: "fleetq", ext: "a1b2c3d4", machine: "build-1", label: "fleetq job a1b2c3d4", note: "", item: 9, started_at: now - 60, state: "running", ended_at: null },
      { id: 9, source: "pane", machine: "studio", label: "lane B", note: "", started_at: now - 99999, state: "stale", ended_at: null },
      { id: 10, source: "pane", machine: "studio", label: "done one", started_at: now - 5, state: "done", ended_at: now },
    ], [{ id: 31, kind: "run", title: "builder: wire the login form", at: now - 300, age_s: 300, by: "builder", links: [12], stale: false },
      { id: 32, kind: "policy", title: "Today's focus: the board", at: now - 100, age_s: 100, by: "master", links: [], stale: false }, // a policy is not work
      { id: 33, kind: "decision", title: "Picked option B", at: now - 50, age_s: 50, by: "master", links: [], stale: false }], { now, here: "studio" });
    expect(rows.map((r: any) => [r.n, r.kind, r.id])).toEqual([[1, "job", 8], [2, "agent", 31], [3, "run", 7], [4, "run", 9]]);
    expect(rows[2]).toMatchObject({ machine: "build-1", cost: 12.5, cap: 500, step: { n: 3, of: 24 }, stop: { line: "kill 4242" } });
    expect(rows[0].stop.line).toBe("fleetq cancel a1b2c3d4");
    expect(rows[3].stop.line).toBe("chaos run end 9 --state failed");
    expect(rows[1].stop).toBeNull();
    expect(G.runningHeadline(rows.filter((r: any) => !r.stale))).toBe("3 running · $13 of $500"); // stale ones are a count of their own
    expect(G.runningHeadline([{ cap: 100, cost: null, stale: false }])).toBe("1 running · caps $100"); // a cap with no cost said
  });
  test("Your moves before the Your-moves list lands: a numbered batch in its order, then pinned, then newest; untouched ones fold as older", () => {
    const { moves: ms, older } = G.movesFallback([
      { id: 1, title: "plain ask", needs_you: true },
      { id: 2, title: "2/3 Merges", key: "ask:1230-2", needs_you: true },
      { id: 3, title: "not mine", needs_you: false },
      { id: 4, title: "1/3 Policy: say A", key: "ask:1230-1", needs_you: true, ask: "say A" },
      { id: 5, title: "pinned ask", needs_you: true, pinned: true },
      { id: 6, title: "stale ask", needs_you: true, updated_at: now - 5 * 86400 },
      { id: 7, title: "3/3 old but in the batch", key: "ask:1230-3", needs_you: true, updated_at: now - 9 * 86400 },
    ], now);
    expect(ms.map((m: any) => [m.n, m.id, m.title])).toEqual([[1, 4, "Policy: say A"], [2, 2, "Merges"], [3, 7, "old but in the batch"], [4, 5, "pinned ask"], [5, 1, "plain ask"]]);
    expect(older.map((m: any) => [m.n, m.id])).toEqual([[6, 6]]);
  });
  test("a table's glance line: items, what needs you, what runs and where", () => {
    const chip = (machine: string) => ({ machine, src: "run" });
    expect(G.tableLine({ items: [{ needs_you: true, run_state: "needs" }, { run_state: "running", machine_chip: chip("mini-2") }, { run_state: "running", machine_chip: chip("mini-2") }, { run_state: "blocked" }] }))
      .toBe("4 items · 1 needs you · 2 running on mini-2 · 1 blocked");
    expect(G.tableLine({ items: [{ run_state: "running", machine_chip: chip("a") }, { run_state: "running", machine_chip: chip("b") }, { run_state: "running" }] })).toBe("3 items · 3 running (1 a, 1 b, 1 unassigned)");
  });
  test("status badges: always shown, one colour each, needs me in red", () => {
    expect(G.badges({ run_state: "queued", needs_you: false })).toEqual([{ word: "paused", state: "amber", why: "queued" }]);
    expect(G.badges({ run_state: "needs", needs_you: true })).toEqual([{ word: "needs me", state: "red", why: "waiting on you" }]);
    expect(G.badges({ run_state: "blocked", needs_you: false })[0]).toMatchObject({ word: "blocked", state: "red" });
  });
  test("Goals: one line per open goal, its next step numbered in its order", () => {
    const lines = G.goalLines([
      { id: 5, title: "Ship it", status: "open", rank: 1, progress: { done: 2, total: 5 }, next: [11], steps: [{ id: 11, title: "write the docs", state: "queued" }, { id: 12, title: "ask", needs_you: true, state: "needs" }] },
      { id: 6, title: "Ordered", status: "open", rank: 2, order: { done: 1, total: 3, current: { id: 21, n: 2, title: "second" } }, steps: [{ id: 21, n: 2, title: "second" }] },
      { id: 7, title: "Closed", status: "done" },
    ]);
    expect(lines.map((g: any) => [g.rank, g.next?.n, g.next?.title, `${g.done}/${g.total}`, g.needs])).toEqual([[1, 3, "write the docs", "2/5", 1], [2, 2, "second", "1/3", 0]]);
  });
  test("Schedules: failed is red, never ran is amber, the next three by time", () => {
    const s = G.schedules([
      { name: "a", next_at: now + 300, last: "ok", last_at: now - 50, first_seen: now - 1e6 }, { name: "b", next_at: now + 60, last: "ok", last_at: now - 50, first_seen: now - 1e6 },
      { name: "c", next_at: now + 900, last: "failed", last_at: now - 50, first_seen: now - 1e6 }, { name: "d", next_at: null, last: null, last_at: null, first_seen: now - 3 * 86400 },
      { name: "e", next_at: now + 100, enabled: false },
    ], now, true);
    expect([s.state, s.failed.map((x: any) => x.name), s.never.map((x: any) => x.name), s.next.map((x: any) => x.name)]).toEqual(["red", ["c"], ["d"], ["b", "a", "c"]]);
  });
  test("Schedules: ours by default, the system's and others' behind the toggle", () => {
    const rows = [{ name: "ours", origin: "ours", next_at: now + 60 }, { name: "sys", origin: "system", next_at: now + 30, last: "failed" }, { name: "x", origin: "other", next_at: now + 10 }];
    const mine = G.schedules(rows, now);
    expect([mine.next.map((x: any) => x.name), mine.failed.length, mine.state, mine.shown, mine.others]).toEqual([["ours"], 0, "green", 1, 2]);
    expect(G.schedules(rows, now, true).failed.map((x: any) => x.name)).toEqual(["sys"]);
  });
  test("Spend in dollars: the spend logs' sum over the window and the logins' monthly caps", () => {
    const d = G.dollars({ rows: [{ spend_usd: 1.5 }, { spend_usd: null }, { spend_usd: 3 }] }, [{ id: "api/a", cap_usd: 20, cap_period: "month" }, { id: "api/a", cap_usd: 20 }, { id: "api/b", cap_usd: 5, cap_period: "day" }]);
    expect(d).toEqual({ usd: 4.5, items: 2, cap: 20 });
    expect(G.dollars({ rows: [{ spend_usd: null }] }, []).usd).toBeNull();
  });
  test("Health: expired logins and secrets red, grants ending soon and quiet agents amber, failed runs today red", () => {
    const hh = G.health({
      identities: [{ id: "github/alt", handle: "alt", state: "expired" }, { id: "claude/main", state: "ok", expires_at: now + 3600 }],
      grants: [{ title: "nightly", until: now + 86400, until_text: "tomorrow" }, { title: "forever", until: null }],
      secrets: [{ name: "DEPLOY_KEY", status: "expired" }, { name: "OK_ONE", status: "ok" }],
      active: [{ by: "builder", stale: true }], failed: [{ id: 3, ended_at: now - 60 }, { id: 2, ended_at: now - 3 * 86400 }], midnight: now - 3600, service: "service",
    }, now);
    expect(hh.state).toBe("red");
    expect(hh.rows.map((r: any) => [r.state, r.text.split(":")[0]])).toEqual([
      ["red", "login alt"], ["red", "secret DEPLOY_KEY expired"], ["red", "1 run failed today"], ["amber", "login claude/main ends in 1 h"], ["amber", "grant nightly ends tomorrow"], ["amber", "1 agent quiet over 6 h"],
    ]);
    expect(G.health({ service: "by hand" }, now).rows[0].text).toContain("chaos service install");
  });
});

describe("levels: a page is a view and its params", () => {
  test("each level's URL parses back to its route, the old forms included", () => {
    for (const r of [{ view: "board", params: {} }, { view: "board.table", params: { table: "Launch / ops" } }, { view: "item", params: { id: 236 } }, { view: "move", params: { id: 7 } }])
      expect(R.parse(R.href(r.view, r.params))).toEqual(r);
    expect(R.parse("/item/12")).toEqual({ view: "item", params: { id: 12 } });
    expect(R.parse("/board", "?table=Work")).toEqual({ view: "board.table", params: { table: "Work" } });
    expect(R.parse("/fleet/resources")).toBeNull();
  });
  test("up goes one level at a time, and the breadcrumb names every level", () => {
    const item = { view: "item", params: { id: 236, table: "Launch" } };
    expect(R.up(item)).toEqual({ view: "board.table", params: { table: "Launch" } });
    expect(R.up(R.up(item))).toEqual({ view: "board", params: {} });
    expect(R.up({ view: "board", params: {} })).toBeNull();
    expect(R.up({ view: "move", params: { id: 7 } })).toEqual({ view: "focus.moves", params: {} }); // Focus › Your moves › the move
    expect(R.crumbs({ view: "move", params: { id: 7 } }, { move: "3. Freeze it" }).map((c: any) => c.label)).toEqual(["Focus", "Your moves", "3. Freeze it"]);
    expect(R.crumbs(item, { item: "3. Wire the login form" }).map((c: any) => c.label)).toEqual(["Board", "Launch", "3. Wire the login form"]);
    expect([R.nested({ view: "board", params: {} }), R.nested(item)]).toEqual([false, true]);
    // A card opens its subpage (public/card-routes.js): /work/board/<card> is no level of the Board.
    expect(R.parse("/work/board/compute")).toBeNull();
    expect(R.parse("/work/board/nonsense")).toBeNull();
    // A machine's cleanup page sits under that machine on Resources.
    const cleanup = { view: "cleanup", params: { machine: "build-1" } };
    expect(R.parse(R.href(cleanup.view, cleanup.params))).toEqual(cleanup);
    expect(R.crumbs(cleanup).map((c: any) => [c.label, R.href(c.view, c.params)])).toEqual([["Resources", "/fleet/resources"], ["build-1", "/fleet/resources?m=build-1"], ["Cleanup", "/work/compute/build-1/cleanup"]]);
    expect([R.isGlancePage(cleanup), R.isGlancePage(item)]).toEqual([true, false]);
  });
});
