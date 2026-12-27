// Several clean requests in one go: `storage clean --request 4 5 --apply` (or 4,5, or `resources storage
// apply 4 5`). Each is checked and applied on its own, in order; a refused or expired one is reported and the
// rest still run. Needs gets one "Copy all" line for every pending clean request.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { applyAllLine, requestIds } from "../storage-clean";
import { handle as needsApi } from "../needs";

setDefaultTimeout(60_000);
const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-cbatch-`));
const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0];
const build = `${root}/build`;
const old = (p: string) => { const t = Date.now() / 1000 - 30 * 86_400; for (const f of [p, ...readdirSync(p, { recursive: true }).map((x) => `${p}/${x}`)]) utimesSync(f, t, t); };
const folder = (n: string) => { mkdirSync(`${build}/${n}`, { recursive: true }); old(`${build}/${n}`); };
/** A pending request on another machine, copied from a real one: what a second machine's request looks like. */
const copyTo = (id: number, host: string, expiresIn = 86_400) => Number(db.run("INSERT INTO resource_requests (kind, verb, host, by, reason, plan, at, expires_at) SELECT kind, verb, ?, by, reason, plan, at, unixepoch() + ? FROM resource_requests WHERE id = ?", [host, expiresIn, id]).lastInsertRowid);

beforeAll(async () => {
  await call(db, "settings.set", { key: "storage.scratch_roots", value: JSON.stringify([build]) }, OWNER);
  await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
});

test("request numbers: 4,5 and 4 5 and #6, in order, each once; anything else is refused", () => {
  expect(requestIds(["4,5"], "6 4 #7")).toEqual([4, 5, 6, 7]);
  expect(requestIds(4)).toEqual([4]);
  expect(() => requestIds(["4", "five"])).toThrow(/a request is a number; got "five"/);
  expect(applyAllLine([4])).toBeNull();
  expect(applyAllLine([4, 5])).toBe("board storage clean --request 4,5 --apply");
});

describe("applying several", () => {
  test("each in order: a superseded, an expired and an unreachable one are reported, the rest still run, then a total", async () => {
    folder("target-a");
    const first = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "one" }, agent)) as any;
    folder("target-b");
    const second = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "two" }, agent)) as any; // replaces the first on this machine
    const expired = copyTo(second.request.id, "elsewhere", -60);
    const away = copyTo(second.request.id, "nowhere-host");
    const out = (await call(db, "storage.clean", { request: [`${first.request.id},${expired}`], more: `${away} ${second.request.id}`, apply: true }, OWNER)) as any;
    expect(out.results.map((x: any) => [x.id, x.ok])).toEqual([[first.request.id, false], [expired, false], [away, false], [second.request.id, true]]);
    expect(out.results[0].line).toBe(`request ${first.request.id}: not applied: clean request ${first.request.id} is superseded`);
    expect(out.results[1].line).toContain("expired");
    expect(out.results[2].line).toMatch(/not applied: no way to reach nowhere-host/);
    expect(out.results[3].line).toMatch(new RegExp(`^request ${second.request.id}: Cleaned ${here.toLowerCase()}: 2 scratch folders removed, `));
    expect(out.total).toMatch(/^1 of 4 applied, 3 not \(each says why\); .+ more free by df across them/);
    expect(existsSync(`${build}/target-a`) || existsSync(`${build}/target-b`)).toBe(false);
  });

  test("resources storage apply 4 5 does the same; one number keeps the old shape", async () => {
    folder("target-c");
    const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "three" }, agent)) as any;
    const other = copyTo(r.request.id, "nowhere-host");
    const out = (await call(db, "resources.storage.apply", { request: `${other} ${r.request.id}` }, OWNER)) as any;
    expect(out.results.map((x: any) => x.ok)).toEqual([false, true]);
    expect(out.total).toBe("1 of 2 applied");
    expect(existsSync(`${build}/target-c`)).toBe(false);
  });

  test("without --apply, several requests show each plan and the one line that applies them all", async () => {
    folder("target-d");
    const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "four" }, agent)) as any;
    const other = copyTo(r.request.id, "elsewhere");
    const out = (await call(db, "storage.clean", { request: [String(r.request.id)], more: String(other) }, agent)) as any;
    expect(out.requests.map((x: any) => x.id)).toEqual([r.request.id, other]);
    expect(out.compact).toContain(`apply all, in order: board storage clean --request ${r.request.id},${other} --apply`);
  });

  test("the number can be the word after the command: storage clean 4, and storage clean 4 5", async () => {
    const pending = db.query<{ id: number }, []>("SELECT id FROM resource_requests WHERE verb = 'clean' AND state = 'pending' AND expires_at > unixepoch() ORDER BY id").all().map((x) => x.id);
    const one = (await call(db, "storage.clean", { more: String(pending[0]) }, agent)) as any;
    expect(one.request.id).toBe(pending[0]);
    const two = (await call(db, "storage.clean", { more: pending.slice(0, 2).join(" ") }, agent)) as any;
    expect(two.requests.map((x: any) => x.id)).toEqual(pending.slice(0, 2));
    await expect(call(db, "storage.clean", {}, agent)).rejects.toThrow("which request?");
  });

  test("an agent's batch is refused one by one when no grant covers it, and nothing is removed", async () => {
    const pending = db.query<{ id: number }, []>("SELECT id FROM resource_requests WHERE verb = 'clean' AND state = 'pending' AND expires_at > unixepoch() ORDER BY id").all().map((x) => x.id);
    const out = (await call(db, "storage.clean", { request: pending.map(String), apply: true }, agent)) as any;
    expect(out.results.every((x: any) => !x.ok && /only the owner, at a terminal, applies a cleanup/.test(x.line))).toBe(true);
    expect(existsSync(`${build}/target-d`)).toBe(true);
  });
});

test("Needs carries one Copy all line for every pending, unexpired clean request", async () => {
  const pending = db.query<{ id: number }, []>("SELECT id FROM resource_requests WHERE verb = 'clean' AND state = 'pending' AND expires_at > unixepoch() ORDER BY id").all().map((x) => x.id);
  expect(pending.length).toBeGreaterThanOrEqual(2);
  const j = await (await needsApi(db, new URL("http://x/api/needs")))!.json();
  expect(j.clean_all).toBe(`board storage clean --request ${pending.join(",")} --apply`);
  db.run(`UPDATE resource_requests SET state = 'superseded' WHERE id IN (${pending.slice(1).join(",")})`);
  expect((await (await needsApi(db, new URL("http://x/api/needs")))!.json()).clean_all).toBeNull();
});
