// The network plugin (network.ts, docs/network.md): devices from tailscale status, the device allowlist (widened only
// by the owner at a terminal, by node ID, never this machine), what a tailnet request must prove (tailscale's
// proxy, a tailnet address, an allowed device), what an owner and a viewer device get, and serving (never funnel,
// refused while nobody is allowed). tailscale, whois and lsof are fakes here, except in the one test that runs lsof
// for real against a local process posing as the tailnet.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { deps as pluginDeps, grant, list as pluginList, revoke, BUILTIN, SPEAKS } from "../plugins";
import * as net from "../network";
import { peerOf } from "../network-peer";
import * as os from "../owner-session";
import * as oa from "../owner-approvals";
import * as gl from "../grant-ledger";
import * as ledger from "../decisions";
import { getSetting, setSetting } from "../settings";
import { grantsList } from "../grants";
import { translate } from "../grant-commands";
import { grants as allGrants } from "../grant-model";
import { can } from "../rules";
import { boardHosts, doorRefusal } from "../http-gate";

const dir = mkdtempSync(`${tmpdir()}/chaos-network-`);
const db = open(`${dir}/t.db`);
const fx = (n: string) => JSON.parse(readFileSync(`${import.meta.dir}/../contracts/fixtures/network-v1/${n}.json`, "utf8"));
const real = { ...net.deps }, realCheck = oa.terminal.check, realProbe = { ...gl.probe }, realLocate = pluginDeps.locate;
afterAll(() => { Object.assign(net.deps, real); oa.terminal.check = realCheck; Object.assign(gl.probe, realProbe); pluginDeps.locate = realLocate; closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const AGENT: Ctx = { actor: "cli:alpha", role: "agent" };
const PAGE: Ctx = { actor: "ui", role: "owner", browser: true };
const PHONE = "nOwnerPhone1CNTRL", LAB = "nLabBox11CNTRL", OTHER = "nOtherLaptop1CNTRL", SELF = "nBoardHost1CNTRL";
const IP: Record<string, string> = { [SELF]: "100.100.0.1", [PHONE]: "100.100.0.2", [LAB]: "100.100.0.3", [OTHER]: "100.100.0.4" };
const LISTEN = 39191;

let ran: string[][] = [];
let serveStatus: any = {};
let ends: net.Ends | null = { ours: true, others: [] };
function fakeTailscale(argv: string[]): net.Ran {
  ran.push(argv);
  const [bin, verb, ...rest] = argv;
  if (bin !== "tailscale") return { code: -1, out: "" };
  if (verb === "status") return { code: 0, out: JSON.stringify(fx("status")) };
  if (verb === "whois") {
    const id = Object.keys(IP).find((k) => IP[k] === rest.at(-1));
    const s = fx("status"), n = [s.Self, ...Object.values(s.Peer)].find((x: any) => x.ID === id) as any;
    return id ? { code: 0, out: JSON.stringify({ Node: { ID: 1, StableID: id, Name: n.DNSName, Hostinfo: { OS: n.OS } } }) } : { code: 1, out: "" };
  }
  if (verb === "serve" && rest[0] === "status") return { code: 0, out: JSON.stringify(serveStatus) };
  if (verb === "serve" && rest.includes("--bg")) { serveStatus = { TCP: { 443: { HTTPS: true } }, Web: { "board-host.tail0000.ts.net:443": { Handlers: { "/": { Proxy: rest.at(-1) } } } } }; return { code: 0, out: "" }; }
  if (verb === "serve" && rest.at(-1) === "off") { serveStatus = {}; return { code: 0, out: "" }; }
  return { code: 1, out: "" };
}
const asTerminal = () => { oa.terminal.check = () => null; gl.probe.tty = () => true; gl.probe.chain = () => ["-/bin/zsh", "/usr/bin/login"]; gl.probe.env = () => ({}); };
const allow = (v: Record<string, string>) => db.run("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('network.allowed_devices', ?, 0, 't') ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(v)]);
const req = (path: string, o: { ip?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  new Request(`http://board-host.tail0000.ts.net${path}`, { method: o.method ?? "GET", headers: { ...(o.ip ? { "x-forwarded-for": o.ip } : {}), ...o.headers }, ...(o.body ? { body: JSON.stringify(o.body) } : {}) });
const FROM = { address: "127.0.0.1", port: 50_000 };
const audits = () => ledger.auditRows(db);

beforeEach(() => {
  asTerminal();
  ran = []; serveStatus = {}; ends = { ours: true, others: [] };
  net.deps.run = async (argv) => fakeTailscale(argv);
  net.deps.ends = async () => ends;
  net.deps.listener = async () => ({ port: net.netPort(db), up: true, error: null });
  pluginDeps.locate = () => ({ path: "/opt/tailscale", digest: "t1", version: "1.0.0" });
  pluginList(db); // makes the plugin grants table
  db.run("DELETE FROM plugin_grants WHERE 1");
  db.run("DELETE FROM settings WHERE key LIKE 'network.%'");
  grant(db, OWNER, "tailscale", ["devices.read", "peers.whois"]);
  net.forgetCaches();
});

describe("devices", () => {
  test("status reads as this machine first, then its peers, each with its node ID, MagicDNS name and role", () => {
    const d = net.devicesOf(fx("status"), { [PHONE]: "owner" });
    expect(d.map((x) => [x.name, x.os, x.self, x.role, x.online])).toEqual([
      ["board-host", "macOS", true, null, true], ["owner-phone", "iOS", false, "owner", true], ["lab-box", "linux", false, null, true], ["other-laptop", "macOS", false, null, false]]);
    expect(d[3].last_seen).toBe("2026-12-01T10:00:00Z");
    expect(d[1].last_seen).toBeNull();
    expect(d[2].tags).toEqual(["tag:ci"]);
  });
  test("ungranted: no tailscale call and no devices, the grant line instead", async () => {
    revoke(db, AGENT, Number(db.query<{ id: number }, []>("SELECT id FROM plugin_grants").get()!.id));
    const v = await net.networkView(db);
    expect(v.devices).toEqual([]);
    expect(v.plugin.text).toContain("chaos plugin grant tailscale devices.read peers.whois");
    expect(ran).toEqual([]);
  });
});

describe("the allowlist", () => {
  test("only the owner at a terminal of their own allows a device, stored by node ID, with a ledger row", async () => {
    await expect(net.allow(db, AGENT, "owner-phone", "owner")).rejects.toThrow("only the owner");
    await expect(net.allow(db, PAGE, "owner-phone", "owner")).rejects.toThrow("only the owner");
    oa.terminal.check = () => "this command runs under a Claude session";
    await expect(net.allow(db, OWNER, "owner-phone", "owner")).rejects.toThrow("only the owner");
    asTerminal();
    const r = await net.allow(db, OWNER, "owner-phone", "owner");
    expect(getSetting(db, "network.allowed_devices")).toEqual({ [PHONE]: "owner" });
    expect(r.compact).not.toContain("every process");
    expect(audits().at(-1)!.audit).toMatchObject({ event: "grant", source: "network", key: `network:${PHONE}`, command: "grant network device owner-phone --as owner", class: "owner-terminal" });
    expect((await net.allow(db, OWNER, "Other Laptop", "owner")).compact).toContain("every process on it, agents included"); // a computer as owner: said so
    expect(grantsList(db).filter((g) => g.source === "network").map((g) => [g.id, g.revoke])).toEqual([[PHONE, `chaos network remove ${PHONE}`], [OTHER, `chaos network remove ${OTHER}`]]);
  });
  test("the grant grammar: chaos grant network device <node> --as owner|viewer runs network add, and the grant lists under network", async () => {
    expect(translate(["network", "device", "owner-phone"], { as: "owner" }).argv).toEqual(["network", "add", "owner-phone", "--role", "owner"]);
    expect(() => translate(["network", "phone"], { as: "owner" })).toThrow("network resource");
    expect(() => translate(["network", "device", "owner-phone"], {})).toThrow("--as is missing");
    await net.allow(db, OWNER, "owner-phone", "viewer");
    const g = allGrants(db, { domain: "network" });
    expect(g.map((x) => [x.resource, x.target, x.state, x.revoke])).toEqual([["network/device", PHONE, "live", expect.stringMatching(/^chaos grant revoke G\d+$/)]]);
    gl.revokeRow(db, AGENT, Number(g[0].id.slice(1)));
    expect(getSetting(db, "network.allowed_devices")).toEqual({});
  });
  test("never this machine, never an unknown device, and the role is owner or viewer", async () => {
    await expect(net.allow(db, OWNER, "board-host", "viewer")).rejects.toThrow("the machine the board runs on");
    await expect(net.allow(db, OWNER, SELF, "owner")).rejects.toThrow("the machine the board runs on");
    await expect(net.allow(db, OWNER, "nobody", "viewer")).rejects.toThrow("no tailnet device");
    await expect(net.allow(db, OWNER, "lab-box", "admin")).rejects.toThrow("owner or viewer");
    expect(getSetting(db, "network.allowed_devices")).toEqual({});
  });
  test("the setting: widened only at the owner's terminal, narrowed by anyone; its keys are node IDs", () => {
    expect(() => setSetting(db, AGENT, "network.allowed_devices", { [LAB]: "owner" })).toThrow("only be widened by the owner");
    expect(() => setSetting(db, PAGE, "network.allowed_devices", { [LAB]: "owner" })).toThrow("only be widened by the owner");
    expect(() => setSetting(db, OWNER, "network.allowed_devices", { "lab-box": "owner" })).toThrow("isn't a stable node ID");
    expect(() => setSetting(db, OWNER, "network.allowed_devices", { [LAB]: "admin" })).toThrow("owner or viewer");
    setSetting(db, OWNER, "network.allowed_devices", { [LAB]: "owner", [PHONE]: "viewer" });
    expect(() => setSetting(db, AGENT, "network.allowed_devices", { [LAB]: "owner", [PHONE]: "owner" })).toThrow("only be widened"); // viewer → owner widens
    setSetting(db, AGENT, "network.allowed_devices", { [PHONE]: "viewer" });
    expect(getSetting(db, "network.allowed_devices")).toEqual({ [PHONE]: "viewer" });
  });
  test("anyone takes a device off; its tailnet page sessions end", async () => {
    allow({ [PHONE]: "owner" });
    os.ensure(db);
    db.run("INSERT INTO owner_sessions (token_hash, csrf, created_at, expires_at, via) VALUES ('h1', 'c', 0, 9999999999, ?)", [`tailnet:${PHONE}`]);
    await net.COMMANDS.find((c) => c.name === "network.remove")!.run(db, { device: "owner-phone" }, AGENT);
    expect(getSetting(db, "network.allowed_devices")).toEqual({});
    expect(db.query<{ revoked_at: number | null }, []>("SELECT revoked_at FROM owner_sessions WHERE token_hash = 'h1'").get()!.revoked_at).not.toBeNull();
    expect(audits().at(-1)!.audit).toMatchObject({ event: "revoke", source: "network", key: `network:${PHONE}` });
  });
});

describe("what a tailnet request proves", () => {
  beforeEach(() => allow({ [PHONE]: "owner", [LAB]: "viewer", [SELF]: "owner" }));
  const admit = (o: Parameters<typeof req>[1] = {}, from = FROM) => net.admit(db, req("/", o), from, LISTEN);
  test("an allowed device through tailscale's proxy is admitted with its role", async () => {
    expect(await admit({ ip: IP[PHONE] })).toEqual({ ok: true, peer: { id: PHONE, name: "owner-phone", os: "iOS", role: "owner" } });
    expect(await admit({ ip: IP[LAB] })).toMatchObject({ ok: true, peer: { id: LAB, role: "viewer" } });
  });
  test("an unknown node is refused, and its refusal is one ledger row an hour", async () => {
    expect(await admit({ ip: IP[OTHER] })).toMatchObject({ ok: false, status: 403, code: "not_allowed", device: { id: OTHER, name: "other-laptop" } });
    const n = audits().length;
    const handler = async () => new Response("page");
    const r = await net.gateway(db, req("/", { ip: IP[OTHER] }), FROM, LISTEN, handler, async () => true);
    expect(r.status).toBe(403);
    expect(r.headers.get("x-chaos-network")).toBe("not_allowed");
    expect(await r.text()).toContain(`chaos grant network device ${OTHER} --as viewer`);
    await net.gateway(db, req("/", { ip: IP[OTHER] }), FROM, LISTEN, handler, async () => true);
    expect(audits().length).toBe(n + 1);
    expect(audits().at(-1)!.audit).toMatchObject({ event: "refused", source: "network", command: `tailnet request from other-laptop (${OTHER})` });
  });
  test("the decision is the rules engine's: can(network/device open <node>) answers the role, or why not", () => {
    const who = { pane: null, agent_token: "no token" };
    expect(can(db, who, { action: "open", resource: "network/device", target: PHONE, detail: { name: "owner-phone" } })).toMatchObject({ outcome: "allow", hold: "owner" });
    expect(can(db, who, { action: "open", resource: "network/device", target: OTHER })).toMatchObject({ outcome: "deny", line: `chaos grant network device ${OTHER} --as viewer` });
    expect(can(db, who, { action: "open", resource: "network/device", target: SELF, detail: { self: true } })).toMatchObject({ outcome: "deny", line: null });
  });
  test("a Host other than the board's tailnet name is refused; once known, the HTTP door takes that name as the board's", async () => {
    expect(await admit({ ip: IP[PHONE], headers: { host: "evil.example" } })).toMatchObject({ ok: false, code: "not_this_board" });
    expect(boardHosts(db).has("board-host.tail0000.ts.net")).toBe(true);
    expect(doorRefusal(db, req("/fleet", { ip: IP[PHONE] }))).toBeNull();
    expect(doorRefusal(db, new Request("http://evil.example/fleet"))).toContain("is not this board's address");
  });
  test("this machine is refused even when the list names it", async () => {
    expect(await admit({ ip: IP[SELF] })).toMatchObject({ ok: false, code: "this_machine" });
  });
  test("a local process holding the far end, a closed connection, or no proof of the proxy is refused", async () => {
    ends = { ours: true, others: [{ pid: 4242, command: "curl" }] };
    expect(await admit({ ip: IP[PHONE] })).toMatchObject({ ok: false, code: "local_process", why: expect.stringContaining("curl 4242") });
    ends = { ours: false, others: [] };
    expect(await admit({ ip: IP[PHONE] })).toMatchObject({ ok: false, code: "unproven" });
    ends = null;
    expect(await admit({ ip: IP[PHONE] })).toMatchObject({ ok: false, code: "unproven" });
    ends = { ours: true, others: [] };
    expect(await admit({ ip: IP[PHONE] }, { address: "100.100.0.2", port: 1 })).toMatchObject({ ok: false, code: "not_proxied" });
  });
  test("an address that isn't the tailnet's is refused before whois", async () => {
    for (const ip of [undefined, "10.0.0.5", "100.200.0.1", `${IP[PHONE]}, 100.100.0.3`, "8.8.8.8"]) expect(await admit({ ip })).toMatchObject({ ok: false, code: "not_tailnet" });
    expect(ran.filter((a) => a[1] === "whois")).toEqual([]);
    expect(net.tailnetIp("fd7a:115c:a1e0::9")).toBe(true);
  });
  test("without the tailscale plugin's grant every request gets 503", async () => {
    db.run("DELETE FROM plugin_grants WHERE 1");
    expect(await admit({ ip: IP[PHONE] })).toMatchObject({ ok: false, status: 503, code: "not_granted" });
  });
});

describe("what an owner and a viewer device get", () => {
  beforeEach(() => allow({ [PHONE]: "owner", [LAB]: "viewer" }));
  const readOnly = async (r: Request) => r.method === "GET";
  test("a viewer reads and is refused a write; the page sees its https address and its device", async () => {
    let seen: Request | null = null;
    const handler = async (r: Request) => { seen = r; return new Response("ok"); };
    expect((await net.gateway(db, req("/fleet", { ip: IP[LAB] }), FROM, LISTEN, handler, readOnly)).status).toBe(200);
    expect(seen!.url).toBe("https://board-host.tail0000.ts.net/fleet");
    expect(peerOf(seen!)).toMatchObject({ id: LAB, role: "viewer" });
    const w = await net.gateway(db, req("/api/op", { ip: IP[LAB], method: "POST", body: { op: "item.add" } }), FROM, LISTEN, handler, readOnly);
    expect(w.status).toBe(403);
    expect((await w.json()).error).toContain("read-only");
    expect((await net.gateway(db, req("/api/op", { ip: IP[PHONE], method: "POST", body: { op: "item.add" } }), FROM, LISTEN, handler, readOnly)).status).toBe(200);
  });
  test("an owner device gets its own page session, which counts only from that device while it is an owner", async () => {
    const handler = async (r: Request) => (await os.handle(db, new URL(r.url), r)) ?? new Response("no", { status: 404 });
    const same = { "sec-fetch-site": "same-origin" };
    const viewer = await net.gateway(db, req("/api/owner/session", { ip: IP[LAB], headers: same }), FROM, LISTEN, handler, readOnly);
    expect((await viewer.json()).owner).toBe(false);
    const r = await net.gateway(db, req("/api/owner/session", { ip: IP[PHONE], headers: same }), FROM, LISTEN, handler, readOnly);
    const s = await r.json();
    expect(s).toMatchObject({ owner: true, device: "owner-phone" });
    expect(r.headers.get("set-cookie")).toMatch(/^chaos_owner=[^;]+; HttpOnly; Secure; SameSite=Strict/);
    const cookie = r.headers.get("set-cookie")!.split(";")[0];
    const again = (ip: string) => net.gateway(db, req("/api/owner/session", { ip, headers: { ...same, cookie } }), FROM, LISTEN, handler, readOnly).then((x) => x.json());
    expect(await again(IP[PHONE])).toMatchObject({ owner: true, session: s.session });
    expect((await again(IP[LAB])).session).toBeUndefined(); // the phone's cookie from another device: not that session
    expect(await os.handle(db, new URL("http://b/api/owner/session"), new Request("http://b/api/owner/session", { headers: { ...same, cookie } }))!.then((x) => x!.json())).toMatchObject({ owner: false }); // nor on the loopback port
    net.disallowId(db, AGENT, PHONE);
    expect((await net.gateway(db, req("/api/owner/session", { ip: IP[PHONE], headers: { ...same, cookie } }), FROM, LISTEN, handler, readOnly)).status).toBe(403);
  });
  test("the board's own port refuses a forwarded request", () => {
    expect(net.forwarded(req("/", { ip: IP[PHONE] }))).toBe(true);
    expect(net.forwarded(req("/", { headers: { "tailscale-user-login": "someone@example.com" } }))).toBe(true);
    expect(net.forwarded(req("/"))).toBe(false);
    expect(net.forwardedRefusal().status).toBe(403);
  });
});

describe("serving", () => {
  const port = () => net.netPort(db);
  const target = () => `http://127.0.0.1:${port()}`;
  test("refused while no device is allowed, and for anyone but the owner at a terminal", async () => {
    await expect(net.serveOn(db, OWNER)).rejects.toThrow("no device is allowed yet");
    allow({ [PHONE]: "owner" });
    await expect(net.serveOn(db, AGENT)).rejects.toThrow("only the owner");
    expect(ran.filter((a) => a[1] === "serve" && a[2] !== "status")).toEqual([]);
  });
  test("on runs tailscale serve on 443 to the board's tailnet port, writes a ledger row, and off takes it down", async () => {
    allow({ [PHONE]: "owner" });
    const on = await net.serveOn(db, OWNER, { tries: 0, ms: 0 });
    expect(on.url).toBe("https://board-host.tail0000.ts.net/");
    expect(ran.filter((a) => a[1] === "serve" && a[2] !== "status")).toEqual([["tailscale", "serve", "--bg", "--https=443", target()]]);
    expect(audits().at(-1)!.audit).toMatchObject({ event: "grant", source: "network-serve", command: "network serve on" });
    await net.serveOn(db, OWNER, { tries: 0, ms: 0 }); // already served: no second serve
    expect(ran.filter((a) => a[1] === "serve" && a[2] === "--bg")).toHaveLength(1);
    await net.serveOff(db, AGENT);
    expect(ran.at(-1)).toEqual(["tailscale", "serve", "--https=443", "off"]);
    expect(serveStatus).toEqual({});
    expect(ran.flat().some((a) => /funnel/i.test(a))).toBe(false);
  });
  test("never funnel: refused while funnel is on, and the runner refuses any funnel command", async () => {
    allow({ [PHONE]: "owner" });
    serveStatus = { AllowFunnel: { "board-host.tail0000.ts.net:443": true } };
    await expect(net.serveOn(db, OWNER, { tries: 0, ms: 0 })).rejects.toThrow("serves the tailnet only");
    expect(() => net.tailscale(["funnel", "--bg", "443"])).toThrow("never runs tailscale funnel");
    expect(() => net.tailscale(["serve", "--funnel"])).toThrow("never runs tailscale funnel");
    expect(ran.flat().some((a) => /funnel/i.test(a))).toBe(false);
  });
  test("443 already serving something else, or the board's listener down, is refused with no serve", async () => {
    allow({ [PHONE]: "owner" });
    serveStatus = { Web: { "board-host.tail0000.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } };
    await expect(net.serveOn(db, OWNER, { tries: 0, ms: 0 })).rejects.toThrow("already serves http://127.0.0.1:3000");
    await net.serveOff(db, AGENT); // not the board's: left alone
    expect(ran.some((a) => a.at(-1) === "off")).toBe(false);
    serveStatus = {};
    net.deps.listener = async () => ({ port: port(), up: false, error: "port busy" });
    await expect(net.serveOn(db, OWNER, { tries: 0, ms: 0 })).rejects.toThrow("isn't listening for the tailnet");
    expect(ran.filter((a) => a[2] === "--bg")).toEqual([]);
  });
});

describe("for real", () => {
  test("a process on this machine posing as the tailnet is refused (lsof sees it)", async () => {
    allow({ [PHONE]: "owner" });
    net.deps.ends = real.ends;
    net.deps.run = async (argv) => (argv[0] === "lsof" ? real.run(argv, { timeoutMs: 5000 }) : fakeTailscale(argv));
    const srv: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r, s): Promise<Response> => net.gateway(db, r, s.requestIP(r), Number(srv.port), async () => new Response("page"), async () => true) });
    try {
      const r = await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { "x-forwarded-for": IP[PHONE] } });
      expect(r.status).toBe(403);
      expect(r.headers.get("x-chaos-network")).toBe(Bun.which("lsof") ? "local_process" : "unproven");
    } finally { srv.stop(true); }
  });
});

describe("the network/v1 contract", () => {
  const schema = JSON.parse(readFileSync(`${import.meta.dir}/../contracts/network-v1.schema.json`, "utf8")).$defs;
  const hasRequired = (o: any, def: any) => (def.required ?? []).every((k: string) => k in o);
  test("each fixture carries its definition's required fields, and the manifest names a contract the board speaks", () => {
    expect(hasRequired(fx("status"), schema.status)).toBe(true);
    expect([fx("status").Self, ...Object.values(fx("status").Peer)].every((n) => hasRequired(n, schema.node))).toBe(true);
    expect(hasRequired(fx("whois"), schema.whois) && hasRequired(fx("whois").Node, schema.whois.properties.Node)).toBe(true);
    expect(SPEAKS).toContain(BUILTIN.tailscale.contracts[0]);
    expect(net.serveFacts(fx("serve"), "board-host.tail0000.ts.net")).toEqual({ target: "http://127.0.0.1:39191", funnel: false, tcp: true });
  });
});
