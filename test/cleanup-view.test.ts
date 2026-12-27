// The Resources page's cleanup state per machine (storage-clean.ts cleanupView): the newest clean request read as
// idle, waiting (with the owner's apply line), applied (df's freed space), refused (why) or expired, and the last
// audit's reclaimable space, which storage candidates records.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { cleanupView, reclaimable } from "../storage-clean";

setDefaultTimeout(60_000);
const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-cview-`));
const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0];
const build = `${root}/build`;
const old = (p: string) => { const t = Date.now() / 1000 - 30 * 86_400; for (const f of [p, ...readdirSync(p, { recursive: true }).map((x) => `${p}/${x}`)]) utimesSync(f, t, t); };

beforeAll(async () => {
  await call(db, "settings.set", { key: "storage.scratch_roots", value: JSON.stringify([build]) }, OWNER);
  await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
  mkdirSync(`${build}/target-a`, { recursive: true }); writeFileSync(`${build}/target-a/blob`, Buffer.alloc(1 << 20, 1)); old(`${build}/target-a`);
});

test("idle, then waiting with the apply line, then applied, refused and expired", async () => {
  expect(cleanupView(db, here)).toMatchObject({ state: "idle", id: null, apply: null });
  const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "free disk" }, agent)) as any;
  const id = r.request.id;
  expect(cleanupView(db, here)).toMatchObject({ state: "waiting", id, apply: `chaos storage clean --request ${id} --apply`, covered: false, grant: null });
  db.run("UPDATE resource_requests SET state = 'applied', result = ? WHERE id = ?", [JSON.stringify({ removed: 1, freed: 3 * 2 ** 30 }), id]);
  expect(cleanupView(db, here)).toMatchObject({ state: "applied", freed: 3 * 2 ** 30, removed: 1 });
  db.run("UPDATE resource_requests SET result = ? WHERE id = ?", [JSON.stringify({ removed: 0, freed: 0, fleetq: { refused: [{ name: "ws-1", reason: "in use" }] } }), id]);
  expect(cleanupView(db, here)).toMatchObject({ state: "refused", why: "ws-1: in use" });
  db.run("UPDATE resource_requests SET state = 'pending', result = NULL, expires_at = unixepoch() - 1 WHERE id = ?", [id]);
  expect(cleanupView(db, here)).toMatchObject({ state: "expired", id });
});

test("the audit's reclaimable space: removable worktrees, fleetq's reclaim, requestable caches, scratch and archives; kept ones don't count", async () => {
  expect(reclaimable({ candidates: [{ action: "remove", size: 5 }, { action: "keep", size: 100 }], fleetq: { managed: true, reclaim: 7 }, caches: [{ requestable: true, bytes: 3 }, { requestable: false, bytes: 50 }] },
    [{ action: "remove", bytes: 2 }, { action: "keep", bytes: 9 }], [{ action: "purge", bytes: 1 }, { action: "keep", bytes: 9 }])).toBe(18);
  await call(db, "storage.candidates", { machine: here, roots: [root], scratch: true }, OWNER);
  const a = cleanupView(db, here).audit!;
  expect(a.bytes).toBeGreaterThan(0); // target-a is old CI scratch
  expect(Math.abs(a.at - Date.now() / 1000)).toBeLessThan(60);
});
