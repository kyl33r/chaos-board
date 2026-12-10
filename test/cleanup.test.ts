// The cleanup rules: denials whose session ended (closed) or that later succeeded (resolved), exited panes
// leaving the lists, and items whose owner pane closed (unowned, with a handoff note link). All system
// rules, applied on read, logged with actor "system".
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { setSetting } from "../settings";
import { counts, ensureSchema, listDenials, sendToPane, sweep } from "../denials";
import { ensureSchema as statsSchema } from "../stats";

const dir = mkdtempSync(`${tmpdir()}/chaos-cleanup-`);
const prevClaude = process.env.CHAOS_CLAUDE_DIR;
process.env.CHAOS_CLAUDE_DIR = `${dir}/claude`; // empty: the denials op's scan reads nothing real
mkdirSync(`${dir}/claude/projects`, { recursive: true });
const db = open(`${dir}/t.db`);
ensureSchema(db);
statsSchema(db);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); if (prevClaude === undefined) delete process.env.CHAOS_CLAUDE_DIR; else process.env.CHAOS_CLAUDE_DIR = prevClaude; });
const owner: Ctx = { ...UI };
const NOW = Math.floor(Date.now() / 1000);
const pane = (name: string, state: string, session: string | null, seen = NOW) =>
  db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET state = excluded.state, session_id = excluded.session_id, seen_at = excluded.seen_at", [name, state, `s-${name}`, seen, session]);
let h = 0;
const denial = (session: string, at: number, later = 0) => {
  db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at, succeeded_later) VALUES (?, 'Bash', 'classifier', ?, ?, ?, ?, ?)", [session, `cmd ${++h}`, `h${h}`, at, at, later]);
  return db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;
};
const stateOf = (id: number) => db.query<{ state: string }, [number]>("SELECT state FROM denials WHERE id = ?").get(id)!.state;

test("a denial whose session ended is closed: no pane, a gone pane, or a pane now running another session", () => {
  pane("live", "idle", "s-live");
  pane("gone", "gone", "s-gone");
  pane("reused", "idle", "s-new");
  db.run("INSERT INTO stats_sessions (session_id, name, source, at) VALUES ('s-old', 'reused', 'name', ?)", [NOW]);
  const live = denial("s-live", NOW - 3600);
  const orphan = denial("s-nowhere", NOW - 3600);
  const gone = denial("s-gone", NOW - 3600);
  const reused = denial("s-old", NOW - 3600);
  const fresh = denial("s-nowhere", NOW - 60); // inside the 10-minute grace: not yet
  sweep(db);
  expect([stateOf(live), stateOf(orphan), stateOf(gone), stateOf(reused), stateOf(fresh)]).toEqual(["new", "closed", "closed", "closed", "new"]);
  const ev = db.query<{ actor: string; what: string }, []>("SELECT actor, what FROM events WHERE what LIKE 'denials closed%'").get()!;
  expect(ev.actor).toBe("system");
  expect(ev.what).toMatch(/^denials closed by system: 3 \(their session ended\)/);
});

test("closed rows are hidden by default, out of the badge, listed with include_closed or --state closed; Send refuses them", async () => {
  const shown = listDenials(db, {}).denials;
  expect(shown.every((d: any) => d.state !== "closed")).toBe(true);
  expect(listDenials(db, { include_closed: true }).denials.some((d: any) => d.state === "closed")).toBe(true);
  expect(listDenials(db, { state: "closed" }).total).toBe(3);
  expect(counts(db).new).toBe(shown.filter((d: any) => d.state === "new").length);
  const closed = listDenials(db, { state: "closed" }).denials[0];
  await expect(sendToPane(db, { ...owner, browser: true }, closed.id)).rejects.toThrow(/session that was denied has ended/);
  const cli = (await call(db, "denials.list", { state: "closed" }, owner)) as any;
  expect(cli.total).toBe(3);
});

test("a closed row reopens when its session runs again (a resumed session keeps its id)", () => {
  const id = listDenials(db, { state: "closed" }).denials.find((d: any) => d.session === "s-gone").id;
  pane("gone", "idle", "s-gone");
  sweep(db);
  expect(stateOf(id)).toBe("new");
  pane("gone", "gone", "s-gone");
});

test("a denial that later succeeded is resolved after denials.resolve_after_minutes, and hidden", () => {
  const recent = denial("s-live", NOW - 5 * 60, 1);
  const old = denial("s-live", NOW - 45 * 60, 1);
  sweep(db);
  expect([stateOf(recent), stateOf(old)]).toEqual(["new", "resolved"]);
  setSetting(db, owner, "denials.resolve_after_minutes", 2);
  sweep(db);
  expect(stateOf(recent)).toBe("resolved");
  expect(listDenials(db, {}).denials.some((d: any) => d.id === old)).toBe(false);
  expect(listDenials(db, { state: "resolved" }).total).toBe(2);
});

test("exited panes leave the Panes list after panes.exited_hide_hours; --include-exited lists them", async () => {
  pane("just-exited", "gone", "s-je", NOW - 3600);
  pane("long-exited", "gone", "s-le", NOW - 7 * 3600);
  const names = async (a: object = {}) => ((await call(db, "panes", a, owner)) as any).panes.map((p: any) => p.name);
  expect(await names()).toContain("just-exited");
  expect(await names()).not.toContain("long-exited");
  expect(await names({ include_exited: true })).toContain("long-exited");
  setSetting(db, owner, "panes.exited_hide_hours", 12);
  expect(await names()).toContain("long-exited");
});

test("an item whose owner pane closed becomes unowned with an 'owner closed' mark and its handoff note", async () => {
  const notes = `${dir}/handoffs`;
  mkdirSync(notes);
  writeFileSync(`${notes}/2026-12-09-builder.md`, "old");
  writeFileSync(`${notes}/2026-12-10-builder.md`, "new");
  setSetting(db, owner, "panes.handoff_dir", notes);
  pane("builder", "idle", "s-b");
  const add = async (title: string, needs = false) => ((await call(db, "item.add", { table: "Work", title, owner: "builder", needs_you: needs }, owner)) as any).item.id as number;
  const a = await add("ship it");
  const b = await add("pick one", true);
  pane("builder", "gone", "s-b"); // just gone: inside the 10-minute grace, nothing moves yet
  expect(((await call(db, "focus", {}, owner)) as any).tables.flatMap((t: any) => t.items).find((i: any) => i.id === a).owner).toBe("builder");
  pane("builder", "gone", "s-b", NOW - 700);
  const s = (await call(db, "focus", {}, owner)) as any;
  const items = s.tables.flatMap((t: any) => t.items);
  const it = items.find((i: any) => i.id === a);
  expect(it).toMatchObject({ owner: "", closed_owner: "builder", run_state: "unowned" });
  const need = ((await call(db, "needs", {}, owner)) as any).needs.find((r: any) => r.id === b);
  expect(need).toMatchObject({ closed_owner: "builder", handoff: `${notes}/2026-12-10-builder.md`, pane: null });
  const ev = db.query<{ actor: string; what: string }, [number]>("SELECT actor, what FROM events WHERE item_id = ? ORDER BY id DESC").get(a)!;
  expect(ev).toEqual({ actor: "system", what: "owner pane builder closed: item is now unowned" });
  pane("builder", "idle", "s-b2"); // the pane is back: its released items return to it
  const back = ((await call(db, "focus", {}, owner)) as any).tables.flatMap((t: any) => t.items).find((i: any) => i.id === b);
  expect(back).toMatchObject({ owner: "builder", closed_owner: null });
  await call(db, "item.update", { id: a, owner: "live" }, owner);
  const again = ((await call(db, "focus", {}, owner)) as any).tables.flatMap((t: any) => t.items).find((i: any) => i.id === a);
  expect(again).toMatchObject({ owner: "live", closed_owner: null });
});

test("closed covers every open state (sent and copied too), not only new", () => {
  pane("gone2", "gone", "s-gone2");
  const sent = denial("s-gone2", NOW - 3600);
  db.run("UPDATE denials SET state = 'sent' WHERE id = ?", [sent]);
  sweep(db);
  expect(stateOf(sent)).toBe("closed");
});

test("stale: an open row older than denials.stale_after_hours is archived, hidden and out of the badge", () => {
  const old = denial("s-live", NOW - 30 * 3600);
  sweep(db);
  expect(stateOf(old)).toBe("stale");
  expect(listDenials(db, {}).denials.some((d: any) => d.id === old)).toBe(false);
  const newRows = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM denials WHERE state = 'new'").get()!.n;
  expect(counts(db).new).toBe(newRows); // the badge counts new rows only: the stale one isn't in it
  expect(db.query<{ actor: string }, []>("SELECT actor FROM events WHERE what LIKE 'denials stale%'").get()!.actor).toBe("system");
  setSetting(db, owner, "denials.stale_after_hours", 48);
  const younger = denial("s-live", NOW - 30 * 3600);
  sweep(db);
  expect(stateOf(younger)).toBe("new");
});

test("a denial's pane is the live row for its session, not an older gone row (a resumed session)", () => {
  pane("old-name", "gone", "s-resumed", NOW - 7200);
  pane("new-name", "idle", "s-resumed");
  const id = denial("s-resumed", NOW - 60);
  expect(listDenials(db, { state: "all" }).denials.find((d: any) => d.id === id)).toMatchObject({ pane: "new-name", live: true });
});
