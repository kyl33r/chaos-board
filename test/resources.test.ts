// board resources (docs/processes.md, "Resources: allocation"): capacity, reserve and ceiling per kind;
// allocations as leases that agents ask for and the owner grants; standing grants; release and expiry;
// no over-commit; one request numbering with storage cleanup.
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify as permClass } from "../perm-classes";
import { needsList } from "../needs";
import { parseAmount, type Facts } from "../resource-alloc";
import { setFactsReader } from "../resource-kinds";
import { ensureRequests } from "../resource-requests";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-res-`));
const db = open(`${root}/t.db`);
afterAll(() => { setFactsReader(null); closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const PAGE: Ctx = { actor: "ui", role: "owner", browser: true };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const other: Ctx = { actor: "mcp:pane-y", role: "agent" };
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string }; } throw new Error("not refused"); };
const GB = 1024 ** 3;
const box: Facts = { memory_total: 32 * GB, memory_available: 10 * GB, cores: 10, disk_total: 1000 * GB, disk_free: 200 * GB, gpus: 1, swap_used: GB, swap_total: 4 * GB, pressure: "normal", fleetq_cap: null, fleetq_reserved: null };
setFactsReader(async () => ({ facts: { box }, machines: ["box"] }));

describe("the request table", () => {
  test("storage's old table becomes the shared one: every id kept, kind storage, verb clean, the next id after them, the old name still reads", () => {
    const old = new Database(":memory:");
    old.exec(`CREATE TABLE storage_clean_requests (id INTEGER PRIMARY KEY, host TEXT NOT NULL, by TEXT NOT NULL, reason TEXT NOT NULL,
      plan TEXT NOT NULL, at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', run_id INTEGER, result TEXT)`);
    old.run("INSERT INTO storage_clean_requests (id, host, by, reason, plan, at, expires_at) VALUES (1, 'a', 'x', 'r', '[]', 1, 2), (2, 'b', 'x', 'r', '[]', 1, 2)");
    ensureRequests(old);
    expect(old.query("SELECT id, kind, verb FROM resource_requests ORDER BY id").all()).toEqual([{ id: 1, kind: "storage", verb: "clean" }, { id: 2, kind: "storage", verb: "clean" }]);
    expect(Number(old.run("INSERT INTO resource_requests (kind, verb, host, by, reason, plan, at, expires_at) VALUES ('memory', 'allocate', 'a', 'x', 'r', '{}', 1, 2)").lastInsertRowid)).toBe(3);
    expect(old.query("SELECT id FROM storage_clean_requests ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]); // allocate rows don't leak into the old view
    old.close();
  });
});

describe("capacity", () => {
  test("amounts: sizes, counts and percents", () => {
    expect(parseAmount("memory", "8GiB")).toBe(8 * GB);
    expect(parseAmount("memory", "512M")).toBe(512 * 1024 ** 2);
    expect(parseAmount("memory", "25%", 32 * GB)).toBe(8 * GB);
    expect(parseAmount("cpu", "4")).toBe(4);
    expect(() => parseAmount("memory", "lots")).toThrow('"lots" isn\'t a size');
  });

  test("ceiling = capacity less the host's reserve; storage's is bounded by free disk; the owner can set either", async () => {
    const r = (await call(db, "resources", {}, agent)) as any;
    const k = Object.fromEntries(r.machines[0].kinds.map((c: any) => [c.kind, c]));
    expect(k.memory).toMatchObject({ capacity: 32 * GB, reserve: 8 * GB, ceiling: 24 * GB, headroom: 24 * GB });
    expect(k.cpu).toMatchObject({ capacity: 10, reserve: 2, ceiling: 8 });
    expect(k.storage).toMatchObject({ capacity: 1000 * GB, reserve: 150 * GB, ceiling: 50 * GB }); // 200 GB free less the 150 GB reserve
    expect(k.gpu).toMatchObject({ capacity: 1, reserve: 0, ceiling: 1 });
    expect(k.memory.measured).toContain("swap or pagefile 1.0 GB of 4.0 GB");
    await call(db, "settings.set", { key: "resources.ceiling", value: JSON.stringify({ "box.cpu": "6" }) }, OWNER);
    expect(((await call(db, "resources.cpu.headroom", { machine: "box" }, agent)) as any).headroom[0]).toMatchObject({ free: 6, ceiling: 6 });
  });
});

describe("allocation", () => {
  test("an agent's allocate is a request on Needs You; over the headroom it's refused; only the owner at a terminal grants it; release is the holder's or the owner's", async () => {
    expect((await refusal(call(db, "resources.memory.allocate", { machine: "box", amount: "30GiB", reason: "big job" }, agent))).message).toBe("only 24.0 GB of memory is free on box (ceiling 24.0 GB, 0.0 GB allocated): no over-commit");
    const r = (await call(db, "resources.memory.allocate", { machine: "box", amount: "8GiB", hours: 6, reason: "eval run" }, agent)) as any;
    const id = r.request.id;
    expect(r.request).toMatchObject({ holder: "pane-z", amount: 8 * GB, hours: 6, title: "Allocate 8.0 GB of memory on box to pane-z for 6 h" });
    expect(r.apply).toBe(`board resources memory apply --request ${id}`);
    const row = needsList(db).find((x) => x.key === `clean:${id}`)!;
    expect(row).toMatchObject({ title: r.request.title, link: "/fleet/resources?res=memory" });
    for (const ctx of [agent, PAGE]) expect((await refusal(call(db, "resources.memory.apply", { request: id }, ctx))).message).toBe("only the owner, at a terminal, grants an allocation");
    const g = (await call(db, "resources.memory.apply", { request: id }, OWNER)) as any;
    const cap = (await call(db, "resources.memory.capacity", { machine: "box" }, agent)) as any;
    expect(cap.capacity[0]).toMatchObject({ allocated: 8 * GB, headroom: 16 * GB, holders: [expect.objectContaining({ id: g.allocated, holder: "pane-z", granted_by: "cli:owner" })] });
    expect((await refusal(call(db, "resources.memory.release", { allocation: g.allocated }, other))).message).toBe(`allocation ${g.allocated} is pane-z's: only its holder or the owner releases it`);
    expect(((await call(db, "resources.memory.release", { allocation: g.allocated }, agent)) as any).compact).toBe(`allocation ${g.allocated} released: 8.0 GB of memory on box is free again`);
    expect(((await call(db, "resources.memory.headroom", { machine: "box" }, agent)) as any).headroom[0].free).toBe(24 * GB);
  });

  test("a standing grant: owner-only, exact holder, capped, expiring, bound to its journal row; over it is a request again", async () => {
    const until = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    expect((await refusal(call(db, "resources.cpu.grant", { machine: "box", holder: "pane-z", max: "4", until }, agent))).message).toBe("only the owner, at a terminal, makes a standing grant");
    const g = (await call(db, "resources.cpu.grant", { machine: "box", holder: "pane-z", max: "4", until }, OWNER)) as any;
    const a = (await call(db, "resources.cpu.allocate", { machine: "box", amount: "3", reason: "build" }, agent)) as any;
    expect(a.compact).toContain(`(under standing grant ${g.grant.id}`);
    const b = (await call(db, "resources.cpu.allocate", { machine: "box", amount: "2", reason: "more" }, agent)) as any;
    expect(b.request).toBeDefined(); // 3 + 2 is over the grant's 4
    const y = (await call(db, "resources.cpu.allocate", { machine: "box", amount: "1", reason: "mine", for: "pane-y" }, other)) as any;
    expect(y.request).toBeDefined(); // the grant covers pane-z only
    db.run("UPDATE resource_grants SET max_amount = 100 WHERE id = ?", [g.grant.id]); // a row edited outside the board stops counting
    const c = (await call(db, "resources.cpu.allocate", { machine: "box", amount: "1", reason: "again" }, agent)) as any;
    expect(c.request).toBeDefined();
    await call(db, "resources.cpu.revoke", { grant: g.grant.id }, agent);
    await call(db, "resources.cpu.release", { allocation: a.allocated }, OWNER);
  });

  test("a lease ends on its own at expiry and its amount is free again", async () => {
    const r = (await call(db, "resources.gpu.allocate", { machine: "box", amount: "1", hours: 1, reason: "train" }, agent)) as any;
    await call(db, "resources.gpu.apply", { request: r.request.id }, OWNER);
    expect((await refusal(call(db, "resources.gpu.allocate", { machine: "box", amount: "1", reason: "second" }, other))).code).toBe("conflict");
    db.run("UPDATE resource_allocations SET expires_at = unixepoch() - 1 WHERE kind = 'gpu'");
    const list = (await call(db, "resources.gpu.allocations", { machine: "box" }, agent)) as any;
    expect(list.allocations[0]).toMatchObject({ state: "expired" });
    expect(((await call(db, "resources.gpu.headroom", { machine: "box" }, agent)) as any).headroom[0].free).toBe(1);
  });

  test("audit mode: reads and asks are P2; granting a lease is A4; a standing grant is a secret-class exact rule; board storage keeps its names", async () => {
    expect(permClass("resources memory allocate box --amount 8GiB")?.id).toBe("P2");
    expect(permClass("resources memory apply --request 1")?.id).toBe("A4");
    expect(permClass("resources storage apply --request 1")?.id).toBe("A7");
    expect(permClass("resources cpu grant box --holder p --max 2 --until 2027-01-01")?.id).toBe("secret");
    const { COMMANDS } = await import("../api");
    for (const n of ["storage.candidates", "storage.clean.request", "storage.clean", "resources.storage.candidates", "resources.storage.request", "resources.storage.apply", "resources.memory.allocate"])
      expect(COMMANDS.some((c) => c.name === n)).toBe(true);
    expect(COMMANDS.some((c) => c.name === "resources.memory.candidates")).toBe(false);
  });
});
