// The Resources page's machines (public/machines.js, public/pages/compute.js): every source's spelling of a
// machine folds into one card, a machine's services render as chips with no raw process rows, and selecting a
// machine filters every section to it. The page script runs for real against the fictional fleet in
// scripts/media/resources-world.ts, on a stand-in for the DOM helpers.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import "../public/machines.js";
import { compute, procs, runs } from "../scripts/media/resources-world";
import { machineProcs, serviceSpec } from "../procs";
import { probeOnlyHost } from "../compute";
import { DEFAULTS } from "../defaults";

const M = (globalThis as any).Machines;
const root = `${import.meta.dir}/..`;
const names = (o: Record<string, string[]>) => new Map(Object.entries(o).map(([k, v]) => [k, new Set(v)]));

test("aliases collapse to one machine: local words, domains, a name holding another's words, configured aliases", () => {
  const key = M.resolver(names({ "studio-mac": ["fleetq"], localhost: ["runs"], "studio-mac.lan": ["poller"], relay: ["fleetq"], "lab-relay": ["poller"], "x-relay": ["runs"], vault: ["poller"], "store-7": ["poller"] }),
    { here: "studio-mac", aliases: { vault: "store-7" }, localNames: DEFAULTS.localNames });
  expect(["studio-mac", "localhost", "studio-mac.lan", "This Mac"].map(key)).toEqual(["studio-mac", "studio-mac", "studio-mac", "studio-mac"]);
  expect(["relay", "lab-relay", "x-relay"].map(key)).toEqual(["relay", "relay", "relay"]);
  expect(key("vault")).toBe("store-7");
});

test("names one source lists apart stay apart, and an ambiguous name folds into neither", () => {
  const key = M.resolver(names({ build: ["fleetq"], "build-2": ["fleetq"], gpu: ["poller"], box: ["poller"], "gpu-box": ["fleetq"] }), {});
  expect(key("build-2")).toBe("build-2"); // two fleetq hosts are two machines
  expect(key("gpu-box")).toBe("gpu-box"); // holds both "gpu" and "box": no guess
  expect(key("gpu")).toBe("gpu");
});

test("the fictional fleet folds seven spellings into four machines, keyed by fleetq's name", () => {
  const ms = M.merge(compute(), runs());
  expect(ms.map((m: any) => [m.key, m.names])).toEqual([["build-mac", ["localhost"]], ["build-1", ["ci-build-1"]], ["gpu-box", []], ["nas", []]]);
  const b1 = ms[1];
  expect(b1.facts.memory).toEqual({ value: { available: 24 * 2 ** 30, total: 64 * 2 ** 30, pressure: "normal" }, src: "process poller" }); // from the poller's row
  expect(b1.facts.slots.value).toEqual({ active: 3, slots: 4 }); // from fleetq's row
  expect(b1.heavy.map((x: any) => x.pid)).toEqual([7311, 7402]);
  expect(ms[3].fleetq).toBeNull(); // nas: not in fleetq, still has its facts
  expect(ms[3].facts.disk.value.free).toBe(2100 * 2 ** 30);
});

test("a new service kind plugs in without a new section", () => {
  const off = M.registerKind("test-kind", (m: any) => (m.key === "nas" ? [{ kind: "test-kind", name: "disk scrubber", state: "degraded", metric: "2 errors", src: "test", detail: [] }] : []));
  try {
    const nas = M.merge(compute(), runs()).find((m: any) => m.key === "nas");
    expect(nas.services.map((s: any) => `${s.name}:${s.state}`)).toEqual(["ssh probe:up", "backup sync:up", "disk scrubber:degraded"]);
  } finally { off(); }
  expect(M.kinds()).not.toContain("test-kind");
});

test("compute.services: a service shows where it runs, and as down where its label expects it and nothing matches", () => {
  const n = (pid: number, cmd: string, cpu: number) => ({ pid, cmd, cpu, mem_bytes: 2 ** 20, elapsed_s: 600, children: [] }) as any;
  const vs = [
    { host: "studio-mac", local: true, reachable: true, error: null, at: 1, roots: [n(1, "/usr/bin/caffeinate -i", 0), n(2, "node tile-render.js", 40)] },
    { host: "gpu-box", local: false, reachable: true, error: null, at: 1, roots: [n(3, "python3 train.py", 90)] },
  ];
  const specs = [{ label: "tile renderer@gpu-box", pattern: "tile-render" }, { label: "keep-awake ticker", pattern: "caffeinate" }];
  expect(serviceSpec("tile renderer@gpu-box, nas")).toEqual({ name: "tile renderer", on: ["gpu-box", "nas"] });
  const out = machineProcs(vs, specs);
  expect(out.map((m) => [m.host, m.processes, m.services.map((x) => `${x.name}:${x.count}${x.expected ? ":expected" : ""}`)])).toEqual([
    ["studio-mac", 2, ["tile renderer:1", "keep-awake ticker:1"]],
    ["gpu-box", 1, ["tile renderer:0:expected"]],
  ]);
});

test("a machine only the poller reads becomes a probe host with the poller's memory, and no slots", () => {
  const mem = compute().hosts[4].mem;
  const h = probeOnlyHost("nas", { host: "nas", local: false, reachable: false, error: "ssh did not answer", at: null, processes: 0, services: [] }, mem);
  expect([h.role, h.runners.slots, h.memory.available_bytes, h.probe]).toEqual(["probe", 0, 5 * 2 ** 30, { ok: false, error: "ssh did not answer" }]);
});

// ---- the page, rendered ----
interface El { tag: string; attrs: Record<string, any>; kids: El[]; text?: string; replaceChildren(...k: any[]): void; append(...k: any[]): void }
const el = (tag: string, attrs: Record<string, any> = {}, kids: any[] = []): El => ({
  tag, attrs, kids: kids.flat(Infinity).filter((k) => k != null && k !== false).map((k) => (typeof k === "object" ? k : { tag: "#text", attrs: {}, kids: [], text: String(k) })),
  replaceChildren(...k) { this.kids = el("x", {}, k).kids; }, append(...k) { this.kids.push(...el("x", {}, k).kids); },
});
const walk = (n: El, f: (n: El) => void) => { f(n); for (const k of n.kids) walk(k, f); };
const all = (n: El, p: (n: El) => boolean) => { const out: El[] = []; walk(n, (x) => { if (p(x)) out.push(x); }); return out; };
const cls = (c: string) => (n: El) => String(n.attrs.class ?? "").split(" ").includes(c);
const text = (n: El): string => n.text ?? n.kids.map(text).join("");

async function renderPage(search: string, stored: string | null = null, c = compute(), opFn: (...a: unknown[]) => Promise<unknown> = async () => ({ ok: false })) {
  const only: (string[] | null)[] = [];
  const settings: Record<string, unknown> = { "page.resources.machine": stored ?? "" }; // PageState's values (public/uistate.js)
  const location = { search, href: `http://board.test/fleet/resources${search}`, hash: "" };
  const body = { "/api/compute": c, "/api/runs": runs(), "/api/procs": procs(), "/api/storage/cleanup": (c as any).__ready ?? { trivial: [], careful: [], dangerous: [], kept: [] } } as Record<string, unknown>;
  const ctx: any = vm.createContext({
    h: (t: string, a: Record<string, any> = {}, ...k: any[]) => el(t, a ?? {}, k), location, URL, URLSearchParams, JSON, Math, Date, Number, String, Object, Array, Set, Map, Promise, console,
    history: { state: null, replaceState: (_s: unknown, _t: string, u: URL) => { location.search = u.search; location.href = String(u); } },
    SETTINGS: settings, PageState: { set: async (k: string, v: unknown) => { settings[k] = v; return { ok: true, value: v }; } },
    fetch: async (u: string) => ({ ok: true, json: async () => body[u.split("?")[0]] }),
    setInterval: () => 0, clearInterval: () => {}, toast: () => {}, op: opFn, openDetails: () => {},
    Filter: { view: (_: string, rows: { id: string }[]) => ({ visible: rows.map((r) => r.id) }), subscribe: () => () => {} },
    Procs: { mount: () => {}, unmount: () => {}, only: (n: string[] | null) => only.push(n), open: () => {} },
    ProbeTimes: { block: () => null }, Jump: { register: () => {} }, document: { createElementNS: () => el("svg") },
  });
  ctx.globalThis = ctx;
  for (const f of ["fleet-health.js", "machines.js", "cleanup-list.js", "pages/compute.js"]) vm.runInContext(readFileSync(`${root}/public/${f}`, "utf8"), ctx, { filename: f });
  const page = el("main");
  ctx.Pages.compute.mount(page);
  for (let i = 0; i < 10 && !all(page, cls("machine")).length; i++) await new Promise((r) => setTimeout(r, 5));
  return { page, only, settings, location };
}
const cards = (page: El) => all(page, cls("machine")).map((c) => c.attrs["data-machine"]);

test("a machine with 5 services renders 5 chips and no raw process rows by default", async () => {
  const { page } = await renderPage("");
  const mac = all(page, cls("machine")).find((c) => c.attrs["data-machine"] === "build-mac")!;
  expect(all(mac, cls("svc-chip")).map(text)).toEqual(["● fleetq daemon 1 queued", "● local probe 12 s ago", "● board server up 3.2 h", "● tile renderer 42% CPU", "● keep-awake ticker 0% CPU"]);
  expect(all(page, (n) => n.tag === "tr" && ("data-heavy" in n.attrs || "data-pid" in n.attrs))).toEqual([]);
  const b1 = all(page, cls("machine")).find((c) => c.attrs["data-machine"] === "build-1")!;
  expect(all(b1, cls("heavy-row")).map((d) => text(d.kids[0]))).toEqual(["⚠ 2 heavy processes outside fleetq"]); // one count row, folded
});

test("All shows every machine once, aliases folded", async () => {
  const { page, only } = await renderPage("");
  expect(cards(page)).toEqual(["build-mac", "build-1", "gpu-box", "nas"]);
  expect(only.at(-1)).toBeNull();
});

test("selecting one machine filters every section to it: cards, services, runs, heavy rows, processes", async () => {
  const { page, only } = await renderPage("?m=build-1");
  expect(cards(page)).toEqual(["build-1"]);
  expect(all(page, cls("overview"))).toEqual([]);
  expect(all(page, (n) => n.tag === "tr" && "data-run" in n.attrs).map((r) => r.attrs["data-machine"])).toEqual(["build-1"]);
  const below = page.kids.find(cls("ccards"))!.kids.filter((n) => !cls("cbar")(n)).map(text).join(" "); // the top bar's pills name every machine
  expect(below).not.toContain("nas");
  expect(below).not.toContain("gpu-box");
  expect(below).toContain("build-1");
  expect(only.at(-1)).toEqual(["build-1", "ci-build-1"]); // the process section gets every spelling of the selection
});

test("the selection is in the URL, a spelling selects its machine, the old ?dev= still works, and the viewer's last pick is remembered", async () => {
  expect(cards((await renderPage("?m=ci-build-1")).page)).toEqual(["build-1"]);
  expect(cards((await renderPage("?dev=nas")).page)).toEqual(["nas"]);
  expect(cards((await renderPage("", "gpu-box")).page)).toEqual(["gpu-box"]);
  expect(cards((await renderPage("?m=", "gpu-box")).page)).toHaveLength(4); // ?m= with no value is All
  const r = await renderPage("");
  const pill = all(r.page, (n) => n.attrs["data-machine"] === "nas" && n.tag === "button")[0];
  pill.attrs.onclick();
  expect(r.location.search).toBe("?m=nas");
  expect(r.settings["page.resources.machine"]).toBe("nas");
  expect(cards(r.page)).toEqual(["nas"]);
});

test("one top bar holds the machine pills, the resource pills and the actions; cards repeat none of them", async () => {
  const { page } = await renderPage("");
  const bar = all(page, cls("cbar"));
  expect(bar).toHaveLength(1);
  const ops = (n: El) => all(n, (x) => x.tag === "button").map((b) => b.attrs["data-op"]);
  expect(ops(bar[0])).toEqual(expect.arrayContaining(["compute", "storage.find", "storage.scan"]));
  for (const c of all(page, cls("machine"))) expect(ops(c).filter((o) => o !== "ui:display")).toEqual([]);
});

// ---- cleanup: the bar's primary action, what is at stake, and every state in words ----
test("every cleanup state renders its own label, not only a colour", () => {
  const G = 2 ** 30, now = 1_000_000;
  const m = (c: any) => ({ cleanup: { state: "idle", id: null, grant: null, covered: false, audit: null, ...c } });
  const label = (c: any, ui: any = {}) => M.cleanupState(m(c), ui, now).label;
  expect(label({})).toBe("idle");
  expect(label({}, { finding: true })).toBe("finding…");
  expect(label({}, { picked: { n: 3, bytes: 12 * G } })).toBe("3 picked, 12.0 GB");
  expect(label({}, { filing: true, picked: { n: 3, bytes: 12 * G } })).toBe("filing the request…");
  expect(label({ state: "waiting", id: 12, apply: "board storage clean --request 12 --apply" })).toBe("request #12 filed, waiting for you");
  expect(label({ state: "applying", id: 12 })).toBe("applying request #12…");
  expect(label({ state: "applied", id: 12, freed: 18 * G })).toBe("applied, freed 18.0 GB (df)");
  expect(label({ state: "refused", id: 12, why: "fleetq: in use" })).toBe("refused (fleetq: in use)");
  expect(label({ state: "expired", id: 9 })).toBe("request #9 expired (the next scan files a new one)");
  const waiting = M.cleanupState(m({ state: "waiting", id: 12, apply: "board storage clean --request 12 --apply" }), {}, now);
  expect([waiting.line, waiting.who]).toEqual(["board storage clean --request 12 --apply", "you apply it, at a terminal"]);
  const covered = M.cleanupState(m({ state: "waiting", id: 12, apply: "x", covered: true, grant: { id: 3, name: "nightly-scratch", by: "the owner" } }), {}, now);
  expect(covered.who).toStartWith("covered by grant nightly-scratch, I can apply it");
  expect(M.cleanupState(m({ audit: { bytes: 6 * G, at: now - 3600 } }), {}, now).audit).toEqual({ bytes: 6 * G, age_s: 3600 });
});

test("the bar: Scan now is a secondary button with what is at stake (the scan runs by itself); each machine pill shows reclaimable space and its disk state in words", async () => {
  const { page } = await renderPage("");
  const bar = all(page, cls("cbar"))[0];
  const find = all(bar, (n) => n.attrs.id === "cleanup-find")[0];
  expect(find.attrs.class).toBe("secondary");
  expect(text(find)).toBe("Scan nowreclaimable 134 GB · 3d ago");
  const pill = (k: string) => text(all(bar, (n) => n.tag === "button" && n.attrs["data-machine"] === k)[0]);
  expect(pill("build-1")).toContain("disk okreclaimable 64.0 GB");
  expect(pill("gpu-box")).toContain("disk low");
  for (const b of all(bar, (n) => n.tag === "button")) expect(b.attrs.class === "primary" ? b.attrs.id : null).toBeOneOf([null, "cleanup-apply"]);
});

test("the bar says what auto-clean did on each machine and links its cleanup page; no request step shows", async () => {
  const c = compute();
  const now = Math.floor(Date.now() / 1000);
  (c as any).autoclean = { on: true, every_h: 6, machines: [{ host: "build-1", scanning: false, age_s: 7200, next_at: now + 4 * 3600, last: { ok: true, tiers: { trivial: { n: 4, bytes: 0 }, careful: { n: 1, bytes: 0 }, dangerous: { n: 3, bytes: 0 } }, cleaned: { line: "cleaned 31.0 GB on build-1: 214 fleetq workspaces cleaned" } }, auto: { on: true, job_d: 2, age_d: 7, caches: [] } }] };
  const { page } = await renderPage("", null, c);
  const rows = all(page, cls("cstaterow"));
  expect(rows.map((r) => [r.attrs["data-machine"], r.attrs["data-state"]])).toEqual([["build-1", "idle"]]);
  expect(text(rows[0])).toMatch(/^build-1 · cleaned 31.0 GB · 4 trivial, 1 careful, 3 dangerous · 2.0h ago · next scan in 4.0h Cleanup page$/);
  expect(all(rows[0], (n) => n.tag === "a")[0].attrs.href).toBe("/work/compute/ci-build-1/cleanup"); // the name the storage reads know it by
  expect(text(page)).not.toContain("request #12");
  const one = await renderPage("?m=nas");
  expect(all(one.page, cls("cstaterow")).map(text)).toEqual(["nas · last audit 26.0h ago Cleanup page"]);
});

test("the three bar actions say what they do: labels, tooltips, the last measure's age and a progress line while it runs", async () => {
  const c = compute();
  const nas = c.hosts.find((x: any) => x.name === "nas")!;
  nas.storage!.scan = { ok: true, age_s: 7200, took_ms: 90_000 } as any;
  let finish = (_: unknown) => {};
  const { page } = await renderPage("?m=nas", null, c, () => new Promise((r) => { finish = r; }));
  const btn = (id: string) => all(all(page, cls("cbar"))[0], (n) => n.attrs.id === id)[0];
  expect([btn("cleanup-find"), btn("measure-folders"), btn("refresh-status")].map((b) => [text(b).replace(/reclaimable.*/, ""), b.attrs.title])).toEqual([
    ["Scan now", "scans again now (it also scans by itself every few hours); it lists what is safe to clean, Apply cleans what is ticked"],
    ["Measure folders", "walks the disk to find the biggest folders on nas; can take minutes; shows where space goes, does NOT decide what is removable"],
    ["Refresh status", "re-reads fleetq and probes the machines now; seconds; the page also refreshes on its own"],
  ]);
  expect(all(page, cls("cscanage")).map(text)).toEqual(["last 2.0h ago"]);
  expect(all(page, cls("cprogress"))).toHaveLength(0);
  btn("measure-folders").attrs.onclick();
  expect(text(btn("measure-folders"))).toBe("Measuring…");
  expect(all(page, cls("cprogress")).map(text)).toEqual(["Measuring folders on nas: 0s so far; a disk walk can take minutes"]);
  finish({ ok: false });
});

test("cleanup by danger tier: trivial ticked on load, careful and dangerous not; Select all per tier, per machine and across machines; Apply sends exactly what is ticked", async () => {
  const G = 2 ** 30;
  const c: any = compute();
  const t = (n: number, bytes = 0) => ({ n, bytes });
  c.autoclean = { on: true, every_h: 6, machines: [{ host: "ci-build-1", scanning: false, age_s: 600, next_at: null, last: { ok: true, tiers: { trivial: t(2), careful: t(1), dangerous: t(2) }, cleaned: null }, auto: { on: false, why: "storage.autoclean is off", line: "" } }] };
  const row = (id: string | undefined, section: string, kind: string, how: string, label: string, bytes: number) => ({ id, section, kind, how, cls: kind, label, path: `/w/${label}`, bytes, age_d: 4, why: "idle 4 d", safe: `${kind} safe`, restore: `${kind} restore` });
  c.__ready = { trivial: [row("fq:jobs/a", "trivial", "fq-job", "apply", "jobs-a", 2 * G), row("cache:caches:bun", "trivial", "cache", "apply", "bun", G)],
    careful: [row("wt:/w/wt-pushed", "careful", "worktree-pushed", "apply", "wt-pushed", 4 * G)],
    dangerous: [row("own:/w/wt-work", "dangerous", "worktree-work", "owner", "wt-work", 8 * G), row(undefined, "dangerous", "clone-work", "terminal", "clone", 16 * G)], kept: [] };
  const calls: unknown[] = [];
  const { page } = await renderPage("?m=build-1", null, c, async (...a) => { calls.push(a.slice(0, 2)); return { ok: true, result: {} }; });
  const btn = () => all(page, (n) => n.attrs.id === "cleanup-apply")[0];
  const box = (label: string) => all(page, (n) => n.tag === "input" && n.attrs["aria-label"] === label)[0];
  // Trivial first, each tier its own section; the trivial rows ticked, the rest not; a terminal-only row can't be ticked.
  expect(all(page, cls("ctiersect")).map((n) => n.attrs["data-tier"])).toEqual(["trivial", "careful", "dangerous"]);
  expect(text(btn())).toBe("Apply (2, 3.0G)");
  expect(["clean jobs-a", "clean bun", "clean wt-pushed", "clean wt-work", "clean clone"].map((l) => box(l).attrs.checked)).toEqual([true, true, false, false, false]);
  expect(box("clean clone").attrs.disabled).toBe("");
  // Each row says why it is safe and what Restore brings back.
  expect(text(all(page, (n) => n.tag === "tr" && n.attrs["data-id"] === "wt:/w/wt-pushed")[0])).toContain("worktree-pushed restore");
  box("Select all careful").attrs.onchange({ target: { checked: true } });
  expect(text(btn())).toBe("Apply (3, 7.0G)");
  box("clean jobs-a").attrs.onchange({ target: { checked: false } });
  expect(text(btn())).toBe("Apply (2, 5.0G)");
  box("Select all on build-1").attrs.onchange({ target: { checked: false } });
  expect(text(btn())).toBe("Apply (0, 0)");
  box("Select all on build-1").attrs.onchange({ target: { checked: true } });
  expect(text(btn())).toBe("Apply (4, 15.0G)"); // every row it can tick; the clone stays the terminal's
  box("clean wt-work").attrs.onchange({ target: { checked: false } });
  await btn().attrs.onclick();
  expect(calls).toEqual([["storage.apply", { machine: "ci-build-1", items: ["fq:jobs/a", "cache:caches:bun", "wt:/w/wt-pushed"] }]]);
});

