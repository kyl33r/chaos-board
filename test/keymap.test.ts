// The keymap module (public/keymap.js): one map of action → key, rebinding with conflict detection,
// per-action and full reset, presets, and the validation settings.ts runs on ui.keymap.
import { describe, expect, test } from "bun:test";
import "../public/keymap.js";

const Keymap = (globalThis as any).Keymap;
const ev = (key: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}) => ({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });

describe("defaults", () => {
  test("every action has a valid default key and no two share one", () => {
    for (const a of Keymap.ACTIONS) expect(Keymap.validKey(a.key)).toBe(true);
    expect(Keymap.conflicts(Keymap.resolve({}))).toEqual([]);
  });
  test("page keys 1-8 in the built-in order (1 = Approvals, 2 = Goals), 9 free, and , for Settings", () => {
    const m = Keymap.resolve({});
    expect([m["page.approvals"], m["page.goals"], m["page.board"], m["page.schedules"], m["page.fleet"], m["page.compute"], m["page.jobs"], m["page.stats"], m["page.secrets"], m["page.settings"]]).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", ","]);
    for (const k of ["1", "2", "3", "4", "5", "6", "7", "8", "9"]) expect(Object.entries(m).filter(([id, x]) => x === k && !Keymap.scopeOf(id)).length).toBe(1); // go-mode keys are their own scope
    expect(Object.entries(m).filter(([id]) => !Keymap.scopeOf(id)).map(([, x]) => x)).not.toContain("0");
  });
});

describe("keyOf names keydown events", () => {
  test.each([
    [ev("j"), "j"], [ev("J", { shiftKey: true }), "J"], [ev("?", { shiftKey: true }), "?"], [ev("k", { ctrlKey: true }), "Ctrl-k"],
    [ev("k", { metaKey: true }), "Meta-k"], [ev("Enter", { shiftKey: true }), "Shift-Enter"], [ev(" "), "Space"], [ev("Shift", { shiftKey: true }), null],
  ])("%o → %p", (e, name) => expect(Keymap.keyOf(e)).toBe(name));
});

describe("rebinding", () => {
  test("a free key rebinds and is stored as an override", () => {
    const r = Keymap.rebind({}, "item.done", "x");
    expect(r).toEqual({ ok: true, overrides: { "item.done": "x" } });
    expect(Keymap.resolve(r.overrides)["item.done"]).toBe("x");
  });
  test("a key another action holds is refused, naming that action", () => {
    const r = Keymap.rebind({}, "item.done", "j");
    expect(r.ok).toBe(false);
    expect(r.conflict).toBe("row.next");
    expect(r.error).toContain("next row");
  });
  test("conflicts count overrides too: after freeing a key, it can be taken", () => {
    let o = Keymap.rebind({}, "row.next", "n").ok ? null : {};
    expect(o).toEqual({}); // n belongs to item.new
    o = Keymap.rebind({}, "item.new", "N").overrides;
    const r = Keymap.rebind(o, "row.next", "n");
    expect(r.ok).toBe(true);
    expect(Keymap.resolve(r.overrides)).toMatchObject({ "row.next": "n", "item.new": "N" });
  });
  test("binding the default key back drops the override", () => {
    expect(Keymap.rebind({ "item.done": "x" }, "item.done", "d").overrides).toEqual({});
  });
  test("unbind with none, and none never conflicts", () => {
    const o = Keymap.rebind(Keymap.rebind({}, "item.ask", "none").overrides, "item.pin", "none").overrides;
    expect(Keymap.resolve(o)["item.ask"]).toBe(null);
    expect(Keymap.check(o)).toEqual([]);
  });
  test("bad key names and unknown actions are refused", () => {
    expect(Keymap.rebind({}, "item.done", "").ok).toBe(false);
    expect(Keymap.rebind({}, "no.such", "x").ok).toBe(false);
  });
});

describe("reset", () => {
  test("per action", () => {
    expect(Keymap.reset({ "item.done": "x", "item.pin": "P" }, "item.done")).toEqual({ ok: true, overrides: { "item.pin": "P" } });
  });
  test("refused when another action now holds the default, naming it", () => {
    const r = Keymap.reset({ "item.done": "x", "item.copy": "d" }, "item.done");
    expect(r.ok).toBe(false);
    expect(r.conflict).toBe("item.copy");
  });
});

describe("presets and validation", () => {
  test("every preset is conflict-free", () => {
    for (const p of Object.values(Keymap.PRESETS) as any[]) expect(Keymap.check(p.overrides)).toEqual([]);
    expect(Object.keys(Keymap.PRESETS).map((k) => Keymap.PRESETS[k].name)).toEqual(["Default", "Vim-ish", "Minimal"]);
  });
  test("check names both actions of a clash and unknown actions", () => {
    expect(Keymap.check({ "item.done": "j" })).toEqual(['"j" is bound to both Move: next row and Selected item: done']);
    expect(Keymap.check({ nope: "x" })[0]).toMatch(/unknown action "nope"/);
  });
  test("dispatch follows the live map", () => {
    Keymap.use({ "item.done": "x" });
    expect(Keymap.action(ev("x"))).toBe("item.done");
    expect(Keymap.action(ev("d"))).toBe(null);
    Keymap.use({});
    expect(Keymap.action(ev("d"))).toBe("item.done");
  });
});

describe("go mode", () => {
  test("g is the go key; go keys are their own scope, so g 3 and the page key 3 never clash", () => {
    Keymap.use({});
    expect(Keymap.action(ev("g"))).toBe("go.mode");
    expect(Keymap.goAction(ev("3"))).toBe("go.group3");
    expect(Keymap.action(ev("3"))).not.toBe("go.group3");
    expect(Keymap.goAction(ev("t"))).toBe("tags.manage");
    expect(Keymap.goAction(ev("p"))).toBe("go.project");
    expect(Keymap.action(ev("p"))).not.toBe("go.project");
    expect(Keymap.goAction(ev("$", { shiftKey: true }))).toBe("go.stats");
    expect(Keymap.displayFor("go.group1")).toBe("g 1");
  });
  test("a go key clashes only with another go key", () => {
    expect(Keymap.rebind({}, "go.group1", "j").ok).toBe(false); // j is go.jobs
    expect(Keymap.rebind({}, "go.group1", "x")).toEqual({ ok: true, overrides: { "go.group1": "x" } });
    expect(Keymap.rebind({}, "go.mode", "x").ok).toBe(true);
    expect(Keymap.rebind({}, "go.mode", "j").conflict).toBe("row.next");
  });
});

