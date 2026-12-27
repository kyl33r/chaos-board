// A fictional fleet for the Resources page (the Skyline demo's machines), served in place of /api/compute,
// /api/runs and /api/procs by the media capture and read by the page tests. Four machines spelled seven ways:
// the coordinator "build-mac" (also "localhost" in a run), the fleetq runner "build-1" that the poller reaches
// as "ci-build-1", the fleetq runner "gpu-box", and "nas" that fleetq does not manage. Nothing here is real.
const G = 2 ** 30, MIN = 60;

export const NOW = Date.UTC(2026, 11, 28, 9, 30);
const S = Math.floor(NOW / 1000);

const read = (kind: string, host: string, ok = true, error: string | null = null, ago = 12) =>
  ({ kind, host, at: NOW - ago * 1000, ok, error, cadence_s: kind === "process" ? 30 : 5, why: kind === "process" ? "a Compute page is open" : "each Compute page poll", next_at: NOW + 18_000 });

function storage(total: number, free: number, level = "ok") {
  return {
    level, main: { label: "/", kind: "volume", total: total * G, free: free * G, free_pct: Math.round((free / total) * 1000) / 10 },
    volumes: [{ mount: "/", fs: "apfs", size: total * G, used: (total - free) * G, free: free * G, pct: Math.round(((total - free) / total) * 100), container: null }],
    containers: [], swap: { used: 1 * G, total: 4 * G },
    trend: { points: [0, 1, 2, 3, 4].map((i) => ({ at: NOW - (4 - i) * 3600_000, free: (free + 4 - i) * G })), rate_per_h: -1 * G, full_in_s: level === "ok" ? null : 9 * 3600 },
    scan: null, suggestions: [], fleetq: null,
  };
}
const memStats = (total: number, avail: number, level = "normal") => ({
  platform: "darwin", total: total * G, available: avail * G, available_def: "free + inactive", free: 2 * G, active: (total - avail) * G, inactive: (avail - 2) * G,
  inactive_file: null, wired: 3 * G, compressed: 1 * G, pressure: { level, detail: null },
});
const mem = (total: number, avail: number, top: [string, number][], level = "normal") => ({
  stats: memStats(total, avail, level), method: "footprint", method_note: "phys_footprint from top",
  top: top.map(([exe, gb], i) => ({ pid: 4100 + i, exe, bytes: gb * G, method: "footprint", owner: i === 0 ? "#12" : null, untracked_heavy: false, kill: null })),
});
const alloc = { storage: null, memory: null, cpu: null, gpu: null };

function host(o: any) {
  return {
    role: "runner", runners: { active: 0, slots: 0, heavy_active: 0, heavy_slots: 0, queued_here: 0 },
    load: { l1: null, l5: null, l15: null, cores: null },
    memory: { mode: null, free_bytes: null, reserved_bytes: null, cap_bytes: null, available_bytes: null, physical_bytes: null, pressure: null },
    disk: { free_bytes: null, high_water_bytes: null, min_free_bytes: null, needs_disk: false },
    probe: { ok: true, error: null }, jobs: [], queue: [], procs: { list: [], at: NOW, error: null, source: "ssh" },
    mem: null, storage: null, gpu: null, cleans: [], last: {}, alloc, identities: [], reads: [], alerts: [], ...o,
  };
}
const job = (id: string, repo: string, check: string, pane: string, age: number, mem: number) =>
  ({ id, repo, check, label: null, pane, heavy: false, priority: "normal", age_s: age, memory_bytes: mem * G, pane_tags: [], started_at: S - age });
/** A machine's cleanup summary (storage-clean.ts cleanupView): the newest request's state and the last audit. */
const cleanup = (o: any = {}) => ({ state: "idle", id: null, at: null, by: null, apply: null, freed: null, removed: null, why: null, grant: null, covered: false, audit: null, ...o });
const svc = (name: string, count: number, cpu: number, gb: number, up: number, expected = false) =>
  ({ name, expected, count, cpu, mem_bytes: gb * G, elapsed_s: count ? up : null, pids: count ? [3001] : [] });
const machine = (h: string, local: boolean, processes: number, services: any[], reachable = true, error: string | null = null) =>
  ({ host: h, local, reachable, error, at: NOW - 12_000, processes, services });

/** /api/compute. `legacy` drops what this change adds (probe-only machines, the poller's view, here and aliases). */
export function compute(o: { legacy?: boolean } = {}) {
  const hosts: any[] = [
    host({
      name: "build-mac", role: "coordinator", runners: { active: 5, slots: 10, heavy_active: 0, heavy_slots: 0, queued_here: 1 },
      load: { l1: 4.2, l5: 3.8, l15: 3.1, cores: 12 },
      memory: { mode: "admission", free_bytes: 11 * G, reserved_bytes: 6 * G, cap_bytes: null, available_bytes: 11 * G, physical_bytes: 32 * G, pressure: null },
      disk: { free_bytes: 212 * G, high_water_bytes: null, min_free_bytes: null, needs_disk: false },
      procs: { list: [{ comm: "node", cpu: 88, age_s: 3600 }, { comm: "chromium", cpu: 31, age_s: 900 }], at: NOW, error: null, source: "ps" },
      queue: [job("0a9b8c7d", "skyline-api", "loadtest", "push-alerts", 8 * MIN, 8)],
      mem: mem(32, 11, [["node", 3.1], ["chromium", 1.8]]), storage: storage(460, 212), reads: [read("fleetq", "build-mac", true, null, 3), read("health", "build-mac", true, null, 3), read("process", "build-mac")],
      cleanup: cleanup({ state: "expired", id: 9, at: S - 3 * 86400, by: "web-ui", audit: { bytes: 23 * G, at: S - 3 * 86400 } }),
      machine: machine("build-mac", true, 412, [svc("tile renderer", 1, 42, 1.2, 5 * 3600), svc("keep-awake ticker", 1, 0, 0.01, 26 * 3600, true)]),
    }),
    host({
      name: "build-1", runners: { active: 3, slots: 4, heavy_active: 1, heavy_slots: 1, queued_here: 0 },
      load: { l1: 7.8, l5: 7.1, l15: 6.4, cores: 16 },
      memory: { mode: "admission", free_bytes: 21 * G, reserved_bytes: 27 * G, cap_bytes: 48 * G, available_bytes: 24 * G, physical_bytes: 64 * G, pressure: "normal" },
      disk: { free_bytes: 180 * G, high_water_bytes: 40 * G, min_free_bytes: null, needs_disk: false },
      jobs: [job("a1b2c3d4", "skyline-web", "e2e", "web-ui", 14 * MIN, 3), job("b2c3d4e5", "skyline-api", "test", "forecast-api", 6 * MIN, 2), job("c3d4e5f6", "skyline-ios", "build", "ios-app", 22 * MIN, 5)],
      reads: [read("health", "build-1", true, null, 40)], machine: null,
      cleanup: cleanup({ state: "waiting", id: 12, at: S - 20 * MIN, by: "forecast-api", apply: "board storage clean --request 12 --apply", grant: { id: 3, name: "nightly-scratch", by: "the owner" }, covered: true, audit: { bytes: 64 * G, at: S - 25 * MIN } }),
    }),
    host({
      name: "gpu-box", runners: { active: 0, slots: 2, heavy_active: 0, heavy_slots: 2, queued_here: 0 },
      load: { l1: 0.4, l5: 0.5, l15: 0.6, cores: 32 },
      memory: { mode: "admission", free_bytes: 88 * G, reserved_bytes: 0, cap_bytes: 96 * G, available_bytes: 90 * G, physical_bytes: 128 * G, pressure: "normal" },
      disk: { free_bytes: 31 * G, high_water_bytes: null, min_free_bytes: null, needs_disk: false },
      mem: mem(128, 90, [["python3", 6.4]]), storage: storage(500, 31, "warn"), alerts: ["storage-warn"],
      cleanup: cleanup({ state: "applied", id: 11, at: S - 2 * 3600, by: "the owner", freed: 18 * G, removed: 7, audit: { bytes: 41 * G, at: S - 3 * 3600 } }),
      gpu: { source: "nvidia-smi", note: "nvidia-smi", devices: [{ name: "RTX 6000", util_pct: 12, mem_used: 4 * G, mem_total: 48 * G }], procs: [] },
      reads: [read("health", "gpu-box", true, null, 40), read("process", "gpu-box")],
      machine: machine("gpu-box", false, 188, [svc("tile renderer", 0, 0, 0, 0, true)]),
    }),
    // What only the poller reads: build-1 under its ssh name, and a machine fleetq does not manage.
    host({
      name: "ci-build-1", role: "probe", runners: { active: 0, slots: 0, heavy_active: 0, heavy_slots: 0, queued_here: 0 },
      memory: { mode: null, free_bytes: 2 * G, reserved_bytes: null, cap_bytes: null, available_bytes: 24 * G, physical_bytes: 64 * G, pressure: "normal" },
      mem: mem(64, 24, [["java", 9.5], ["node", 2.2]]), storage: storage(1000, 180), cleanup: cleanup(), reads: [read("process", "ci-build-1")],
      machine: machine("ci-build-1", false, 301, []),
    }),
    host({
      name: "nas", role: "probe", memory: { mode: null, free_bytes: 1 * G, reserved_bytes: null, cap_bytes: null, available_bytes: 5 * G, physical_bytes: 16 * G, pressure: "normal" },
      mem: mem(16, 5, [["rsync", 1.1]]), storage: storage(8000, 2100), cleanup: cleanup({ audit: { bytes: 6 * G, at: S - 26 * 3600 } }), reads: [read("process", "nas", true, null, 25)],
      machine: machine("nas", false, 97, [svc("backup sync", 1, 18, 0.4, 3 * 3600)]),
    }),
  ];
  const out: any = { at: NOW, ok: true, error: null, hosts, queue: hosts[0].queue, alerts: [{ host: "gpu-box", alert: "storage-warn" }], here: "build-mac", local_names: ["local", "localhost", "127.0.0.1", "::1", "this mac", "this machine"], aliases: {}, board: { pid: 4242, up_s: 3 * 3600 + 600 } };
  if (o.legacy) {
    out.hosts = hosts.filter((h) => h.role !== "probe").map(({ machine: _m, cleanup: _c, ...h }) => h);
    delete out.here; delete out.local_names; delete out.aliases; delete out.board;
  }
  return out;
}

/** /api/runs: a run on each fleetq machine, one under the "localhost" spelling, and heavy work outside fleetq. */
export function runs() {
  const run = (id: number, machine: string, label: string, items: number[], age: number, source = "pane") =>
    ({ id, source, machine, pid: 5000 + id, label, note: null, items, pane: null, started_at: S - age, last_beat: S - 20, state: "running", ended_at: null, disk: null });
  return {
    at: S, stale_after_s: 600,
    runs: [run(31, "build-1", "e2e web", [44], 14 * MIN, "fleetq"), run(32, "localhost", "radar tiles 2x", [48], 50 * MIN), run(33, "nas", "nightly backup", [], 3 * 3600, "process")],
    machines: [{ machine: "build-mac", running: 1, stale: 0, longest: null, untracked: 0, heavy: 0 }, { machine: "build-1", running: 1, stale: 0, longest: null, untracked: 1, heavy: 2 }, { machine: "nas", running: 1, stale: 0, longest: null, untracked: 0, heavy: 1 }],
    untracked: [{ machine: "ci-build-1", pid: 7311, cmd: "java -jar tile-bake.jar --all", exe: "java", cpu: 190, elapsed_s: 5400, kill: "ssh ci-build-1 kill 7311" }],
    not_via_fleetq: [
      { machine: "ci-build-1", pid: 7311, exe: "java", cmd: "java -jar tile-bake.jar --all", cpu: 190, elapsed_s: 5400, tracked: false, resubmit: "fleetq submit -- java -jar tile-bake.jar --all" },
      { machine: "ci-build-1", pid: 7402, exe: "node", cmd: "node scripts/seed-radar.js", cpu: 95, elapsed_s: 4000, tracked: true, resubmit: "fleetq submit -- node scripts/seed-radar.js" },
      { machine: "nas", pid: 812, exe: "rsync", cmd: "rsync -a /data /backup", cpu: 85, elapsed_s: 7200, tracked: true, resubmit: "fleetq submit -- rsync -a /data /backup" },
    ],
  };
}

/** /api/procs: the poller's per-machine process trees (the old page drew them as "ssh" blocks). */
export function procs() {
  const node = (pid: number, cmd: string, cpu: number, gb: number, item: number | null = null) => ({
    pid, ppid: 1, cmd, exe: cmd.split(" ")[0], cpu, mem_bytes: gb * G, elapsed_s: 3600, state: "R",
    tags: item ? [{ item, primary: true, source: "pane", via: "pane", title: null, pane: null }] : [], tag: item ? { item, primary: true, source: "pane", via: "pane", pane: null } : null,
    why: item ? ["tagged"] : ["heavy"], noise: false, children: [], total: { count: 1, cpu, mem_bytes: gb * G },
  });
  const h = (name: string, local: boolean, roots: any[]) => ({ host: name, local, reachable: true, error: null, at: NOW - 12_000, roots, count: roots.length + 200, shown: roots.length, other: 200, relevant: roots.length, total: roots.length + 200, reads: [read("process", name)] });
  return {
    show: "relevant", scope: "mine", version: 7,
    hosts: [
      h("build-mac", true, [node(4100, "node web/dev-server.js", 88, 3.1, 44), node(4101, "chromium --headless", 31, 1.8, 48)]),
      h("ci-build-1", false, [node(7311, "java -jar tile-bake.jar --all", 190, 9.5), node(7402, "node scripts/seed-radar.js", 95, 2.2, 48)]),
      h("gpu-box", false, [node(9001, "python3 train_nowcast.py", 4, 6.4, 52)]),
      h("nas", false, [node(812, "rsync -a /data /backup", 85, 1.1)]),
    ],
    items: [{ item: 44, title: "PR: hourly chart tooltips", mine: true, machines: { "build-mac": { procs: 1, primary: 1, cpu: 88 } }, procs: 1, cpu: 88, runs: 1 },
      { item: 48, title: "Radar tiles: render at 2x", mine: true, machines: { "build-mac": { procs: 1, primary: 1, cpu: 31 }, "ci-build-1": { procs: 1, primary: 1, cpu: 95 } }, procs: 2, cpu: 126, runs: 1 }],
    machines: ["build-mac", "ci-build-1", "gpu-box", "nas"], untracked: [], duplicates: [],
  };
}
