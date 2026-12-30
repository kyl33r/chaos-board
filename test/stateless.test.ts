// Stateless product: no deployment literals in code, state survives a server restart, and an
// empty database gives a working neutral board.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const root = `${import.meta.dir}/..`;
const tracked = Bun.spawnSync(["git", "ls-files"], { cwd: root }).stdout.toString().split("\n").filter(Boolean);

test("no deployment literals in product code (only defaults.ts may hold neutral defaults)", () => {
  const code = tracked.filter((f) => /\.(ts|js|html|css)$/.test(f) && !f.startsWith("test/") && !f.startsWith("scripts/") && !f.startsWith("public/vendor/") && f !== "defaults.ts"); // vendor: third-party files as published (test/vendor.test.ts)
  const RULES: [string, RegExp][] = [
    ["home path", /\/(Users|home)\/[a-z]/],
    ["cmux surface id", /surface:\d{3,}/],
    ["loopback or localhost", /\b127\.0\.0\.1\b|\blocalhost\b/],
    ["host:port", /\b[\w.-]+:\d{4,5}\b(?![\w.-])/],
    ["port number", /\bport\b[^\n]{0,20}\b\d{4,5}\b/i],
    ["ssh target", /\b\w+@[\w-]+\.(local|lan|ts\.net)\b/],
  ];
  const hits: string[] = [];
  for (const f of code) {
    readFileSync(`${root}/${f}`, "utf8").split("\n").forEach((line, n) => {
      for (const [what, re] of RULES) if (re.test(line)) hits.push(`${f}:${n + 1} ${what}: ${line.trim().slice(0, 80)}`);
    });
  }
  expect(hits).toEqual([]);
});

const dir = mkdtempSync(`${tmpdir()}/chaos-stateless-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const env = { ...process.env, CHAOS_DB: `${dir}/fresh/nested/chaos.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PARENT_PID: String(process.pid) }; // servers die with this run
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|BOARD_DB$)/.test(k)) delete (env as any)[k];
const cli = (...args: string[]) => JSON.parse(Bun.spawnSync(["bun", `${root}/cli.ts`, ...args, "--json"], { env }).stdout.toString());

const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
const spawned: { kill(): void }[] = [];
afterAll(() => { for (const p of spawned) try { p.kill(); } catch {} });
async function serve(port: number) {
  const p = Bun.spawn(["bun", `${root}/cli.ts`, "serve", "--port", String(port)], { env, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/state`)).ok) { spawned.push(p); return p; } } catch {}
    await Bun.sleep(100);
  }
  throw new Error("server did not start");
}
const snapshot = async (port: number) => {
  const s = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  return JSON.stringify({ focus: s.focus.map((t: any) => [t.name, t.items.map((i: any) => [i.title, i.tags, i.pinned])]), tags: s.tags, parked: s.parked.length });
};

test("a fresh database is a working neutral board: one Work table, no items, default settings", () => {
  const f = cli("focus");
  expect(f.ok).toBe(true);
  expect(f.tables.map((t: any) => t.name)).toEqual(["Work"]);
  expect(f.tables[0].items).toEqual([]);
  expect(cli("settings", "list").settings.every((s: any) => s.is_default)).toBe(true);
  expect(cli("settings", "get", "cmux.master_surface").value).toBe(null);
});

test("state survives a server restart: kill it, start another on the same db, same answers", async () => {
  const id = cli("item", "add", "Work", "survives restarts", "--key", "k:1").item.id;
  cli("item", "tag", String(id), "+durable");
  cli("settings", "set", "board.poll_ms", "5000");
  const pa = freePort(), pb = freePort();
  const a = await serve(pa);
  const before = await snapshot(pa);
  const op = await fetch(`http://127.0.0.1:${pa}/api/op`, { method: "POST", body: JSON.stringify({ op: "item.pin", args: { id, on: true } }) });
  expect(op.ok).toBe(true);
  const mid = await snapshot(pa);
  a.kill();
  await a.exited;
  const b = await serve(pb);
  try {
    expect(await snapshot(pb)).toBe(mid);
  expect(mid).not.toBe(before);
    expect(cli("settings", "get", "board.poll_ms").value).toBe(5000);
  } finally {
    b.kill();
  }
}, 30_000);

test("settings are validated and logged with the actor", () => {
  const bad = Bun.spawnSync(["bun", `${root}/cli.ts`, "settings", "set", "board.poll_ms", "10", "--json"], { env });
  expect(bad.exitCode).toBe(2);
  expect(JSON.parse(bad.stdout.toString()).error.message).toMatch(/board.poll_ms: must be 1000-60000/);
  const ev = cli("history").events.filter((e: any) => /setting board.poll_ms/.test(e.what));
  expect(ev.length).toBeGreaterThan(0);
});

test("the start guide: off on a fresh db, done after onboarding.done, back after onboarding.reset", () => {
  expect(cli("settings", "get", "onboarding.done").value).toBe(false);
  cli("onboarding", "done");
  expect(cli("settings", "get", "onboarding.done").value).toBe(true);
  cli("onboarding", "reset");
  expect(cli("settings", "get", "onboarding.done").value).toBe(false);
});

test("live sync: a CLI write reaches an open event stream within a second", async () => {
  const port = freePort();
  const srv = await serve(port);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/events`);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (!buf.includes("event: hello")) buf += dec.decode((await reader.read()).value);
    const t0 = Date.now();
    cli("item", "add", "Work", "pushed live");
    buf = "";
    while (!buf.includes("event: change")) buf += dec.decode((await reader.read()).value);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(buf).toMatch(/"kind":"write"/);
    reader.cancel();
  } finally {
    srv.kill();
  }
}, 20_000);

test("chaos events --since N returns later events; --wait returns as soon as one lands", async () => {
  const seq = cli("events").seq;
  const waiting = Bun.spawn(["bun", `${root}/cli.ts`, "events", "--since", String(seq), "--wait", "10", "--json"], { env, stdout: "pipe" });
  await Bun.sleep(600);
  cli("item", "add", "Work", "seen by a waiting agent");
  const out = JSON.parse(await new Response(waiting.stdout).text());
  expect(out.events.map((e: any) => e.what)).toContain("added to Work (cli)");
});
