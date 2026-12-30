// chaos service (docs/service.md): the LaunchAgent and the systemd --user unit it writes, what install and
// uninstall run and in what order, the dry run that writes nothing, who may run it, the status it reads,
// the restart chaos update and chaos up go through, and the Schedules page counting it as ours.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as svc from "../service";
import { classify } from "../perm-classes";
import { originOf } from "../schedules";
import { run, tempBoard } from "./helpers";

const temps: string[] = [];
afterAll(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

const SPEC: svc.Spec = { port: 4321, bun: "/opt/bun/bin/bun", cli: "/srv/board & co/cli.ts", root: "/srv/board & co", log: "/srv/data/logs/serve.log", env: { CHAOS_DB: "/srv/data/chaos.db", CHAOS_OPS_DIR: "/srv/ops", PATH: "/opt/bun/bin:/usr/bin:/bin" } };

/** A fake machine: files in a map, every command recorded, launchctl/systemctl answering from `loaded`. */
function machine(platform: NodeJS.Platform, o: { loaded?: boolean; files?: Record<string, string>; fail?: RegExp } = {}) {
  const files = new Map(Object.entries(o.files ?? {}));
  const ran: string[] = [];
  let loaded = !!o.loaded;
  const d: svc.Deps = {
    platform, home: "/h", uid: 501,
    run: (argv) => {
      const l = argv.join(" ");
      ran.push(l);
      if (o.fail?.test(l)) return { code: 5, out: "", err: "Bootstrap failed: 5: Input/output error" };
      if (argv[0] === "launchctl" && argv[1] === "print") return loaded ? { code: 0, out: "\tstate = running\n\tpid = 777\n\tlast exit code = 0\n", err: "" } : { code: 113, out: "", err: "Could not find service" };
      if (argv[0] === "systemctl" && argv[2] === "show") return { code: 0, out: loaded ? "LoadState=loaded\nActiveState=active\nMainPID=888\nExecMainStatus=0\n" : "LoadState=not-found\nActiveState=inactive\nMainPID=0\n", err: "" };
      if (/bootstrap|enable --now/.test(l)) loaded = true;
      if (/bootout|disable --now/.test(l)) loaded = false;
      return { code: 0, out: "", err: "" };
    },
    exists: (p) => files.has(p),
    read: (p) => files.get(p) ?? "",
    write: (p, t) => { ran.push(`write ${p}`); files.set(p, t); },
    remove: (p) => { ran.push(`rm ${p}`); files.delete(p); },
    stopBare: async (port) => { ran.push(`stop bare ${port}`); },
  };
  return { d, files, ran };
}

describe("the files", () => {
  test("the LaunchAgent: its label, this checkout's serve command on the port, KeepAlive, RunAtLoad, the log, the spec's environment only", () => {
    const p = svc.plist(SPEC);
    expect(p).toContain("<key>Label</key>\n  <string>dev.chaos-board.serve</string>");
    expect(p).toContain("<string>/opt/bun/bin/bun</string>\n    <string>/srv/board &amp; co/cli.ts</string>\n    <string>serve</string>\n    <string>--port</string>\n    <string>4321</string>");
    expect(p).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(p).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(p).toMatch(/<key>StandardOutPath<\/key>\s*<string>\/srv\/data\/logs\/serve\.log<\/string>/);
    expect(p).toMatch(/<key>StandardErrorPath<\/key>\s*<string>\/srv\/data\/logs\/serve\.log<\/string>/);
    const env = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(p)![1];
    expect([...env.matchAll(/<key>(\w+)<\/key>/g)].map((m) => m[1])).toEqual(["CHAOS_DB", "CHAOS_OPS_DIR", "PATH"]);
    expect(env).toContain("<string>/srv/ops</string>");
    expect(p).not.toContain("& co"); // escaped
  });

  test.skipIf(!Bun.which("plutil"))("plutil accepts the LaunchAgent", () => {
    const t = mkdtempSync(`${tmpdir()}/chaos-svc-`); temps.push(t);
    writeFileSync(`${t}/a.plist`, svc.plist(SPEC));
    const r = Bun.spawnSync(["plutil", "-lint", `${t}/a.plist`]);
    expect(r.exitCode).toBe(0);
    const arg = Bun.spawnSync(["plutil", "-extract", "ProgramArguments.4", "raw", "-o", "-", `${t}/a.plist`]).stdout.toString().trim();
    expect(arg).toBe("4321");
  });

  test("the systemd --user unit: the same command, Restart=always, the log appended, enabled at login", () => {
    const u = svc.unit(SPEC);
    expect(u).toContain('ExecStart=/opt/bun/bin/bun "/srv/board & co/cli.ts" serve --port 4321');
    expect(u).toContain("Restart=always");
    expect(u).toContain("StandardOutput=append:/srv/data/logs/serve.log");
    expect(u).toContain("Environment=CHAOS_DB=/srv/data/chaos.db\nEnvironment=CHAOS_OPS_DIR=/srv/ops\nEnvironment=PATH=/opt/bun/bin:/usr/bin:/bin\n");
    expect(u).toContain("WantedBy=default.target");
  });

  test("the environment: the database, the board's path settings that are set, PATH; never a pane, a parent pid or anything else", () => {
    const e = svc.serviceEnv({ CHAOS_OPS_DIR: "/srv/ops", CHAOS_CONFIG: "", CHAOS_PANE: "worker", CHAOS_PARENT_PID: "9", CHAOS_NOW: "1", UNRELATED: "x", PATH: "/opt/bin:/bin" }, "/srv/data/chaos.db");
    expect(e).toEqual({ CHAOS_DB: "/srv/data/chaos.db", CHAOS_OPS_DIR: "/srv/ops", PATH: "/opt/bin:/bin" });
    expect(Object.keys(e).at(-1)).toBe("PATH");
  });

  test("where each goes, and the port read back from it", () => {
    const mac = machine("darwin"), linux = machine("linux");
    expect(svc.fileOf(mac.d)).toBe("/h/Library/LaunchAgents/dev.chaos-board.serve.plist");
    expect(svc.fileOf(linux.d)).toBe("/h/.config/systemd/user/chaos-board.service");
    expect(svc.fileOf(machine("win32").d)).toBeNull();
    mac.files.set(svc.fileOf(mac.d)!, svc.plist(SPEC));
    linux.files.set(svc.fileOf(linux.d)!, svc.unit(SPEC));
    expect(svc.installedPort(mac.d)).toBe(4321);
    expect(svc.installedPort(linux.d)).toBe(4321);
    expect(svc.installedPort(machine("darwin").d)).toBeNull();
  });
});

describe("install and uninstall", () => {
  test("a dry run writes nothing and runs nothing that changes the machine", async () => {
    const m = machine("darwin");
    const p = await svc.install(SPEC, { dryRun: true }, m.d);
    expect(p.done).toBe(false);
    expect(p.text).toBe(svc.plist(SPEC));
    expect(p.commands).toEqual(["launchctl bootstrap gui/501 /h/Library/LaunchAgents/dev.chaos-board.serve.plist"]);
    expect(m.files.size).toBe(0);
    expect(m.ran.filter((l) => !l.startsWith("launchctl print"))).toEqual([]);
  });

  test("macOS: a reinstall boots the old job out, stops a bare server, writes the file, then bootstraps it", async () => {
    const m = machine("darwin", { loaded: true });
    await svc.install(SPEC, {}, m.d);
    const file = "/h/Library/LaunchAgents/dev.chaos-board.serve.plist";
    expect(m.ran.filter((l) => !l.startsWith("launchctl print"))).toEqual([
      "launchctl bootout gui/501/dev.chaos-board.serve", "stop bare 4321", `write ${file}`, `launchctl bootstrap gui/501 ${file}`,
    ]);
    expect(m.files.get(file)).toBe(svc.plist(SPEC));
  });

  test("a bootstrap that keeps failing says which command and what it said", async () => {
    const m = machine("darwin", { fail: /bootstrap/ });
    await expect(svc.install(SPEC, {}, m.d)).rejects.toThrow(/launchctl bootstrap .* failed \(exit 5\): Bootstrap failed/);
    expect(m.ran.filter((l) => l.includes("bootstrap"))).toHaveLength(3); // tried again twice
  });

  test("Linux: daemon-reload, then enable --now; uninstall disables, removes and reloads", async () => {
    const m = machine("linux");
    await svc.install(SPEC, {}, m.d);
    expect(m.ran.filter((l) => !l.includes(" show "))).toEqual(["stop bare 4321", "write /h/.config/systemd/user/chaos-board.service", "systemctl --user daemon-reload", "systemctl --user enable --now chaos-board.service"]);
    m.ran.length = 0;
    expect(svc.uninstall({}, m.d).removed).toBe(true);
    expect(m.ran.filter((l) => !l.includes(" show "))).toEqual(["systemctl --user disable --now chaos-board.service", "rm /h/.config/systemd/user/chaos-board.service", "systemctl --user daemon-reload"]);
    expect(m.files.size).toBe(0);
  });

  test("macOS uninstall: boot out and remove; a dry run lists that and changes nothing; with nothing installed, nothing", () => {
    const file = "/h/Library/LaunchAgents/dev.chaos-board.serve.plist";
    const m = machine("darwin", { loaded: true, files: { [file]: svc.plist(SPEC) } });
    expect(svc.uninstall({ dryRun: true }, m.d)).toMatchObject({ removed: false, commands: ["launchctl bootout gui/501/dev.chaos-board.serve", `rm ${file}`] });
    expect(m.files.has(file)).toBe(true);
    expect(svc.uninstall({}, m.d).removed).toBe(true);
    expect(m.files.has(file)).toBe(false);
    expect(svc.uninstall({}, machine("darwin").d)).toMatchObject({ removed: false, commands: [] });
  });

  test("an OS with no service manager is refused with the fallback", async () => {
    await expect(svc.install(SPEC, {}, machine("win32").d)).rejects.toThrow(/only macOS \(launchd\) and Linux/);
  });
});

describe("status", () => {
  test("launchctl print and systemctl show read as loaded, running, pid and last exit", () => {
    expect(svc.parseLaunchctl(0, "\tstate = running\n\tpid = 42\n\tlast exit code = 0\n")).toEqual({ loaded: true, running: true, pid: 42, last_exit: 0 });
    expect(svc.parseLaunchctl(0, "\tstate = not running\n\tlast exit code = 78\n")).toEqual({ loaded: true, running: false, pid: null, last_exit: 78 });
    expect(svc.parseLaunchctl(113, "")).toEqual({ loaded: false, running: false, pid: null, last_exit: null });
    expect(svc.parseSystemctl(0, "LoadState=loaded\nActiveState=failed\nMainPID=0\nExecMainStatus=1\n")).toEqual({ loaded: true, running: false, pid: null, last_exit: 1 });
    expect(svc.parseSystemctl(0, "LoadState=not-found\n").loaded).toBe(false);
  });

  test("the status lines: running with pid, port, last exit and whether it answers; not installed says how", () => {
    const file = "/h/Library/LaunchAgents/dev.chaos-board.serve.plist";
    const m = machine("darwin", { loaded: true, files: { [file]: svc.plist(SPEC) } });
    expect(svc.statusLines(svc.state(m.d), { pid: 777 })).toEqual([
      "service: installed · running · pid 777 · port 4321 · last exit 0 · answering",
      `launchd: dev.chaos-board.serve · ${file}`,
    ]);
    expect(svc.statusLines(svc.state(machine("darwin").d), null)[0]).toBe("service: not installed (dev.chaos-board.serve)");
  });
});

describe("the restart chaos update and chaos up go through", () => {
  const fakes = (installed: number | null, answers: (string | null)[]) => {
    const did: string[] = [];
    let i = 0;
    return { did, r: { installedPort: () => installed, kick: () => { did.push("kick"); }, bare: async () => { did.push("bare"); }, health: async () => { const v = answers[Math.min(i++, answers.length - 1)]; return v ? { version: v } : null; }, code: () => "new", tries: 5, sleepMs: 1 } };
  };

  test("with the service installed on that port: kickstart it and wait for the new code; never a bare server", async () => {
    const f = fakes(4321, [null, "old", "new"]);
    expect(await svc.restartBoard(4321, f.r)).toBe("service");
    expect(f.did).toEqual(["kick"]);
  });

  test("with no service, or one on another port: stop and start the process as before", async () => {
    for (const installed of [null, 9999]) {
      const f = fakes(installed, ["new"]);
      expect(await svc.restartBoard(4321, f.r)).toBe("process");
      expect(f.did).toEqual(["bare"]);
    }
  });

  test("a service that never answers on the new code fails the restart (so chaos update rolls back)", async () => {
    const f = fakes(4321, ["old"]);
    await expect(svc.restartBoard(4321, f.r)).rejects.toThrow(/didn't answer on port 4321 with the code on disk/);
  });
});

describe("the CLI", () => {
  // HOME is the test's folder; bun itself may make other folders there, so look for the service files only.
  const written = (home: string) => existsSync(`${home}/Library/LaunchAgents/${svc.LABEL}.plist`) || existsSync(`${home}/.config/systemd/user/${svc.UNIT}`);
  test("install --dry-run prints the file and the commands and writes nothing", async () => {
    const b = tempBoard(); temps.push(b.dir);
    const env = { ...b.env, HOME: b.dir };
    const r = await run(env, ["service", "install", "--dry-run", "--port", "4321"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^# .*(dev\.chaos-board\.serve\.plist|chaos-board\.service)$/m);
    expect(r.stdout).toContain("4321");
    expect(r.stdout).toMatch(/# then:\n(launchctl bootstrap|systemctl --user daemon-reload)/);
    expect(written(b.dir)).toBe(false);
  });

  test("an agent can't install or uninstall it, or read its log; status is anyone's", async () => {
    const b = tempBoard(); temps.push(b.dir);
    const env = { ...b.env, HOME: b.dir };
    for (const verb of ["install", "uninstall", "logs"]) {
      const r = await run(env, ["service", verb], { pane: "worker" });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/owner/);
    }
    expect(written(b.dir)).toBe(false);
    const s = await run(env, ["service", "status", "--json"], { pane: "worker" });
    expect(s.code).toBe(0);
    expect(s.out).toMatchObject({ ok: true, installed: false });
  });

  test("classes: install, uninstall and logs need an exact rule like settings; status is a board read", () => {
    for (const l of ["service install", "service uninstall --dry-run", "service logs"]) expect(classify(l)?.kind).toBe("secret");
    expect(classify("service status")?.id).toBe("P2");
  });
});

test("the Schedules page counts the board's own service as ours", () => {
  for (const n of svc.SERVICE_NAMES) expect(originOf(n, [])).toBe("ours");
  expect(originOf("com.example.other", [])).toBe("other");
});
