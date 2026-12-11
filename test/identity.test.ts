// Identity survives a cmux restart: panes are stored by surface UUID and the master by session id;
// surface:N refs are resolved at call time. A restart gives every surface a new ref (same UUIDs); a
// restored pane may get a new UUID but keeps its Claude session id.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI } from "../store";
import { call } from "../api";
import { cmux, masterSurface } from "../jump";
import { deps as submitDeps } from "../submit";
import { handle } from "../actions";
import { migrateMaster } from "../importer";
import { uiToken } from "../gate";
import { ensureSchema } from "../denials";
import { ensureSchema as statsSchema } from "../stats";
import { setSetting } from "../settings";

const dir = mkdtempSync(`${tmpdir()}/chaos-identity-`);
const db = open(`${dir}/t.db`);
ensureSchema(db);
statsSchema(db);
const orig = { ...cmux }, origStatus = submitDeps.status;
afterAll(() => { Object.assign(cmux, orig); submitDeps.status = origStatus; closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const WORKER = "AAAAAAAA-0000-4000-8000-000000000001", MASTER = "BBBBBBBB-0000-4000-8000-000000000002", BOARD = "CCCCCCCC-0000-4000-8000-000000000003";
let refs: Record<string, string> = {}, calls: string[] = [];
const tree = () => ({
  active: { surface_id: BOARD, surface_ref: refs[BOARD] },
  windows: [{ id: "W1", ref: "window:9", workspaces: [{ id: "WS1", ref: "workspace:9", panes: [{ surfaces: Object.entries(refs).map(([id, ref]) => ({ id, ref, title: id })) }] }] }],
});
const restart = (n: number) => { refs = { [WORKER]: `surface:${n}1`, [MASTER]: `surface:${n}2`, [BOARD]: `surface:${n}3` }; };
let focused = WORKER;
beforeEach(() => {
  calls = [];
  cmux.tree = async () => JSON.stringify(tree());
  cmux.run = async (cmd) => { calls.push(cmd.join(" ")); if (cmd[1] === "focus-panel") focused = cmd[3]; return true; };
  cmux.focused = async () => focused;
  submitDeps.status = () => "idle";
});
db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, pid) VALUES ('worker', 'idle', ?, unixepoch(), 'sess-worker', 11), ('master', 'idle', ?, unixepoch(), 'sess-master', 12)", [WORKER, MASTER]);
const PAGE = { "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" };
const act = (body: object) => handle(db, new URL("http://x/api/act"), new Request("http://x/api/act", { method: "POST", headers: { "content-type": "application/json", ...PAGE }, body: JSON.stringify(body) }));

test("after a cmux restart (same UUIDs, all new refs) Open, Paste, Submit, Ask master and Send still reach the right pane", async () => {
  setSetting(db, UI, "cmux.master_session", "sess-master");
  const id = ((await call(db, "item.add", { table: "Work", title: "ship", owner: "worker" }, UI)) as any).item.id;
  db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('sess-worker', 'Bash', 'classifier', 'ls', 'h1', unixepoch(), unixepoch())");
  const den = db.query<{ id: number }, []>("SELECT id FROM denials").get()!.id;
  for (const n of [1, 2]) { // before, then after the restart
    restart(n);
    for (const body of [{ action: "open", item: id }, { action: "paste", item: id }, { action: "submit", item: id, text: "go" }, { action: "ask-master", item: id }, { action: "paste", denial: den }]) {
      calls = [];
      const r = await act(body);
      expect([JSON.stringify(body), r!.status]).toEqual([JSON.stringify(body), 200]);
      const target = body.action === "ask-master" ? MASTER : WORKER;
      // every cmux call names the surface by its UUID (or this run's ref for it), never a stale ref
      const named = calls.flatMap((c) => c.match(/(surface:\d+|[A-F0-9]{8}-[A-F0-9-]{27})/g) ?? []);
      for (const s of named) expect([body.action, s === target || s === refs[target]]).toEqual([body.action, true]);
    }
  }
  expect(masterSurface()).toBe(MASTER);
});

test("a restored pane with a new UUID but the same session: the master and the item follow the session", async () => {
  const NEW = "DDDDDDDD-0000-4000-8000-000000000004";
  db.run("UPDATE panes SET surface = ? WHERE session_id = 'sess-master'", [NEW]); // what pane sync writes for it
  refs = { [WORKER]: "surface:31", [NEW]: "surface:32", [BOARD]: "surface:33" };
  expect(masterSurface()).toBe(NEW);
  calls = [];
  const id = db.query<{ id: number }, []>("SELECT id FROM items WHERE title = 'ship'").get()!.id;
  expect((await act({ action: "ask-master", item: id }))!.status).toBe(200);
  expect(calls.some((c) => c.includes(NEW) || c.includes("surface:32"))).toBe(true);
});

test("migration: a master set as a surface:N ref becomes the session id of the pane on that surface", () => {
  setSetting(db, UI, "cmux.master_session", null);
  setSetting(db, UI, "cmux.master_surface", "surface:32");
  const live = Object.assign([{ name: "master", workspace: "", surface: "DDDDDDDD-0000-4000-8000-000000000004", state: "idle", session: { pid: 12, sessionId: "sess-master", name: "master", status: "idle", statusAt: 0, socket: "" } }], { surfaces: new Set<string>(), refs: new Map([["surface:32", "DDDDDDDD-0000-4000-8000-000000000004"]]) });
  migrateMaster(db, live as any);
  expect(JSON.parse(db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'cmux.master_session'").get()!.value)).toBe("sess-master");
  expect(db.query<{ actor: string }, []>("SELECT actor FROM events WHERE what LIKE 'cmux.master_surface%'").get()!.actor).toBe("system");
});

test("the CLI's caller: CMUX_SURFACE_ID (a UUID) finds its pane; the pane running the master's session is the master", async () => {
  const { actorFor } = await import("../api");
  setSetting(db, UI, "cmux.master_session", "sess-master");
  const NEW = db.query<{ surface: string }, []>("SELECT surface FROM panes WHERE name = 'master'").get()!.surface;
  expect(await actorFor(db, "cli", { env: { CMUX_SURFACE_ID: NEW } })).toMatchObject({ actor: "cli:master", role: "master" });
  expect(await actorFor(db, "cli", { env: { CMUX_SURFACE_ID: WORKER } })).toMatchObject({ actor: "cli:worker", role: "agent" });
  expect((await actorFor(db, "cli", { env: { CMUX_SURFACE_ID: WORKER } })).session).toBe(db.query<{ s: string | null }, []>("SELECT session_id AS s FROM panes WHERE name = 'worker'").get()!.s); // an approval's target is matched by it
  expect(await actorFor(db, "cli", { env: { OM_PANE: "master" } })).toMatchObject({ actor: "cli:master", role: "master" }); // by session
  expect(await actorFor(db, "cli", { env: {} })).toEqual({ actor: "cli", role: "owner" });
});
