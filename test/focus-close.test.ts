// Closing a focus (docs/work-items.md, "Closing a focus"): a preview with every row's action already chosen,
// one apply by the owner, a journal entry that reopen restores from, and the closed focus as one line.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, item, open, tagsOf, type Ctx } from "../store";
import { call } from "../api";
import { classify } from "../perm-classes";
import { waitingOn } from "../brief";
import { goalsView } from "../views";

const dir = mkdtempSync(`${tmpdir()}/chaos-close-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const MASTER: Ctx = { actor: "cli:master", role: "master" };
const agent: Ctx = { actor: "cli:pane-x", role: "agent" };
const ids: Record<string, number> = {};
const tableOf = (id: number) => db.query<{ name: string }, [number]>("SELECT t.name FROM tables t JOIN items i ON i.table_id = t.id WHERE i.id = ?").get(id)!.name;
const goalsOf = (id: number) => db.query<{ goal_id: number }, [number]>("SELECT goal_id FROM goal_links WHERE item_id = ? ORDER BY goal_id").all(id).map((r) => r.goal_id);
const preview = async (a: Record<string, unknown> = {}, ctx: Ctx = MASTER) => (await call(db, "focus.close", { tag: "alpha", ...a }, ctx)) as any;
const row = (p: any, id: number) => p.preview.rows.find((r: any) => r.id === id);

beforeAll(async () => {
  const add = async (table: string, title: string, f: Record<string, unknown> = {}) => ((await call(db, "item.add", { table, title, ...f }, OWNER)) as any).item.id as number;
  const tag = (id: number, t: string) => call(db, "item.tag", { id, tags: t }, OWNER);
  const link = (goal: number, id: number) => call(db, "goal.link", { goal, item: id }, OWNER);
  await call(db, "table.new", { name: "Demo A" }, OWNER);
  await call(db, "table.new", { name: "Demo B" }, OWNER);
  await call(db, "table.rank", { name: "Demo B", to: "1" }, OWNER);
  await call(db, "table.new", { name: "Parked", parked: true }, OWNER);

  ids.ga = await add("Demo A", "Demo A: the old focus", { kind: "goal" }); await tag(ids.ga, "+alpha");
  ids.ga1 = await add("Demo A", "Demo A P1", { kind: "goal" }); await tag(ids.ga1, "+alpha-p1");
  ids.ga2 = await add("Demo A", "Demo A P2", { kind: "goal" }); await tag(ids.ga2, "+alpha-p2");
  ids.gb = await add("Demo B", "Demo B: the new focus", { kind: "goal", pinned: true }); await tag(ids.gb, "+beta");
  ids.gx = await add("Demo A", "Infra goal", { kind: "goal" }); await tag(ids.gx, "+infra");

  ids.done = await add("Demo A", "Finished step", { owner: "pane-x" }); await tag(ids.done, "+alpha-p1");
  await call(db, "item.done", { id: ids.done, evidence: "merged" }, OWNER);
  ids.nLive = await add("Demo A", "Unlock the build keychain", { owner: "pane-x", needs_you: true, ask: "unlock the keychain" }); await tag(ids.nLive, "+alpha-p1");
  ids.nOld = await add("Demo A", "An old question", { needs_you: true, ask: "which one?" }); await tag(ids.nOld, "+alpha-p1");
  ids.nOpt = await add("Demo A", "Optional: turn on a mode", { owner: "pane-y", needs_you: true }); await tag(ids.nOpt, "+alpha");
  ids.idle = await add("Demo A", "Idle follow-up", { owner: "pane-x" }); await tag(ids.idle, "+alpha-p2");
  ids.live = await add("Demo A", "Live work", { owner: "pane-y" }); await call(db, "goal.link", { goal: ids.ga, item: ids.live, contributes: "the main lane" }, OWNER);
  ids.shared = await add("Demo A", "Shared with infra", { owner: "pane-y" }); await tag(ids.shared, "+alpha"); await link(ids.gx, ids.shared);
  ids.twoTags = await add("Demo A", "Both demos", { owner: "pane-y" }); await tag(ids.twoTags, "+alpha +beta");
  ids.blocked = await add("Demo B", "Waits on the keychain", { owner: "pane-x", note: `blocked by #${ids.nLive}` }); await tag(ids.blocked, "+beta");
  ids.outside = await add("Demo A", "Another project", { owner: "pane-z" });
  const old = Math.floor(Date.now() / 1000) - 10 * 86_400;
  db.run(`UPDATE items SET updated_at = ? WHERE id IN (${ids.nOld}, ${ids.idle})`, [old]);
});

describe("the preview", () => {
  test("every row arrives with its action chosen and marked default; nothing changes", async () => {
    const before = JSON.stringify(db.query("SELECT id, status, table_id, needs_you, updated_at FROM items ORDER BY id").all());
    const p = await preview();
    expect(p.preview).toMatchObject({ tag: "alpha", title: "Demo A: the old focus", goal: ids.ga, target: { tag: "beta", goal: ids.gb, title: "Demo B: the new focus" }, done: 1 });
    expect(p.preview.goals.sort()).toEqual([ids.ga, ids.ga1, ids.ga2].sort());
    const acts = Object.fromEntries(p.preview.rows.map((r: any) => [r.id, r.action]));
    expect(acts).toEqual({
      [ids.nLive]: "carry", [ids.nOld]: "park", [ids.nOpt]: "park", [ids.idle]: "park",
      [ids.live]: "carry", [ids.shared]: "keep", [ids.twoTags]: "keep",
    });
    expect(p.preview.rows.every((r: any) => r.choice === "default")).toBe(true);
    expect(row(p, ids.outside)).toBeUndefined(); // another project's item is not part of the focus
    expect(row(p, ids.nLive)).toMatchObject({ needs_you: true, blocks: [ids.blocked], to: "Demo B: the new focus" });
    expect(row(p, ids.shared).also).toEqual([ids.gx]);
    expect(row(p, ids.live).for).toBe("the main lane"); // nothing names it as a blocker: its goal line says what it's for
    expect(p.compact).toMatch(new RegExp(`#${ids.live} +carry → Demo B: the new focus +default +\\d+d +Live work · for: the main lane`));
    expect(p.preview.summary).toBe("Demo A: the old focus: 1 done · 2 carried to Demo B: the new focus · 3 parked · 2 kept elsewhere · 3 goals closed");
    // Needs-you rows come first, then by pane, then no owner.
    expect(p.preview.rows.slice(0, 3).map((r: any) => r.needs_you)).toEqual([true, true, true]);
    expect(p.compact.split("\n")[0]).toBe('Close focus "Demo A: the old focus" (tag alpha): preview, nothing changed yet');
    expect(p.compact).toMatch(new RegExp(`\\n  #${ids.nLive} +carry → Demo B: the new focus +default +\\d+d +Unlock the build keychain · blocks #${ids.blocked}`));
    expect(p.compact).toContain("\napply:  board focus close alpha --apply");
    expect(JSON.stringify(db.query("SELECT id, status, table_id, needs_you, updated_at FROM items ORDER BY id").all())).toBe(before);
  });

  test("a changed row is marked yours; a needs-you item is never closed by default but can be by choice", async () => {
    const p = await preview({ close: String(ids.idle), carry: `${ids.nOld}` });
    expect(row(p, ids.idle)).toMatchObject({ action: "close", choice: "yours" });
    expect(row(p, ids.nOld)).toMatchObject({ action: "carry", choice: "yours" });
    expect(row(p, ids.nLive).choice).toBe("default");
    expect(p.compact).toMatch(new RegExp(`#${ids.idle} +close +yours`));
    await expect(preview({ park: "99999" })).rejects.toThrow(/#99999 is not in focus alpha/);
    await expect(call(db, "focus.close", { tag: "nosuch" }, MASTER)).rejects.toThrow(/no focus tagged nosuch/);
  });

  test("closing the top focus carries to the next one; --to picks another; an unknown --to is refused", async () => {
    const p = (await call(db, "focus.close", { tag: "beta" }, MASTER)) as any;
    expect(p.preview.target).toMatchObject({ tag: "alpha", goal: ids.ga });
    expect(row(p, ids.twoTags).action).toBe("keep"); // tagged for both focuses
    expect(((await call(db, "focus.close", { tag: "beta", to: "infra" }, MASTER)) as any).preview.target).toMatchObject({ tag: "infra", goal: ids.gx });
    await expect(call(db, "focus.close", { tag: "beta", to: "nosuch" }, MASTER)).rejects.toThrow(/no open focus tagged nosuch/);
  });
});

describe("apply", () => {
  test("only the owner applies: an agent and the master are refused", async () => {
    await expect(preview({ apply: true }, agent)).rejects.toThrow(/only the owner applies a close/);
    await expect(preview({ apply: true }, MASTER)).rejects.toThrow(/only the owner applies a close/);
    await expect(preview({ apply: true }, { ...OWNER, granted: "audit" } as Ctx)).rejects.toThrow(/only the owner applies a close/);
  });

  test("a running run on a focus item blocks the apply and is named", async () => {
    const r = ((await call(db, "run.start", { label: "eval lanes", item: ids.live }, OWNER)) as any).run.id;
    const p = await preview();
    expect(p.preview.runs.running).toEqual([{ id: r, item: ids.live, label: "eval lanes" }]);
    expect(p.compact).toContain(`! runs   1 running: run ${r} on #${ids.live} (eval lanes): blocks the close`);
    await expect(preview({ apply: true }, OWNER)).rejects.toThrow(new RegExp(`run ${r} on #${ids.live} is running`));
    await call(db, "run.end", { id: r, state: "done" }, OWNER);
  });

  test("the defaults apply in one step: carry, park, keep, goals closed, done untouched; the focus becomes one line", async () => {
    const r = (await preview({ apply: true }, OWNER)) as any;
    expect(r.applied.summary).toMatch(/^Demo A: the old focus closed \d{4}-\d\d-\d\d: 1 done · 2 carried to Demo B: the new focus · 3 parked · 2 kept elsewhere · 3 goals closed$/);
    // carry: into the target's table, tagged and linked to it, old tags kept for search
    for (const id of [ids.nLive, ids.live]) {
      expect(tableOf(id)).toBe("Demo B");
      expect(tagsOf(db, id)).toContain("beta");
      expect(goalsOf(id)).toContain(ids.gb);
      expect(goalsOf(id)).not.toContain(ids.ga);
    }
    expect(tagsOf(db, ids.nLive)).toContain("alpha-p1");
    expect(item(db, ids.nLive).needs_you).toBe(1); // carried needs-you stays needs-you
    // park: the parked table, the needs-you flag cleared (and recorded)
    for (const id of [ids.nOld, ids.nOpt, ids.idle]) expect(tableOf(id)).toBe("Parked");
    expect(item(db, ids.nOld).needs_you).toBe(0);
    // keep: only the closed focus's links go; the other focus keeps it
    expect(goalsOf(ids.shared)).toEqual([ids.gx]);
    expect(tableOf(ids.twoTags)).toBe("Demo A");
    // goals closed, done item untouched, the other project's item untouched
    for (const g of [ids.ga, ids.ga1, ids.ga2]) expect(item(db, g).status).toBe("done");
    expect(item(db, ids.done).status).toBe("done");
    expect(item(db, ids.outside)).toMatchObject({ status: "open", needs_you: 0 });
    // the pane hears about it on its item
    const rep = db.query<{ text: string }, [number]>("SELECT text FROM item_reports WHERE item_id = ? ORDER BY id DESC LIMIT 1").get(ids.idle)!;
    expect(rep.text).toBe("parked: focus Demo A: the old focus closed");
    // the Focus page: the closed focus's goals are gone, one summary line instead
    const v = goalsView(db);
    expect(v.goals.map((g: any) => g.id)).not.toContain(ids.ga);
    expect(v.closed).toEqual([{ tag: "alpha", title: "Demo A: the old focus", at: expect.any(Number), summary: r.applied.summary }]);
    await expect(preview({ apply: true }, OWNER)).rejects.toThrow(/focus alpha is closed/);
  });

  test("a parked item that needs you again comes back marked from its closed focus", async () => {
    await call(db, "item.update", { id: ids.idle, needs_you: true, ask: "look again" }, OWNER);
    const w = waitingOn(db).flatMap((p) => p.items).find((i) => i.id === ids.idle)!;
    expect(w.from).toBe("closed Demo A: the old focus");
  });
});

describe("reopen", () => {
  test("restores each item's table, needs-you, tags and links; an item changed since the close stays where it is", async () => {
    await call(db, "item.report", { id: ids.live, text: "working on it in Demo B" }, OWNER);
    await expect(call(db, "focus.reopen", { tag: "alpha" }, agent)).rejects.toThrow(/only the owner reopens a focus/);
    const r = (await call(db, "focus.reopen", { tag: "alpha" }, OWNER)) as any;
    expect(r.left).toEqual([{ id: ids.idle, why: "changed since the close" }, { id: ids.live, why: "changed since the close" }]);
    expect(tableOf(ids.idle)).toBe("Parked"); // the owner flagged it again after the close: left as it is
    expect(tableOf(ids.live)).toBe("Demo B");
    expect(tableOf(ids.nLive)).toBe("Demo A");
    expect(tagsOf(db, ids.nLive)).not.toContain("beta");
    expect(goalsOf(ids.nLive)).not.toContain(ids.gb);
    expect(tableOf(ids.nOld)).toBe("Demo A");
    expect(item(db, ids.nOld).needs_you).toBe(1);
    expect(goalsOf(ids.shared)).toEqual([ids.gx]); // keep linked only by tag before: nothing to relink
    for (const g of [ids.ga, ids.ga1, ids.ga2]) expect(item(db, g).status).toBe("open");
    expect(goalsView(db).closed).toEqual([]);
    await expect(call(db, "focus.reopen", { tag: "alpha" }, OWNER)).rejects.toThrow(/focus alpha isn't closed/);
  });

  test("a phase tag closes only that phase: its goal and items, not the umbrella", async () => {
    const p = (await call(db, "focus.close", { tag: "alpha-p2" }, MASTER)) as any;
    expect(p.preview.goals).toEqual([ids.ga2]);
    expect(p.preview.rows.map((r: any) => r.id)).toEqual([ids.idle]);
  });
});

test("audit mode: closing and reopening a focus are A-gate, reading the board stays P-go", () => {
  expect(classify("focus close alpha --apply")?.id).toBe("A7");
  expect(classify("focus reopen alpha")?.id).toBe("A7");
  expect(classify("focus --needs")?.id).toBe("P2");
});
