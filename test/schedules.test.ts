// Schedules (page 6): read-only discovery. Sources are stubbed through deps.run; the host script runs for
// real against a fake HOME and a fake crontab, to prove secret values never leave the host.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { setSetting } from "../settings";
import { cronWords, deps, flagsOf, HOST_SCRIPT, inWords, listSchedules, nextRun, originOf, parseCron, parseHost } from "../schedules";

const dir = mkdtempSync(`${tmpdir()}/chaos-sched-`);
const db = open(`${dir}/t.db`);
const realRun = deps.run;
afterAll(() => { deps.run = realRun; closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:worker", role: "agent", reason: "test" };
const T = Date.UTC(2026, 11, 11, 4, 0) / 1000; // Fri 2026-12-11 04:00 UTC

describe("cron", () => {
  test("next run in the schedule's own offset", () => {
    expect(nextRun("0 19 * * *", T, 0)).toBe(Date.UTC(2026, 11, 11, 19, 0) / 1000);
    expect(nextRun("0 3 * * *", T, 480)).toBe(Date.UTC(2026, 11, 11, 19, 0) / 1000); // 03:00 at +0800 is 19:00 UTC
    expect(nextRun("*/30 * * * *", T, 0)).toBe(T + 1800);
    expect(nextRun("0 9 * * 1", T, 0)).toBe(Date.UTC(2026, 11, 14, 9, 0) / 1000); // the next Monday
    expect(nextRun("0 9 13 * 1", T, 0)).toBe(Date.UTC(2026, 11, 13, 9, 0) / 1000); // day 13 or a Monday, whichever first
    expect(nextRun("@daily", T, 0)).toBe(Date.UTC(2026, 11, 12, 0, 0) / 1000);
    expect(parseCron("61 * * * *")).toBeNull();
    expect(parseCron("not cron")).toBeNull();
  });

  test("in words, with the zone and the local time when they differ", () => {
    expect(cronWords("*/30 * * * *")).toBe("every 30 min");
    expect(cronWords("5 * * * *")).toBe("hourly at :05");
    expect(cronWords("0 19 * * *")).toBe("daily 19:00");
    expect(cronWords("30 9 * * 1-5")).toBe("weekdays 09:30");
    expect(cronWords("0 8 * * 1,5")).toBe("weekly Mon, Fri 08:00");
    expect(cronWords("0 2 1 * *")).toBe("monthly on day 1 02:00");
    expect(cronWords("@reboot")).toBe("at boot");
    expect(cronWords("0 0-23/7 1 1 *")).toBe("cron 0 0-23/7 1 1 *");
    expect(inWords("0 19 * * *", "UTC", 0, nextRun("0 19 * * *", T, 0), 480)).toBe("daily 19:00 UTC (03:00 local)");
    expect(inWords("0 3 * * *", null, 480, null, 480)).toBe("daily 03:00");
  });
});

describe("a host's output", () => {
  test("macOS: launchd calendar and interval agents, a failed and an unloaded one, crontab with env names only", () => {
    const out = [
      "OS Darwin", "TZ +0800", `NOW ${T}`,
      'LAUNCHD\tcom.x.nightly\t{"Hour":3,"Minute":0}\t\tnightly.sh\t/tmp/nightly.log\t\t' + (T - 3600),
      "LAUNCHD\tcom.x.poll\t\t300\tpoll\t\t\t",
      'LAUNCHD\tcom.x.broken\t{"Hour":4,"Minute":15}\t\tbroken\t\t\t',
      'LAUNCHD\tcom.x.unloaded\t{"Hour":5}\t\tidle\t\ttrue\t',
      "LOADED\t-\t0\tcom.x.nightly", "LOADED\t123\t0\tcom.x.poll", "LOADED\t-\t78\tcom.x.broken",
      "ENV\tMAILTO", "ENV\tAPI_TOKEN", "CRON\t*/15 * * * *\tsync.sh",
    ].join("\n");
    const rows = parseHost(out, "this Mac", T, 480);
    const by = (n: string) => rows.find((r) => r.name === n)!;
    expect(by("com.x.nightly")).toMatchObject({ source: "launchd", words: "daily 03:00", next_at: Date.UTC(2026, 11, 11, 19, 0) / 1000, last: "ok", last_at: T - 3600, enabled: true, log: "/tmp/nightly.log" });
    expect(by("com.x.poll")).toMatchObject({ words: "every 5 min", next_at: null, last: "ok", enabled: true });
    expect(by("com.x.broken")).toMatchObject({ last: "failed", note: expect.stringContaining("last exit 78") });
    expect(by("com.x.unloaded")).toMatchObject({ enabled: false, words: "cron * 5 * * *" }); // launchd: no Minute is every minute of that hour
    expect(by("sync.sh")).toMatchObject({ source: "cron", words: "every 15 min", last: "unknown", note: "env: MAILTO, API_TOKEN" });
  });

  test("always-on services: launchd KeepAlive agents and enabled systemd --user services, running or not", () => {
    const mac = parseHost(["OS Darwin", "TZ +0800", `NOW ${T}`,
      "SERVICE\tcom.x.relay\ttrue\trelay\t/tmp/relay.log\t\t" + (T - 60),
      "SERVICE\tcom.x.crashy\tdict\tcrashy\t\t\t",
      "SERVICE\thomebrew.mxcl.postgresql\ttrue\tpostgres\t\t\t",
      "LOADED\t4242\t0\tcom.x.relay", "LOADED\t-\t1\tcom.x.crashy", "LOADED\t77\t0\thomebrew.mxcl.postgresql"].join("\n"), "this Mac", T, 480);
    const by = (n: string) => mac.find((r) => r.name === n)!;
    expect(by("com.x.relay")).toMatchObject({ type: "service", source: "launchd", words: "always on", next_at: null, last: "ok", enabled: true, note: "runs relay · running, pid 4242" });
    expect(by("com.x.crashy")).toMatchObject({ type: "service", words: "kept alive on conditions", last: "failed", note: expect.stringContaining("last exit 1") });
    expect(flagsOf(by("com.x.crashy"), T)).toEqual(["failed"]);
    const linux = parseHost(["OS Linux", "TZ +0000", `NOW ${T}`, `UNIT\tagent.service\tactive\talways\t@${T - 7200}\tsuccess`, "UNIT\tidle.service\tinactive\tno\t\tsuccess"].join("\n"), "emu", T, 480);
    expect(linux.find((r) => r.name === "agent")).toMatchObject({ type: "service", source: "systemd", words: "always on", last: "ok", last_at: T - 7200 });
    expect(flagsOf(linux.find((r) => r.name === "idle")!, T)).toEqual(["not running"]);
  });

  test("origin by name, and dormant: on but no run in schedules.dormant_d days", () => {
    expect(originOf("com.apple.Safari.History", [])).toBe("system");
    expect(originOf("homebrew.mxcl.postgresql", [])).toBe("system");
    expect(originOf("com.example.nightly", ["com.example."])).toBe("ours");
    expect(originOf("com.x.nightly", [])).toBe("other");
    const row = parseHost(["OS Darwin", "TZ +0800", 'LAUNCHD\tcom.x.n\t{"Hour":3}\t\tn\t/tmp/n.log\t\t' + (T - 20 * 86400), "LOADED\t-\t0\tcom.x.n"].join("\n"), "this Mac", T, 480)[0];
    expect(flagsOf(row, T, 14)).toEqual(["dormant"]);
    expect(flagsOf(row, T, 30)).toEqual([]);
    expect(flagsOf({ ...row, enabled: false }, T, 14)).toEqual(["inactive"]); // paused isn't dormant
  });

  test("Linux: systemd timers, a never-run one flagged, in the host's time", () => {
    const out = ["OS Linux", "TZ +0000", `NOW ${T}`,
      `TIMER\tbackup.timer\tbackup.service\t@${Date.UTC(2026, 11, 11, 6, 0) / 1000}\t@${T - 600}\tsuccess\t*-*-* 06:00:00 \tactive`,
      `TIMER\tweekly.timer\tweekly.service\t\t\t\tMon..Fri *-*-* 07:30:00\tinactive`,
      `TIMER\tnew.timer\tnew.service\t@${T + 60}\t\t\t*-*-* 04:01:00\tactive`,
      "CRON\t0 19 * * *\teval-nightly"].join("\n");
    const rows = parseHost(out, "emu", T, 480);
    expect(rows.find((r) => r.name === "backup")).toMatchObject({ source: "systemd", next_at: Date.UTC(2026, 11, 11, 6, 0) / 1000, last_at: T - 600, last: "ok", enabled: true, words: "daily 06:00 emu time (14:00 local)" });
    expect(rows.find((r) => r.name === "new")).toMatchObject({ last: "never", last_at: null });
    expect(rows.find((r) => r.name === "weekly")).toMatchObject({ words: "weekdays 07:30 emu time", enabled: false });
    expect(rows.find((r) => r.name === "eval-nightly")!.words).toBe("daily 19:00 emu time (03:00 local)");
  });

  test("the real host script never prints a secret value (a plist's env, a crontab's assignments and arguments)", async () => {
    const home = `${dir}/home`, bin = `${dir}/bin`;
    mkdirSync(`${home}/Library/LaunchAgents`, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(`${home}/Library/LaunchAgents/com.test.job.plist`, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.test.job</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>run --token=PLIST-ARG-SECRET</string></array>
<key>EnvironmentVariables</key><dict><key>API_KEY</key><string>PLIST-ENV-SECRET</string></dict>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict></dict></plist>`);
    writeFileSync(`${bin}/crontab`, `#!/bin/sh
cat <<'X'
# a comment with CRON-COMMENT-SECRET
API_TOKEN=CRON-ENV-SECRET
*/5 * * * * cd /srv && TOKEN=CRON-INLINE-SECRET ./sync.sh --key CRON-ARG-SECRET
@daily curl -H "Authorization: Bearer CRON-CURL-SECRET" https://x
X
`);
    chmodSync(`${bin}/crontab`, 0o755);
    const p = Bun.spawn(["sh", "-s"], { stdin: new Blob([HOST_SCRIPT]), stdout: "pipe", stderr: "ignore", env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
    const out = await new Response(p.stdout).text();
    await p.exited;
    expect(out).not.toMatch(/SECRET/);
    expect(out).toContain("CRON\t*/5 * * * *\tsync.sh");
    expect(out).toContain("CRON\t@daily\tcurl");
    expect(out).toContain("ENV\tAPI_TOKEN");
    if (process.platform === "darwin") expect(out).toMatch(/LAUNCHD\tcom\.test\.job\t\{"Hour":3,"Minute":0\}\t\tsh\t/);
  });
});

describe("discovery, cached, and GitLab", () => {
  let calls: string[][] = [];
  const GL_LIST = JSON.stringify([
    { id: 1, description: "Nightly eval-hard-gates", cron: "0 19 * * *", cron_timezone: "UTC", next_run_at: "2026-12-11T19:00:00.000Z", active: true, ref: "refs/heads/main", owner: { username: "kyl" }, variables: [{ key: "K", value: "GL-VAR-SECRET" }] },
    { id: 2, description: "sync-public every 30 minutes", cron: "*/30 * * * *", cron_timezone: "UTC", next_run_at: "2026-12-11T04:30:00.000Z", active: true, ref: "refs/heads/main" },
    { id: 3, description: "paused one", cron: "0 1 * * *", cron_timezone: "UTC", next_run_at: null, active: false, ref: "refs/heads/main" },
  ]);
  beforeEach(() => {
    calls = [];
    deps.run = async (argv, input) => {
      calls.push(argv);
      if (argv[0] === "sh" || argv.includes("sh -s")) return ["OS Darwin", "TZ +0800", "CRON\t0 3 * * *\tbackup.sh"].join("\n");
      if (argv[0] === "glab") {
        const path = argv[argv.length - 1];
        if (path.endsWith("/pipeline_schedules")) return GL_LIST;
        if (path.includes("/1/pipelines")) return "[]";
        if (path.includes("/2/pipelines")) return JSON.stringify([{ id: 9, status: "success", created_at: "2026-12-11T04:07:56Z", web_url: "https://gitlab.example/p/-/pipelines/9" }]);
        if (path.includes("/3/pipelines")) return JSON.stringify([{ id: 8, status: "failed", created_at: "2026-12-01T01:00:00Z", web_url: "https://gitlab.example/p/-/pipelines/8" }]);
      }
      return input === null ? null : "";
    };
    db.run("DELETE FROM cache WHERE key LIKE 'sched:%'");
  });

  test("this Mac and each Compute host are sources; GitLab projects are added; never ran and inactive are flagged", async () => {
    setSetting(db, UI, "compute.host_ssh", { mini: "u@mini" });
    setSetting(db, UI, "compute.host_probe", ["ssh", "-o", "BatchMode=yes"]);
    await call(db, "schedule.source.add", { kind: "gitlab", target: "gitlab.example/group/proj" }, UI);
    const r = (await call(db, "schedules", {}, agent)) as any; // reading is agent-safe
    expect(r.sources.map((s: any) => `${s.kind}:${s.target}`)).toEqual(["host:local", "host:mini", "gitlab:gitlab.example/group/proj"]);
    const nightly = r.schedules.find((s: any) => s.name === "Nightly eval-hard-gates");
    expect(nightly).toMatchObject({ source: "gitlab", where: "group/proj", words: expect.stringMatching(/^daily 19:00( UTC \(\d\d:00 local\))?$/), last: "never", enabled: true, owner: "kyl", flags: ["never ran"] });
    expect(r.schedules.find((s: any) => s.name === "paused one")).toMatchObject({ enabled: false, last: "failed", next_at: null, flags: ["failed", "inactive"] });
    expect(r.schedules.find((s: any) => s.name.startsWith("sync-public"))).toMatchObject({ last: "ok", link: "https://gitlab.example/p/-/pipelines/9" });
    expect(r.schedules.filter((s: any) => s.name === "backup.sh").map((s: any) => s.where).sort()).toEqual(["mini", "this Mac"]);
    expect(JSON.stringify(r)).not.toContain("GL-VAR-SECRET");
    expect(calls.find((c) => c[0] === "ssh" || c.includes("u@mini"))).toBeTruthy();
    expect(calls.every((c) => !c.some((a) => /pipeline_schedules\/\d+$/.test(a)))).toBe(true); // never the detail endpoint (it carries variables)
  });

  test("cached for compute.probe_ttl_s: a second look runs nothing; --fresh runs again", async () => {
    await listSchedules(db);
    const n = calls.length;
    await listSchedules(db);
    expect(calls.length).toBe(n);
    await listSchedules(db, { fresh: true });
    expect(calls.length).toBe(2 * n);
  });

  test("a failed source says why and the rest still show", async () => {
    const ok = deps.run;
    deps.run = async (argv, input) => (argv.includes("u@mini") ? null : ok(argv, input, 1000));
    const r = await listSchedules(db, { fresh: true });
    deps.run = ok;
    expect(r.sources.find((s) => s.target === "mini")).toMatchObject({ ok: false, error: "ssh to mini failed" });
    expect(r.schedules.some((s) => s.where === "this Mac")).toBe(true);
  });

  test("manual entries: the owner adds and removes them; agents can't remove; a removed source stays off", async () => {
    const { id } = (await call(db, "schedule.add", { name: "cloud routine", where: "claude.ai", cron: "0 6 * * *", tz: "UTC", owner: "someone", note: "weekly digest" }, UI)) as any;
    let r = await listSchedules(db);
    expect(r.schedules.find((s) => s.id === id)).toMatchObject({ source: "manual", where: "claude.ai", owner: "someone", next_at: expect.any(Number) });
    await expect(call(db, "schedule.add", { name: "bad", cron: "every day" }, UI)).rejects.toThrow(/cron/);
    await expect(call(db, "schedule.rm", { id }, agent)).rejects.toThrow(/owner's/);
    await call(db, "schedule.rm", { id }, UI);
    await call(db, "schedule.source.rm", { kind: "host", target: "mini" }, UI);
    r = await listSchedules(db, { fresh: true });
    expect(r.schedules.some((s) => s.id === id)).toBe(false);
    expect(r.sources.find((s) => s.target === "mini")).toMatchObject({ enabled: false });
    expect(r.schedules.some((s) => s.where === "mini")).toBe(false);
  });

  test("an agent's schedule is a request: Needs You with the line; the owner applies it, created by the agent", async () => {
    const r = (await call(db, "schedule.add", { name: "digest", cron: "0 6 * * 1", tz: "UTC", note: "weekly" }, agent)) as any;
    expect(r).toMatchObject({ requested: true, line: `chaos schedule apply ${r.request}` });
    expect((await listSchedules(db)).schedules.some((s) => s.name === "digest")).toBe(false);
    const item = db.query<{ needs_you: number; ask: string; status: string }, [number]>("SELECT needs_you, ask, status FROM items WHERE id = ?").get(r.item)!;
    expect(item).toMatchObject({ needs_you: 1, ask: r.line, status: "open" });
    expect(((await call(db, "schedule.requests", {}, agent)) as any).requests.map((q: any) => q.name)).toEqual(["digest"]);
    await expect(call(db, "schedule.apply", { id: r.request }, agent)).rejects.toThrow(/owner's/);
    await expect(call(db, "schedule.drop", { id: r.request }, { ...agent, actor: "cli:other" })).rejects.toThrow(/only they or the owner/);
    const { id } = (await call(db, "schedule.apply", { id: r.request }, UI)) as any;
    const row = (await listSchedules(db)).schedules.find((s) => s.id === id)!;
    expect(row).toMatchObject({ name: "digest", origin: "ours", creator: "cli:worker", source: "manual" });
    expect(db.query<{ status: string }, [number]>("SELECT status FROM items WHERE id = ?").get(r.item)!.status).toBe("done");
    await expect(call(db, "schedule.apply", { id: r.request }, UI)).rejects.toThrow(/already applied/);
    const d = (await call(db, "schedule.add", { name: "dropme", cron: "0 7 * * *" }, agent)) as any;
    await call(db, "schedule.drop", { id: d.request }, agent);
    expect(((await call(db, "schedule.requests", {}, agent)) as any).requests).toEqual([]);
    await call(db, "schedule.rm", { id }, UI);
  });

  test("what a source shows when first read is the baseline; a later arrival is new until the owner labels it", async () => {
    const base = deps.run;
    let extra = "";
    deps.run = async (argv, input, ms) => (argv[0] === "sh" ? ["OS Darwin", "TZ +0800", "CRON\t0 3 * * *\tbackup.sh", extra].join("\n") : base(argv, input, ms));
    try {
      const before = (await call(db, "schedules", { fresh: true }, agent)) as any;
      expect(before.schedules.filter((s: any) => s.where === "this Mac").every((s: any) => !s.flags.includes("new"))).toBe(true);
      extra = "CRON\t*/5 * * * *\tminer";
      const after = (await call(db, "schedules", { fresh: true }, agent)) as any;
      const miner = after.schedules.find((s: any) => s.name === "miner");
      expect(miner).toMatchObject({ reviewed: false, origin: "other", first_seen: expect.any(Number) });
      expect(miner.flags).toContain("new");
      await expect(call(db, "schedule.label", { key: miner.key, origin: "ours" }, agent)).rejects.toThrow(/owner's/);
      await call(db, "schedule.label", { key: miner.key, origin: "ours", creator: "cli:worker" }, UI);
      const labelled = ((await call(db, "schedules", {}, agent)) as any).schedules.find((s: any) => s.name === "miner");
      expect(labelled).toMatchObject({ origin: "ours", creator: "cli:worker", reviewed: true });
      expect(labelled.flags).not.toContain("new");
    } finally { deps.run = base; }
  });

  test("the shared filter applies: text", async () => {
    const r = (await call(db, "schedules", { text: "nightly" }, agent)) as any;
    expect(r.schedules.map((s: any) => s.name)).toEqual(["Nightly eval-hard-gates"]);
  });
});
