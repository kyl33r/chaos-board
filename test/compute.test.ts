import { beforeEach, describe, expect, test } from "bun:test";
import { build, bytes, clearProbeCache, commName, etime, macAvailable, loadFromText, parseProbe, parsePs, probeHost, snapshot, type Exec, type Inputs } from "../compute";

const G = 2 ** 30;
const NOW = 1_000_000_000_000;

const QUEUES = {
  active_runners: 3,
  reserved_memory_bytes: 9 * G,
  config: {
    cpu_count: 8, memory_mode: "reserved", memory_cap_bytes: 40 * G, physical_memory_bytes: 16 * G,
    hosts: [
      { name: "host-a", memory_cap: "30GiB", min_free_disk: "15GiB", disk_high_water: null, runners: 4, heavy_runners: 1, env: { SECRET_THING: "nope" } },
      { name: "host-b", memory_cap: "80GiB", min_free_disk: "15GiB", disk_high_water: "50GiB", runners: 8, heavy_runners: 2 },
    ],
  },
  hosts: [
    { name: "host-a", active: 2, active_heavy: 0, runners: 4, heavy_runners: 1, queued_here: 2, memory_mode: "reserved", free_memory_bytes: 2 * G,
      facts: { cores: 4, load1: 5.5, available_memory_bytes: 10 * G, physical_memory_bytes: 32 * G, free_disk_bytes: 200 * G, memory_pressure: "normal" } },
    { name: "host-b", active: 1, active_heavy: 1, runners: 8, heavy_runners: 2, queued_here: 0, memory_mode: "reserved", free_memory_bytes: 66 * G,
      facts: { cores: 16, load1: 3, available_memory_bytes: 70 * G, physical_memory_bytes: 120 * G, free_disk_bytes: 40 * G } },
  ],
};

const job = (o: any, start?: number) => ({ estimate: start ? { historical: { start_at_ms: start } } : {}, job: o });
const JOBS = {
  jobs: [
    job({ id: "aaaaaaaa-1", state: "running", host: "host-a", labels: ["host-a"], priority: "normal", sequence: 1, started_at_ms: NOW - 120_000, submitted_at_ms: NOW - 200_000, stats: { footprint_bytes: G }, memory: { expected_bytes: G } }),
    job({ id: "bbbbbbbb-2", state: "running", host: "host-a", labels: [], priority: "normal", sequence: 2, started_at_ms: NOW - 60_000, stats: { footprint_bytes: 2 * G } }),
    job({ id: "cccccccc-3", state: "running", host: "host-b", kind: "check:run", repo: "example.com/group/some-repo", priority: "normal", sequence: 3, started_at_ms: NOW - 3_600_000,
      check: { check: "run", repo_name: "some-repo", files: ["bash -c echo SECRETARG | base64 -d | bash"] }, labels: ["host-b", "heavy", "pane=worker-1", "nightly"], stats: { footprint_bytes: 3 * G } }),
    job({ id: "dddddddd-4", state: "queued", labels: ["host-a"], priority: "normal", sequence: 5, submitted_at_ms: NOW - 30_000, memory: { expected_bytes: 12 * G } }, NOW + 50_000),
    job({ id: "eeeeeeee-5", state: "queued", labels: ["host-a"], priority: "high", sequence: 6, submitted_at_ms: NOW - 10_000, memory: { expected_bytes: G } }, NOW + 10_000),
    job({ id: "ffffffff-6", state: "queued", labels: [], priority: "normal", sequence: 4, submitted_at_ms: NOW - 5_000 }, NOW + 90_000),
  ],
};

function inputs(over: Partial<Inputs> = {}): Inputs {
  return {
    queues: QUEUES, jobs: JOBS, now: NOW, remote: {}, cachedLoad: {},
    coordinator: { name: "coord", load: [1, 2, 3], cores: 8, freeMem: 4 * G, totalMem: 16 * G, diskFree: 100 * G, needsDisk: false, procs: { list: [], at: NOW, error: null, source: "ps" } },
    ...over,
  };
}

describe("build", () => {
  test("lists the coordinator first, then fleetq's hosts by their fleetq names", () => {
    const s = build(inputs());
    expect(s.hosts.map((h) => [h.name, h.role])).toEqual([["coord", "coordinator"], ["host-a", "runner"], ["host-b", "runner"]]);
    expect(s.ok).toBe(true);
  });

  test("runner host: slots, heavy, load with cores, memory reserved from the cap, disk floor", () => {
    const a = build(inputs()).hosts[1];
    expect(a.runners).toEqual({ active: 2, slots: 4, heavy_active: 0, heavy_slots: 1, queued_here: 2 });
    expect(a.load).toEqual({ l1: 5.5, l5: null, l15: null, cores: 4 });
    expect(a.memory.free_bytes).toBe(2 * G);
    expect(a.memory.reserved_bytes).toBe(28 * G);
    expect(a.memory.mode).toBe("reserved");
    expect(a.disk).toEqual({ free_bytes: 200 * G, high_water_bytes: null, min_free_bytes: 15 * G, needs_disk: false });
    expect(a.probe).toEqual({ ok: true, error: null });
  });

  test("running jobs carry repo/check, label and pane, age and memory; never the job's command", () => {
    const s = build(inputs());
    const b = s.hosts[2];
    expect(b.jobs).toEqual([{ id: "cccccccc", repo: "some-repo", check: "run", label: "nightly", pane: "worker-1", heavy: true, priority: "normal", age_s: 3600, memory_bytes: 3 * G }]);
    expect(JSON.stringify(s)).not.toContain("SECRETARG");
    expect(JSON.stringify(s)).not.toContain("SECRET_THING");
  });

  test("queues follow the expected dispatch order; unpinned jobs sit on the coordinator", () => {
    const s = build(inputs());
    expect(s.queue.map((j) => j.id)).toEqual(["eeeeeeee", "dddddddd", "ffffffff"]);
    expect(s.hosts[1].queue.map((j) => j.id)).toEqual(["eeeeeeee", "dddddddd"]);
    expect(s.hosts[1].queue[1]).toMatchObject({ age_s: 30, memory_bytes: 12 * G });
    expect(s.hosts[0].queue.map((j) => j.id)).toEqual(["ffffffff"]);
  });

  test("alerts: load above cores and queued while slots are free", () => {
    const s = build(inputs());
    expect(s.hosts[1].alerts).toEqual(["load", "queued-while-free"]);
    expect(s.alerts).toContainEqual({ host: "host-a", alert: "load" });
  });

  test("alerts: NEEDS-DISK when free disk is under the GC high-water mark, or the probe saw the notice", () => {
    const s = build(inputs({ remote: { "host-a": { load: [5, 4, 3], needsDisk: true, procs: { list: [], at: NOW, error: null, source: "ssh" } } } }));
    expect(s.hosts[2].disk).toMatchObject({ high_water_bytes: 50 * G, needs_disk: true });
    expect(s.hosts[2].alerts).toContain("needs-disk");
    expect(s.hosts[1].alerts).toContain("needs-disk");
    expect(s.hosts[1].load).toMatchObject({ l1: 5.5, l5: 4, l15: 3 });
  });

  test("probe error: a host without facts gets an err line and an alert", () => {
    const q = structuredClone(QUEUES);
    delete (q.hosts[1] as any).facts;
    const b = build(inputs({ queues: q })).hosts[2];
    expect(b.probe.ok).toBe(false);
    expect(b.probe.error).toContain("no host facts");
    expect(b.alerts).toContain("probe");
  });

  test("load 5/15 falls back to a cached status line", () => {
    expect(build(inputs({ cachedLoad: { "host-b": [9, 8, 7] } })).hosts[2].load).toEqual({ l1: 3, l5: 8, l15: 7, cores: 16 });
  });

  test("fleetq down: ok false with an error, coordinator still shown", () => {
    const s = build(inputs({ queues: null, jobs: null }));
    expect(s.ok).toBe(false);
    expect(s.error).toBe("fleetq did not answer");
    expect(s.hosts.map((h) => h.name)).toEqual(["coord"]);
  });
});

describe("parsing", () => {
  test("bytes and etime", () => {
    expect(bytes("30GiB")).toBe(30 * G);
    expect(bytes("15G")).toBe(15 * G);
    expect(bytes(null)).toBeNull();
    expect(etime("01-02:03:04")).toBe(86400 + 7200 + 184);
    expect(etime("05:06")).toBe(306);
  });

  test("ps: top by CPU, base name only, cut to 80, fleetq and its children excluded", () => {
    const long = "x".repeat(120);
    const ps = [
      "  100     1  50.0  01:00:00 /usr/local/bin/fleetq",
      "  101   100  90.0     10:00 /usr/bin/bun",
      "  102   101  80.0     09:00 /usr/bin/node",
      "  200     1  40.0  02:00:00 /Applications/Some App.app/Contents/MacOS/Some App",
      "  201     1   1.0     00:05 ps",
      `  202     1  20.0     00:30 /opt/${long}`,
      "  203     1  10.0     00:30 kworker/0:1",
    ].join("\n");
    const top = parsePs(ps);
    expect(top.map((p) => p.comm)).toEqual(["Some App", "x".repeat(80), "kworker/0:1"]);
    expect(top[0]).toEqual({ comm: "Some App", cpu: 40, age_s: 7200 });
  });

  test("macOS available memory counts free, inactive, speculative and purgeable pages", () => {
    const vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  10.\nPages active: 99.\nPages inactive: 20.\nPages speculative: 3.\nPages purgeable: 1.\n";
    expect(macAvailable(vm)).toBe(34 * 16384);
    expect(macAvailable(null)).toBeNull();
  });

  test("command names drop directories and any arguments a process put in its title", () => {
    expect(commName("npm run job --days 20 --from 2026-01-01")).toBe("npm");
    expect(commName("/usr/local/bin/tool --flag value")).toBe("tool");
    expect(commName("/opt/a b/Helper (Renderer).app/Contents/MacOS/Helper (Renderer)")).toBe("Helper (Renderer)");
    expect(commName("/usr/bin/env TOKEN=abc /bin/x")).not.toContain("abc");
    expect(commName("TOKEN=abc")).toBe("TOKEN");
  });

  test("probe output: Linux and macOS load lines, NEEDS-DISK notice, ps rows", () => {
    const linux = parseProbe("load 34.17 31.54 28.66 3/1234 5678\nneeds-disk\nprocs\n  5 1 12.0 03:00 /usr/bin/python3\n");
    expect(linux).toEqual({ load: [34.17, 31.54, 28.66], needsDisk: true, procs: [{ comm: "python3", cpu: 12, age_s: 180 }] });
    const mac = parseProbe("load  9.44 11.20 20.94 \nprocs\n");
    expect(mac).toMatchObject({ load: [9.44, 11.2, 20.94], needsDisk: false, procs: [] });
    expect(loadFromText("load averages: 1.5, 2.5, 3.5")).toEqual([1.5, 2.5, 3.5]);
  });
});

describe("remote probe", () => {
  beforeEach(clearProbeCache);
  const cfg = { hostProbe: ["ssh", "-o", "BatchMode=yes"], hostSsh: { "host-a": "target-a" } };

  test("off unless the host has an ssh target and a probe command", () => {
    const run: Exec = async () => "x";
    expect(probeHost("host-b", run, NOW, cfg)).toBeNull();
    expect(probeHost("host-a", run, NOW, { hostProbe: null, hostSsh: cfg.hostSsh })).toBeNull();
  });

  test("runs at most once per 60 s per host, with the target appended", async () => {
    const calls: string[][] = [];
    const run: Exec = async (argv) => (calls.push(argv), "load 1 2 3\nprocs\n");
    const first = await probeHost("host-a", run, NOW, cfg)!;
    await probeHost("host-a", run, NOW + 59_000, cfg)!;
    expect(calls.length).toBe(1);
    // one shared ssh master per host (ControlPath under /tmp), then the configured options, then the target
    expect(calls[0].slice(0, 5)).toEqual(["ssh", "-o", "ControlMaster=auto", "-o", expect.stringMatching(/^ControlPath=\/tmp\/chaos-ssh-\w+\/%C$/)]);
    expect(calls[0].slice(7, 10)).toEqual(["-o", "BatchMode=yes", "target-a"]);
    expect(first.load).toEqual([1, 2, 3]);
    await probeHost("host-a", run, NOW + 61_000, cfg)!;
    expect(calls.length).toBe(2);
  });

  test("a stale shared connection: drop the master, reconnect, retry once before reporting the host offline", async () => {
    const calls: string[][] = [];
    const run: Exec = async (argv) => (calls.push(argv), calls.length === 1 ? null : argv.includes("-O") ? "" : "load 4 5 6\nprocs\n");
    const r = await probeHost("host-a", run, NOW, cfg)!;
    expect(r.load).toEqual([4, 5, 6]);
    expect(r.procs.error).toBeNull();
    expect(calls.length).toBe(3);
    expect(calls[1].slice(0, 3)).toEqual(["ssh", "-O", "exit"]);
    expect(calls[1].slice(-3)).toEqual(["-o", "BatchMode=yes", "target-a"]);
    expect(calls[2]).toEqual(calls[0]);
  });

  test("a failed ssh is reported on the host, not thrown", async () => {
    const r = await probeHost("host-a", async () => null, NOW, cfg)!;
    expect(r.procs).toMatchObject({ error: "ssh probe failed", source: "ssh", list: [] });
  });
});

test("snapshot: stubbed fleetq and ps end to end, no remote probe", async () => {
  const run: Exec = async (argv) => {
    if (argv[0] === "fleetq") return JSON.stringify(argv[2] === "queues" ? QUEUES : JOBS);
    if (argv[0] === "ps") return "  10 1 25.0 01:00 /usr/bin/editor\n";
    return null; // vm_stat and anything else: unavailable
  };
  const s = await snapshot({ run, now: NOW, probe: false });
  expect(s.hosts.map((h) => h.role)).toEqual(["coordinator", "runner", "runner"]);
  expect(s.hosts[0].procs).toMatchObject({ source: "ps", list: [{ comm: "editor", cpu: 25, age_s: 60 }] });
  expect(s.hosts[1].procs.source).toBe("off");
});
