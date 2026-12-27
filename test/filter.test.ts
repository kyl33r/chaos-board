// The filter module (filter/): one model, one parser/serializer, one matcher, one adapter per kind of
// row. Unit tests on the module, the ops that use it, the page/adapter contract and the import boundary.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { ADAPTERS, apply, EMPTY, fromFlags, initialFilter, PAGES, parse, serialize, type FilterState } from "../filter";
import { closeDb, open, paneTagMap, UI } from "../store";
import { call } from "../api";
import { ensureSchema } from "../denials";
import { ensureSchema as statsSchema } from "../stats";

const ROOT = `${import.meta.dir}/..`;
const NOW = 2_000_000_000;

describe("model: parse ↔ serialize", () => {
  test("round trip: serialize(parse(s)) is canonical and parses back to the same state", () => {
    for (const s of ["", "is:running,queued", "tag:a tag:b", "tag:a,b", "-tag:old fix login", "pane:api pstate:waiting,denied since:24h risk:any",
      "is:needs tag:q3 pane:\"my pane\" since:7d risk:push deploy"]) {
      const st = parse(s);
      expect(parse(serialize(st))).toEqual(st);
    }
    expect(serialize(parse("words first tag:b is:done"))).toBe("is:done tag:b words first");
  });
  test("each field parses; ostate: is pstate:; unknown statuses drop; tag mode", () => {
    expect(parse("ostate:idle")).toMatchObject({ pstate: ["idle"] });
    expect(parse("is:running,bogus")).toMatchObject({ is: ["running"] });
    expect(parse("tag:a,b")).toMatchObject({ tags: ["a", "b"], tagMode: "any" });
    expect(parse("tag:a tag:b")).toMatchObject({ tags: ["a", "b"], tagMode: "all" });
    expect(Object.isFrozen(parse("tag:a"))).toBe(true);
  });
  test("CLI flags build the same state through the same parser", () => {
    expect(fromFlags({ tag: ["a", "b"], tag_mode: "any", status: ["needs"], pane: "API", pane_state: ["waiting"], since: "24h", risk: "push", text: "deploy" }))
      .toEqual(parse("is:needs tag:a,b pane:api pstate:waiting since:24h risk:push deploy"));
    expect(fromFlags({ filter: "tag:x", tag: ["y"], any: true })).toMatchObject({ tags: ["x", "y"], tagMode: "any" });
  });
});

describe("initialFilter: the filter a page starts with", () => {
  const saved = (filter: string, forDefault = "tag:demo") => ({ forDefault, filter });
  test("a ?f= in the URL wins over a saved choice and the default, even when empty", () => {
    expect(initialFilter({ url: "is:needs", saved: saved(""), def: "tag:demo" })).toBe("is:needs");
    expect(initialFilter({ url: "", saved: saved("tag:x"), def: "tag:demo" })).toBe("");
  });
  test("a cleared filter saved under today's default stays cleared", () => {
    expect(initialFilter({ url: null, saved: saved(""), def: "tag:demo" })).toBe("");
    expect(initialFilter({ url: null, saved: saved("is:running"), def: "tag:demo" })).toBe("is:running");
  });
  test("a changed settings default applies again over the old choice", () => {
    expect(initialFilter({ url: null, saved: saved("", "tag:old"), def: "tag:demo" })).toBe("tag:demo");
  });
  test("nothing saved applies the default", () => {
    expect(initialFilter({ url: null, saved: null, def: "tag:demo" })).toBe("tag:demo");
    expect(initialFilter({ url: null, saved: null, def: "" })).toBe("");
  });
});

describe("matcher, per field", () => {
  const row = (o: object) => ({ id: 1, title: "fix login", note: "", tags: ["a"], run_state: "running", owner_pane: "api", owner_states: ["moving"], updated_at: NOW - 3600, ...o });
  const vis = (rows: object[], s: string) => apply("board", rows, parse(s), NOW).visible;
  test("search, is, tags (all/any/not), pane, pstate, since", () => {
    const rows = [row({ id: 1 }), row({ id: 2, title: "write docs", tags: ["a", "b"], run_state: "queued", owner_pane: "web", owner_states: ["idle"], updated_at: NOW - 3 * 86400 })];
    expect(vis(rows, "login")).toEqual([1]);
    expect(vis(rows, "is:queued")).toEqual([2]);
    expect(vis(rows, "tag:a tag:b")).toEqual([2]);
    expect(vis(rows, "tag:b,c")).toEqual([2]);
    expect(vis(rows, "-tag:b")).toEqual([1]);
    expect(vis(rows, "pane:we")).toEqual([2]);
    expect(vis(rows, "pstate:moving")).toEqual([1]);
    expect(vis(rows, "since:24h")).toEqual([1]);
  });
  test("done rows show only with is:done; risk by kind; a fact a row lacks never excludes it", () => {
    expect(vis([row({ id: 1, run_state: "done" }), row({ id: 2 })], "")).toEqual([2]);
    expect(vis([row({ id: 1, run_state: "done" })], "is:done")).toEqual([1]);
    const d = (id: number, risk: string[]) => ({ id, tool: "Bash", input: { command: "x" }, reason: "", pane: "api", risk, at: NOW });
    expect(apply("denials", [d(1, ["push"]), d(2, [])], parse("risk:any"), NOW).visible).toEqual([1]);
    expect(apply("denials", [d(1, ["push"]), d(2, [])], parse("risk:none"), NOW).visible).toEqual([2]);
    expect(apply("stats", [{ kind: "table", name: "Work" }], parse("tag:zzz"), NOW).visible).toEqual(["t:Work"]); // tables carry no tags
  });
  test("counts: status chips count rows under every other filter, not the status one", () => {
    const rows = [row({ id: 1 }), row({ id: 2, run_state: "queued" }), row({ id: 3, run_state: "queued", tags: ["z"] }), row({ id: 4, run_state: "blocked", needs_you: 1 })];
    const r = apply("board", rows, parse("is:running tag:a"), NOW);
    expect(r.visible).toEqual([1]);
    expect(r.counts.status).toMatchObject({ running: 1, queued: 1, blocked: 1, needs: 1 });
    expect(r.counts).toMatchObject({ total: 4, visible: 1 });
    expect(r.applies).toMatchObject({ is: true, tags: true, risk: false });
  });
});

describe("contract", () => {
  test("every page has its adapters; each adapter names its page and only known fields", () => {
    const pages = readdirSync(`${ROOT}/public/pages`).filter((f) => f.endsWith(".js")).map((f) => f.replace(/\.js$/, "")).filter((p) => p !== "denied" && p !== "ledger"); // lanes Approvals mounts, not pages
    for (const p of ["board", ...pages]) expect([p, Array.isArray(PAGES[p])]).toEqual([p, true]);
    for (const [name, a] of Object.entries(ADAPTERS)) {
      expect(PAGES[a.page]).toContain(name);
      for (const f of a.fields) expect(["search", "is", "tags", "pane", "pstate", "since", "risk", "project"]).toContain(f);
    }
  });
  test("the boundary: pages use only the Filter public API; server code imports only ./filter", () => {
    const client = ["public/app.js", ...readdirSync(`${ROOT}/public/pages`).filter((f) => f.endsWith(".js")).map((f) => `public/pages/${f}`)];
    for (const f of client) {
      const src = readFileSync(`${ROOT}/${f}`, "utf8");
      expect([f, /ChaosFilterCore/.test(src)]).toEqual([f, false]);
      expect([f, /Filter\.(setFilter|state|useDefaults)\b/.test(src)]).toEqual([f, false]); // no setters, no state reads
      const used = [...src.matchAll(/\bFilter\.(\w+)/g)].map((m) => m[1]);
      for (const u of used) expect([f, u, ["view", "subscribe", "query", "link"].includes(u)]).toEqual([f, u, true]);
    }
    for (const f of readdirSync(ROOT).filter((f) => f.endsWith(".ts"))) {
      const src = readFileSync(`${ROOT}/${f}`, "utf8");
      expect([f, /from "\.\/filter\/(core|types)/.test(src)]).toEqual([f, false]);
    }
  });
});

describe("read verbs share the flags", () => {
  const dir = mkdtempSync(`${tmpdir()}/chaos-filter-`);
  const prevClaude = process.env.CHAOS_CLAUDE_DIR;
  process.env.CHAOS_CLAUDE_DIR = `${dir}/claude`;
  mkdirSync(`${dir}/claude/projects`, { recursive: true });
  const db = open(`${dir}/t.db`);
  ensureSchema(db);
  statsSchema(db);
  afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); if (prevClaude === undefined) delete process.env.CHAOS_CLAUDE_DIR; else process.env.CHAOS_CLAUDE_DIR = prevClaude; });
  const now = Math.floor(Date.now() / 1000);
  const pane = (name: string, state: string, session: string) => db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES (?, ?, ?, ?, ?)", [name, state, `s-${name}`, now, session]);

  test("a pane carries its own tags plus those of the open items it owns or claims", async () => {
    pane("api", "idle", "s-api");
    pane("web", "idle", "s-web");
    pane("ops", "waiting", "s-ops");
    await call(db, "pane.tags", { pane: "ops", tags: "+infra" }, UI);
    const add = async (title: string, owner: string, tags: string, needs = false) => {
      const id = ((await call(db, "item.add", { table: "Work", title, owner, needs_you: needs }, UI)) as any).item.id;
      await call(db, "item.tag", { id, tags }, UI);
      return id;
    };
    await add("api work", "api", "+backend +q3", true);
    await add("web work", "web", "+frontend +q3");
    const old = await add("old api work", "api", "+legacy");
    await call(db, "item.done", { id: old, on: true }, UI);
    expect([...paneTagMap(db).get("api")!].sort()).toEqual(["backend", "q3"]);
  });

  test("focus, panes, needs, denials and stats take the same flags", async () => {
    const titles = (r: any) => r.tables.flatMap((t: any) => t.items.map((i: any) => i.title));
    expect(titles(await call(db, "focus", { tag: ["q3"], text: "api" }, UI))).toEqual(["api work"]);
    const names = async (a: object) => ((await call(db, "panes", a, UI)) as any).panes.map((p: any) => p.name).sort();
    expect(await names({ tag: ["q3"] })).toEqual(["api", "web"]);
    expect(await names({ tag: ["backend", "infra"], tag_mode: "any" })).toEqual(["api", "ops"]);
    expect(await names({ pane_state: ["waiting"] })).toEqual(["api", "ops"]); // api owns a needs-you item, so it waits too
    expect(((await call(db, "needs", { tag: ["infra"] }, UI)) as any).needs.map((r: any) => r.title)).toEqual(["ops is waiting for your input"]);
    expect(((await call(db, "needs", { pane: "api" }, UI)) as any).needs.map((r: any) => r.title)).toEqual(["api work"]);
    for (const s of ["s-api", "s-web"]) db.run("INSERT INTO denials (session_id, tool, kind, command, hash, first_at, last_at, risk) VALUES (?, 'Bash', 'classifier', ?, ?, ?, ?, ?)", [s, `cmd ${s}`, `h-${s}`, now - 60, now - 60, s === "s-api" ? "push" : ""]);
    expect(((await call(db, "denials.list", { tag: ["backend"] }, UI)) as any).denials.map((d: any) => d.pane)).toEqual(["api"]);
    expect(((await call(db, "denials.list", { risk: "none" }, UI)) as any).denials.map((d: any) => d.pane)).toEqual(["web"]);
    expect(((await call(db, "stats", { by: "pane", tag: ["q3"] }, UI)) as any).filter).toBe("tag:q3");
  });
});

// Keep the type import honest (FilterState is the public state type).
const _st: FilterState = EMPTY;
void _st;
