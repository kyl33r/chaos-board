// Paste, then focus: Send to pane (Denied) and Ask master land the person in the pane, text waiting.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { cmux, pasteAndFocus } from "../jump";

const calls: string[] = [];
let pasteOk = true;
const TREE = { active: { surface_ref: "surface:1" }, windows: [
  { ref: "window:1", workspaces: [{ ref: "workspace:1", panes: [{ surfaces: [{ ref: "surface:1", title: "here" }] }] }] },
  { ref: "window:2", workspaces: [{ ref: "workspace:7", panes: [{ surfaces: [{ ref: "surface:42", title: "worker" }] }] }] },
] };
const orig = { ...cmux };
beforeEach(() => {
  calls.length = 0;
  cmux.run = async (cmd) => { calls.push(cmd.slice(0, 3).join(" ")); return cmd[1] === "send" ? pasteOk : true; };
  cmux.tree = async () => JSON.stringify(TREE);
});
afterAll(() => Object.assign(cmux, orig));

test("paste first, then focus the pane, across windows", async () => {
  pasteOk = true;
  const r = await pasteAndFocus("surface:42", "Approved by the owner: ls");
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
  await pasteAndFocus("surface:1", "x");
  expect(calls).toEqual(["cmux send --paste", "cmux workspace select", "cmux focus-panel --panel"]);
});

test("an unknown pane reports no focus", async () => {
  expect((await pasteAndFocus("surface:999", "x")).focused).toBe(null);
});

test("Send to pane on a denial pastes, focuses, and falls back to the clipboard when refused", async () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-focus-`);
  try {
    const { open, closeDb } = await import("../store");
    const den = await import("../denials");
    const db = open(`${dir}/t.db`);
    den.ensureSchema(db);
    db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES ('worker', 'idle', 'surface:42', unixepoch(), 's1')");
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES ('s1', 'Bash', 'classifier', 'ls -la', 'h1', unixepoch(), unixepoch())");
    const id = db.query<{ id: number }, []>("SELECT id FROM denials").get()!.id;
    const seen: string[] = [];
    den.deps.paste = async (surface, text) => { seen.push(`paste ${surface}`); seen.push("focus"); return { sent: pasteOk, focused: "surface:42 in workspace:7" }; };
    den.deps.copy = async () => { seen.push("copy"); return true; };
    pasteOk = true;
    const ok = await den.sendToPane(db, { actor: "ui", role: "owner" }, id);
    expect(ok).toMatchObject({ sent: true, focused: "surface:42 in workspace:7", pane: "worker" });
    pasteOk = false;
    const busy = await den.sendToPane(db, { actor: "ui", role: "owner" }, id);
    expect(busy).toMatchObject({ sent: false, copied: true, focused: "surface:42 in workspace:7" });
    expect(seen).toEqual(["paste surface:42", "focus", "paste surface:42", "focus", "copy"]);
    closeDb(db);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
