// Paste, then focus: Send to pane (Denied) and Ask master land the person in the pane, text waiting.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { cmux, pasteAndFocus } from "../jump";

const calls: string[] = [];
let pasteOk = true;
let focusLands: string | null = "surface:42";
const TREE = { active: { surface_ref: "surface:1" }, windows: [
  { ref: "window:1", workspaces: [{ ref: "workspace:1", panes: [{ surfaces: [{ ref: "surface:1", title: "here" }] }] }] },
  { ref: "window:2", workspaces: [{ ref: "workspace:7", panes: [{ surfaces: [{ ref: "surface:42", title: "worker" }] }] }] },
] };
const orig = { ...cmux };
beforeEach(() => {
  calls.length = 0;
  cmux.run = async (cmd) => { calls.push(cmd.slice(0, 3).join(" ")); return cmd[1] === "send" ? pasteOk : true; };
  cmux.tree = async () => JSON.stringify(TREE);
  cmux.focused = async () => focusLands;
});
afterAll(() => Object.assign(cmux, orig));

test("paste first, then focus the pane, across windows", async () => {
  pasteOk = true;
  const r = await pasteAndFocus("surface:42", "approve, go with recommended");
  expect(r).toEqual({ sent: true, focused: "surface:42 in workspace:7" });
  expect(calls).toEqual(["cmux send --paste", "cmux focus-window --window", "cmux workspace select", "cmux focus-panel --panel"]);
});

test("a refused paste still focuses the pane", async () => {
  pasteOk = false;
  const r = await pasteAndFocus("surface:42", "x");
  expect(r).toEqual({ sent: false, focused: "surface:42 in workspace:7" });
  expect(calls[0]).toBe("cmux send --paste");
  expect(calls.at(-1)).toBe("cmux focus-panel --panel");
});

test("a pane in the current window needs no window switch", async () => {
  pasteOk = true;
  focusLands = "surface:1";
  await pasteAndFocus("surface:1", "x");
  focusLands = "surface:42";
  expect(calls).toEqual(["cmux send --paste", "cmux workspace select", "cmux focus-panel --panel"]);
});

test("an unknown surface reports no focus and why; there is no title fallback", async () => {
  const r = await pasteAndFocus("surface:999", "x");
  expect(r.focused).toBe(null);
  expect(r.why).toMatch(/surface:999 is not in cmux/);
});

test("post-check: when focus lands elsewhere it retries once, then says where it went", async () => {
  pasteOk = true;
  focusLands = "surface:1";
  const r = await pasteAndFocus("surface:42", "x");
  expect(r).toEqual({ sent: true, focused: null, why: "focus went to surface:1, not surface:42" });
  expect(calls.filter((c) => c === "cmux focus-panel --panel").length).toBe(2);
  focusLands = "surface:42";
});

test("Send to pane on a denial pastes, focuses, and falls back to the clipboard when refused", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-focus-`);
  try {
    const { open, closeDb } = await import("../store");
    const den = await import("../denials");
    const db = open(`${dir}/t.db`);
    den.ensureSchema(db);
    (await import("../stats")).ensureSchema(db);
    db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES ('worker', 'idle', 'surface:42', unixepoch(), 's1')");
    db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES ('arena', 'idle', 'surface:43', unixepoch(), 'new-session')");
    db.run("INSERT INTO stats_sessions (session_id, name, source, at) VALUES ('old-session', 'arena', 'name', unixepoch())");
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('old-session', 'Bash', 'classifier', 'ls old', 'h2', unixepoch(), unixepoch())");
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s1', 'Bash', 'classifier', 'ls -la', 'h1', unixepoch(), unixepoch())");
    const id = db.query<{ id: number }, []>("SELECT id FROM denials WHERE session_id = 's1'").get()!.id;
    const seen: string[] = [];
    den.deps.paste = async (surface: string, text: string) => { seen.push(`paste ${surface}`); seen.push("focus"); return { sent: pasteOk, focused: "surface:42 in workspace:7" }; };
    den.deps.copy = async () => { seen.push("copy"); return true; };
    pasteOk = true;
    const ok = await den.sendToPane(db, { actor: "ui", role: "owner" }, id);
    expect(ok).toMatchObject({ sent: true, focused: "surface:42 in workspace:7", pane: "worker" });
    pasteOk = false;
    const busy = await den.sendToPane(db, { actor: "ui", role: "owner" }, id);
    expect(busy).toMatchObject({ sent: false, copied: true, focused: "surface:42 in workspace:7" });
    expect(seen).toEqual(["paste surface:42", "focus", "paste surface:42", "focus", "copy"]);
    // A denial from an earlier session whose name a new pane reuses: never pasted into the new session.
    const old = db.query<{ id: number }, []>("SELECT id FROM denials WHERE session_id = 'old-session'").get()!.id;
    await expect(den.sendToPane(db, { actor: "ui", role: "owner" }, old)).rejects.toThrow(/session that was denied has ended; pane arena now runs another session/);
    expect(den.listDenials(db, { state: "all" }).denials.find((d: any) => d.id === old)).toMatchObject({ pane: "arena", live: false });
    expect(seen.length).toBe(5);
    closeDb(db);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
