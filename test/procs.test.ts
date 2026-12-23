// Processes (docs/processes.md), on fixtures only: hosts, users, commands and tokens below are made up.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { backoff, buildTree, collect, etime, flatten, markdown, parse, pollOnce, redactArgs, stopPoller, stripJson, targets, view, type Proc, type TagContext, type Target } from "../procs";
import * as probes from "../probes";

const dir = mkdtempSync(`${tmpdir()}/chaos-procs-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { stopPoller(); closeDb(db); rmSync(dir, { recursive: true, force: true }); delete process.env.CHAOS_DATA_DIR; });

const NOW_S = 2_000_000_000;
const FAKE_GH = "ghp_" + "Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LmNb";
const FAKE_HEX = "9f8e7d6c5b4a39281706f5e4d3c2b1a0Qz8Yx7Wv6Ut5";

// One host's script output: the ps table, then lsof's cwd records (macOS form).
const PS_MAC = `#ps
    1     0 root          7-00:00:00   0.0   9000 Ss   /sbin/launchd
  100     1 alice         2-03:04:05  12.5 204800 S    /usr/local/bin/fleetq daemon
  200   100 alice              00:20  50.0 409600 R    bun run eval --token ${FAKE_GH} --cases events
  201   200 alice              00:19   5.0  10240 S    node worker.js API_KEY=${FAKE_HEX} --password=hunter2hunter2
  300     1 alice            1:02:03   1.0  20480 S    /usr/bin/claude --resume 12345678-1234-1234-1234-123456789abc --name pane-x
  301   300 alice              05:00   0.5   4096 S    git status
  400     1 alice              00:03   0.0   1024 S    /bin/zsh -c true
  500     1 _spotlight     3-00:00:00   0.1   2048 S    /usr/libexec/mds
  600     1 alice              10:00   2.0   8192 S    curl -H Authorization: Bearer ${FAKE_HEX} https://example.test/x
  700     1 alice              01:00   0.0   4096 S    tool --mcp-config={"servers":{"x":{"env":{"SERVICE_SECRET":"plainwords but secret"}}}} --verbose
#cwd
p200
fcwd
n/work/runs/demo-run
p201
fcwd
n/work/runs/demo-run/sub
p301
fcwd
n/work/repo-a
#end
`;
const PS_LINUX = `#ps
    1     0 root       10-00:00:00   0.0   9000 Ss   /sbin/init
   42     1 bob              01:00   3.0  20480 S    python3 train.py --lr 0.1
#cwd
42 /srv/train
#end
`;

const ctx = (over: Partial<TagContext> = {}): TagContext => ({
  rules: [], paths: {}, panePids: new Map(), paneItems: () => [], jobs: [], title: (i) => `item ${i}`, ...over,
});
const procs = () => parse(PS_MAC, NOW_S);
const node = (roots: ReturnType<typeof buildTree>, pid: number) => flatten(roots).find((n) => n.pid === pid)!;

describe("parsing", () => {
  test("ps etime forms", () => {
    expect(etime("00:20")).toBe(20);
    expect(etime("1:02:03")).toBe(3723);
    expect(etime("2-03:04:05")).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
  });

  test("one row per process, with started, memory and the working directory from either cwd form", () => {
    const p = procs();
    expect(p.map((x) => x.pid)).toEqual([1, 100, 200, 201, 300, 301, 400, 500, 600, 700]);
    const run = p.find((x) => x.pid === 200)!;
    expect(run).toMatchObject({ ppid: 100, user: "alice", elapsed_s: 20, started: NOW_S - 20, cpu: 50, mem_bytes: 409600 * 1024, state: "R", exe: "bun", cwd: "/work/runs/demo-run" });
    expect(parse(PS_LINUX, NOW_S).find((x) => x.pid === 42)!.cwd).toBe("/srv/train");
  });
});

describe("redaction", () => {
  test("flag values, KEY=value, Authorization, tokens and inline JSON never survive parsing", () => {
    const all = procs().map((x) => x.cmd).join("\n");
    for (const secret of [FAKE_GH, FAKE_HEX, "hunter2hunter2", "plainwords but secret", "12345678-1234-1234-1234-123456789abc"]) expect(all).not.toContain(secret);
    const by = (pid: number) => procs().find((x) => x.pid === pid)!.cmd;
    expect(by(200)).toBe("bun run eval --token [redacted] --cases events");
    expect(by(201)).toBe("node worker.js API_KEY=[redacted] --password=[redacted]");
    expect(by(600)).toContain("Authorization: Bearer [redacted]");
    expect(by(700)).toBe("tool --mcp-config={…} --verbose");
  });

  test("a key-like name hides its value even when the value reads like words", () => {
    expect(redactArgs("run DB_PASSWORD=correct-horse-battery SERVICE_TOKEN=plainword --port 8080")).toBe("run DB_PASSWORD=[redacted] SERVICE_TOKEN=[redacted] --port 8080");
  });

  test("plain commands stay readable", () => {
    expect(redactArgs("git status --short")).toBe("git status --short");
    expect(redactArgs("python3 train.py --lr 0.1 --epochs 3")).toBe("python3 train.py --lr 0.1 --epochs 3");
    expect(stripJson('a {"k": {"n": "}"}} b')).toBe("a {…} b");
  });
});

describe("the tree", () => {
  test("children under parents, subtree totals, system processes and short shells folded", () => {
    const roots = buildTree(procs(), "host-a", false, ctx());
    expect(roots.map((r) => r.pid)).toEqual([1]);
    const fq = node(roots, 100);
    expect(fq.children.map((c) => c.pid)).toEqual([200]);
    expect(fq.total).toEqual({ count: 3, cpu: 67.5, mem_bytes: (204800 + 409600 + 10240) * 1024 });
    expect(node(roots, 1).noise).toBe(true);
    expect(node(roots, 500).noise).toBe(true);
    expect(node(roots, 400).noise).toBe(true);
    expect(node(roots, 300).noise).toBe(false);
    const tagged = buildTree(procs(), "host-a", false, ctx({ paths: { "/work": 1 } }));
    expect(node(tagged, 1).noise).toBe(true); // init always folds, even with tagged processes under it
    expect(node(tagged, 100).noise).toBe(false);
  });
});

describe("tags", () => {
  test("explicit pid (guarded by start time), explicit text, then inherited by children", () => {
    const rules = [{ host: "host-a", pid: 300, started: NOW_S - 3723, match: null, item: 7, at: 0, by: "ui" }, { host: null, pid: null, started: null, match: "curl", item: 8, at: 0, by: "ui" }];
    const roots = buildTree(procs(), "host-a", false, ctx({ rules }));
    expect(node(roots, 300).tag).toMatchObject({ item: 7, source: "explicit", title: "item 7" });
    expect(node(roots, 301).tag).toMatchObject({ item: 7, source: "inherited", via: "pid 300: explicit pid 300" });
    expect(node(roots, 600).tag).toMatchObject({ item: 8, source: "explicit" });
    const reused = buildTree(procs(), "host-a", false, ctx({ rules: [{ ...rules[0], started: NOW_S - 99_999 }] }));
    expect(node(reused, 300).tag).toBeNull(); // the pid was reused by another process
  });

  test("a fleetq job's process (child of the runner, started with the job) takes the job's pane and its item", () => {
    const roots = buildTree(procs(), "host-a", false, ctx({ jobs: [{ host: "host-a", started_s: NOW_S - 21, pane: "pane-y", label: "pane=pane-y", id: "abcd1234" }], paneItems: (p) => (p === "pane-y" ? [9] : []) }));
    expect(node(roots, 200).tag).toMatchObject({ item: 9, pane: "pane-y", source: "fleetq", via: "job abcd1234" });
    expect(node(roots, 201).tag).toMatchObject({ item: 9, source: "inherited" });
    expect(buildTree(procs(), "host-b", false, ctx({ jobs: [{ host: "host-a", started_s: NOW_S - 21, pane: "pane-y", label: null, id: "abcd1234" }] })).length).toBe(1);
  });

  test("the longest path prefix wins; a Claude pane's pid tags it on this machine only", () => {
    const paths = { "/work/runs": 3, "/work/runs/demo-run": 4 };
    const roots = buildTree(procs(), "host-a", false, ctx({ paths }));
    expect(node(roots, 200).tag).toMatchObject({ item: 4, source: "path", via: "/work/runs/demo-run" });
    expect(node(roots, 201).tag).toMatchObject({ item: 4, source: "path" });
    const panes = ctx({ panePids: new Map([[300, "pane-x"]]), paneItems: () => [5] });
    expect(node(buildTree(procs(), "here", true, panes), 300).tag).toMatchObject({ item: 5, pane: "pane-x", source: "pane" });
    expect(node(buildTree(procs(), "host-a", false, panes), 300).tag).toBeNull();
  });

  test("primary: explicit beats fleetq beats path (the others stay on as further items)", () => {
    const c = ctx({ rules: [{ host: null, pid: null, started: null, match: "eval", item: 1, at: 0, by: "ui" }], jobs: [{ host: "h", started_s: NOW_S - 20, pane: "p", label: null, id: "j" }], paneItems: () => [2], paths: { "/work": 3 } });
    expect(node(buildTree(procs(), "h", false, c), 200).tags.map((t) => [t.item, t.source, t.primary])).toEqual([[1, "explicit", true], [2, "fleetq", false], [3, "path", false]]);
    expect(node(buildTree(procs(), "h", false, { ...c, rules: [] }), 200).tag!.item).toBe(2);
    expect(node(buildTree(procs(), "h", false, { ...c, rules: [], jobs: [] }), 200).tag!.item).toBe(3);
  });
});

describe("collection", () => {
  const A: Target = { host: "host-a", local: false, argv: ["ssh", "host-a", "script"] };
  test("an unreachable host is shown as unreachable, not empty; its reads back off", async () => {
    const r = await collect(A, async () => null, NOW_S * 1000);
    expect(r).toMatchObject({ host: "host-a", reachable: false, procs: [] });
    expect(r.error).toBe("ssh did not answer");
    expect([0, 1, 2, 3, 10].map((m) => backoff(30, m))).toEqual([30, 60, 120, 240, 600]);
    const md = markdown(view(db, [r]));
    expect(md).toContain("| host-a | **unreachable:** ssh did not answer |");
  });

  test("a pass writes the markdown atomically: items first (matrix, then by item), machines last", async () => {
    const id = ((await call(db, "item.add", { table: "Work", title: "Demo run" }, UI)) as any).item.id;
    await call(db, "settings.set", { key: "procs.path_items", value: JSON.stringify({ "/work/runs": String(id) }) }, UI);
    const run = async (argv: string[]) => (argv.includes("bad") ? null : PS_MAC);
    await pollOnce(db, run, NOW_S * 1000, [{ host: "host-a", local: false, argv: ["ssh", "good"] }, { host: "host-b", local: false, argv: ["ssh", "bad"] }]);
    const md = readFileSync(`${dir}/PROCESSES.md`, "utf8");
    expect(md).toContain(`| #${id} Demo run | 2 | · | · |`);
    expect(md).toContain(`### #${id} Demo run`);
    expect(md.indexOf("## Items × machines")).toBeLessThan(md.indexOf(`### #${id}`));
    expect(md.indexOf(`### #${id}`)).toBeLessThan(md.indexOf("## Machines"));
    expect(md).toContain("| host-b | **unreachable:** ssh did not answer |");
    expect(md).not.toContain("/usr/libexec/mds"); // unrelated processes stay out
    expect(md).not.toContain(FAKE_GH);
    expect(existsSync(`${dir}/PROCESSES.md.${process.pid}.tmp`)).toBe(false);
  });
  test("a stale shared ssh connection: the read drops the master, reconnects, retries once, and its reason says reconnected", async () => {
    const [, t] = targets({ hostProbe: ["ssh", "-o", "BatchMode=yes"], hostSsh: { "host-c": "target-c" } });
    const calls: string[][] = [];
    let stale = true;
    const run = async (argv: string[]) => {
      calls.push(argv);
      if (argv.includes("-O")) { stale = false; return ""; }
      return stale ? null : PS_MAC;
    };
    await pollOnce(db, run, NOW_S * 1000, [t]);
    const disk = calls.filter((c) => c.at(-1) === t.diskArgv!.at(-1)); // the disk probe (storage.ts) follows a good read
    expect(disk).toHaveLength(1);
    expect(calls.filter((c) => !disk.includes(c)).map((c) => (c.includes("-O") ? "drop" : "read"))).toEqual(["read", "drop", "read"]);
    expect(calls[1]).toEqual(["ssh", "-O", "exit", ...t.argv.slice(1, -1)]);
    expect(calls[1].at(-1)).toBe("target-c");
    const p = probes.all(db).find((x) => x.kind === "process" && x.host === "host-c")!;
    expect(p).toMatchObject({ ok: true, error: null });
    expect(p.why).toMatch(/; reconnected \(dropped a stale ssh connection\)$/);
  });

  test("no master to drop: one read, reported offline as before, no retry", async () => {
    const [, t] = targets({ hostProbe: ["ssh"], hostSsh: { "host-d": "target-d" } });
    const calls: string[][] = [];
    const r = await collect(t, async (argv) => (calls.push(argv), null), NOW_S * 1000);
    expect(r).toMatchObject({ reachable: false, error: "ssh did not answer" });
    expect(r.reconnected).toBeUndefined();
    expect(calls.map((c) => (c.includes("-O") ? "drop" : "read"))).toEqual(["read", "drop"]);
    const plain: string[][] = []; // a probe command with its own ControlPath, or no ssh: never dropped
    await collect({ host: "host-e", local: false, argv: ["ssh", "-o", "ControlPath=~/.ssh/cm-%C", "target-e", "x"] }, async (argv) => (plain.push(argv), null));
    expect(plain.length).toBe(1);
  });

});

describe("tagging commands", () => {
  beforeEach(() => rmSync(`${dir}/proc-tags.json`, { force: true }));
  test("the owner tags by text and untags; an agent can't; a secret-looking target is refused", async () => {
    const id = ((await call(db, "item.add", { table: "Work", title: "Eval workers" }, UI)) as any).item.id;
    await call(db, "proc.tag", { target: "eval-worker", item: id }, UI);
    expect(JSON.parse(readFileSync(`${dir}/proc-tags.json`, "utf8")).tags).toMatchObject([{ match: "eval-worker", item: id, pid: null }]);
    const agent: Ctx = { ...UI, actor: "cli:some-pane", role: "agent" } as Ctx;
    await expect(call(db, "proc.tag", { target: "x", item: id }, agent)).rejects.toThrow(/owner/);
    await expect(call(db, "proc.tag", { target: FAKE_GH, item: id }, UI)).rejects.toThrow(/looks like a secret/);
    await expect(call(db, "proc.tag", { target: "x", item: 99999 }, UI)).rejects.toThrow(/no item/);
    expect(((await call(db, "proc.untag", { target: "eval-worker" }, UI)) as any).removed).toBe(1);
  });
});
