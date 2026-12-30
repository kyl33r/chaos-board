// The panes audit (docs/panes-audit.md): per tab and per workspace, the facts and a close / merge / keep
// recommendation with its reason; `chaos panes close|merge` preview by default, apply only for the owner, need
// --force where a process runs, and write one ledger row per cmux call. cmux is a fake (test/fixtures/fake-cmux)
// or injected deps: nothing real is closed or moved.
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { closeDb, open } from "../store";
import { audit, classifyProcess, handoffOf, judgeTab, judgeWorkspaces, markdownPaths, prefixOf, urlKey, type Deps, type Tab } from "../panes-audit";
import * as ledger from "../decisions";
import { setSetting } from "../settings";
import { run, tempBoard } from "./helpers";

const H = 3600;
const board = tempBoard();
afterAll(() => board.cleanup());

// ---- the recommendation, from facts ----

const base: Omit<Tab, "rec" | "why"> = {
  surface: "s", ref: "surface:1", window: "w", workspace: "ws", workspace_title: "Launch", kind: "terminal", title: "t",
  first_seen: 0, age_s: 0, last_activity: null, idle_s: null, activity_from: null,
  runs: { what: "shell", state: null, command: null, from: "process" }, running: false, cpu: 0, mem: 0, procs: 0,
  board: null, seen_agent: false, ledger: null, handoff: null, file: null, url: null, url_up: null, duplicate_of: null, protected: null,
};
const tab = (o: Partial<Omit<Tab, "rec" | "why">>) => ({ ...base, ...o });
const IDLE = 12 * H;

describe("a tab's recommendation", () => {
  test("never the caller's own pane or the master's, whatever else holds", () => {
    expect(judgeTab(tab({ protected: "self", seen_agent: true, idle_s: 9 * 86400 }), IDLE)).toEqual({ rec: "keep", why: "your own pane" });
    expect(judgeTab(tab({ protected: "master", kind: "markdown", file: { path: "/x.md", exists: false } }), IDLE)).toEqual({ rec: "keep", why: "the master pane" });
  });
  test("an agent working, waiting on the owner or out of usage is kept", () => {
    expect(judgeTab(tab({ runs: { what: "claude", state: "working", command: null, from: "board" }, seen_agent: true, idle_s: 3 * 86400 }), IDLE).rec).toBe("keep");
    expect(judgeTab(tab({ runs: { what: "codex", state: "waiting", command: null, from: "cmux" } }), IDLE)).toEqual({ rec: "keep", why: "waiting on you" });
    expect(judgeTab(tab({ runs: { what: "claude", state: "limited", command: null, from: "board" }, seen_agent: true, idle_s: 3 * 86400 }), IDLE).rec).toBe("keep");
  });
  test("clearly dead closes even where no agent was seen: a missing file, a dead localhost link, a duplicate", () => {
    expect(judgeTab(tab({ kind: "markdown", file: { path: "/n/plan.md", exists: false } }), IDLE)).toEqual({ rec: "close", why: "file is gone: /n/plan.md" });
    expect(judgeTab(tab({ kind: "browser", url: "http://127.0.0.1:5199/app", url_up: false }), IDLE)).toEqual({ rec: "close", why: "dead link: nothing listens on 127.0.0.1:5199" });
    expect(judgeTab(tab({ kind: "markdown", file: { path: "/n/a.md", exists: true }, duplicate_of: { surface: "s0", title: "a.md", workspace: "Launch" } }), IDLE))
      .toEqual({ rec: "close", why: 'duplicate of "a.md" in Launch' });
  });
  test("a finished agent tab closes only once idle past the limit, its ledger run finished, and the board saw the agent start", () => {
    const done = { id: 9, title: "builder: x", status: "applied", at: 0, finished: true };
    const finished = tab({ seen_agent: true, runs: { what: "claude", state: "idle", command: null, from: "board" }, idle_s: 30 * H, ledger: done });
    expect(judgeTab(finished, IDLE)).toEqual({ rec: "close", why: "finished: agent idle, idle 30.0h, ledger D9 applied" });
    expect(judgeTab({ ...finished, idle_s: 2 * H }, IDLE)).toEqual({ rec: "keep", why: "active 2.0h ago" });
    expect(judgeTab({ ...finished, ledger: { ...done, status: "in progress", finished: false } }, IDLE)).toEqual({ rec: "keep", why: "ledger run D9 in progress" });
    expect(judgeTab({ ...finished, seen_agent: false }, IDLE)).toEqual({ rec: "keep", why: "the board never saw an agent start here" });
    expect(judgeTab({ ...finished, idle_s: null }, IDLE)).toEqual({ rec: "keep", why: "no activity on record" });
    expect(judgeTab(tab({ seen_agent: true, runs: { what: "shell", state: "exited", command: null, from: "process" }, idle_s: 30 * H }), IDLE).why).toBe("finished: agent exited, idle 30.0h");
  });
  test("a long-running command is kept; a doc or a page that is fine is kept", () => {
    expect(judgeTab(tab({ seen_agent: true, runs: { what: "command", state: null, command: "bun", from: "process" }, idle_s: 30 * H }), IDLE)).toEqual({ rec: "keep", why: "runs bun" });
    expect(judgeTab(tab({ kind: "markdown", file: { path: "/n/a.md", exists: true }, idle_s: 90 * H }), IDLE).rec).toBe("keep");
    expect(judgeTab(tab({ kind: "browser", url: "https://example.com/", url_up: null }), IDLE).rec).toBe("keep");
  });
});

describe("workspaces", () => {
  const ws = (id: string, title: string, tabs: Tab[], o: any = {}) => ({ id, ref: id, window: "w", window_index: 0, title, project: null, group: prefixOf(title) ? `prefix:${prefixOf(title)}` : null, tabs, last_activity: null, cpu: null, mem: null, ...o });
  const t = (rec: "close" | "keep", o: any = {}) => ({ ...base, rec, why: rec, ...o }) as Tab;
  test("close when every tab closes; small ones of one label merge into the biggest, which says so", () => {
    const out = judgeWorkspaces([
      ws("a", "Launch notes", [t("keep"), t("keep"), t("keep"), t("close")]),
      ws("b", "launch-web", [t("keep")]),
      ws("c", "Launch: dead", [t("close"), t("close")]),
      ws("d", "Alpha", [t("keep")]),
    ], 3);
    const by = Object.fromEntries(out.map((w) => [w.id, w]));
    expect(by.c).toMatchObject({ rec: "close", why: "every tab closes (2)" });
    expect(by.b).toMatchObject({ rec: "merge", into: { id: "a", title: "Launch notes" }, why: "1 tab, same label (launch) as Launch notes" });
    expect(by.a).toMatchObject({ rec: "keep", why: "merge target for launch-web" });
    expect(by.d).toMatchObject({ rec: "keep", why: "no tab closes" });
  });
  test("a project groups before a label; a workspace holding the caller's pane or the master's is never merged or closed", () => {
    const out = judgeWorkspaces([
      ws("a", "Notes", [t("keep"), t("keep")], { project: "atlas", group: "project:atlas" }),
      ws("b", "Misc", [t("keep", { protected: "self" })], { project: "atlas", group: "project:atlas" }),
      ws("c", "Other", [t("close", { protected: "master" })], { project: "atlas", group: "project:atlas" }),
    ], 3);
    expect(out.map((w) => w.rec)).toEqual(["keep", "keep", "keep"]);
    expect(out[1].why).toBe("your own pane");
  });
  test("labels: a word of three or more letters starting the title", () => {
    expect([prefixOf("Launch + eval"), prefixOf("v2 stuff"), prefixOf("~"), prefixOf("alpha-web")]).toEqual(["launch", null, null, "alpha"]);
  });
});

describe("small readers", () => {
  test("a foreground process as what runs: Claude Code runs under its version number", () => {
    expect(["zsh", "-zsh", "login", "2.1.332", "claude", "codex", "bun", "python3"].map(classifyProcess)).toEqual(["shell", "shell", "shell", "claude", "claude", "codex", "command", "command"]);
  });
  test("duplicate URLs ignore a trailing slash and the fragment", () => {
    expect(urlKey("http://127.0.0.1:4000/a/#x")).toBe(urlKey("http://127.0.0.1:4000/a"));
    expect(urlKey("not a url")).toBeNull();
  });
  test("cmux's saved session gives a markdown tab's file path and nothing else", () => {
    const m = markdownPaths(JSON.stringify({ windows: [{ tabManager: { workspaces: [{ panels: [{ id: "S1", markdown: { filePath: "/n/a.md" } }, { id: "S2", terminal: { agent: { kind: "claude" } } }] }] } }] }));
    expect([...m]).toEqual([["S1", "/n/a.md"]]);
    expect(markdownPaths("{broken").size).toBe(0);
  });
  test("handoff notes: <pane>.md, <pane>-x.md or x-<pane>.md, the newest", () => {
    const t: Record<string, number> = { "/h/builder-1229.md": 5, "/h/2026-builder.md": 9, "/h/builders.md": 99, "/h/other.md": 1 };
    expect(handoffOf("/h", "builder", Object.keys(t).map((p) => p.slice(3)), (p) => t[p] ?? null)).toBe("/h/2026-builder.md");
    expect(handoffOf("", "builder", ["builder.md"], () => 1)).toBeNull();
  });
});

// ---- one layout, used in-process (injected deps) and through the CLI (the fake cmux on PATH) ----

const NOW = 1_900_000_000; // seconds
function layout(o: { dead: number; up: number; plan: string; gone: string }) {
  const s = (id: string, n: number, type: string, title: string, x: any = {}) => ({ id, ref: `surface:${n}`, type, title, tty: null, url: null, ...x });
  const ws = (id: string, n: number, title: string, surfaces: any[]) => ({ id, ref: `workspace:${n}`, title, panes: [{ id: `p-${id}`, ref: `pane:${n}`, surfaces }] });
  const tree = {
    windows: [
      { id: "win-1", ref: "window:1", index: 0, workspaces: [
        ws("ws-a", 1, "Launch notes", [s("s-a1", 1, "terminal", "builder", { tty: "fake-tty1" }), s("s-a2", 2, "markdown", "plan.md"), s("s-a3", 3, "markdown", "plan.md"), s("s-a4", 4, "markdown", "gone.md")]),
        ws("ws-b", 2, "Launch web", [s("s-b1", 5, "browser", "dev server", { url: `http://127.0.0.1:${o.dead}/` })]),
        ws("ws-c", 3, "Launch docs", [s("s-c1", 6, "browser", "docs", { url: `http://127.0.0.1:${o.up}/x` })]),
      ] },
      { id: "win-2", ref: "window:2", index: 1, workspaces: [
        ws("ws-d", 4, "Alpha", [s("s-d1", 7, "terminal", "reviewer", { tty: "fake-tty2" }), s("s-d2", 8, "terminal", "server", { tty: "fake-tty3" }), s("s-d3", 9, "terminal", "me", { tty: "fake-tty4" }), s("s-d4", 10, "terminal", "codexy", { tty: "fake-tty5" })]),
        ws("ws-e", 5, "Beta", [s("s-e1", 11, "terminal", "finisher", { tty: "fake-tty6" })]),
      ] },
    ],
  };
  const res = (cpu: number, mem: number, n = 1) => ({ cpu_percent: cpu, memory_bytes: mem, process_count: n });
  const proc = (pid: number, name: string, children: any[] = []) => ({ pid, pgid: pid, name, children });
  const ts = (ref: string, r: any, x: any = {}) => ({ ref, resources: r, processes: [], foreground_pgids: [], ...x });
  const top = {
    windows: [
      { workspaces: [
        { tags: [], panes: [{ surfaces: [ts("surface:1", res(40, 600e6), { processes: [proc(101, "2.1.332")], foreground_pgids: [101] }), ts("surface:2", res(0, 0, 0)), ts("surface:3", res(0, 0, 0)), ts("surface:4", res(0, 0, 0))] }] },
        { tags: [], panes: [{ surfaces: [ts("surface:5", res(0, 0, 0), { webviews: [{ resources: res(2, 80e6) }] })] }] },
        { tags: [], panes: [{ surfaces: [ts("surface:6", res(0, 0, 0))] }] },
      ] },
      { workspaces: [
        { tags: [{ key: "codex", value: "Waiting", pid: 401 }], panes: [{ surfaces: [
          ts("surface:7", res(0, 2e6), { processes: [proc(201, "zsh")], foreground_pgids: [201] }),
          ts("surface:8", res(12, 150e6), { processes: [proc(301, "zsh", [proc(302, "bun")])], foreground_pgids: [302] }),
          ts("surface:9", res(1, 3e6), { processes: [proc(351, "zsh")], foreground_pgids: [351] }),
          ts("surface:10", res(3, 90e6), { processes: [proc(401, "node")], foreground_pgids: [401] }),
        ] }] },
        { tags: [], panes: [{ surfaces: [ts("surface:11", res(0.5, 400e6), { processes: [proc(501, "2.1.332")], foreground_pgids: [501] })] }] },
      ] },
    ],
  };
  const state = { windows: [{ tabManager: { workspaces: [{ panels: [{ id: "s-a2", markdown: { filePath: o.plan } }, { id: "s-a3", markdown: { filePath: o.plan } }, { id: "s-a4", markdown: { filePath: o.gone } }] }] } }] };
  return { tree, top, state, identify: { caller: { surface_id: "s-d3", surface_ref: "surface:9" } } };
}

/** The board panes behind the layout: a live working agent, an exited one, and an idle finished one. */
function seedPanes(db: Database, nowS: number) {
  const ins = db.query("INSERT INTO panes (name, workspace, surface, state, seen_at, session_id, status_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  ins.run("builder", "Launch notes", "s-a1", "busy", nowS, "sess-1", (nowS - 60) * 1000);
  ins.run("reviewer", "Alpha", "s-d1", "gone", nowS - 3 * 86400, "sess-2", (nowS - 3 * 86400) * 1000);
  ins.run("finisher", "Beta", "s-e1", "idle", nowS, "sess-3", (nowS - 2 * 86400) * 1000);
}

describe("the audit, with cmux and the files injected", () => {
  const dir = `${board.dir}/inproc`;
  mkdirSync(`${dir}/handoffs`, { recursive: true });
  const db = open(`${dir}/t.db`);
  afterAll(() => closeDb(db));
  const plan = `${dir}/plan.md`, gone = `${dir}/gone.md`;
  writeFileSync(`${dir}/handoffs/reviewer-1229.md`, "notes");
  const L = layout({ dead: 1, up: 2, plan, gone });
  const files: Record<string, number> = { [plan]: NOW - 5 * 86400, [`${dir}/handoffs/reviewer-1229.md`]: NOW - 86400, "/dev/fake-tty3": NOW - 120 };
  const calls: string[][] = [];
  const d: Deps = {
    cmux: async (argv) => {
      calls.push(argv);
      const k = argv.includes("tree") ? "tree" : argv.includes("top") ? "top" : argv[0] === "identify" ? "identify" : null;
      return k ? { code: 0, out: JSON.stringify((L as any)[k]), err: "" } : { code: 0, out: "OK", err: "" };
    },
    readText: (p) => (p === `${dir}/state.json` ? JSON.stringify(L.state) : null),
    mtime: (p) => files[p] ?? null,
    probe: async (_h, port) => port === 2,
    now: () => NOW * 1000,
    env: {},
  };
  seedPanes(db, NOW);
  setSetting(db, { actor: "cli", role: "owner" }, "panes.cmux_state_file", `${dir}/state.json`);
  setSetting(db, { actor: "cli", role: "owner" }, "panes.handoff_dir", `${dir}/handoffs`);
  ledger.ensure(db);
  const run1 = ledger.start(db, { actor: "cli:reviewer", role: "agent" }, { title: "reviewer: review the notes", project: "alpha" });
  ledger.finish(db, { actor: "cli:reviewer", role: "agent" }, run1.id, { status: "applied", chosen: "reviewed" });
  ledger.start(db, { actor: "cli:finisher", role: "agent" }, { title: "finisher: wrap up", project: "alpha" });

  test("every tab's facts: kind, what runs, CPU and memory, the board pane, its ledger row, handoff, file, link", async () => {
    const a = await audit(db, d);
    expect(a.ok).toBe(true);
    expect(a.counts).toMatchObject({ windows: 2, workspaces: 5, tabs: 11 });
    const by = Object.fromEntries(a.windows.flatMap((w) => w.workspaces.flatMap((x) => x.tabs)).map((t) => [t.surface, t]));
    expect(by["s-a1"]).toMatchObject({ runs: { what: "claude", state: "working", from: "board" }, running: true, cpu: 40, mem: 600e6, board: { pane: "builder", live: true }, seen_agent: true, rec: "keep" });
    expect(by["s-a2"]).toMatchObject({ file: { path: plan, exists: true }, last_activity: NOW - 5 * 86400, activity_from: "file", duplicate_of: null, rec: "keep" });
    expect(by["s-a3"]).toMatchObject({ duplicate_of: { surface: "s-a2", title: "plan.md", workspace: "Launch notes" }, rec: "close" });
    expect(by["s-a4"]).toMatchObject({ file: { path: gone, exists: false }, rec: "close", why: `file is gone: ${gone}` });
    expect(by["s-b1"]).toMatchObject({ url_up: false, cpu: 2, mem: 80e6, rec: "close" });
    expect(by["s-c1"]).toMatchObject({ url_up: true, rec: "keep", why: "page is up" });
    expect(by["s-d1"]).toMatchObject({ runs: { what: "shell", state: "exited" }, running: false, handoff: `${dir}/handoffs/reviewer-1229.md`, ledger: { id: run1.id + 1, finished: true, status: "applied" }, rec: "close", why: "finished: agent exited, idle 3.0d, ledger D" + (run1.id + 1) + " applied" });
    expect(by["s-d2"]).toMatchObject({ runs: { what: "command", command: "bun" }, running: true, idle_s: 120, activity_from: "output", rec: "keep", why: "active 2m ago" });
    expect(by["s-d3"]).toMatchObject({ protected: "self", rec: "keep", why: "your own pane" });
    expect(by["s-d4"]).toMatchObject({ runs: { what: "codex", state: "waiting", from: "cmux" }, rec: "keep", why: "waiting on you" });
    expect(by["s-e1"]).toMatchObject({ runs: { what: "claude", state: "idle" }, running: true, ledger: { finished: false, status: "in progress" }, rec: "keep" });
    const wsBy = Object.fromEntries(a.windows.flatMap((w) => w.workspaces).map((w) => [w.id, w]));
    expect(wsBy["ws-b"]).toMatchObject({ rec: "close" });
    expect(wsBy["ws-c"]).toMatchObject({ rec: "merge", into: { id: "ws-a", title: "Launch notes" } });
    expect(wsBy["ws-d"]).toMatchObject({ rec: "keep" });
  });

  test("a tab's age counts from the first time the board saw its surface", async () => {
    await audit(db, { ...d, now: () => (NOW + 7200) * 1000 });
    const a = await audit(db, { ...d, now: () => (NOW + 9000) * 1000 });
    const t = a.windows[0].workspaces[0].tabs[0];
    expect(t.first_seen).toBe(NOW);
    expect(t.age_s).toBe(9000);
  });

  test("cmux not installed or unreadable: an error, never a guess", async () => {
    const a = await audit(db, { ...d, cmux: async () => ({ code: 127, out: "", err: "not found" }) });
    expect(a).toMatchObject({ ok: false, error: "cmux isn't installed", windows: [] });
    const b = await audit(db, { ...d, cmux: async (argv) => (argv.includes("top") ? { code: 1, out: "", err: "" } : d.cmux(argv)) });
    expect(b.top).toBe(false);
    const t = b.windows[1].workspaces[0].tabs[1];
    expect([t.cpu, t.mem, t.running]).toEqual([null, null, null]);
  });
});

// ---- through the CLI, with the fake cmux first on PATH ----

describe("chaos panes close and merge", () => {
  const fake = `${board.dir}/fake`;
  mkdirSync(fake, { recursive: true });
  const dead = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port as number; s.stop(true); return p; })();
  const up = Bun.serve({ port: 0, fetch: () => new Response("up") });
  afterAll(() => up.stop(true));
  const plan = `${board.dir}/plan.md`;
  writeFileSync(plan, "# plan");
  const L = layout({ dead, up: up.port as number, plan, gone: `${board.dir}/gone.md` });
  for (const k of ["tree", "top", "identify"] as const) writeFileSync(`${fake}/${k}.json`, JSON.stringify(L[k]));
  writeFileSync(`${fake}/state.json`, JSON.stringify(L.state));
  const env = { ...board.env, PATH: `${import.meta.dir}/fixtures/fake-cmux:${board.env.PATH}`, FAKE_CMUX_DIR: fake };
  const calls = () => (existsSync(`${fake}/calls.log`) ? readFileSync(`${fake}/calls.log`, "utf8").trim().split("\n") : []);
  const changes = () => calls().filter((l) => /^(close|move)-/.test(l));

  test("setup: the board, its panes and the saved-session file", async () => {
    expect((await run(env, ["settings", "set", "panes.cmux_state_file", `${fake}/state.json`, "--json"])).code).toBe(0);
    const db = new Database(board.env.CHAOS_DB);
    seedPanes(db, Math.floor(Date.now() / 1000));
    db.close();
  });

  test("audit --json: the recommendations; the compact form names every workspace", async () => {
    const r = await run(env, ["panes", "audit", "--json"]);
    expect(r.code).toBe(0);
    const recs = Object.fromEntries(r.out.windows.flatMap((w: any) => w.workspaces).map((w: any) => [w.title, w.rec]));
    expect(recs).toEqual({ "Launch notes": "keep", "Launch web": "close", "Launch docs": "merge", Alpha: "keep", Beta: "close" });
    for (const t of ["Launch notes", "Launch web", "Beta"]) expect(r.out.compact).toContain(t);
    expect(changes()).toEqual([]);
  });

  test("close previews by default: the plan, the running tab refused without --force, nothing changed", async () => {
    const r = await run(env, ["panes", "close", "--json"]);
    expect(r.code).toBe(0);
    expect(r.out.apply).toBe(false);
    const steps = r.out.steps.map((s: any) => [s.op, s.target, s.refused]);
    expect(steps).toEqual([
      ["close-surface", "s-a3", null], ["close-surface", "s-a4", null], ["close-workspace", "ws-b", null],
      ["close-surface", "s-d1", null], ["close-workspace", "ws-e", "a process runs there: the owner adds --force"],
    ]);
    expect(changes()).toEqual([]);
  });

  test("an agent can't apply or force", async () => {
    const r = await run(env, ["panes", "close", "s-a3", "--apply", "--json"], { pane: "builder" });
    expect(r.code).toBe(1);
    expect(r.out.error.code).toBe("forbidden");
    expect(changes()).toEqual([]);
  });

  test("the owner applies: one cmux call and one ledger row per close; the running one waits for --force", async () => {
    const r = await run(env, ["panes", "close", "--apply", "--json"]);
    expect(r.code).toBe(0);
    expect([r.out.done, r.out.refused, r.out.failed]).toEqual([4, 1, 0]);
    expect(changes()).toEqual(["close-surface --surface s-a3", "close-surface --surface s-a4", "close-workspace --workspace ws-b", "close-surface --surface s-d1"]);
    const rows = (await run(env, ["decisions", "--kind", "panes", "--json"])).out.decisions;
    expect(rows.length).toBe(4);
    expect(rows.every((x: any) => x.basis === "owner-only" && x.status === "applied" && x.chosen.startsWith("cmux close-"))).toBe(true);
    expect(rows.map((x: any) => x.title)).toContain('panes close: workspace "Launch web"');
  });

  test("--force, typed by the owner, closes where a process runs; never the caller's own pane", async () => {
    const before = changes().length;
    expect((await run(env, ["panes", "close", "ws-e", "--apply", "--json"])).out.refused).toBe(1);
    const r = await run(env, ["panes", "close", "ws-e", "--apply", "--force", "--json"]);
    expect([r.out.done, r.out.steps[0].ledger > 0]).toEqual([1, true]);
    const own = await run(env, ["panes", "close", "s-d3", "--apply", "--force", "--json"]);
    expect(own.out.steps[0].refused).toBe("your own pane");
    expect(changes().slice(before)).toEqual(["close-workspace --workspace ws-e"]);
  });

  test("merge moves each tab into the target, one ledger row per move; a cmux refusal is reported, not logged", async () => {
    const before = changes().length;
    const pre = await run(env, ["panes", "merge", "--json"]);
    expect(pre.out.steps.map((s: any) => s.argv.join(" "))).toEqual(["move-surface --surface s-c1 --workspace ws-a --focus false"]);
    const r = await run(env, ["panes", "merge", "--apply", "--json"]);
    expect(r.out.done).toBe(1);
    expect(changes().slice(before)).toEqual(["move-surface --surface s-c1 --workspace ws-a --focus false"]);
    writeFileSync(`${fake}/refuse`, "");
    const bad = await run(env, ["panes", "merge", "ws-c", "--into", "ws-d", "--apply", "--json"]);
    rmSync(`${fake}/refuse`);
    expect([bad.out.done, bad.out.failed]).toEqual([0, 1]);
    expect(bad.out.steps[0].error).toBe("Error: refused by the fake");
    const rows = (await run(env, ["decisions", "--kind", "panes", "--json"])).out.decisions;
    expect(rows.filter((x: any) => x.title.startsWith("panes merge")).length).toBe(1);
  });
});
