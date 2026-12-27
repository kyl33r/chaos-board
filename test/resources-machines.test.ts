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

async function renderPage(search: string, stored: string | null = null, c = compute()) {
  const only: (string[] | null)[] = [];
  const store = new Map(stored ? [["chaos.resources.machine", stored]] : []);
  const location = { search, href: `http://board.test/fleet/resources${search}`, hash: "" };
  const body = { "/api/compute": c, "/api/runs": runs(), "/api/procs": procs() } as Record<string, unknown>;
  const ctx: any = vm.createContext({
    h: (t: string, a: Record<string, any> = {}, ...k: any[]) => el(t, a ?? {}, k), location, URL, URLSearchParams, JSON, Math, Date, Number, String, Object, Array, Set, Map, Promise, console,
    history: { state: null, replaceState: (_s: unknown, _t: string, u: URL) => { location.search = u.search; location.href = String(u); } },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
    fetch: async (u: string) => ({ ok: true, json: async () => body[u.split("?")[0]] }),
    setInterval: () => 0, clearInterval: () => {}, toast: () => {}, op: async () => ({ ok: false }), openDetails: () => {},
    Filter: { view: (_: string, rows: { id: string }[]) => ({ visible: rows.map((r) => r.id) }), subscribe: () => () => {} },
    Procs: { mount: () => {}, unmount: () => {}, only: (n: string[] | null) => only.push(n), open: () => {} },
    ProbeTimes: { block: () => null }, Jump: { register: () => {} }, document: { createElementNS: () => el("svg") },
  });
  ctx.globalThis = ctx;
  for (const f of ["fleet-health.js", "machines.js", "pages/compute.js"]) vm.runInContext(readFileSync(`${root}/public/${f}`, "utf8"), ctx, { filename: f });
  const page = el("main");
  ctx.Pages.compute.mount(page);
  for (let i = 0; i < 10 && !all(page, cls("machine")).length; i++) await new Promise((r) => setTimeout(r, 5));
  return { page, only, store, location };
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
  const below = page.kids[0].kids.filter((n) => !cls("cbar")(n)).map(text).join(" "); // the top bar's pills name every machine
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
  expect(r.store.get("chaos.resources.machine")).toBe("nas");
  expect(cards(r.page)).toEqual(["nas"]);
});

test("one top bar holds the machine pills, the resource pills and the actions; cards repeat none of them", async () => {
  const { page } = await renderPage("");
  const bar = all(page, cls("cbar"));
  expect(bar).toHaveLength(1);
  const ops = (n: El) => all(n, (x) => x.tag === "button").map((b) => b.attrs["data-op"]);
  expect(ops(bar[0])).toEqual(expect.arrayContaining(["compute", "resources.storage.candidates", "storage.scan"]));
  for (const c of all(page, cls("machine"))) expect(ops(c).filter((o) => o !== "ui:display")).toEqual([]);
});

test("a pending request keeps its apply line and Copy on the machine's card", async () => {
  const c = compute();
  c.hosts[2].cleans = [{ id: 9, kind: "storage", verb: "clean", title: "Clean 2 worktrees", by: "web-ui", reason: "free disk", expired: false, apply: "chaos storage clean apply 9", lines: [] }];
  const { page } = await renderPage("?m=gpu-box", null, c);
  const row = all(page, cls("cclean"))[0];
  expect(text(row)).toContain("the owner applies, at a terminal: chaos storage clean apply 9");
  expect(all(row, (n) => n.attrs["data-op"] === "ui:copy-text").map(text)).toEqual(["Copy"]);
});
