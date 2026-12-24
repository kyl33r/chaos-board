// board resources (docs/processes.md, "Resources: one front door for cleanup"): providers behind one
// interface, one request table with shared ids, request-only process kinds that never stop anything.
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify as permClass } from "../perm-classes";
import { needsList } from "../needs";
import { lastRequests, setReader, type Read } from "../resource-kinds";
import { ensureRequests } from "../resource-requests";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-res-`));
const db = open(`${root}/t.db`);
afterAll(() => { setReader(null); closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0];
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string }; } throw new Error("not refused"); };
const GB = 1024 ** 3, NOW = Math.floor(Date.now() / 1000);

const node = (pid: number, o: Partial<{ user: string; cmd: string; mem: number; cpu: number; up: number; pane: string; item: number; started: number }>) => {
  const tags = o.pane || o.item ? [{ item: o.item ?? null, title: null, pane: o.pane ?? null, source: "pane", via: "pane", primary: true }] : [];
  return { pid, ppid: 1, user: o.user ?? "dev", started: o.started ?? NOW - (o.up ?? 7200), elapsed_s: o.up ?? 7200, cpu: o.cpu ?? 0, mem_bytes: o.mem ?? 3 * GB, state: "S",
    exe: `proc${pid}`, cmd: o.cmd ?? `/opt/tools/proc${pid} --serve`, cwd: null, tags, tag: tags[0] ?? null, noise: false, children: [], total: { count: 1, cpu: 0, mem_bytes: 0 } };
};
let nodes: any[] = [];
let gpu: any = { source: "none", devices: [], procs: null, note: "macOS shows GPU use per device only" };
const fake = async (): Promise<Read> => ({ hp: { host: here, local: true, reachable: true, error: null, at: Date.now(), procs: [], gpu } as any, nodes });
setReader(fake);

describe("the request table", () => {
  test("storage's old table becomes the shared one: every id kept, kind storage, the next id after them, the old name still reads", () => {
    const old = new Database(":memory:");
    old.exec(`CREATE TABLE storage_clean_requests (id INTEGER PRIMARY KEY, host TEXT NOT NULL, by TEXT NOT NULL, reason TEXT NOT NULL,
      plan TEXT NOT NULL, at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', run_id INTEGER, result TEXT)`);
    old.run("INSERT INTO storage_clean_requests (id, host, by, reason, plan, at, expires_at) VALUES (1, 'a', 'x', 'r', '[]', 1, 2), (2, 'b', 'x', 'r', '[]', 1, 2)");
    ensureRequests(old);
    expect(old.query("SELECT id, kind FROM resource_requests ORDER BY id").all()).toEqual([{ id: 1, kind: "storage" }, { id: 2, kind: "storage" }]);
    expect(Number(old.run("INSERT INTO resource_requests (kind, host, by, reason, plan, at, expires_at) VALUES ('memory', 'a', 'x', 'r', '{}', 1, 2)").lastInsertRowid)).toBe(3);
    expect(old.query("SELECT id FROM storage_clean_requests ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]);
    old.close();
  });
});

describe("memory", () => {
  test("only an idle, heavy, owned-by-nothing, non-system process that has run long enough qualifies; the rest say why", async () => {
    nodes = [node(101, {}), node(102, { pane: "pane-a", item: 5 }), node(103, { user: "root" }), node(104, { cpu: 30 }), node(105, { mem: 100 * 1024 ** 2 }), node(106, { up: 600 })];
    const r = (await call(db, "resources.memory.candidates", { machine: here }, agent)) as any;
    const by = Object.fromEntries(r.candidates.map((c: any) => [c.pid, c]));
    expect(Object.keys(by).map(Number).sort()).toEqual([101, 102, 103, 104, 106]); // 105 is under runs.heavy_mem_mb: not listed
    expect(by[101]).toMatchObject({ action: "request", line: "kill 101", why: [] });
    expect(by[102].why).toEqual(["works for #5 pane-a"]);
    expect(by[103].why).toEqual(["a system process"]);
    expect(by[104].why).toEqual(["active: 30% CPU"]);
    expect(by[106].why[0]).toMatch(/^running 10 min \(under runs\.heavy_min/);
    for (const p of [102, 103, 104, 106]) expect(by[p]).toMatchObject({ action: "keep", line: null });
  });

  test("a request freezes the picks that still qualify, shares the id sequence, shows on Needs You, and apply only prints lines for the owner at a terminal", async () => {
    nodes = [node(101, {}), node(102, { pane: "pane-a" }), node(107, {})];
    const r = (await call(db, "resources.memory.request", { machine: here, pids: "101,102,107", reason: "memory low" }, agent)) as any;
    const id = r.request.id;
    expect(r.request.lines).toEqual(["kill 101", "kill 107"]);
    expect(r.refused).toEqual([{ pid: 102, why: "works for pane-a" }]);
    expect(r.apply).toBe(`board resources memory apply --request ${id}`);
    expect(r.request.title).toBe(`Memory on ${here.toLowerCase()}: 2 processes, 6.0 GB (you stop them; the board never does)`);
    const row = needsList(db).find((x) => x.source === "clean" && x.key === `clean:${id}`)!;
    expect(row.clean?.apply).toBe(r.apply);
    expect(row.link).toBe("/fleet/resources?res=memory");

    const cpu = (await call(db, "resources.cpu.request", { machine: here, pids: "201", reason: "x" }, agent).catch(() => null)); // nothing to pick: refused below
    expect(cpu).toBeNull();
    nodes = [node(201, { cpu: 150 })];
    const c = (await call(db, "resources.cpu.request", { machine: here, pids: "201", reason: "hot" }, agent)) as any;
    expect(c.request.id).toBe(id + 1); // one numbering across kinds

    for (const ctx of [agent, { actor: "ui", role: "owner", browser: true } as Ctx])
      expect((await refusal(call(db, "resources.memory.apply", { request: id }, ctx))).message).toBe("only the owner, at a terminal, applies a request");
    nodes = [node(101, {}), node(107, { started: NOW - 30 })]; // 107's pid now names a newer process
    const out = (await call(db, "resources.memory.apply", { request: id }, OWNER)) as any;
    expect(out).toMatchObject({ still: 1, gone: 1, lines: ["kill 101"] });
    expect(out.compact).toContain("The board stops nothing");
    expect(lastRequests(db)[here.toLowerCase()].memory).toMatchObject({ id, state: "handed", note: "1 still running when the owner looked, 1 gone" });
    expect((await refusal(call(db, "resources.memory.apply", { request: id }, OWNER))).message).toBe(`request ${id} is handed`);
    const h = (await call(db, "resources.memory.history", { machine: here }, agent)) as any;
    expect(h.requests[0]).toMatchObject({ id, state: "handed" });
  });
});

describe("gpu and the registry", () => {
  test("where per-process GPU use isn't readable, candidates list nothing and say why", async () => {
    nodes = [node(301, {})];
    const r = (await call(db, "resources.gpu.candidates", { machine: here }, agent)) as any;
    expect(r.candidates).toEqual([]);
    expect(r.limit).toBe("macOS shows GPU use per device only: no per-process GPU use to list");
  });

  test("with per-process GPU memory and an idle GPU, the holder qualifies; a busy GPU keeps it", async () => {
    nodes = [node(401, { mem: 10 })];
    gpu = { source: "nvidia-smi", devices: [{ name: "card", util_pct: 0, mem_used: GB, mem_total: 8 * GB }], procs: [{ pid: 401, mem: GB }], note: "" };
    expect(((await call(db, "resources.gpu.candidates", { machine: here }, agent)) as any).candidates[0]).toMatchObject({ pid: 401, action: "request", gpu_mem: GB });
    gpu.devices[0].util_pct = 40;
    expect(((await call(db, "resources.gpu.candidates", { machine: here }, agent)) as any).candidates[0].why).toEqual(["the GPU is busy (40%)"]);
  });

  test("audit mode: resources reads and requests are P2, applying a storage request is A7; board storage keeps its names", async () => {
    expect(permClass("resources memory candidates")?.id).toBe("P2");
    expect(permClass("resources cpu request --pids 1")?.id).toBe("P2");
    expect(permClass("resources storage apply --request 1")?.id).toBe("A7");
    const { COMMANDS } = await import("../api");
    for (const n of ["storage.candidates", "storage.clean.request", "storage.clean", "resources.storage.candidates", "resources.storage.request", "resources.storage.apply"])
      expect(COMMANDS.some((c) => c.name === n)).toBe(true);
  });
});
