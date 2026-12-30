// Storage per machine (docs/processes.md, "Storage"): real volumes and the APFS containers behind them, swap,
// the 24 h trend and time to full, the bounded folder scan with commands for regenerable caches (printed, not
// run), the Needs You item for a low disk that resolves itself, and each run's disk delta. GPU reads too.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { classify } from "../perm-classes";
import { alert, DISK_SCRIPT, freeAt, lastScan, levelOf, parseDisk, parseScan, record, scan, SCAN_SCRIPT, scanScript, storageByHost, trend, type DiskRead } from "../storage";
import { exec } from "../compute";
import { parseGpu } from "../gpu";
import { script } from "../procs";

const dir = mkdtempSync(`${tmpdir()}/chaos-storage-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const GB = 1024 ** 3;
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const here = hostname().split(".")[0];

const MAC = `#df
Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1   482797652  10473436  60531916    15%    /
devfs                  204       204         0   100%    /dev
/dev/disk3s6     482797652   3145752  60531916     5%    /System/Volumes/VM
/dev/disk3s5     482797652 400000000  60531916    87%    /System/Volumes/Data
map auto_home            0         0         0   100%    /System/Volumes/Data/home
/dev/disk5s1     976490576 500000000 476490576    52%    /Volumes/Backup Drive
#vol /
   APFS Container:            disk3
   Container Total Space:     494.4 GB (494384795648 Bytes) (exactly 965595304 512-Byte-Units)
   Container Free Space:      62.0 GB (61984681984 Bytes) (exactly 121063832 512-Byte-Units)
#vol /System/Volumes/Data
   APFS Container:            disk3
   Container Total Space:     494.4 GB (494384795648 Bytes) (exactly 965595304 512-Byte-Units)
   Container Free Space:      62.0 GB (61984681984 Bytes) (exactly 121063832 512-Byte-Units)
#vol /Volumes/Backup Drive
   APFS Container:            disk5
   Container Total Space:     1.0 TB (999926349824 Bytes) (exactly 1952981152 512-Byte-Units)
   Container Free Space:      487.9 GB (487926349824 Bytes) (exactly 952981152 512-Byte-Units)
#swap
total = 2048.00M  used = 1024.50M  free = 1023.50M  (encrypted)
#end
`;
const LINUX = `#df
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/nvme0n1p2   102400000  92160000  10240000      90% /
tmpfs              8192000         0   8192000       0% /dev/shm
/dev/loop0           65536     65536         0     100% /snap/core/1
overlay          102400000  92160000  10240000      90% /var/lib/docker/overlay2/x/merged
/dev/sda1        512000000 100000000 412000000      20% /data
#swap
SwapTotal:       4194304 kB
SwapFree:        3145728 kB
#end
`;

describe("the disk probe", () => {
  test("macOS: real volumes only, each tied to its APFS container; the main disk is /'s container; swap", () => {
    const r = parseDisk(MAC, 1000)!;
    expect(r.platform).toBe("darwin");
    expect(r.volumes.map((v) => [v.mount, v.container])).toEqual([["/", "disk3"], ["/System/Volumes/Data", "disk3"], ["/Volumes/Backup Drive", "disk5"]]);
    expect(r.containers.map((c) => [c.id, c.mounts])).toEqual([["disk3", ["/", "/System/Volumes/Data"]], ["disk5", ["/Volumes/Backup Drive"]]]);
    expect(r.main).toEqual({ label: "APFS container disk3 (/ and its Data volume share it)", kind: "container", total: 494384795648, free: 61984681984, free_pct: 12.5 });
    expect(r.swap).toEqual({ total: 2048 * 1024 ** 2, used: Math.round(1024.5 * 1024 ** 2) });
  });

  test("Linux: device volumes without loop devices or overlays; the main disk is /; swap from meminfo", () => {
    const r = parseDisk(LINUX, 1000)!;
    expect(r.platform).toBe("linux");
    expect(r.volumes.map((v) => v.mount)).toEqual(["/", "/data"]);
    expect(r.main).toMatchObject({ label: "/", kind: "volume", free: 10240000 * 1024, free_pct: 10 });
    expect(r.swap).toEqual({ total: 4194304 * 1024, used: 1048576 * 1024 });
    expect(parseDisk("nothing", 1)).toBeNull();
  });

  test("the probe is cheap: df, diskutil and swap; the folder scan is the only du, niced and one filesystem", () => {
    expect(DISK_SCRIPT).toContain("df -kP");
    expect(DISK_SCRIPT).toContain("diskutil info");
    expect(DISK_SCRIPT).not.toContain("du ");
    expect(SCAN_SCRIPT).toContain('nice -n 19 du -xk -d 1 "./$n"'); // one top-level folder at a time, two levels
    expect(script(false)).toContain('echo "#gpu"');
    expect(script(false)).not.toContain("du -");
  });
});

describe("the trend", () => {
  test("free space falling 1 GB an hour: the rate, and the time until full", () => {
    const now = 1_800_000_000;
    for (let i = 0; i <= 12; i++) record(db, "host-t", { ...parseDisk(LINUX, (now - (12 - i) * 1800) * 1000)!, main: { label: "/", kind: "volume", total: 100 * GB, free: (20 - i * 0.5) * GB, free_pct: 20 - i * 0.5 } });
    const t = trend(db, "host-t", now);
    expect(t.points).toHaveLength(13);
    expect(Math.round(t.rate_per_h! / GB * 100) / 100).toBe(-1);
    expect(Math.round(t.full_in_s! / 3600)).toBe(14); // 14 GB left at 1 GB/h
    expect(freeAt(db, "host-t", now - 3 * 3600 + 300)).toBe(17 * GB);
    expect(freeAt(db, "host-t", now - 30 * 3600)).toBeNull();
  });

  test("a run shows the disk it used: free space at its start and its end", async () => {
    const now = Math.floor(Date.now() / 1000);
    db.run("DELETE FROM storage_samples WHERE host = 'host-r'");
    db.run("INSERT INTO storage_samples (host, at, free, total) VALUES ('host-r', ?, ?, ?), ('host-r', ?, ?, ?)", [now - 3600, 50 * GB, 100 * GB, now - 60, 42 * GB, 100 * GB]);
    const r = (await call(db, "run.start", { label: "bun test", machine: "host-r" }, OWNER)) as any;
    db.run("UPDATE runs SET started_at = ? WHERE id = ?", [now - 3600, r.run?.id ?? r.id]);
    const runs = (await call(db, "run.list", {}, OWNER)) as any;
    const row = (runs.runs ?? runs).find((x: any) => x.machine === "host-r");
    expect(row.disk).toEqual({ start: 50 * GB, end: 42 * GB, delta: -8 * GB });
  });
});

const SCAN_OUT = `#home /tmp/h
#du
52428800\t.
20971520\t./Library
10485760\t./Library/Caches
8388608\t./code
4194304\t./code/app/node_modules
#caches
6291456\tLibrary/Caches/Homebrew
1048576\t.npm
#end
`;

describe("the folder scan", () => {
  test("biggest folders, build output and known caches, each with the command the owner runs", () => {
    const p = parseScan(SCAN_OUT);
    expect(p.home).toBe("/tmp/h");
    expect(p.rows.map((r) => [r.path, r.bytes / GB])).toEqual([["Library", 20], ["Library/Caches", 10], ["code", 8], ["code/app/node_modules", 4]]);
    expect(p.rows[3].hint).toEqual({ what: "build output, regenerated by the next install or build", cmd: "rm -rf ~/code/app/node_modules" });
    expect(p.caches.map((c) => [c.path, c.hint!.cmd])).toEqual([["Library/Caches/Homebrew", "brew cleanup --prune=all"], [".npm", "npm cache clean --force"]]);
  });

  test("one scan at a time; a scan that times out is kept with why", async () => {
    let release!: () => void;
    const slow = (argv: string[]) => new Promise<string | null>((res) => { release = () => res(SCAN_OUT); expect(argv.at(-1)).toContain('du -xk -d 1 "./$n"'); });
    const first = scan(db, here, slow, 1_000_000);
    await expect(scan(db, here, async () => SCAN_OUT)).rejects.toThrow(/a scan of .* is running/);
    release();
    expect((await first).ok).toBe(true);
    const failed = await scan(db, here, async () => null, 2_000_000);
    expect(failed).toMatchObject({ ok: false, error: "no answer within 180 s (storage.scan_timeout_s)" });
    expect(lastScan(db, here)?.ok).toBe(false);
    await scan(db, here, async () => SCAN_OUT, 3_000_000);
  });

  test("a full home answers with what the budget reached: a stopped du keeps its finished subfolders, the rest are named, and the next scan starts with the biggest", async () => {
    const home = mkdtempSync(`${tmpdir()}/chaos-scan-`), bin = `${home}/.bin`;
    for (const d of ["big/a", "big/b", "slow/x", "zz-late"]) mkdirSync(`${home}/${d}`, { recursive: true });
    writeFileSync(`${home}/big/a/f`, Buffer.alloc(300_000));
    mkdirSync(bin);
    // du of ./slow prints one finished subfolder and then hangs, as du in a huge folder does
    writeFileSync(`${bin}/du`, `#!/bin/sh\ncase "$*" in *./slow*) echo "8\t./slow/x"; exec sleep 60;; esac\nexec /usr/bin/du "$@"\n`, { mode: 0o755 });
    const t0 = Date.now();
    const out = await exec(["env", `PATH=${bin}:${process.env.PATH}`, `HOME=${home}`, "/bin/sh", "-c", scanScript(null, 2, 6, ["big", "slow"])], 60_000);
    expect(Date.now() - t0).toBeLessThan(20_000);
    const p = parseScan(out!);
    expect(p.rows.find((r) => r.path === "big")!.bytes).toBeGreaterThan(250_000);
    expect(p.rows.find((r) => r.path === "slow")).toEqual({ path: "slow", bytes: 8 * 1024 }); // a lower bound
    expect(p.partial).toEqual({ skipped: [".bin", "zz-late"].filter((n) => !p.rows.some((r) => r.path === n)), cut: ["slow"] });
    rmSync(home, { recursive: true, force: true });
    let seen = "";
    await scan(db, here, async (argv) => { seen = argv.at(-1)!; return SCAN_OUT; }, 4_000_000);
    expect(seen).toContain("printf '%s\\n' 'Library' 'code'; ls -A1"); // the last good scan's biggest first
  }, 60_000);
});

describe("the alert", () => {
  const at = (pct: number): DiskRead => ({ at: Date.now(), platform: "linux", volumes: [], containers: [], swap: null, main: { label: "/", kind: "volume", total: 200 * GB, free: (pct / 100) * 200 * GB, free_pct: pct } });
  const item = () => db.query<{ id: number; title: string; status: string; needs_you: number; meta: string }, []>("SELECT id, title, status, needs_you, meta FROM items WHERE key = ?").get(`auto:storage-low:${here.toLowerCase()}`);

  test("warning below 15%, a Needs You item below 10% with the biggest folders and the commands", () => {
    expect(levelOf(db, 14)).toBe("warn");
    expect(alert(db, here, at(14)).item).toBeNull();
    expect(item()).toBeNull();
    alert(db, here, at(8));
    expect(item()).toMatchObject({ title: `Storage low on ${here}: 16.0 GB free`, status: "open", needs_you: 1 });
    expect(item()!.meta).toContain("~/Library  20.0 GB");
    expect(item()!.meta).toContain("6.0 GB Homebrew downloads: brew cleanup --prune=all");
    expect(item()!.meta).toContain("du sizes are upper bounds");
  });

  test("it stays open until free space clears 12%, then resolves itself; it reopens if the disk fills again", () => {
    alert(db, here, at(11));
    expect(item()!.status).toBe("open");
    alert(db, here, at(13));
    expect(item()!.status).toBe("done");
    alert(db, here, at(9));
    expect(item()).toMatchObject({ status: "open", title: `Storage low on ${here}: 18.0 GB free` });
    alert(db, here, at(30));
  });

  test("the view and the command carry the level, the trend and the suggestions", async () => {
    record(db, here, at(9));
    alert(db, here, at(9));
    const v = storageByHost(db)[here.toLowerCase()];
    expect(v.level).toBe("low");
    expect(v.suggestions[0]).toEqual({ path: "Library/Caches/Homebrew", bytes: 6 * 1024 ** 3, what: "Homebrew downloads", cmd: "brew cleanup --prune=all" });
    const out = (await call(db, "storage.status", { machine: here }, OWNER)) as any;
    expect(out.compact.split("\n")[0]).toBe(`${here.toLowerCase()}: /: 18.0 GB free of 200 GB (9%) · LOW`);
  });

  test("audit mode: reading storage and scanning are P-go", () => {
    expect(classify("storage")?.id).toBe("P2");
    expect(classify(`storage scan ${here}`)?.id).toBe("P2");
  });
});

describe("GPU", () => {
  test("nvidia-smi: per GPU and per process", () => {
    const g = parseGpu("gpu 0, NVIDIA RTX A4000, 37, 2048, 16376\ngproc 4242, 1500\ngproc 77, 300\n");
    expect(g).toMatchObject({ source: "nvidia-smi", devices: [{ name: "NVIDIA RTX A4000", util_pct: 37, mem_used: 2048 * 1024 ** 2, mem_total: 16376 * 1024 ** 2 }] });
    expect(g.procs).toEqual([{ pid: 4242, mem: 1500 * 1024 ** 2 }, { pid: 77, mem: 300 * 1024 ** 2 }]);
  });
  test("macOS: device utilization from ioreg; per process not readable, and said so", () => {
    const g = parseGpu('chip Apple M2 Pro\n"PerformanceStatistics" = {"In use system memory"=1073741824,"Device Utilization %"=23,"Alloc system memory"=4294967296}\n');
    expect(g).toMatchObject({ source: "ioreg", devices: [{ name: "Apple M2 Pro", util_pct: 23, mem_used: GB, mem_total: 4 * GB }], procs: null });
    expect(g.note).toContain("per-process GPU use needs root");
    expect(parseGpu("")).toMatchObject({ source: "none", devices: [], procs: null });
  });
});
