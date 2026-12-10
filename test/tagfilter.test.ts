// One tag filter for every page: --tag / --tag-mode on needs, denials, panes, stats and compute. A pane
// carries its own tags plus the tags of the open items it owns or claims.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, paneTagMap, tagsMatch, tagWant, UI } from "../store";
import { call } from "../api";
import { ensureSchema } from "../denials";
import { ensureSchema as statsSchema, pagePayload } from "../stats";

const dir = mkdtempSync(`${tmpdir()}/chaos-tagfilter-`);
const prevClaude = process.env.CHAOS_CLAUDE_DIR;
process.env.CHAOS_CLAUDE_DIR = `${dir}/claude`;
mkdirSync(`${dir}/claude/projects`, { recursive: true });
const db = open(`${dir}/t.db`);
ensureSchema(db);
statsSchema(db);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); if (prevClaude === undefined) delete process.env.CHAOS_CLAUDE_DIR; else process.env.CHAOS_CLAUDE_DIR = prevClaude; });
const NOW = Math.floor(Date.now() / 1000);
const pane = (name: string, state: string, session: string) => db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES (?, ?, ?, ?, ?)", [name, state, `s-${name}`, NOW, session]);

test("tagWant reads repeats, commas and # ; tagsMatch does all and any; none wanted passes everything", () => {
  expect(tagWant(["a", "b,#c"], "any")).toEqual({ tags: ["a", "b", "c"], mode: "any" });
  expect(tagWant("x")).toEqual({ tags: ["x"], mode: "all" });
  expect(tagsMatch(["a", "b"], tagWant("a,b"))).toBe(true);
  expect(tagsMatch(["a"], tagWant("a,b"))).toBe(false);
  expect(tagsMatch(["a"], tagWant("a,b", "any"))).toBe(true);
  expect(tagsMatch([], tagWant(undefined))).toBe(true);
});

test("a pane's tags: its own, plus those of open items it owns or claims (not done ones)", async () => {
  pane("api", "idle", "s-api");
  pane("web", "idle", "s-web");
  pane("ops", "waiting", "s-ops");
  await call(db, "pane.tags", { pane: "ops", tags: "+infra" }, UI);
  const add = async (title: string, owner: string, tags: string) => {
    const id = ((await call(db, "item.add", { table: "Work", title, owner }, UI)) as any).item.id;
    await call(db, "item.tag", { id, tags }, UI);
    return id;
  };
  await add("api work", "api", "+backend +q3");
  await add("web work", "web", "+frontend +q3");
  const old = await add("old api work", "api", "+legacy");
  await call(db, "item.done", { id: old, on: true }, UI);
  const m = paneTagMap(db);
  expect([...m.get("api")!].sort()).toEqual(["backend", "q3"]);
  expect([...m.get("ops")!]).toEqual(["infra"]);
});

test("--tag on panes, needs and denials (by the pane's tags), all or any", async () => {
  const names = async (a: object) => ((await call(db, "panes", a, UI)) as any).panes.map((p: any) => p.name).sort();
  expect(await names({ tag: ["q3"] })).toEqual(["api", "web"]);
  expect(await names({ tag: ["q3", "backend"] })).toEqual(["api"]);
  expect(await names({ tag: ["backend", "infra"], tag_mode: "any" })).toEqual(["api", "ops"]);
  const needs = ((await call(db, "needs", { tag: ["infra"] }, UI)) as any).needs.map((r: any) => r.title);
  expect(needs).toEqual(["ops is waiting for your input"]); // a waiting pane, by its tags
  for (const [s, at] of [["s-api", NOW - 60], ["s-web", NOW - 60]] as const)
    db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at) VALUES (?, 'Bash', 'classifier', ?, ?, ?, ?)", [s, `cmd ${s}`, `h-${s}`, at, at]);
  const den = ((await call(db, "denials.list", { tag: ["backend"] }, UI)) as any).denials.map((d: any) => d.pane);
  expect(den).toEqual(["api"]);
});

test("stats: by pane uses the pane's tags, tables say tags don't apply; compute keeps only matching jobs", async () => {
  const p = pagePayload(db, "table", "24h", undefined, null, tagWant("q3")) as any;
  expect(p.tags_apply).toBe(false);
  expect(pagePayload(db, "pane", "24h", undefined, null, tagWant("q3")).usage.rows.every((r: any) => ["api", "web"].includes(r.name))).toBe(true);
  const r = (await call(db, "stats", { by: "table", tag: ["q3"] }, UI)) as any;
  expect(r.note).toBe("tags don't apply to tables");
});
