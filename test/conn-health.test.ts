// Connection health (conn-health.ts, public/conn-core.js, docs/connection-health.md): the probe every
// health.conn_probe_s per machine, its rows and retention, the drops it reads with their likely causes, the laptop's
// own sleep gaps (never an outage), the graph, the Health row, `chaos health connection` and the loop that never stops
// itself. A fake clock (each pass is given its time) and a fake probe (a spawn that answers from a scripted world).
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI } from "../store";
import { call } from "../api";
import * as probes from "../probes";
import * as conn from "../conn-health";
import { CardRoutes } from "../card-routes";
import "../public/glance-core.js";

const G = (globalThis as any).GlanceCore ?? (globalThis as any).Glance;
const dir = mkdtempSync(`${tmpdir()}/chaos-conn-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { conn.stopProbe(); closeDb(db); rmSync(dir, { recursive: true, force: true }); delete process.env.CHAOS_DATA_DIR; });

const MIN = 60_000;
const BETA: conn.Target = { machine: "beta", target: "beta", ssh: ["nice", "-n", "10", "ssh", "-o", "ConnectTimeout=6", "beta", "true"] };

/** What the world looks like at a minute: this machine's network, the far machine, and the tailscale path. */
interface World { self: boolean; peer: boolean; relayed: boolean }
const UP: World = { self: true, peer: true, relayed: false };

/** A fake spawn answering from the world at the pass's time; it records every argv it was asked to run. */
function fake(world: () => World, seen: string[][] = []): conn.Spawn {
  return async (argv) => {
    seen.push(argv);
    const w = world(), cmd = argv.filter((a) => a !== "nice" && a !== "-n" && a !== "10");
    const ok = (out: string) => ({ code: 0, out, err: "", ms: 40 });
    const no = (err: string) => ({ code: 1, out: "", err, ms: 40 });
    if (cmd[0] === "route" || cmd[0] === "ip") return w.self ? ok("   route to: default\n    gateway: 192.0.2.1\n") : no("route: writing to routing socket: not in table");
    if (cmd[0] === "ping") return w.self ? ok("64 bytes from 192.0.2.1: icmp_seq=0 ttl=64 time=4.2 ms\n") : no("Request timeout");
    if (cmd[0] === "ssh" && cmd[1] === "-G") return ok("user me\nhostname beta.example.test\nport 22\n");
    if (cmd[0] === "tailscale") return w.self && w.peer ? ok(`pong from beta (100.64.0.2) via ${w.relayed ? "DERP(sin) in 180ms" : "192.0.2.20:41641 in 8ms"}\n`) : no("ping timed out");
    if (cmd[0] === "ssh") return w.self && w.peer ? { code: 0, out: "", err: "", ms: 55 } : { code: 255, out: "", err: "ssh: connect to host beta port 22: Operation timed out\n", ms: 6000 };
    return no(`unexpected ${cmd.join(" ")}`);
  };
}

/**
 * Two hours, a pass every 30 s, ending now. Minutes:
 *   30-34 beta does not answer (host unreachable, 4 min)
 *   60-75 the laptop asleep (no pass), 75 a dark wake with no network, asleep again until 90
 *   95-100 relayed, 100-102 beta silent while relayed (relayed, 2 min)
 *   110-112 this machine has no network (laptop offline, 2 min)
 */
const END = Math.floor(Date.now() / MIN) * MIN, T0 = END - 120 * MIN;
function worldAt(m: number): World | null {
  if (m >= 60 && m < 90 && m !== 75) return null; // asleep: the timer never fires
  if (m === 75) return { self: false, peer: false, relayed: false };
  if (m >= 30 && m < 34) return { ...UP, peer: false };
  if (m >= 95 && m < 100) return { ...UP, relayed: true };
  if (m >= 100 && m < 102) return { ...UP, peer: false, relayed: true };
  if (m >= 110 && m < 112) return { self: false, peer: false, relayed: false };
  return UP;
}
async function simulate(logs: string[] = []) {
  let w: World = UP;
  const run = fake(() => w);
  for (let t = T0; t <= END; t += 30_000) {
    const m = (t - T0) / MIN, x = worldAt(m);
    if (!x) continue;
    if (m === 75 && t % MIN) continue; // one probe in the dark wake
    w = x;
    await conn.pass(db, { run, now: t, targets: [BETA], log: (s) => logs.push(s) });
  }
}

beforeEach(async () => {
  conn.stopProbe(); conn.ensure(db); probes.ensure(db);
  db.exec("DELETE FROM conn_samples; DELETE FROM probes");
  await call(db, "settings.set", { key: "health.conn_probe_s", value: "30" }, UI);
});

describe("the probe", () => {
  test("one short ssh per machine, niced, a fresh handshake with the probe's own ConnectTimeout first; never this machine", () => {
    const ts = conn.targets({ timeoutS: 6 }, { hostProbe: ["ssh", "-o", "ConnectTimeout=10", "-o", "BatchMode=yes"], hostSsh: { beta: "me@beta", [conn.here()]: "self", gamma: "gamma" } });
    expect(ts.map((t) => t.machine)).toEqual(["beta", "gamma"]);
    const argv = ts[0].ssh;
    expect(argv.slice(0, 4)).toEqual(["nice", "-n", "10", "ssh"]);
    expect(argv.indexOf("ConnectTimeout=6")).toBeLessThan(argv.indexOf("ConnectTimeout=10")); // ssh keeps the first value
    expect(argv).toContain("ControlMaster=no");
    expect(argv.filter((a) => a === "BatchMode=yes").length).toBe(1); // the probe's own, not doubled
    expect(conn.targets({ timeoutS: 6 }, { hostProbe: ["ssh"], hostSsh: { beta: "beta" } })[0].ssh).toContain("BatchMode=yes");
    expect(argv.slice(-2)).toEqual(["me@beta", "true"]);
    expect(conn.targets({ timeoutS: 6 }, { hostProbe: null, hostSsh: { beta: "beta" } })).toEqual([]);
  });

  test("a tailscale ping reads its time and path: direct, relayed through DERP, silent, or tailscale not knowing the machine", () => {
    expect(conn.parsePing("pong from beta (100.64.0.2) via 192.0.2.20:41641 in 8ms\n", "")).toEqual({ ms: 8, relay: null });
    expect(conn.parsePing("pong from beta (100.64.0.2) via DERP(sin) in 1.2s\n", "")).toEqual({ ms: 1200, relay: "DERP(sin)" });
    expect(conn.parsePing("", "ping timed out")).toEqual({ ms: null, relay: null });
    expect(conn.parsePing("", "no matching peer")).toBeNull();
  });

  test("ssh's errors in a few words", () => {
    expect(conn.sshError("ssh: connect to host beta port 22: Operation timed out", 255, 6)).toBe("connect timeout");
    expect(conn.sshError("Connection reset by 192.0.2.20 port 22", 255, 6)).toBe("connection reset");
    expect(conn.sshError("ssh: Could not resolve hostname beta", 255, 6)).toBe("name not resolved");
    expect(conn.sshError("", null, 6)).toBe("no answer in 10 s");
  });

  test("a pass writes one row per machine and one for this machine, records its probe time, and logs a drop once and its end once", async () => {
    const logs: string[] = [], seen: string[][] = [];
    let w: World = UP;
    const run = fake(() => w, seen);
    const rows = await conn.pass(db, { run, now: T0, targets: [BETA], log: (s) => logs.push(s) });
    expect(rows.map((r) => [r.kind, r.ok_n, r.relay_n])).toEqual([["self", 1, 0], ["peer", 1, 0]]);
    expect(rows[1]).toMatchObject({ machine: "beta", ssh_ms: 55, ts_ms: 8, ts_n: 1, error: null });
    expect(rows[0]).toMatchObject({ gateway_ms: 4.2, internet_ms: 4.2, error: null });
    expect(seen.find((a) => a.includes("tailscale"))).toEqual(["nice", "-n", "10", "tailscale", "ping", "-c", "1", "--timeout", "6s", "beta.example.test"]);
    expect(probes.view(db, T0).find((p) => p.kind === "connection" && p.host === "beta")).toMatchObject({ ok: true, cadence_s: 30, next_at: T0 + 30_000 });
    w = { ...UP, peer: false };
    await conn.pass(db, { run, now: T0 + 30_000, targets: [BETA], log: (s) => logs.push(s) });
    await conn.pass(db, { run, now: T0 + 60_000, targets: [BETA], log: (s) => logs.push(s) });
    w = UP;
    await conn.pass(db, { run, now: T0 + 90_000, targets: [BETA], log: (s) => logs.push(s) });
    expect(logs).toEqual(["connection: beta unreachable (connect timeout)", "connection: beta back after 60 s"]);
    expect((db.query("SELECT COUNT(*) AS n FROM conn_samples").get() as any).n).toBe(8); // no unique key: a row per probe
  });
});

describe("reading the rows", () => {
  test("three drops with their causes; the laptop's sleep and its dark wake are gaps, never drops", async () => {
    await simulate();
    const v = conn.view(db, { machine: "beta", since: "3h", now: END, graph: true });
    const m = v.machines[0];
    expect(m.periods.filter((p) => p.kind === "outage").map((p) => [conn.ConnCore.md(p.start).slice(6), p.length_ms! / MIN, p.cause])).toEqual([
      [conn.ConnCore.hm(T0 + 30 * MIN), 4, "host unreachable"], [conn.ConnCore.hm(T0 + 100 * MIN), 2, "relayed"], [conn.ConnCore.hm(T0 + 110 * MIN), 2, "laptop offline"],
    ]);
    const asleep = m.periods.filter((p) => p.kind === "asleep");
    expect(asleep.map((p) => p.cause)).toEqual(["laptop asleep", "dark wake", "laptop asleep"]);
    expect(asleep[0].start).toBeGreaterThanOrEqual(T0 + 60 * MIN);
    expect(asleep[2].end).toBeLessThanOrEqual(T0 + 90 * MIN);
    expect(m.periods.find((p) => p.kind === "relayed")).toMatchObject({ start: T0 + 95 * MIN, detail: "DERP(sin)" });
    expect(m.summary).toMatchObject({ drops: 3, longest_ms: 4 * MIN, down_since: null, causes: { "host unreachable": 1, relayed: 1, "laptop offline": 1 } });
    expect(m.line).toEqual({ state: "amber", text: "beta: 3 drops in 3 h, longest 4 min" });
    expect(m.href).toBe("/fleet/resources?m=beta#connection");
    expect(v.self.asleep.length).toBeGreaterThanOrEqual(2);
  });

  test("the graph: a strip cell per minute, sleep hatched and named, relayed shaded, both lines, each drop marked", async () => {
    await simulate();
    const m = conn.view(db, { machine: "beta", since: "2h", now: END, graph: true }).machines[0];
    const cells = conn.ConnCore.strip(db.query("SELECT * FROM conn_samples WHERE kind = 'peer' ORDER BY at").all() as conn.Row[], m.periods, END - 120 * MIN, END);
    expect(cells.length).toBe(120);
    const count = (s: string) => cells.filter((c: any) => c.state === s).length;
    expect(count("down")).toBe(8); // 4 + 2 + 2 minutes; the dark wake's minute is asleep
    expect(count("asleep")).toBeGreaterThanOrEqual(28);
    expect(cells.filter((c: any) => c.relayed).length).toBe(5);
    const svg = m.svg!;
    expect(svg.match(/class="conn-drop"/g)?.length).toBe(3);
    expect(svg).toContain('class="conn-asleep"');
    expect(svg).toContain("not an outage");
    expect(svg).toContain('class="conn-relay"');
    expect(svg).toContain('class="conn-ssh"');
    expect(svg).toContain('class="conn-ts"');
    expect(svg).toContain(">asleep<");
  });

  test("down now reads red with how long; a machine with no drops has no Health row", async () => {
    let w: World = UP;
    const run = fake(() => w);
    for (let i = 0; i < 4; i++) await conn.pass(db, { run, now: T0 + i * 30_000, targets: [BETA] });
    expect(conn.view(db, { machine: "beta", now: T0 + 120_000 }).machines[0].line).toBeNull();
    w = { ...UP, peer: false };
    for (let i = 4; i < 12; i++) await conn.pass(db, { run, now: T0 + i * 30_000, targets: [BETA] });
    const m = conn.view(db, { machine: "beta", now: T0 + 11 * 30_000 }).machines[0];
    expect(m.summary.down_since).toBe(T0 + 120_000);
    expect(m.line).toEqual({ state: "red", text: "beta: unreachable for 4 min" });
    w = { ...UP, self: false, peer: false };
    await conn.pass(db, { run, now: T0 + 12 * 30_000, targets: [BETA] });
    await conn.pass(db, { run: fake(() => UP), now: T0 + 13 * 30_000, targets: [BETA] });
    w = { ...UP, self: false, peer: false };
    for (let i = 14; i < 17; i++) await conn.pass(db, { run, now: T0 + i * 30_000, targets: [BETA] });
    expect(conn.view(db, { machine: "beta", now: T0 + 16 * 30_000 }).machines[0].line).toEqual({ state: "red", text: "beta: unreachable for 60 s (laptop offline)" }); // whose side it is
  });

  test("a board that went off reads board off, not asleep", async () => {
    const run = fake(() => UP);
    await conn.pass(db, { run, now: T0, targets: [BETA], note: "start" });
    await conn.pass(db, { run, now: T0 + 30_000, targets: [BETA] });
    await conn.pass(db, { run, now: T0 + 20 * MIN, targets: [BETA], note: "start" });
    const ps = conn.view(db, { machine: "beta", now: T0 + 21 * MIN }).machines[0].periods;
    expect(ps.map((p) => [p.kind, p.cause])).toEqual([["asleep", "board off"]]);
  });
});

describe("retention", () => {
  test("rows past health.conn_raw_h fold into 5-minute rows that still show their drop; rows past health.conn_keep_d go", async () => {
    const now = END, old = Math.floor((now - 30 * 3_600_000) / 300_000) * 300_000 + 2 * MIN; // 30 h ago, past the raw window; its drop straddles two 5-minute rows
    let w: World = UP;
    const run = fake(() => w);
    for (let i = 0; i < 20; i++) { w = i >= 4 && i < 8 ? { ...UP, peer: false } : UP; await conn.pass(db, { run, now: old + i * 30_000, targets: [BETA] }); }
    conn.insert(db, [{ at: now - 20 * 86_400_000, machine: "beta", kind: "peer", n: 1, ok_n: 1, ssh_ms: 50, ts_ms: null, ts_n: 0, relay_n: 0, relay: null, error: null, gateway_ms: null, internet_ms: null, note: null, span_s: 0 }]);
    const r = conn.compact(db, now, { rawH: 24, keepD: 14 });
    expect(r).toEqual({ folded: 40, dropped: 1 });
    const peer = db.query("SELECT * FROM conn_samples WHERE kind = 'peer' ORDER BY at").all() as conn.Row[];
    expect(peer.every((x) => x.span_s === 300)).toBe(true);
    expect(peer.reduce((a, x) => a + x.n, 0)).toBe(20);
    expect(peer.reduce((a, x) => a + x.n - x.ok_n, 0)).toBe(4);
    const drops = conn.view(db, { machine: "beta", since: "2d", now }).machines[0].periods.filter((p) => p.kind === "outage");
    expect(drops.map((p) => [p.length_ms! / MIN, p.approx])).toEqual([[2, true]]); // 4 missed probes of 30 s
    expect(conn.compact(db, now, { rawH: 24, keepD: 14 })).toEqual({ folded: 0, dropped: 0 }); // a bucket folds once
  });
});

describe("the loop", () => {
  test("0 turns it off with the reason; a failing pass is logged once, the loop goes on, and its recovery once", async () => {
    await call(db, "settings.set", { key: "health.conn_probe_s", value: "0" }, UI);
    expect(await conn.round(db, { now: T0, targets: [BETA] })).toBe(60_000);
    expect(probes.view(db, T0).find((p) => p.kind === "connection")).toMatchObject({ why: "off: health.conn_probe_s = 0", next_at: null });
    await call(db, "settings.set", { key: "health.conn_probe_s", value: "30" }, UI);
    const errs: string[] = [], logs: string[] = [];
    const boom: conn.Spawn = async () => { throw new Error("spawn failed"); };
    for (let i = 0; i < 3; i++) expect(await conn.round(db, { now: T0 + i * 30_000, targets: [BETA], run: boom, err: (s) => errs.push(s), log: (s) => logs.push(s) })).toBe(30_000);
    expect(errs).toEqual(["connection probe: a pass failed; it runs again every round"]);
    await conn.round(db, { now: T0 + 90_000, targets: [BETA], run: fake(() => UP), err: (s) => errs.push(s), log: (s) => logs.push(s) });
    expect(logs).toEqual(["connection probe: passes run again"]);
    expect(errs.length).toBe(1);
    expect((db.query("SELECT note FROM conn_samples WHERE kind = 'self'").get() as any).note).toBe("start"); // the process's first row
  });

  test("no machines configured: recorded as off, and why", async () => {
    await conn.round(db, { now: T0, targets: [] });
    expect(probes.view(db, T0).find((p) => p.kind === "connection")).toMatchObject({ why: "off: no machines (compute.host_ssh with compute.host_probe)" });
  });
});

describe("the surfaces", () => {
  test("chaos health connection: one machine's line and its drops; an unknown machine is not_found with the names", async () => {
    await simulate();
    const r = await call(db, "health.connection", { machine: "beta", since: "3h" }, UI);
    expect(r.machines.map((m: any) => m.machine)).toEqual(["beta"]);
    const lines = String(r.compact).split("\n");
    expect(lines[0]).toMatch(/^beta: up · ssh 55 ms · tailscale 8 ms direct · 3 drops in 3 h, longest 4 min \(1 laptop offline, 1 relayed, 1 host unreachable\) · relayed \d+ min$/);
    expect(lines.slice(1, 5).map((l) => l.replace(/^\s+\d\d-\d\d \d\d:\d\d\s+/, ""))).toEqual(["4 min    host unreachable: connect timeout", "5 min    relayed (up): DERP(sin)", "2 min    relayed: connect timeout", "2 min    laptop offline: no default route"]);
    expect(lines[lines.length - 1]).toMatch(/\(this machine\): network up .* not probing \d+ times?, .* \(asleep or board off; not outages\)$/);
    await expect(call(db, "health.connection", { machine: "nope" }, UI)).rejects.toMatchObject({ code: "not_found" });
    await expect(call(db, "health.connection", { since: "soon" }, UI)).rejects.toMatchObject({ code: "invalid" });
  });

  test("GET /api/connection?summary=1 carries each machine's Health line; the Health card row opens that machine's graph", async () => {
    await simulate();
    const res = await conn.handle(db, new URL("http://board/api/connection?summary=1&since=3h"), new Request("http://board/"));
    const body = await res!.json();
    expect(body.machines[0]).toMatchObject({ machine: "beta", up: true, line: { state: "amber", text: "beta: 3 drops in 3 h, longest 4 min" } });
    expect(body.machines[0].svg).toBeUndefined();
    expect(CardRoutes.row("connection", body.machines[0])).toBe("/fleet/resources?m=beta#connection");
    const hh = G.health({ connection: body.machines, service: "service" }, Math.floor(END / 1000));
    expect(hh.rows).toEqual([{ state: "amber", text: "beta: 3 drops in 3 h, longest 4 min", href: "/fleet/resources?m=beta#connection" }]);
    expect(CardRoutes.card("health", hh)).toBe("/fleet/resources?m=beta#connection");
  });
});
