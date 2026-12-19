// Processes and items, many to many (docs/processes.md): a process or a run serves several items, one
// primary; an item has many processes. And the default view: only what the work needs. Fixtures only.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { answer, buildTree, byItem, duplicates, flatten, loadRules, myItems, parse, relevant, view, type HostProcs, type TagContext } from "../procs";
import { countsByItem, ensure, list, paneItems, start, upsert } from "../runs";

const dir = mkdtempSync(`${tmpdir()}/chaos-pitems-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); delete process.env.CHAOS_DATA_DIR; });

const NOW_S = 2_000_000_000;
// An eval launcher (its own tags) with a worker under it, a Claude pane with a tool under it, a long busy
// process nobody tagged, a run's process, and unrelated system and app processes.
const PS = `#ps
    1     0 root     9-00:00:00   0.0  9000 Ss   /sbin/launchd
   10     1 me         05:00:00  20.0 40960 S    bun eval/run.ts --set real
   11    10 me         05:00:00  60.0 40960 R    bun eval/worker.ts
   20     1 me         01:00:00   1.0 20480 S    claude --name pane-w
   21    20 me            10:00   2.0 10240 S    bun test
   30     1 me      2-00:00:00  99.0 20480 R    python3 sweep.py
   40     1 me         02:00:00   5.0 10240 S    node serve.js
   41    40 me         02:00:00  40.0 10240 R    node child.js
   50     1 _mds     3-00:00:00   0.1  2048 S    /usr/libexec/mds
   60     1 me       1-00:00:00   0.3  4096 S    /Applications/Editor.app/Contents/MacOS/Editor
#cwd
10 /work/eval
#end
`;
let A = 0, B = 0, C = 0, D = 0;
const OWNER: Ctx = UI;
const host = (procs = parse(PS, NOW_S)): HostProcs => ({ host: "mini", local: true, reachable: true, error: null, at: NOW_S * 1000, procs });
const ctx = (over: Partial<TagContext> = {}): TagContext => ({ rules: [], paths: {}, panePids: new Map(), paneItems: () => [], jobs: [], title: (i) => `item ${i}`, ...over });
const node = (roots: ReturnType<typeof buildTree>, pid: number) => flatten(roots).find((n) => n.pid === pid)!;

beforeEach(async () => {
  ensure(db); db.exec("DELETE FROM runs");
  rmSync(`${dir}/proc-tags.json`, { force: true });
  const add = async (title: string, more: object = {}) => ((await call(db, "item.add", { table: "Work", title, ...more }, OWNER)) as any).item.id as number;
  [A, B, C, D] = [await add("Real-feed migration"), await add("Equal lanes"), await add("Rerun the real set"), await add("Someone else's", { owner: "pane-z" })];
});

describe("a process serves several items", () => {
  test("every matching source adds an item, one per item; an explicit primary leads; children inherit them all", () => {
    const c = ctx({ rules: [{ host: null, pid: null, started: null, match: "eval/", item: A, at: 0, by: "ui" }, { host: null, pid: 10, started: null, match: null, item: B, primary: true, at: 0, by: "ui" }], paths: { "/work/eval": C } });
    const roots = buildTree(parse(PS, NOW_S), "mini", false, c);
    expect(node(roots, 10).tags.map((t) => [t.item, t.source, t.primary])).toEqual([[B, "explicit", true], [A, "explicit", false], [C, "path", false]]);
    expect(node(roots, 10).tag!.item).toBe(B);
    // the worker matches the text rule itself (its own, so primary) and inherits the launcher's other items
    expect(node(roots, 11).tags.map((t) => [t.item, t.source, t.via])).toEqual([[A, "explicit", '"eval/"'], [B, "inherited", "pid 10: explicit pid 10"], [C, "inherited", "pid 10: path /work/eval"]]);
  });

  test("a pane working two items tags its process with both", async () => {
    for (const i of [A, B]) await call(db, "claim", { id: i }, { actor: "cli:pane-w", role: "agent" } as Ctx);
    expect(paneItems(db, "pane-w").sort()).toEqual([A, B].sort());
    const roots = buildTree(parse(PS, NOW_S), "mini", true, ctx({ panePids: new Map([[20, "pane-w"]]), paneItems: (p) => paneItems(db, p) }));
    expect(node(roots, 21).tags.map((t) => t.item).sort()).toEqual([A, B].sort());
  });

  test("board proc tag adds an item (it no longer replaces); --primary moves the primary; untag one item or all", async () => {
    await call(db, "proc.tag", { target: "eval/", item: A }, OWNER);
    await call(db, "proc.tag", { target: "eval/", item: B }, OWNER);
    expect(loadRules().map((r) => [r.item, !!r.primary])).toEqual([[A, false], [B, false]]);
    const t = (await call(db, "proc.tag", { target: "eval/", item: C, primary: true }, OWNER)) as any;
    expect(t.items).toEqual([A, B, C]);
    expect(loadRules().map((r) => [r.item, !!r.primary])).toEqual([[A, false], [B, false], [C, true]]);
    const roots = buildTree(parse(PS, NOW_S), "mini", false, ctx({ rules: loadRules() }));
    expect(node(roots, 10).tags.map((x) => x.item)).toEqual([C, A, B]);
    expect(((await call(db, "proc.untag", { target: "eval/", item: A }, OWNER)) as any).removed).toBe(1);
    expect(((await call(db, "proc.untag", { target: "eval/" }, OWNER)) as any).removed).toBe(2);
  });
});

describe("a run serves several items", () => {
  test("--item is the primary, --also the rest; lists, counts and the adapter keep them all", async () => {
    const r = (await call(db, "run.start", { label: "eval --all", item: A, also: `${B},${C}` }, OWNER)) as any;
    expect(r.run).toMatchObject({ item: A, items: [A, B, C] });
    expect(list(db, { item: C }).map((x) => x.id)).toEqual([r.run.id]);
    expect(countsByItem(db)).toEqual({ [A]: 1, [B]: 1, [C]: 1 });
    await expect(call(db, "run.start", { label: "x", item: A, also: "999999" }, OWNER)).rejects.toThrow(/no item #999999/);
    upsert(db, "process", [{ ext: "mini:10:1", machine: "mini", pid: 10, label: "bun eval", items: [B, A], pane: null, started_at: 1 }], ["mini"]);
    expect(list(db, { item: A }).find((x) => x.source === "process")).toMatchObject({ item: B, items: [B, A] });
  });
});

describe("what the work needs to see", () => {
  const full = () => view(db, [host()], ctx({ paths: { "/work/eval": A }, panePids: new Map([[20, "pane-w"]]), rules: [{ host: null, pid: null, started: null, match: "serve.js", item: D, at: 0, by: "ui" }] }));

  test("tagged, under a run, untracked heavy, or a pane's; the rest hidden with a count; hidden parents lift their children", () => {
    const runs = [start(db, OWNER, { label: "child", machine: "mini", pid: 41, item: B }, NOW_S)];
    const untracked = [{ machine: "mini", pid: 30, exe: "python3", cmd: "python3 sweep.py", cpu: 99, elapsed_s: 172800 }];
    const [h] = relevant(full(), runs, untracked, null);
    const shown = flatten(h.roots).map((n) => [n.pid, n.why]);
    expect(shown).toEqual([[10, ["tagged"]], [11, ["tagged"]], [20, ["pane"]], [21, ["pane"]], [30, ["heavy"]], [40, ["tagged"]], [41, ["tagged", "run"]]]);
    expect([h.shown, h.other, h.count]).toEqual([7, 3, 10]);
    expect(h.roots.map((n) => n.pid)).toEqual([10, 20, 30, 40]); // launchd hidden: its children are the roots
  });

  test("my items: needs-you, unowned, and procs.my_tags (with phases); another pane's item drops out of scope", async () => {
    await call(db, "item.tag", { id: C, tags: "+demo9-p2" }, OWNER);
    await call(db, "settings.set", { key: "procs.my_tags", value: JSON.stringify(["demo9"]) }, OWNER);
    const mine = myItems(db);
    expect([A, B, C].every((i) => mine.has(i))).toBe(true);
    expect(mine.has(D)).toBe(false);
    const [h] = relevant(full(), [], [], mine);
    expect(flatten(h.roots).map((n) => n.pid)).toEqual([10, 11, 20, 21]); // node serve.js is #D's
    const r = answer(db, full(), { scope: "mine" });
    expect(r.items.map((x) => x.item)).toEqual([A]);
    expect(answer(db, full(), { scope: "all" }).items.map((x) => x.item).sort()).toEqual([A, D].sort());
  });

  test("items × machines: CPU counts each process once, primaries per machine, open runs per item", () => {
    const vs = full();
    start(db, OWNER, { label: "eval", machine: "mini", item: A, also: [D] }, NOW_S);
    const rows = byItem(vs, list(db), null, (i) => `item ${i}`);
    const a = rows.find((r) => r.item === A)!;
    expect(a).toMatchObject({ procs: 2, cpu: 80, runs: 1, machines: { mini: { procs: 2, primary: 2, cpu: 80 } } });
    expect(rows.find((r) => r.item === D)).toMatchObject({ procs: 2, cpu: 45, runs: 1 });
  });
});

describe("duplicate commands", () => {
  test("the same work command running more than once on a host is flagged once, with its pids; re-execs, untagged processes, an agent's own servers, shells and agent sessions aren't", async () => {
    await call(db, "proc.tag", { target: "hold-feeds", item: A }, OWNER);
    const FEED = "bun run examples/research-arena/scripts/hold-feeds.ts --cases events";
    const ps = `#ps
    1     0 root     9-00:00:00   0.0  9000 Ss   /sbin/launchd
  100     1 me         01:00:00  50.0 10240 S    ${FEED}
  101   100 me         01:00:00  50.0 10240 S    ${FEED}
  110     1 me         00:40:00  50.0 10240 S    ${FEED}
  120     1 me         00:20:00  50.0 10240 S    ${FEED}
  130     1 me         00:20:00  50.0 10240 S    bun run examples/research-arena/scripts/hold-feeds.ts --cases traps
  200     1 me         05:00:00   1.0 10240 S    claude --name pane-w
  201     1 me         05:00:00   1.0 10240 S    claude --name pane-w
  210   200 me         05:00:00   1.0 10240 S    fleetq mcp hold-feeds
  211   201 me         05:00:00   1.0 10240 S    fleetq mcp hold-feeds
  400     1 me         05:00:00   1.0 10240 S    /usr/libexec/helper --x
  401     1 me         05:00:00   1.0 10240 S    /usr/libexec/helper --x
  300     1 me         05:00:00   0.0  1024 S    -zsh
  301     1 me         05:00:00   0.0  1024 S    -zsh
#cwd
#end
`;
    const hosts = view(db, [host(parse(ps, NOW_S))]);
    expect(duplicates(hosts)).toEqual([{ host: "mini", cmd: FEED, pids: [100, 110, 120] }]);
    expect(answer(db, hosts, { show: "all" }).duplicates).toEqual([{ host: "mini", cmd: FEED, pids: [100, 110, 120] }]);
    expect(duplicates(view(db, [host()]))).toEqual([]);
  });
});
