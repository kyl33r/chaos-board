// What a process pass costs (docs/processes.md, "Cost"): reads only when due, at procs.poll_s while a Compute
// page is open or a run is open and procs.idle_poll_s otherwise; the board's work only after a read; the page
// gets 304 while nothing changed; the cwd read only for this user's non-system processes, capped. Fixtures only.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { closeDb, open, UI } from "../store";
import { call } from "../api";
import { CWD_CAP, cadence, collect, handle, noteWatch, pollOnce, SCRIPT, stopPoller, type Target } from "../procs";
import { ensure, start } from "../runs";

const dir = mkdtempSync(`${tmpdir()}/chaos-pcost-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { stopPoller(); closeDb(db); rmSync(dir, { recursive: true, force: true }); delete process.env.CHAOS_DATA_DIR; });

const T = 2_000_000_000_000;
const OUT = "#ps\n  10     1 me   01:00:00  1.0 1024 S    bun eval.ts\n#cwd\n10 /work/x\n#end\n";
const ONE: Target[] = [{ host: "h", local: false, argv: ["ssh", "h"] }];
let reads = 0;
const run = async () => (reads++, OUT);
beforeEach(async () => {
  stopPoller(); reads = 0;
  ensure(db); db.exec("DELETE FROM runs");
  await call(db, "settings.set", { key: "procs.poll_s", value: "30" }, UI);
  await call(db, "settings.set", { key: "procs.idle_poll_s", value: "300" }, UI);
});

describe("cadence", () => {
  test("idle: procs.idle_poll_s; a Compute page asked within a minute or a running run: procs.poll_s; idle 0: no reads", async () => {
    expect(cadence(db, T)).toEqual({ s: 300, why: "idle" });
    noteWatch(T);
    expect(cadence(db, T + 59_000)).toEqual({ s: 30, why: "watched" });
    expect(cadence(db, T + 61_000).why).toBe("idle");
    start(db, { actor: "cli:w", role: "agent" }, { label: "eval" });
    expect(cadence(db, T + 61_000)).toEqual({ s: 30, why: "run open" });
    db.exec("DELETE FROM runs");
    await call(db, "settings.set", { key: "procs.idle_poll_s", value: "0" }, UI);
    expect(cadence(db, T + 61_000).s).toBeNull();
    expect(await pollOnce(db, run, T + 61_000, ONE)).toBe(false);
    expect(reads).toBe(0);
  });

  test("a host is read once per interval; ticks in between do nothing (no read, no markdown write)", async () => {
    expect(await pollOnce(db, run, T, ONE)).toBe(true);
    const md = `${dir}/PROCESSES.md`, m0 = statSync(md).mtimeMs;
    for (const s of [5, 60, 295]) expect(await pollOnce(db, run, T + s * 1000, ONE)).toBe(false);
    expect([reads, statSync(md).mtimeMs]).toEqual([1, m0]);
    noteWatch(T + 296_000); // a page opens: the faster interval applies at once
    expect(await pollOnce(db, run, T + 296_000, ONE)).toBe(true);
    expect(await pollOnce(db, run, T + 310_000, ONE)).toBe(false);
    expect(await pollOnce(db, run, T + 326_000, ONE)).toBe(true);
    expect(reads).toBe(3);
  });
});

describe("the read", () => {
  test("a read cut off before its end marker is unreachable, not a short list", async () => {
    const cut = await collect(ONE[0], async () => OUT.replace("#end\n", ""));
    expect(cut).toMatchObject({ reachable: false, procs: [] });
    expect((await collect(ONE[0], async () => OUT)).procs.map((p) => [p.pid, p.cwd])).toEqual([[10, "/work/x"]]);
  });

  test("the cwd read covers this user's processes outside system and app paths, no zombies, at most CWD_CAP", () => {
    const me = userInfo().username;
    const bin = `${dir}/bin`;
    mkdirSync(bin, { recursive: true });
    const rows = [
      `    1     0 root     1-00:00:00 0.0 100 Ss /sbin/launchd`,
      `   20     1 ${me}       01:00 0.0 100 S  /System/Library/Thing.app/thing`,
      `   21     1 ${me}       01:00 0.0 100 S  /Applications/Editor.app/Contents/MacOS/Editor --x`,
      `   22     1 ${me}       01:00 0.0 100 S  /usr/libexec/helper`,
      `   23     1 other      01:00 0.0 100 S  bun theirs.ts`,
      `   24     1 ${me}       01:00 0.0 100 Z  <defunct>`,
      ...Array.from({ length: CWD_CAP + 5 }, (_, i) => `${String(1000 + i).padStart(5)}     1 ${me}       01:00 0.0 100 S  bun job-${i}.ts --dir /opt/x/Library/y`),
    ];
    writeFileSync(`${bin}/ps`, `#!/bin/sh\ncat <<'EOF'\n${rows.join("\n")}\nEOF\n`);
    writeFileSync(`${bin}/lsof`, `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -p ] && echo "PIDS $2"; shift; done\n`);
    for (const f of ["ps", "lsof"]) chmodSync(`${bin}/${f}`, 0o755);
    const r = Bun.spawnSync(["/bin/sh", "-c", SCRIPT], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir } });
    const out = r.stdout.toString();
    expect(r.exitCode).toBe(0);
    expect(out).toMatch(/^#end$/m);
    if (existsSync("/proc/self")) return; // Linux reads /proc links, not lsof; the filter is the same awk
    const pids = /^PIDS (.*)$/m.exec(out)![1].split(",").map(Number);
    expect(pids.length).toBe(CWD_CAP);
    expect(pids[0]).toBe(1000);
    expect(pids.some((p) => p < 1000)).toBe(false);
  });
});

describe("the page's fetch", () => {
  test("GET /api/procs serves the poller's last pass with an ETag; the same tag gets 304 until the next read", async () => {
    const t0 = Date.now(); // the fetch notes a watch at the wall clock
    await pollOnce(db, run, t0, ONE);
    const get = (h: Record<string, string> = {}) => handle(db, new URL("http://x/api/procs"), new Request("http://x/api/procs", { headers: h }));
    const a = (await get())!;
    const etag = a.headers.get("etag")!;
    expect([a.status, (await a.json()).hosts[0].count]).toEqual([200, 1]);
    expect((await get({ "if-none-match": etag }))!.status).toBe(304);
    expect(reads).toBe(1);
    expect(await pollOnce(db, run, t0 + 31_000, ONE)).toBe(true); // the fetch counted as watching: every 30 s now
    expect((await get({ "if-none-match": etag }))!.status).toBe(200);
  });
});
