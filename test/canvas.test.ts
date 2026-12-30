// The canvas service (canvas.ts, docs/canvas.md): a view name plus params in, a spec out. The same database gives
// the same spec (no state outside it); saved state lives in canvas_state per view, user and page; a node with more
// under it carries its page (nav and href) and nothing expands in place; every renderer draws the same spec.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { CARD, hrefOf, render, spec, TOP_PER_GOAL, DAY_SPLIT } from "../canvas";
import { run, tempBoard } from "./helpers";

const dir = mkdtempSync(`${tmpdir()}/chaos-canvas-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const pane: Ctx = { actor: "cli:builder", role: "agent" };
const other: Ctx = { actor: "cli:reviewer", role: "agent" };
const goal = ((await call(db, "item.add", { table: "Work", title: "Ship the beta", kind: "goal" }, UI)) as any).item.id as number;
const decide = async (a: Record<string, unknown>, ctx = pane) => ((await call(db, "decide", { project: "alpha", kind: "design", basis: "judgment", recommended: "the plan", chosen: "the plan", ...a }, ctx)) as any).decision;
// One run under the goal with two rows in it, one row on its own under the goal, and one row under no goal.
const runRow = ((await call(db, "decide.start", { title: "builder: wire the form", project: "alpha", link: [String(goal)] }, pane)) as any).decision;
const inRun = [await decide({ title: "pick the layout", evidence: `part of D${runRow.id}` }), await decide({ title: "merge the form", kind: "merge", evidence: `part of D${runRow.id}` })];
const finished = ((await call(db, "decide.finish", { id: runRow.id, status: "applied", chosen: "landed", evidence: "1a2b3c4d" }, pane)) as any).decision;
const lone = await decide({ title: "keep the old route", link: [String(goal)] });
const stray = await decide({ title: "an unlinked call", project: "beta" });

const ids = (s: ReturnType<typeof spec>) => s.nodes.map((n) => n.id);

describe("the ledger view, one level per page", () => {
  test("the top shows the goals and their newest rows; a run's rows wait on the run's page", () => {
    const s = spec(db, "ledger");
    expect(s.nodes[0]).toMatchObject({ id: "root", kind: "root", parent: null });
    expect(ids(s)).toEqual(expect.arrayContaining([`g${goal}`, "g0", `d${runRow.id}`, `d${lone.id}`, `d${stray.id}`]));
    for (const r of inRun) expect(ids(s)).not.toContain(`d${r.id}`); // inside the run: its page lists them
    const runNode = s.nodes.find((n) => n.id === `d${runRow.id}`)!;
    expect(runNode).toMatchObject({ kind: "run", parent: `g${goal}`, sub: expect.stringContaining(`D${finished.id}`), badges: expect.arrayContaining(["2 rows", "2 versions"]) });
    expect(runNode.nav).toEqual({ view: "ledger", params: { run: String(runRow.id) } });
    expect(runNode.href).toBe(`/map/ledger?run=${runRow.id}`);
    expect(s.nodes.find((n) => n.id === `g${goal}`)).toMatchObject({ kind: "goal", nav: { view: "ledger", params: { goal: String(goal) } }, sub: expect.stringContaining("4 rows") });
    expect(s.nodes.find((n) => n.id === `d${lone.id}`)?.nav).toBeUndefined(); // a leaf opens its details, not a page
  });

  test("a goal's page and a run's page are the same view with params, each with its trail", () => {
    const g = spec(db, "ledger", { goal: String(goal) });
    expect(g.nodes[0]).toMatchObject({ id: "root", kind: "goal", ref: { kind: "item", id: goal } });
    expect(g.trail.map((c) => c.href)).toEqual(["/map/ledger", `/map/ledger?goal=${goal}`]);
    expect(ids(g)).not.toContain(`d${stray.id}`);
    const r = spec(db, "ledger", { goal: String(goal), run: String(runRow.id) });
    expect(r.nodes[0]).toMatchObject({ id: "root", kind: "run" });
    expect(r.nodes.slice(1).map((n) => n.label).sort()).toEqual(["merge the form", "pick the layout"]);
    expect(r.nodes.find((n) => n.label === "merge the form")?.icon).toBe("merge");
    expect(r.trail.map((c) => c.label)).toEqual(["Ledger", "#" + goal + " Ship the beta", `D${finished.id} builder: wire the form`]);
  });

  test("history puts every earlier version under its row, joined by a supersedes edge", () => {
    const s = spec(db, "ledger", { goal: String(goal), all: "1" });
    expect(s.edges).toContainEqual({ from: `d${runRow.id}`, to: `v${runRow.id}`, kind: "supersedes" });
  });

  test("a top-level goal shows its newest few and one 'more' node; a long page groups its rows by day", async () => {
    const many = ((await call(db, "item.add", { table: "Work", title: "Busy goal", kind: "goal" }, UI)) as any).item.id as number;
    for (let i = 0; i < DAY_SPLIT + 2; i++) await decide({ title: `step ${i}`, link: [String(many)], at: i < 3 ? "2026-12-01" : undefined });
    const top = spec(db, "ledger");
    expect(top.nodes.filter((n) => n.parent === `g${many}` && n.kind !== "more")).toHaveLength(TOP_PER_GOAL);
    expect(top.nodes.find((n) => n.id === `m${many}`)).toMatchObject({ kind: "more", label: `${DAY_SPLIT + 2 - TOP_PER_GOAL} more`, href: `/map/ledger?goal=${many}` });
    const page = spec(db, "ledger", { goal: String(many) });
    const days = page.nodes.filter((n) => n.kind === "day");
    expect(days.length).toBe(2);
    expect(days.find((d) => d.label.startsWith("12-01"))?.label).toBe("12-01 · 3 rows");
    expect(page.nodes.filter((n) => n.parent === "root").every((n) => n.kind === "day")).toBe(true);
  });

  test("a filter rides into every page's links", () => {
    const s = spec(db, "ledger", { project: "alpha" });
    expect(s.nodes.find((n) => n.id === `g${goal}`)?.href).toBe(`/map/ledger?goal=${goal}&project=alpha`);
    expect(ids(s)).not.toContain(`d${stray.id}`);
    expect(hrefOf({ view: "ledger", params: { project: "a b" } })).toBe("/map/ledger?project=a+b");
  });
});

describe("stateless: the database is the only state", () => {
  test("two calls on the same database give the same spec, byte for byte", () => {
    expect(JSON.stringify(spec(db, "ledger"))).toBe(JSON.stringify(spec(db, "ledger")));
    expect(render(spec(db, "ledger"), "svg")).toBe(render(spec(db, "ledger"), "svg"));
  });

  test("a copy of the database gives the same spec in another process", async () => {
    const b = tempBoard();
    try {
      db.exec(`VACUUM INTO '${b.dir}/board.db'`);
      // The same clock zone too: a row's subtitle carries its local time, and bun test runs in UTC.
      const out = await run({ ...b.env, TZ: Intl.DateTimeFormat().resolvedOptions().timeZone }, ["canvas", "ledger", "--format", "json", "--json"]);
      expect(out.code).toBe(0);
      expect(out.out.spec.hash).toBe(spec(db, "ledger").hash);
      expect(JSON.stringify(out.out.spec.nodes)).toBe(JSON.stringify(spec(db, "ledger").nodes));
    } finally { b.cleanup(); }
  });

  test("pins and focus are saved per view, user and page, and only move the caller's layout", async () => {
    const before = spec(db, "ledger", { goal: String(goal) }, { user: "builder" });
    await call(db, "canvas.state", { view: "ledger", goal: String(goal), pin: `d${lone.id}:900,40`, focus: `d${lone.id}` }, pane);
    const mine = spec(db, "ledger", { goal: String(goal) }, { user: "builder" });
    expect(mine.nodes.find((n) => n.id === `d${lone.id}`)).toMatchObject({ x: 900, y: 40, pinned: true, focused: true });
    expect(mine.hash).toBe(before.hash); // the graph is the same; only the layout moved
    expect(spec(db, "ledger", { goal: String(goal) }, { user: "reviewer" }).nodes.find((n) => n.id === `d${lone.id}`)?.pinned).toBe(false);
    expect(spec(db, "ledger", {}, { user: "builder" }).nodes.find((n) => n.id === `d${lone.id}`)?.pinned).toBe(false); // another page
    const row = db.query<{ view: string; user: string; scope: string; actor: string }, []>("SELECT view, user, scope, actor FROM canvas_state").get();
    expect(row).toEqual({ view: "ledger", user: "builder", scope: `goal=${goal}`, actor: "cli:builder" });
    await call(db, "canvas.state", { view: "ledger", goal: String(goal), unpin: "*" }, pane);
    expect(spec(db, "ledger", { goal: String(goal) }, { user: "builder" }).nodes.find((n) => n.id === `d${lone.id}`)?.pinned).toBe(false);
    await call(db, "canvas.state", { view: "ledger", reset: true }, other);
  });

  test("a bad node id, pin or view is refused with its fix", async () => {
    const bad = async (a: Record<string, unknown>) => { try { await call(db, "canvas.state", { view: "ledger", ...a }, pane); } catch (e) { return errorOut(e).error.code; } return "ok"; };
    expect(await bad({ pin: "d1:a,b" })).toBe("invalid");
    expect(await bad({ focus: "Robert'); DROP" })).toBe("invalid");
    expect(await bad({ view: "nope" })).toBe("invalid"); // not one of the views the schema lists
  });
});

describe("direction, the key and autosaved state", () => {
  test("the ledger grows top to bottom until the caller picks left to right; the choice is saved per user, view and page", async () => {
    const tb = spec(db, "ledger", { goal: String(goal) }, { user: "builder" });
    expect(tb.layout.dir).toBe("TB");
    const kid = (s: ReturnType<typeof spec>) => s.nodes.find((n) => n.parent === "root")!;
    expect(kid(tb).y).toBeGreaterThan(tb.nodes[0].y + tb.nodes[0].h);
    expect(render(tb, "svg")).toContain(`cx="${CARD.w / 2}" cy="0"`); // the in-port on the card's top edge
    await call(db, "canvas.state", { view: "ledger", goal: String(goal), dir: "LR" }, pane);
    const lr = spec(db, "ledger", { goal: String(goal) }, { user: "builder" });
    expect(lr.layout.dir).toBe("LR");
    expect(kid(lr).x).toBeGreaterThan(lr.nodes[0].x + lr.nodes[0].w);
    expect(lr.hash).toBe(tb.hash); // the same graph, laid out the other way
    expect(spec(db, "ledger", { goal: String(goal) }, { user: "reviewer" }).layout.dir).toBe("TB");
    expect(spec(db, "ledger", { goal: String(goal) }, { user: "builder", dir: "TB" }).layout.dir).toBe("TB"); // this call only
    await call(db, "canvas.state", { view: "ledger", goal: String(goal), reset: true }, pane);
  });

  test("autosave's fields: several pins in one call, the viewport, and last write wins per field", async () => {
    await call(db, "canvas.state", { view: "ledger", pin: `d${lone.id}:400,10;d${stray.id}:400,90`, viewport: "24,-120,0.8" }, pane);
    let s = spec(db, "ledger", {}, { user: "builder" });
    expect(s.nodes.filter((n) => n.pinned).map((n) => n.id).sort()).toEqual([`d${lone.id}`, `d${stray.id}`].sort());
    expect(s.saved).toEqual({ viewport: { x: 24, y: -120, zoom: 0.8 }, dir: null });
    await call(db, "canvas.state", { view: "ledger", focus: `d${lone.id}` }, pane); // names only the focus: the rest stays
    s = spec(db, "ledger", {}, { user: "builder" });
    expect(s.saved.viewport).toEqual({ x: 24, y: -120, zoom: 0.8 });
    expect(s.nodes.filter((n) => n.pinned)).toHaveLength(2);
    await call(db, "canvas.state", { view: "ledger", dir: "LR" }, pane);
    expect(spec(db, "ledger", {}, { user: "builder" }).nodes.filter((n) => n.pinned)).toHaveLength(0); // pins belong to the other direction
    await call(db, "canvas.state", { view: "ledger", unpin: "*", viewport: "" }, pane); // Reset layout
    expect(spec(db, "ledger", {}, { user: "builder" }).saved.viewport).toBeNull();
    await call(db, "canvas.state", { view: "ledger", reset: true }, pane);
  });

  test("top to bottom, three or more leaves under one parent are one block: framed, one edge in, every card still drawn", () => {
    const s = spec(db, "ledger", { goal: String(goal), run: String(runRow.id) }, { dir: "TB" });
    const many = spec(db, "ledger", {}, { dir: "TB" });
    const block = many.groups.find((g) => g.members.length >= 3)!;
    expect(block).toBeDefined();
    for (const id of block.members) expect(many.edges.some((e) => e.to === id)).toBe(false);
    const svg = render(many, "svg");
    expect(svg).toContain('class="cv-group"');
    for (const id of block.members) expect(svg).toContain(`data-id="${id}"`);
    expect(render(many, "mermaid")).toContain(`--- ${block.members[0]}`); // mermaid still joins each card to its parent
    expect(s.groups).toEqual([]); // two rows under the run: no block
  });

  test("every card's subtitle starts with its kind word, its icon names it, and the key lists every icon", () => {
    const s = spec(db, "ledger", { goal: String(goal), run: String(runRow.id) });
    expect(s.nodes[0].sub?.startsWith("agent run · ")).toBe(true);
    expect(s.nodes.find((n) => n.label === "merge the form")?.sub?.startsWith("merge · ")).toBe(true);
    expect(s.nodes.find((n) => n.label === "pick the layout")?.sub?.startsWith("decision · ")).toBe(true);
    expect(render(s, "svg")).toContain('<g class="cv-icon"><title>merge</title>');
    const words = Object.fromEntries(s.legend.icons.map((i) => [i.icon, i.word]));
    expect(words).toMatchObject({ goal: "goal", run: "agent run", decision: "decision", action: "action", merge: "merge", publish: "publish", ask: "waits on you", grant: "grant" });
    for (const i of s.legend.icons) expect(i.what.length).toBeGreaterThan(5);
  });
});

describe("details and renderers", () => {
  test("a row's details carry every field, recommended and chosen, and the owner's review actions", async () => {
    const r = await decide({ title: "use the new grid", recommended: "grid", chosen: "flex", evidence: `see D${lone.id} and #${goal}` });
    const d = ((await call(db, "canvas.node", { view: "ledger", id: `d${r.id}` }, UI)) as any).node;
    expect(d).toMatchObject({ title: "use the new grid", status: "applied", sides: { recommended: "grid", chosen: "flex" } });
    expect(d.fields.find((f: any) => f.label === "Evidence")).toMatchObject({ as: "evidence", value: `see D${lone.id} and #${goal}` });
    expect(d.actions.map((a: any) => a.op)).toEqual(["decide.ok", "decide.question", "decide.reverse"]);
    const g = ((await call(db, "canvas.node", { view: "ledger", id: `g${goal}` }, UI)) as any).node;
    expect(g.links[0]).toEqual({ label: "Open its page", href: `/map/ledger?goal=${goal}` });
  });

  test("each format draws the same nodes", () => {
    const s = spec(db, "ledger", { goal: String(goal) });
    const svg = render(s, "svg"), mm = render(s, "mermaid"), mind = render(s, "mermaid", { style: "mindmap" }), text = render(s, "text"), compact = JSON.parse(render(s, "compact"));
    for (const n of s.nodes) {
      expect(svg).toContain(`data-id="${n.id}"`);
      expect(mm).toContain(`  ${n.id}`);
      expect(mind).toContain(n.id);
    }
    expect(svg).not.toContain("<a "); // a click opens details; the page is a double-click away
    expect(mm.split("\n")[0]).toBe("flowchart TB"); // the ledger grows top to bottom
    expect(mm).toContain(`click d${runRow.id} "/map/ledger?goal=${goal}&run=${runRow.id}"`);
    expect(mind.split("\n")[0]).toBe("mindmap");
    expect(text.split("\n")[0]).toBe(`Ledger › #${goal} Ship the beta`);
    expect(text).toContain(`› chaos canvas ledger --goal ${goal} --run ${runRow.id}`);
    expect(compact.nodes.map((n: any) => n.id)).toEqual(ids(s));
  });

  test("the CLI prints a format and the HTTP route serves it", async () => {
    const b = tempBoard();
    try {
      db.exec(`VACUUM INTO '${b.dir}/board.db'`);
      const out = await run(b.env, ["canvas", "ledger", "--goal", String(goal), "--format", "mermaid"]);
      expect(out.code).toBe(0);
      expect(out.stdout.startsWith("flowchart TB")).toBe(true);
    } finally { b.cleanup(); }
    const { handle } = await import("../canvas");
    const res = await handle(db, new URL(`http://x/api/canvas/ledger?goal=${goal}&format=json&with=svg`));
    const j = await res!.json();
    expect(j.svg.startsWith("<svg")).toBe(true);
    expect((await handle(db, new URL("http://x/api/canvas/nope")))!.status).toBe(404);
  });
});
