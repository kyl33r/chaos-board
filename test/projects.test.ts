// Projects (projects.ts, docs/projects.md): which project a row belongs to, the project: field every page's
// adapter applies, the colour per project id, and the browser's scope (filterbar.js): one selection narrows every
// page, and the URL and the viewer's saved scope bring it back.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { apply, ADAPTERS, PAGES, fromFlags, parse, serialize, useProjects, type Source } from "../filter";
import { PALETTE, projectColor, projectIndex, projectList } from "../projects";

const dir = mkdtempSync(`${tmpdir()}/chaos-projects-`);
const db = open(`${dir}/t.db`);
afterAll(() => { useProjects(null); closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const op = async (name: string, a: Record<string, unknown>) => (await call(db, name, a, OWNER)) as any;
const add = async (title: string, x: Record<string, unknown> = {}) => (await op("item.add", { table: "Work", title, ...x })).item.id as number;

const atlas = await add("Atlas", { kind: "goal", key: "domain:atlas" });
const beacon = await add("Beacon", { kind: "goal", key: "domain:beacon" });
const tiles = await add("Tile cache misses", { owner: "atlas-tiles" });
const nested = await add("Retina tiles"); // in Atlas by its tag
const push = await add("Quiet hours", { owner: "beacon-push", needs_you: true, ask: "approve quiet hours" });
const tagged = await add("Status widget"); // in Beacon by its tag alone
const loose = await add("Book the dentist"); // in no project
await op("goal.link", { goal: atlas, item: tiles });
await op("item.tag", { id: nested, tags: "+atlas" });
await op("goal.link", { goal: beacon, item: push });
await op("item.tag", { id: tagged, tags: "+beacon" });
await op("pane.tags", { pane: "beacon-web", tags: "+beacon" });
await op("decide", { title: "Merge tile fix", project: "Atlas", kind: "merge", basis: "owner", chosen: "waits on the owner", status: "pending owner" });
await op("decide", { title: "Rota import", project: "beacon", kind: "design", basis: "owner", recommended: "import it", chosen: "imported", status: "applied" });

describe("membership: one index for every page", () => {
  const ix = projectIndex(db);
  test("an item is in a project as its domain goal, a step of it, or by the project's tag", () => {
    expect(ix.items[atlas]).toEqual(["atlas"]);
    expect(ix.items[tiles]).toEqual(["atlas"]);
    expect(ix.items[nested]).toEqual(["atlas"]);
    expect(ix.items[push]).toEqual(["beacon"]);
    expect(ix.items[tagged]).toEqual(["beacon"]);
    expect(ix.items[loose]).toBeUndefined();
  });
  test("a pane is in a project by its tag or by owning an open item in it; a ledger name by id or title", () => {
    expect(ix.panes["atlas-tiles"]).toEqual(["atlas"]);
    expect(ix.panes["beacon-push"]).toEqual(["beacon"]);
    expect(ix.panes["beacon-web"]).toEqual(["beacon"]);
    expect(ix.names).toMatchObject({ atlas: "atlas", beacon: "beacon" });
  });
  test("each project's overview line counts what waits on the owner and names the next thing", () => {
    const b = projectList(db).find((p) => p.id === "beacon")!;
    expect(b).toMatchObject({ title: "Beacon", goal: beacon, needs: 1 });
    expect(b.next?.id).toBe(push);
  });
});

describe("colour: stable per project id", () => {
  test("the same id gets the same colour whatever else exists, and from the palette", () => {
    const c = projectColor("atlas");
    expect(PALETTE).toContain(c);
    expect(projectColor("atlas")).toBe(c);
    expect(new Set(["atlas", "beacon", "comet", "delta", "ember"].map((id) => projectColor(id))).size).toBeGreaterThan(3);
  });
  test("a colour the owner gave the project's tag wins", async () => {
    await op("tag.color", { name: "atlas", color: "#123456" });
    expect(projectList(db).find((p) => p.id === "atlas")!.color).toBe("#123456");
    expect(projectColor("atlas", "#123456")).toBe("#123456");
  });
});

describe("the project: field, the same grammar as tag: and pane:", () => {
  test("parses, serializes and round-trips; the CLI flag builds the same state", () => {
    expect(parse("project:atlas,beacon tag:x")).toMatchObject({ projects: ["atlas", "beacon"], tags: ["x"] });
    expect(serialize(parse("fix project:atlas"))).toBe("project:atlas fix");
    expect(parse(serialize(parse("project:a,b is:needs")))).toEqual(parse("project:a,b is:needs"));
    expect(fromFlags({ project: ["Atlas"] })).toEqual(parse("project:atlas"));
  });

  test("one selection narrows every page that shows rows of a project", () => {
    useProjects(projectIndex(db));
    const st = parse("project:atlas");
    const keep = (src: Source, rows: any[]) => apply(src, rows, st, 2_000_000_000).visible;
    const item = (id: number, x: object = {}) => ({ id, title: "t", tags: [], run_state: "unowned", ...x });
    expect(keep("board", [item(tiles), item(push), item(loose)])).toEqual([tiles]);
    expect(keep("steps", [item(nested), item(tagged)])).toEqual([nested]);
    expect(keep("panes", [{ name: "atlas-tiles" }, { name: "beacon-web" }])).toEqual(["atlas-tiles"]);
    expect(keep("needs", [{ key: "a", id: tiles, title: "t" }, { key: "b", id: push, title: "t" }, { key: "d", id: null, title: "t", decision: { project: "Atlas" } }])).toEqual(["a", "d"]);
    expect(keep("denials", [{ id: 1, tool: "Bash", pane: "atlas-tiles" }, { id: 2, tool: "Bash", pane: "beacon-push" }])).toEqual([1]);
    expect(keep("jobs", [{ id: "j1", items: [nested], pane: null }, { id: "j2", items: [], pane: "beacon-push" }, { id: "j3", items: [], pane: "atlas-tiles" }])).toEqual(["j1", "j3"]);
    expect(keep("ledger", [{ id: 1, title: "x", project: "Atlas", links: [] }, { id: 2, title: "y", project: "beacon", links: [] }, { id: 3, title: "g", project: "all", links: [] }])).toEqual([1, 3]);
    expect(keep("schedules", [{ key: "s1", name: "n", source: "manual", owner: "atlas-tiles" }, { key: "s2", name: "n", source: "manual", owner: "beacon-web" }])).toEqual(["s1"]);
    expect(keep("compute", [{ id: "c1", pane: "atlas-tiles" }, { id: "c2", pane: "beacon-web" }])).toEqual(["c1"]);
    expect(keep("stats", [{ kind: "pane", pane: "atlas-tiles" }, { kind: "pane", pane: "beacon-push" }]).length).toBe(1);
    expect(keep("stats", [{ kind: "project", name: "atlas", project: "atlas" }, { kind: "project", name: "beacon", project: "beacon" }, { kind: "project", name: "no project", project: null }])).toEqual(["j:atlas"]);
    // Every page that renders rows has an adapter that knows the project field.
    for (const [page, srcs] of Object.entries(PAGES)) for (const s of srcs) expect([page, s, ADAPTERS[s].fields.includes("project")]).toEqual([page, s, true]);
  });

  test("before the index is known, the project field excludes nothing", () => {
    useProjects(null);
    expect(apply("board", [{ id: loose, title: "t", tags: [] }], parse("project:atlas")).visible).toEqual([loose]);
  });

  test("the CLI reads narrow the same way: board projects, mine and focus with --filter project:", async () => {
    expect(JSON.stringify((await op("mine", { filter: "project:beacon" })).entries)).toContain("Quiet hours");
    expect(JSON.stringify(await op("mine", { filter: "project:atlas" }))).not.toContain("Quiet hours");
    expect((await op("projects", {})).projects.map((p: any) => p.id)).toEqual(["atlas", "beacon"]);
  });
});

describe("the browser's scope: ?p= and the viewer's saved choice", () => {
  // filterbar.js in a bare page: location, history and localStorage are stand-ins; there is no DOM to draw on.
  const SRC = readFileSync(`${import.meta.dir}/../public/filterbar.js`, "utf8");
  // bun runs every test file in one process: the stand-ins go back once this test is done.
  const g = globalThis as any;
  const KEYS = ["location", "history", "localStorage", "document", "fetch", "requestAnimationFrame", "Filter"] as const;
  const saved = Object.fromEntries(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]));
  afterAll(() => { for (const k of KEYS) { const d = saved[k]; if (d) Object.defineProperty(g, k, d); else delete g[k]; } });
  function boot(href: string, store: Map<string, string>) {
    const loc = new URL(href);
    g.location = loc;
    g.history = { state: null, replaceState: (_s: unknown, _t: string, u: URL | string) => { const n = new URL(String(u), loc); loc.search = n.search; } };
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
    g.document = { getElementById: () => null, addEventListener: () => {}, querySelectorAll: () => [] };
    g.fetch = async () => ({ json: async () => ({ filter: "" }) });
    g.requestAnimationFrame = (f: () => void) => f();
    new Function(SRC)();
    return { Filter: g.Filter as any, loc };
  }
  test("a scope picked on one page is in the URL beside the filter, survives a clear and comes back on a reload", async () => {
    await import("../filter/core.js");
    const store = new Map<string, string>();
    const a = boot("http://board.test/work/board?f=tag:x", store);
    a.Filter.setScope(["atlas"]);
    expect(a.loc.searchParams.get("p")).toBe("atlas");
    expect(a.loc.searchParams.get("f")).toBe("tag:x");
    a.Filter.setFilter("");
    expect(a.Filter.scope()).toEqual(["atlas"]); // clearing the filter keeps the scope
    expect(a.loc.searchParams.get("f")).toBeNull();
    // A reload of another page without ?p= restores the saved scope; a link with ?p= wins.
    expect(boot("http://board.test/needs", store).Filter.scope()).toEqual(["atlas"]);
    expect(boot("http://board.test/needs?p=beacon,comet", store).Filter.scope()).toEqual(["beacon", "comet"]);
    // Typing project: in the filter changes the scope; All clears it everywhere.
    const c = boot("http://board.test/fleet/jobs", store);
    c.Filter.setFilter("project:delta deploy");
    expect(c.Filter.scope()).toEqual(["delta"]);
    expect(c.loc.searchParams.get("f")).toBe("deploy");
    c.Filter.setScope([]);
    expect(boot("http://board.test/system/ledger", store).Filter.scope()).toEqual([]);
  });
});
