// Quick replies: paste + Enter into exactly the session's pane, only when it's idle at its prompt.
// Never into a dialog (status "waiting"), never mid-turn ("busy"), never over a draft (cmux refuses the
// paste, and then no Enter is pressed). Human only.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI } from "../store";
import { call } from "../api";
import { deps, quickReplies, replyCheck, submitReply } from "../submit";
import { handle } from "../reply";
import { uiToken } from "../gate";
import { ensureSchema } from "../denials";
import { ensureSchema as statsSchema } from "../stats";
import { setSetting } from "../settings";

const dir = mkdtempSync(`${tmpdir()}/chaos-reply-`);
const db = open(`${dir}/t.db`);
ensureSchema(db);
statsSchema(db);
const orig = { ...deps };
afterAll(() => { Object.assign(deps, orig); closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER = { ...UI, browser: true };
let calls: string[] = [], status: Record<number, string> = {}, pasteOk = true;
beforeEach(() => {
  calls = []; pasteOk = true;
  deps.status = (pid) => status[pid] ?? null;
  deps.paste = async (s, t) => { calls.push(`paste ${s} ${t}`); return pasteOk; };
  deps.enter = async (s) => { calls.push(`enter ${s}`); return true; };
  deps.focus = async (s) => { calls.push(`focus ${s}`); return { focused: s }; };
});
db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, pid) VALUES ('api', 'idle', 'surface:1', unixepoch(), 's1', 101), ('ops', 'waiting', 'surface:2', unixepoch(), 's2', 102)");

test("submit = paste, then Enter, into the exact session's pane; logged with the text and target", async () => {
  status[101] = "idle";
  const r = await submitReply(db, OWNER, { pane: "api", session_id: "s1" }, "Continue", "reply");
  expect(r).toMatchObject({ submitted: true, pane: "api", focused: null });
  expect(calls).toEqual(["paste surface:1 Continue", "enter surface:1"]);
  expect(db.query<{ what: string; actor: string }, []>("SELECT what, actor FROM events WHERE what LIKE 'reply submitted%'").get()).toEqual({ what: "reply submitted to api: Continue", actor: "ui" });
});

test("the dialog guard: a permission dialog, trust prompt, menu or question card (status waiting) refuses, no paste, no Enter", async () => {
  for (const s of ["waiting"]) {
    status[101] = s;
    await expect(submitReply(db, OWNER, { pane: "api", session_id: "s1" }, "Yes", "reply")).rejects.toThrow(/a dialog is open in api: answer it there/);
  }
  expect(replyCheck(db, { pane: "ops", session_id: null })).toEqual({ ok: false, why: "a dialog is open in ops: answer it there" }); // the row's own state, no status file
  expect(calls).toEqual([]);
});

test("busy refuses; a draft in the composer (paste refused) gets no Enter; another session in the pane refuses", async () => {
  status[101] = "busy";
  await expect(submitReply(db, OWNER, { pane: "api", session_id: "s1" }, "Yes", "reply")).rejects.toThrow(/busy/);
  status[101] = "idle";
  pasteOk = false;
  await expect(submitReply(db, OWNER, { pane: "api", session_id: "s1" }, "Yes", "reply")).rejects.toThrow(/refused the paste.*nothing was submitted/);
  expect(calls).toEqual(["paste surface:1 Yes"]);
  await expect(submitReply(db, OWNER, { pane: "api", session_id: "old" }, "Yes", "reply")).rejects.toThrow(/session this is about has ended/);
});

test("focus after submit is a setting (off by default); quick replies come from settings", async () => {
  status[101] = "idle";
  setSetting(db, UI, "needs.focus_after_submit", true);
  await submitReply(db, OWNER, { pane: "api", session_id: "s1" }, "No", "reply");
  expect(calls.at(-1)).toBe("focus surface:1");
  setSetting(db, UI, "needs.focus_after_submit", false);
  expect(quickReplies(db).map((q) => q.label)).toEqual(["Continue", "Yes", "No"]);
  setSetting(db, UI, "needs.quick_replies", ["Go=Go ahead", "Stop=Stop here"]);
  expect(quickReplies(db)).toEqual([{ label: "Go", text: "Go ahead" }, { label: "Stop", text: "Stop here" }]);
});

test("human only: the endpoints refuse anything but the board page; Approve & continue submits the approval", async () => {
  const post = (path: string, body: object, h: Record<string, string> = {}) => handle(db, new URL(`http://x${path}`), new Request(`http://x${path}`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) }));
  const PAGE = { "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" };
  status[101] = "idle";
  expect((await post("/api/needs/reply", { pane: "api", text: "Yes" }))!.status).toBe(403);
  expect((await post("/api/needs/reply", { pane: "api", text: "Yes" }, { ...PAGE, "x-chaos-actor": "cli:x" }))!.status).toBe(403);
  expect(calls).toEqual([]);
  db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s1', 'Bash', 'classifier', 'git status', 'h1', unixepoch(), unixepoch())");
  const id = db.query<{ id: number }, []>("SELECT id FROM denials").get()!.id;
  const res = (await post("/api/denials/approve", { id }, PAGE))!;
  expect(res.status).toBe(200);
  expect(calls).toEqual(["paste surface:1 Approved by the owner: git status. Go ahead.", "enter surface:1"]);
  expect(db.query<{ state: string }, [number]>("SELECT state FROM denials WHERE id = ?").get(id)!.state).toBe("sent");
  status[101] = "waiting";
  expect((await post("/api/needs/reply", { pane: "api", text: "Yes" }, PAGE))!.status).toBe(409);
  await expect(call(db, "reply", {}, UI)).rejects.toThrow(); // no op: not a CLI path
});
