// The cleanup lists fold rows under one parent folder into one group row per tier (public/cleanup-list.js groups()):
// which rows group and under which folder, the group's tri-state tick, a folder's rows split by tier, rows with unique
// work staying in Dangerous, Apply sending exactly the ticked children, and a refresh (public/morph.js) keeping a
// group's node, its open state and its mixed tick. The page's own scripts run over the stand-in DOM (test/fake-dom.ts).
// Fixtures only.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { El, fakeDocument } from "./fake-dom";

const root = `${import.meta.dir}/..`;
const src = (f: string) => readFileSync(`${root}/${f}`, "utf8");
const G = 2 ** 30, M = 2 ** 20;
const HOME = "/srv/dev";

function load() {
  const document = fakeDocument(["page"]);
  const calls: unknown[][] = [];
  const ctx: any = vm.createContext({ document, console, Math, JSON, Promise, Map, Set, Object, Array, Number, String, toast() {}, fetch: async () => ({ json: async () => ({}) }),
    op: async (...a: unknown[]) => { calls.push(a.slice(0, 2)); return { ok: true, result: {} }; } });
  ctx.globalThis = ctx;
  vm.runInContext(src("public/morph.js"), ctx);
  vm.runInContext(/^function h\(tag[\s\S]*?\n}\n/m.exec(src("public/app.js"))![0], ctx); // app.js's own element builder
  vm.runInContext(src("public/cleanup-list.js"), ctx);
  return { L: ctx.CleanupList, Morph: ctx.Morph, page: document.getElementById("page") as El, calls };
}
/** A listed row as the scan answers it (storage-autoclean.ts), by tier. */
const KIND: Record<string, [string, string, string]> = { // kind → [section, how, cls]
  nm: ["trivial", "apply", "node_modules of an idle worktree"], wt: ["careful", "apply", "git worktree, clean and pushed"],
  work: ["dangerous", "owner", "git worktree with unique work"], clone: ["dangerous", "terminal", "git clone with unique work"], cache: ["trivial", "apply", "tool cache"],
};
const row = (k: string, path: string, bytes = G) => {
  const [section, how, cls] = KIND[k];
  const label = path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path;
  return { id: how === "terminal" ? undefined : `${k}:${path}`, section, how, kind: k, cls, label, path, bytes, age_d: 30, why: `${k} why`, safe: `${k} safe`, restore: `${k} restore` };
};
const view = (rows: any[]) => ({ trivial: rows.filter((r) => r.section === "trivial"), careful: rows.filter((r) => r.section === "careful"), dangerous: rows.filter((r) => r.section === "dangerous"), kept: [] });
const shape = (entries: any[]) => entries.map((e) => (e.group ? `${e.group.label}/ (${e.group.rows.length})` : e.row.label));

// ---- the rule ----
test("rows in 3 or more subfolders of one folder group under it; fewer stay rows; the deepest such folder wins", () => {
  const { L } = load();
  const repos = `${HOME}/projects/bt-repos`;
  const three = ["a", "b", "c"].map((n) => row("wt", `${repos}/${n}`));
  expect(shape(L.groups(three, "careful"))).toEqual(["~/projects/bt-repos/ (3)"]);
  expect(shape(L.groups(three.slice(0, 2), "careful"))).toEqual(["~/projects/bt-repos/a", "~/projects/bt-repos/b"]);
  // Each worktree's node_modules, .venv and .next: three rows in one worktree are 2 of its subfolders, so they fold under
  // the repository folder with every other worktree's, not one group per worktree.
  const deps = ["a", "b", "c", "d"].flatMap((n) => [row("nm", `${repos}/${n}/frontend/node_modules`), row("nm", `${repos}/${n}/backend/.venv`), row("nm", `${repos}/${n}/frontend/.next`)]);
  expect(shape(L.groups(deps, "trivial"))).toEqual(["~/projects/bt-repos/ (12)"]);
  // A deeper folder that qualifies keeps its rows; the folder above groups what is left only when 3 subfolders still hold some.
  const nested = [...["x", "y", "z"].map((n) => row("wt", `${repos}/${n}`)), ...["p", "q", "r"].map((n) => row("wt", `${HOME}/projects/other/${n}`)), row("wt", `${HOME}/projects/solo`)];
  expect(shape(L.groups(nested, "careful"))).toEqual(["~/projects/bt-repos/ (3)", "~/projects/other/ (3)", "~/projects/solo"]);
});

test("a home folder never groups; ~ and full paths group together; groups and rows sort by size, children too", () => {
  const { L } = load();
  const loose = ["~/.npm-a", "~/scratch", "~/notes"].map((p) => ({ ...row("cache", `${HOME}/${p.slice(2)}`) }));
  expect(shape(L.groups(loose, "trivial"))).toEqual(["~/.npm-a", "~/scratch", "~/notes"]); // under the home folder: rows
  const mixed = [row("cache", `${HOME}/.cache/a`, 2 * M), { ...row("cache", `${HOME}/.cache/b`, 3 * M), path: "~/.cache/b" }, row("cache", `${HOME}/.cache/c`, 5 * M), row("cache", "/opt/big", 9 * G)];
  const e = L.groups(mixed, "trivial");
  expect(shape(e)).toEqual(["/opt/big", "~/.cache/ (3)"]);
  expect(e[1].group.rows.map((r: any) => r.bytes)).toEqual([5 * M, 3 * M, 2 * M]);
  expect(e[1].group.bytes).toBe(10 * M);
});

// ---- the page ----
const repos = `${HOME}/projects/bt-repos`;
const FLEET = [
  ...["a", "b", "c", "d"].map((n) => row("nm", `${repos}/${n}/frontend/node_modules`, 2 * G)),
  ...["a", "b", "c"].map((n) => row("wt", `${repos}/${n}`, 10 * M)),
  row("work", `${repos}/d`, 9 * M), // unique work: Dangerous, never inside the careful group
  row("clone", `${repos}/main-clone`, 50 * M),
  row("cache", `${HOME}/.bun/install`, 3 * G),
];
function render(p: ReturnType<typeof load>, v: any) {
  const draw = () => p.Morph.children(p.page, p.L.tiers("box-1", v, draw));
  draw();
  return draw;
}
const find = (n: El, f: (e: El) => boolean): El[] => [...(f(n) ? [n] : []), ...n.children.flatMap((c) => find(c, f))];
const section = (p: ReturnType<typeof load>, tier: string) => find(p.page, (e) => e.getAttribute("data-tier") === tier)[0];
const box = (n: El, label: string) => find(n, (e) => e.tag === "input" && e.getAttribute("aria-label") === label)[0];
const groupsIn = (n: El) => find(n, (e) => e.classList.contains("cgroup")).map((g) => [g.getAttribute("data-group"), g.textContent.replace(/\s+/g, " ").trim()]);
const ticks = (p: ReturnType<typeof load>, v: any) => p.L.rowsOf(v).filter((r: any) => p.L.ticked("box-1", r)).map((r: any) => r.label);

test("a folder with rows in several tiers has a part in each; its unique work stays in Dangerous, unticked", () => {
  const p = load(), v = view(FLEET);
  render(p, v);
  expect(groupsIn(section(p, "trivial")).map((g) => g[0])).toEqual([repos]);
  expect(groupsIn(section(p, "trivial"))[0][1]).toContain("4 items: 4 node_modules of an idle worktree");
  expect(groupsIn(section(p, "careful")).map((g) => g[0])).toEqual([repos]);
  expect(groupsIn(section(p, "careful"))[0][1]).toContain("3 items: 3 git worktree, clean and pushed");
  // Dangerous holds 2 rows under the folder: too few to group, so each shows on its own, unticked.
  const dang = section(p, "dangerous");
  expect(groupsIn(dang)).toEqual([]);
  expect(find(dang, (e) => e.tag === "tr" && !!e.getAttribute("data-id")).map((r) => r.getAttribute("data-id"))).toEqual([`work:${repos}/d`]);
  expect(box(dang, "clean ~/projects/bt-repos/d").checked).toBe(false);
  // Trivial ticked on load, the group's tick with it; Careful not.
  expect(box(section(p, "trivial"), "clean all under ~/projects/bt-repos").checked).toBe(true);
  expect(box(section(p, "careful"), "clean all under ~/projects/bt-repos").checked).toBe(false);
  expect(ticks(p, v)).toEqual([...["a", "b", "c", "d"].map((n) => `~/projects/bt-repos/${n}/frontend/node_modules`), "~/.bun/install"]);
});

test("a group's tick is tri-state: one child unticked makes it mixed, ticking it ticks every child, unticking clears them", () => {
  const p = load(), v = view(FLEET);
  render(p, v);
  const tri = () => box(section(p, "careful"), "clean all under ~/projects/bt-repos");
  const toggle = () => find(section(p, "careful"), (e) => e.classList.contains("cgtoggle"))[0];
  expect(box(section(p, "careful"), "clean ~/projects/bt-repos/a")).toBeUndefined(); // closed: children not drawn
  toggle().dispatch("click");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  tri().dispatch("change", { target: { checked: true } });
  expect([tri().checked, !!tri().indeterminate]).toEqual([true, false]);
  expect(["a", "b", "c"].map((n) => box(section(p, "careful"), `clean ~/projects/bt-repos/${n}`).checked)).toEqual([true, true, true]);
  box(section(p, "careful"), "clean ~/projects/bt-repos/b").dispatch("change", { target: { checked: false } });
  expect([tri().checked, !!tri().indeterminate]).toEqual([false, true]);
  tri().dispatch("change", { target: { checked: true } }); // a click on a mixed box ticks it
  expect(["a", "b", "c"].map((n) => box(section(p, "careful"), `clean ~/projects/bt-repos/${n}`).checked)).toEqual([true, true, true]);
  tri().dispatch("change", { target: { checked: false } });
  expect([tri().checked, !!tri().indeterminate]).toEqual([false, false]);
  expect(ticks(p, v).filter((l: string) => !l.includes("node_modules") && !l.includes(".bun"))).toEqual([]);
});

test("Apply sends exactly the children that are ticked, and the dangerous row only to the owner's cards", async () => {
  const p = load(), v = view(FLEET);
  const draw = render(p, v);
  box(section(p, "careful"), "clean all under ~/projects/bt-repos").dispatch("change", { target: { checked: true } });
  find(section(p, "careful"), (e) => e.classList.contains("cgtoggle"))[0].dispatch("click");
  box(section(p, "careful"), "clean ~/projects/bt-repos/c").dispatch("change", { target: { checked: false } });
  find(section(p, "trivial"), (e) => e.classList.contains("cgtoggle"))[0].dispatch("click");
  box(section(p, "trivial"), "clean ~/projects/bt-repos/a/frontend/node_modules").dispatch("change", { target: { checked: false } });
  await p.L.apply("box-1", v, draw);
  expect(p.calls).toEqual([["storage.apply", { machine: "box-1", items: [
    ...["b", "c", "d"].map((n) => `nm:${repos}/${n}/frontend/node_modules`), `cache:${HOME}/.bun/install`, `wt:${repos}/a`, `wt:${repos}/b`] }]]);
  expect(p.L.summary("box-1", v).owner.n).toBe(0); // the dangerous row was never ticked by a group
});

test("a refresh patches in place: the group row, its open state, its mixed tick and the ticks all survive", () => {
  const p = load(), v = view(FLEET);
  const draw = render(p, v);
  const careful = () => section(p, "careful");
  const groupRow = () => find(careful(), (e) => e.classList.contains("cgroup"))[0];
  const before = groupRow();
  find(careful(), (e) => e.classList.contains("cgtoggle"))[0].dispatch("click");
  box(careful(), "clean ~/projects/bt-repos/a").dispatch("change", { target: { checked: true } });
  const tri = box(careful(), "clean all under ~/projects/bt-repos");
  expect(!!tri.indeterminate).toBe(true);
  draw(); // the next read of the same listing (a fresh build, patched in)
  draw();
  expect(groupRow()).toBe(before);
  expect(box(careful(), "clean all under ~/projects/bt-repos")).toBe(tri);
  expect(!!tri.indeterminate).toBe(true);
  expect(["a", "b", "c"].map((n) => box(careful(), `clean ~/projects/bt-repos/${n}`).checked)).toEqual([true, false, false]);
  // The scan lists one more worktree: the same group row, now with 4 children.
  const more = view([...FLEET, row("wt", `${repos}/e`, 10 * M)]);
  p.Morph.children(p.page, p.L.tiers("box-1", more, draw));
  expect(groupRow()).toBe(before);
  expect(groupRow().textContent).toContain("4 items");
  expect(find(careful(), (e) => e.classList.contains("cgchild")).map((r) => r.children[1].childNodes[0].textContent)).toEqual(["a", "b", "c", "e"]); // named under the folder
});
