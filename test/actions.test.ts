// The pane-action registry (actions.ts) and the one row (public/rows.js): every row kind on every page
// renders through Row and Actions; each action's guard; submit = paste + Enter into exactly that session,
// never into a dialog, mid-turn or over a draft; owner actions are human only; pages never call the
// pane endpoints themselves.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { deps, replyCheck } from "../submit";
import { ACTIONS, availability, handle, resolveTarget, ROW_ACTIONS } from "../actions";
import { uiToken } from "../gate";
import { ensureSchema } from "../denials";
import { ensureSchema as statsSchema } from "../stats";
import { SCHEMA, setSetting } from "../settings";

const ROOT = `${import.meta.dir}/..`;
const dir = mkdtempSync(`${tmpdir()}/chaos-actions-`);
const db = open(`${dir}/t.db`);
ensureSchema(db);
statsSchema(db);
const orig = { ...deps };
afterAll(() => { Object.assign(deps, orig); closeDb(db); rmSync(dir, { recursive: true, force: true }); });
let calls: string[] = [], status: Record<number, string> = {}, pasteOk = true;
beforeEach(() => {
  calls = []; pasteOk = true;
  deps.status = (pid) => status[pid] ?? null;
  deps.paste = async (s, t) => { calls.push(`paste ${s} ${t}`); return pasteOk; };
  deps.enter = async (s) => { calls.push(`enter ${s}`); return true; };
  deps.focus = async (s) => { calls.push(`focus ${s}`); return { focused: s }; };
});
db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, pid) VALUES ('api', 'idle', 'surface:1', unixepoch(), 's1', 101), ('ops', 'waiting', 'surface:2', unixepoch(), 's2', 102)");
db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, pid, in_tree) VALUES ('gone-pane', 'gone', 'surface:9', unixepoch(), 's9', 109, 0)");
const PAGE = { "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" };
const post = (body: object, h: Record<string, string> = PAGE) => handle(db, new URL("http://x/api/act"), new Request("http://x/api/act", { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) }));

describe("one target resolver: row → session → surface", () => {
  test("an item reaches its owner pane's live session; a denial its own session; a closed pane nothing", async () => {
    const id = ((await call(db, "item.add", { table: "Work", title: "ship", owner: "api" }, UI)) as any).item.id;
    expect(resolveTarget(db, { kind: "item", id })).toMatchObject({ pane: "api", session_id: "s1", surface: "surface:1", live: true });
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s-old', 'Bash', 'classifier', 'ls', 'h0', unixepoch(), unixepoch())");
    db.run("INSERT INTO stats_sessions (session_id, name, source, at) VALUES ('s-old', 'api', 'name', unixepoch())");
    const old = db.query<{ id: number }, []>("SELECT id FROM denials WHERE session_id = 's-old'").get()!.id;
    expect(resolveTarget(db, { kind: "denial", id: old })).toMatchObject({ pane: "api", live: false, surface: "surface:1", note: "the denied session ended; this pane now runs api" });
    expect(resolveTarget(db, { kind: "pane", pane: "gone-pane" })).toMatchObject({ surface: null, why: "pane gone-pane is closed" });
  });
});

describe("guards", () => {
  test("submit: waiting on the owner locks it; busy or running a command sends (queued in the pane); idle sends", () => {
    status[101] = "waiting";
    expect(availability(db, { kind: "pane", pane: "api" }, ["submit"]).submit).toEqual({ ok: false, lock: true, why: "api is waiting on you: answer it there" });
    for (const s of ["busy", "shell"]) {
      status[101] = s;
      expect(availability(db, { kind: "pane", pane: "api" }, ["submit"]).submit).toMatchObject({ ok: true, note: expect.stringMatching(/queued in api/) });
    }
    status[101] = "idle";
    expect(availability(db, { kind: "pane", pane: "api" }, ["submit"]).submit).toEqual({ ok: true });
    expect(replyCheck(db, { pane: "ops", session_id: null })).toEqual({ ok: false, lock: true, why: "ops is waiting on you: answer it there" });
  });
  test("open needs a surface; paste a live session; ask-master a master; done an open item; dismiss a live row", async () => {
    expect(availability(db, { kind: "pane", pane: "gone-pane" }, ["open"]).open).toMatchObject({ ok: false });
    const id = ((await call(db, "item.add", { table: "Work", title: "orphan" }, UI)) as any).item.id;
    const a = availability(db, { kind: "item", id }, ["paste", "ask-master", "done", "copy"]);
    expect(a.paste).toMatchObject({ ok: false, why: "no pane owns this item" });
    expect(a["ask-master"]).toMatchObject({ ok: false, why: expect.stringMatching(/no master pane/) });
    expect(a.done).toEqual({ ok: true });
    expect(a.copy).toEqual({ ok: true });
    expect(availability(db, { kind: "item", id }, ["dismiss"]).dismiss).toEqual({ ok: true }); // every kind can be dismissed (lifecycle.ts)
    expect(availability(db, { kind: "pane", pane: "gone-pane" }, ["dismiss"]).dismiss).toMatchObject({ ok: false, why: "dismiss doesn't apply to this row" });
  });
});

describe("submit = paste, then Enter, into the exact session", () => {
  test("paste then Enter; logged with the text and target", async () => {
    status[101] = "idle";
    const r = await post({ action: "submit", pane: "api", text: "Continue" });
    expect(r!.status).toBe(200);
    expect(calls).toEqual(["paste surface:1 Continue", "enter surface:1"]);
    expect(db.query<{ what: string; actor: string }, []>("SELECT what, actor FROM events WHERE what LIKE 'reply submitted%'").get()).toEqual({ what: "reply submitted to api: Continue", actor: "ui" });
  });
  test("idle with a draft in the composer (cmux refuses the paste): nothing sent, no Enter, no queue", async () => {
    status[101] = "idle";
    pasteOk = false;
    const r = await post({ action: "submit", pane: "api", text: "Yes" });
    expect(r!.status).toBe(409);
    expect((await r!.json()).error).toMatch(/a draft is in api's composer/);
    expect(calls).toEqual(["paste surface:1 Yes"]);
  });
  test("busy: sent now and queued in the pane; cmux refusing while busy queues it on the board, delivered FIFO once idle", async () => {
    const { deliverQueued, queuedFor } = await import("../submit");
    status[101] = "busy";
    const r = await (await post({ action: "submit", pane: "api", text: "first" }))!.json();
    expect(r).toMatchObject({ ok: true, submitted: true, queued: "pane", message: expect.stringMatching(/queued in api/) });
    expect(calls).toEqual(["paste surface:1 first", "enter surface:1"]);
    calls = [];
    pasteOk = false;
    expect(await (await post({ action: "submit", pane: "api", text: "second" }))!.json()).toMatchObject({ ok: true, queued: "board" });
    expect(await (await post({ action: "submit", pane: "api", text: "third" }))!.json()).toMatchObject({ ok: true, queued: "board" });
    expect(queuedFor(db, "pane:api").map((q) => q.text)).toEqual(["second", "third"]);
    pasteOk = true; calls = [];
    await deliverQueued(db); // still busy: nothing
    expect(calls).toEqual([]);
    status[101] = "idle";
    await deliverQueued(db); // one per tick, oldest first
    expect(calls).toEqual(["paste surface:1 second", "enter surface:1"]);
    await deliverQueued(db);
    expect(calls.slice(2)).toEqual(["paste surface:1 third", "enter surface:1"]);
    expect(queuedFor(db, "pane:api")).toEqual([]);
  });
  test("cancel a queued submission; one whose session ended is dropped with a note", async () => {
    const { deliverQueued, queuedFor } = await import("../submit");
    status[101] = "busy"; pasteOk = false;
    await post({ action: "submit", pane: "api", text: "cancel me" });
    expect(availability(db, { kind: "pane", pane: "api" }, ["unqueue"]).unqueue).toEqual({ ok: true });
    expect((await post({ action: "unqueue", pane: "api" }))!.status).toBe(200);
    expect(queuedFor(db, "pane:api")).toEqual([]);
    await post({ action: "submit", pane: "api", text: "orphan" });
    db.run("UPDATE panes SET state = 'gone' WHERE name = 'api'");
    await deliverQueued(db);
    expect(db.query<{ note: string }, []>("SELECT note FROM queued_submissions WHERE text = 'orphan'").get()!.note).toMatch(/session ended/);
    db.run("UPDATE panes SET state = 'idle' WHERE name = 'api'");
    pasteOk = true;
  });
  test("a dialog: refused before any paste", async () => {
    status[101] = "waiting";
    expect((await post({ action: "submit", pane: "api", text: "Yes" }))!.status).toBe(409);
    expect(calls).toEqual([]);
  });
  test("Approve & continue on a denial submits the approval into that session's pane", async () => {
    status[101] = "idle";
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s1', 'Bash', 'classifier', 'git status', 'h1', unixepoch(), unixepoch())");
    const id = db.query<{ id: number }, []>("SELECT id FROM denials WHERE hash = 'h1'").get()!.id;
    expect((await post({ action: "submit", denial: id }))!.status).toBe(200);
    expect(calls).toEqual(["paste surface:1 Approved: git status", "enter surface:1"]); // the brief approval plus a short label
  });
  test("focus after submit is a setting (off by default); quick replies come from settings", async () => {
    status[101] = "idle";
    setSetting(db, UI, "needs.focus_after_submit", true);
    await post({ action: "submit", pane: "api", text: "No" });
    expect(calls.at(-1)).toBe("focus surface:1");
    setSetting(db, UI, "needs.focus_after_submit", false);
  });
});

describe("who may act", () => {
  test("owner actions are human only; copy and open are agent-safe, also the act op", async () => {
    status[101] = "idle";
    for (const action of Object.keys(ACTIONS).filter((k) => ACTIONS[k as keyof typeof ACTIONS].owner))
      expect([action, (await post({ action, pane: "api", text: "x" }, {}))!.status]).toEqual([action, 403]);
    expect(calls).toEqual([]);
    const id = ((await call(db, "item.add", { table: "Work", title: "for copy", owner: "api" }, UI)) as any).item.id;
    expect(((await call(db, "act", { action: "copy", item: id }, UI)) as any).text).toContain("for copy");
    await expect(call(db, "act", { action: "submit", item: id }, UI)).rejects.toThrow(/one of copy, open/); // owner actions have no CLI path
  });
});

describe("contract", () => {
  const src = (f: string) => readFileSync(`${ROOT}/${f}`, "utf8");
  const pages = readdirSync(`${ROOT}/public/pages`).filter((f) => f.endsWith(".js")).map((f) => `public/pages/${f}`);
  test("every row kind renders through Row and the action registry", () => {
    expect(Object.keys(ROW_ACTIONS).sort()).toEqual(["choice", "denial", "item", "pane"]);
    const fn = (file: string, start: string) => { const s = src(file); const i = s.indexOf(start); return s.slice(i, s.indexOf("\n}\n", i)); };
    for (const [file, start] of [["public/app.js", "function itemRow("], ["public/pages/denied.js", "function row(d)"], ["public/pages/needs.js", "  function renderChoice()"]] as const) {
      const body = fn(file, start);
      expect([file, /\bRow\(/.test(body), /Actions\.buttons\(/.test(body)]).toEqual([file, true, true]);
    }
  });
  test("pages never call the pane endpoints: only rows.js posts /api/act", () => {
    for (const f of ["public/app.js", "public/keys.js", ...pages]) {
      const s = src(f);
      expect([f, /\/api\/(act|ask|copy|prompt|needs\/reply|denials\/(send|copy|dismiss|approve))\b/.test(s)]).toEqual([f, false]);
      expect([f, /copyPrompt\(|askMaster\(/.test(s)]).toEqual([f, false]);
    }
    expect(/uiFetch\("\/api\/act"/.test(src("public/rows.js"))).toBe(true); // through the page's token-refreshing fetch
  });
});

describe("approval label and stale guard", () => {
  test("label: the command's first line without the cd prefix and output plumbing, redacted, at most 80 characters", async () => {
    const { labelOf, approvalMessage } = await import("../actions");
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s1', 'Bash', 'classifier', ?, 'hl1', unixepoch() - 50, unixepoch() - 50)", ["cd ~/x/ar-rel-020 && bun run release:cut 0.20.1 2>&1 | tail -5\nsecond line"]);
    const id = db.query<{ id: number }, []>("SELECT id FROM denials WHERE hash = 'hl1'").get()!.id;
    expect(labelOf(db, { kind: "denial", id })).toBe("release:cut 0.20.1");
    expect(approvalMessage(db, { kind: "denial", id })).toBe("Approved: release:cut 0.20.1");
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s9', 'Bash', 'classifier', ?, 'hl2', unixepoch(), unixepoch())", [`curl -H "Authorization: Bearer [redacted]" ${"x".repeat(120)}`]);
    const long = db.query<{ id: number }, []>("SELECT id FROM denials WHERE hash = 'hl2'").get()!.id;
    const l = labelOf(db, { kind: "denial", id: long });
    expect(l.length).toBe(80);
    expect(l.endsWith("…")).toBe(true);
    expect(l).toContain("[redacted]"); // the stored command is already redacted; the label never un-redacts
    setSetting(db, UI, "approvals.submit_text", "approve, go with recommended");
    setSetting(db, UI, "approvals.submit_template", "{submit_text}: {what}");
    expect(approvalMessage(db, { kind: "denial", id })).toBe("approve, go with recommended: release:cut 0.20.1"); // the optional token
    setSetting(db, UI, "approvals.submit_template", "Approved: {what}");
    setSetting(db, UI, "approvals.submit_text", "");
  });
  test("stale: not the session's latest denied call, or a same-shape call succeeded since: locked, nothing sent", async () => {
    status[101] = "idle";
    db.run("DELETE FROM denials WHERE session_id = 's1'");
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s1', 'Bash', 'classifier', 'old call', 'o1', unixepoch() - 100, unixepoch() - 100), ('s1', 'Bash', 'classifier', 'new call', 'n1', unixepoch() - 10, unixepoch() - 10)");
    const old = db.query<{ id: number }, []>("SELECT id FROM denials WHERE hash = 'o1'").get()!.id;
    const cur = db.query<{ id: number }, []>("SELECT id FROM denials WHERE hash = 'n1'").get()!.id;
    expect(availability(db, { kind: "denial", id: old }, ["submit", "paste"])).toEqual({ submit: { ok: false, lock: true, why: "stale: api has moved on" }, paste: { ok: false, lock: true, why: "stale: api has moved on" } });
    expect((await post({ action: "submit", denial: old }))!.status).toBe(409);
    expect(calls).toEqual([]);
    expect(availability(db, { kind: "denial", id: cur }, ["submit"]).submit).toEqual({ ok: true });
    db.run("UPDATE denials SET succeeded_later = 1 WHERE id = ?", [cur]);
    expect(availability(db, { kind: "denial", id: cur }, ["submit"]).submit).toMatchObject({ ok: false, why: "stale: api has moved on" });
  });
  test("an item whose ask changed since the row was shown: refused as stale", async () => {
    status[101] = "idle";
    const id = ((await call(db, "item.add", { table: "Work", title: "tag it", owner: "api", needs_you: true, ask: "tag v1" }, UI)) as any).item.id;
    await call(db, "item.update", { id, ask: "tag v2" }, UI); // rev 2 now
    const r = await post({ action: "submit", item: id, rev: 1 });
    expect(r!.status).toBe(409);
    expect((await r!.json()).error).toMatch(/stale: the ask changed/);
    expect((await post({ action: "submit", item: id, rev: 2 }))!.status).toBe(200);
  });
});

describe("pane-less items reach the master", () => {
  test("a reply on an item with no pane goes to the master, naming #id and its ask", async () => {
    status[101] = "idle"; status[102] = "idle"; pasteOk = true;
    db.run("UPDATE panes SET state = 'idle' WHERE name = 'ops'");
    setSetting(db, UI, "cmux.master_session", "s2"); // ops is the master here
    const id = ((await call(db, "item.add", { table: "Work", title: "decide wrun packaging", needs_you: true, ask: "one package per hypothesis" }, UI)) as any).item.id;
    expect(availability(db, { kind: "item", id }, ["submit"]).submit).toMatchObject({ ok: true, note: expect.stringMatching(/to the master, ops/) });
    calls = [];
    const r = await (await post({ action: "submit", item: id, text: "Yes" }))!.json();
    expect(r).toMatchObject({ ok: true, to: "ops" });
    expect(calls[0]).toBe(`paste surface:2 Re #${id} one package per hypothesis: Yes${` — track: board item report ${id} "<progress>" · board item done ${id} "<evidence>"`}`);
    setSetting(db, UI, "cmux.master_session", null);
  });

  test("a typed reply names what it answers, in its own pane too; the template is a setting", async () => {
    status[101] = "idle"; pasteOk = true;
    const id = ((await call(db, "item.add", { table: "Work", title: "pick a plan", owner: "api", ask: "go with plan A" }, UI)) as any).item.id;
    calls = [];
    await post({ action: "submit", item: id, text: "no, plan B" });
    expect(calls[0]).toBe(`paste surface:1 Re #${id} go with plan A: no, plan B${` — track: board item report ${id} "<progress>" · board item done ${id} "<evidence>"`}`);
    setSetting(db, UI, "replies.template", "About {what} — {reply}");
    calls = [];
    await post({ action: "submit", item: id, text: "Yes" });
    expect(calls[0]).toBe(`paste surface:1 About #${id} go with plan A — Yes${` — track: board item report ${id} "<progress>" · board item done ${id} "<evidence>"`}`);
    setSetting(db, UI, "replies.template", "Re {what}: {reply}");
    calls = [];
    await post({ action: "submit", pane: "api", text: "yes" });
    expect(calls[0]).toBe("paste surface:1 yes"); // a pane's own question: the pane has the context
  });
});

test("an item's headline drops the say / run: wrapper", async () => {
  const { labelOf } = await import("../actions");
  const a = ((await call(db, "item.add", { table: "Work", title: "merge it", note: 'say "merge 240"' }, UI)) as any).item.id;
  const b = ((await call(db, "item.add", { table: "Work", title: "cut it", note: "run: `bun run release:cut 0.20.1`" }, UI)) as any).item.id;
  expect(labelOf(db, { kind: "item", id: a })).toBe("merge 240");
  expect(labelOf(db, { kind: "item", id: b })).toBe("bun run release:cut 0.20.1");
});

test("the drawer's detail for a denied call: its call, reason, retries, session and history", async () => {
  const { denialDetail } = await import("../detail");
  db.run("INSERT INTO denials (session_id, tool, kind, command, reason, hash, first_at, last_at, count) VALUES ('s9', 'Bash', 'classifier', 'rm -rf build', 'deletes files', 'hdrawer', unixepoch(), unixepoch(), 3)");
  const id = db.query<{ id: number }, []>("SELECT id FROM denials WHERE hash = 'hdrawer'").get()!.id;
  db.run("INSERT INTO events (item_id, actor, what) VALUES (0, 'owner', ?), (0, 'system', ?)", [`denial #${id} dismissed`, `denials closed by system: 2: #${id} #${id + 1}0`]);
  const d = denialDetail(db, id) as any;
  expect(d.denial).toMatchObject({ id, tool: "Bash", reason: "deletes files", count: 3, session: "s9", input: { command: "rm -rf build" } });
  expect(d.history.map((e: any) => e.what)).toEqual([`denial #${id} dismissed`, `denials closed by system: 2: #${id} #${id + 1}0`]);
});

describe("owner-run items (owner_runs)", () => {
  test("no LGTM; Copy command copies the bare command; Open terminal types it in a new terminal without running it", async () => {
    const { deps: tdeps, commandOf } = await import("../actions");
    const added = ((await call(db, "item.add", { table: "Work", title: "unpublish the bad version", needs_you: true, owner_runs: true, ask: "run: `npm unpublish @x/y@1.2.3`" }, UI)) as any).item;
    const id = added.id;
    expect(added.owner_runs).toBe(true);
    const av = availability(db, { kind: "item", id }, ["approve", "copy", "terminal"]);
    expect(av.approve).toMatchObject({ ok: false, why: expect.stringMatching(/only you can run it/) });
    expect(av.terminal.ok).toBe(true);
    expect(commandOf(db, id)).toBe("npm unpublish @x/y@1.2.3");
    expect(await (await post({ action: "copy", item: id }))!.json()).toMatchObject({ text: "npm unpublish @x/y@1.2.3" });
    const typed: string[][] = [];
    const keep = { ...tdeps };
    tdeps.newTerminal = async (name) => { typed.push(["new", name]); return "SURF-1"; };
    tdeps.typeInto = async (s, t) => { typed.push(["type", s, t]); return true; };
    const r = await (await post({ action: "terminal", item: id }))!.json();
    Object.assign(tdeps, keep);
    expect(r.ok).toBe(true);
    expect(typed).toEqual([["new", `run #${id}`], ["type", "SURF-1", "npm unpublish @x/y@1.2.3"]]); // typed, never Enter
    expect(calls.some((c) => c.startsWith("enter"))).toBe(false);
    // An ordinary item has no Open terminal.
    const plain = ((await call(db, "item.add", { table: "Work", title: "plain", needs_you: true }, UI)) as any).item.id;
    expect(availability(db, { kind: "item", id: plain }, ["terminal", "approve"])).toMatchObject({ terminal: { ok: false }, approve: { ok: true } });
  });
});

describe("a ✓ or reply hands the item to its pane", () => {
  test("the pane claims it, may report on it and close it (with evidence); another pane may report but not close", async () => {
    status[101] = "idle"; pasteOk = true;
    const id = ((await call(db, "item.add", { table: "Work", title: "pick a vendor", owner: "api", needs_you: true, ask: "use vendor B" }, UI)) as any).item.id;
    await post({ action: "submit", item: id, text: "go with B" });
    expect(calls[0]).toContain(`board item report ${id} "<progress>" · board item done ${id} "<evidence>"`);
    const it = ((await call(db, "show", { id }, UI)) as any).item;
    expect(it.claimed_by).toBe("api"); // it shows as doing under api
    const there: Ctx = { actor: "cli:api", role: "agent", session: "s1", reason: "t" };
    const elsewhere: Ctx = { actor: "cli:ops", role: "agent", session: "s2", reason: "t" };
    await call(db, "item.report", { id, text: "ordering from B" }, elsewhere); // anyone may report
    await expect(call(db, "item.done", { id, evidence: "x" }, elsewhere)).rejects.toThrow(/needs-you/);
    await expect(call(db, "item.done", { id }, there)).rejects.toThrow(/evidence/);
    await call(db, "item.done", { id, evidence: "PO 7 sent" }, there);
    expect(((await call(db, "show", { id }, UI)) as any).item.status).toBe("done");
  });
});
