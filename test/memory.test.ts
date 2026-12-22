// Memory per machine (docs/processes.md, "Memory"): the category split with "available" defined, the
// pressure level, and the top processes by memory (footprint on macOS, PSS on Linux, else RSS), each with the
// run or pane that owns it, and "untracked heavy" for a big one nobody tracks. Footprint costs a `top`
// sample, so it is read at most once per FOOT_MS per Mac.
import { describe, expect, test } from "bun:test";
import { FOOT_MS, memView, parseFoot, parsePss, parseStats } from "../memory";
import { script } from "../procs";

const GB = 1024 ** 3;
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                3626.
Pages active:                            202579.
Pages inactive:                          189412.
Pages speculative:                        12029.
Pages throttled:                              0.
Pages wired down:                        219375.
Pages purgeable:                              4.
File-backed pages:                       147820.
Anonymous pages:                         256200.
Pages stored in compressor:             1684139.
Pages occupied by compressor:            511744.
pressure_level 2
free_pct 35
memsize 19327352832
`;
const MEMINFO = `MemTotal:       65536000 kB
MemFree:         2048000 kB
MemAvailable:   40960000 kB
Buffers:          102400 kB
Cached:         30720000 kB
Active:         20480000 kB
Inactive:       25600000 kB
Active(file):    8192000 kB
Inactive(file): 20480000 kB
Unevictable:       51200 kB
Zswapped:         409600 kB
psi some avg10=12.50 avg60=3.00 avg300=1.00 total=1
psi full avg10=0.00 avg60=0.00 avg300=0.00 total=0
pss 100 3145728
pss 101 1048576
`;
const P = 16384;

describe("the category split and what available means", () => {
  test("macOS: vm_stat pages, available = free + speculative + purgeable + inactive file cache, pressure from the kernel", () => {
    const s = parseStats(VM_STAT)!;
    expect(s).toMatchObject({
      platform: "darwin", total: 19327352832,
      free: 3626 * P, active: 202579 * P, inactive: 189412 * P, inactive_file: 147820 * P, wired: 219375 * P, compressed: 511744 * P,
      available: (3626 + 12029 + 4 + 147820) * P,
      pressure: { level: "warn", detail: "35% free" },
    });
    expect(s.available_def).toBe("free + speculative + purgeable + inactive file cache (the smaller of inactive and file-backed pages)");
  });

  test("Linux: /proc/meminfo, available = MemAvailable, pressure from PSI", () => {
    const s = parseStats(MEMINFO)!;
    expect(s).toMatchObject({
      platform: "linux", total: 65536000 * 1024, free: 2048000 * 1024, active: 20480000 * 1024, inactive: 25600000 * 1024,
      inactive_file: 20480000 * 1024, wired: 51200 * 1024, compressed: 409600 * 1024, available: 40960000 * 1024,
      pressure: { level: "warn", detail: "PSI some 12.5% (10 s)" },
    });
    expect(s.available_def).toBe("MemAvailable: the kernel's estimate of free + reclaimable cache");
    expect(parseStats("nothing here")).toBeNull();
  });

  test("footprint from top, PSS from smaps_rollup", () => {
    expect(parseFoot("PID    MEM\n4398   879M\n17299  1338M+\n12     12G-\n7      900K\n")).toEqual(new Map([[4398, 879 * 1024 ** 2], [17299, 1338 * 1024 ** 2], [12, 12 * GB], [7, 900 * 1024]]));
    expect(parsePss(MEMINFO)).toEqual(new Map([[100, 3145728 * 1024], [101, 1048576 * 1024]]));
  });
});

const node = (pid: number, exe: string, mem: number, o: { item?: number; pane?: string; children?: any[] } = {}): any => ({
  pid, exe, cmd: exe, mem_bytes: mem, cpu: 0, elapsed_s: 600, started: 0,
  tag: o.item != null || o.pane ? { item: o.item ?? null, pane: o.pane ?? null, source: "explicit" } : null, tags: [], children: o.children ?? [],
});

describe("the top processes by memory", () => {
  const roots = [
    node(1, "launchd", 0.1 * GB, { children: [
      node(10, "python", 6.8 * GB),
      node(20, "bun", 1.1 * GB, { item: 237 }),
      node(30, "fleetq-runner", 0.2 * GB, { children: [node(31, "bun", 0.9 * GB)] }),
      node(40, "mds_stores", 0.76 * GB),
      node(50, "claude", 0.5 * GB, { pane: "pane-a" }),
    ] }),
  ];
  const runs = [{ id: 715, machine: "mini", pid: 30, ended_at: null }] as any[];

  test("RSS when nothing better was read; owner by run, then item, then pane; a big untracked one is flagged", () => {
    const v = memView({ host: "mini", roots, stats: null, foot: null, foot_at: null, pss: null }, runs, { k: 4, heavyBytes: 2 * GB, now: 1000 });
    expect(v.method).toBe("rss");
    expect(v.method_note).toBe("RSS: resident memory; shared pages count in each process");
    expect(v.top.map((r) => [r.pid, r.exe, Math.round(r.bytes / 1e8) / 10, r.owner, r.untracked_heavy])).toEqual([
      [10, "python", 7.3, null, true],
      [20, "bun", 1.2, "#237", false],
      [31, "bun", 1, "run 715", false],
      [40, "mds_stores", 0.8, null, false],
    ]);
  });

  test("macOS footprint when a top read is fresh: ranked by footprint, RSS for processes top didn't list", () => {
    const foot = { 10: 5 * GB, 31: 3 * GB };
    const v = memView({ host: "mini", roots, stats: null, foot, foot_at: 1000 - 60_000, pss: null }, runs, { k: 3, heavyBytes: 2 * GB, now: 1000 });
    expect(v.method).toBe("footprint");
    expect(v.method_note).toBe("footprint (phys_footprint from top, read 60 s ago); RSS where top didn't list it");
    expect(v.top.map((r) => [r.pid, r.bytes, r.method])).toEqual([[10, 5 * GB, "footprint"], [31, 3 * GB, "footprint"], [20, 1.1 * GB, "rss"]]);
    expect(v.top[1]).toMatchObject({ owner: "run 715", untracked_heavy: false });
    const old = memView({ host: "mini", roots, stats: null, foot, foot_at: 1000 - 3 * FOOT_MS, pss: null }, runs, { k: 3, heavyBytes: 2 * GB, now: 1000 });
    expect(old.method).toBe("rss"); // a footprint read older than two intervals is not used
  });

  test("Linux PSS where readable, RSS for the rest", () => {
    const v = memView({ host: "linux-a", roots, stats: null, foot: null, foot_at: null, pss: { 10: 4 * GB } }, [], { k: 2, heavyBytes: 2 * GB, now: 1000 });
    expect(v.method).toBe("pss");
    expect(v.method_note).toBe("PSS: shared pages split between the processes that share them; RSS where not readable");
    expect(v.top.map((r) => [r.pid, r.method])).toEqual([[10, "pss"], [20, "rss"]]);
  });
});

describe("the probe", () => {
  test("every read carries the memory section; only the footprint read runs top", () => {
    expect(script(false)).toContain('echo "#mem"');
    expect(script(false)).toContain("vm_stat");
    expect(script(false)).toContain("/proc/meminfo");
    expect(script(false)).not.toContain("top -l 1");
    expect(script(true)).toContain("top -l 1 -o mem");
    expect(script(true).indexOf("#mem")).toBeLessThan(script(true).indexOf("#end"));
  });
});

describe("the footprint cadence", () => {
  test("off by default: no read runs top; with procs.footprint_s set, at most once per interval", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { closeDb, open, UI } = await import("../store");
    const { call } = await import("../api");
    const { pollOnce, stopPoller } = await import("../procs");
    const dir = mkdtempSync(`${tmpdir()}/chaos-foot-`);
    const db = open(`${dir}/t.db`);
    try {
      const out = `#ps\n  10 1 me 01:00 0.0 1048576 S /usr/bin/python x\n#cwd\n#mem\n${VM_STAT}#foot\nPID MEM\n10 3G\n#end\n`;
      const seen: boolean[] = [];
      const run = async (argv: string[]) => (seen.push(argv.at(-1)!.includes("top -l 1")), out);
      const t = { host: "mac-a", local: false, argv: ["sh", script(false)], footArgv: ["sh", script(true)] };
      await call(db, "settings.set", { key: "procs.idle_poll_s", value: "60" }, UI);
      await call(db, "settings.set", { key: "procs.md_path", value: `${dir}/PROCESSES.md` }, UI); // the test's own dir
      await pollOnce(db, run, 1_000_000, [t]);
      expect(seen).toEqual([false]);
      await call(db, "settings.set", { key: "procs.footprint_s", value: "300" }, UI);
      for (const at of [1_100_000, 1_200_000, 1_500_000]) await pollOnce(db, run, at, [t]);
      expect(seen).toEqual([false, true, false, true]);
    } finally { stopPoller(); closeDb(db); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("kill lines", () => {
  test("offered for the owner's own untracked heavy process, never for the system's", async () => {
    const { killable, killLine, withKill } = await import("../memory");
    expect(killLine(72858, true)).toBe("kill 72858");
    expect(killLine(37179, false, "host-b")).toBe("ssh host-b kill 37179");
    expect(killable("me", "/opt/homebrew/bin/bun test")).toBe(true);
    for (const [u, c] of [["root", "/usr/bin/x"], ["_spotlight", "/x"], ["me", "/System/Library/Frameworks/CoreServices.framework/fseventsd"], ["me", "/usr/libexec/x"], [undefined, "/x"]] as const)
      expect(killable(u, c)).toBe(false);
    const v = { stats: null, method: "rss" as const, method_note: "", top: [
      { pid: 1, exe: "bun", bytes: 3 * GB, method: "rss" as const, owner: null, untracked_heavy: true, age_s: 9, system: false },
      { pid: 2, exe: "fseventsd", bytes: 3 * GB, method: "rss" as const, owner: null, untracked_heavy: true, age_s: 9, system: true },
    ] };
    expect(withKill(v, true).top.map((r) => r.kill)).toEqual(["kill 1", undefined]);
    expect(withKill(v, false, null).top.map((r) => r.kill)).toEqual([undefined, undefined]); // no ssh target: no line
  });
});
