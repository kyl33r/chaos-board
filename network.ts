// The network plugin (docs/network.md): the board on the owner's tailnet, for the devices the owner allowed.
// tailscale is a plugin like fleetq (plugins.ts): the board runs it only after the owner grants devices.read (its
// `status`, for the device list on Fleet) and peers.whois (its `whois`, to name the device a request came from).
//
// The tailnet has one login and many machines, other people's among them, so a login proves nothing: the board
// authorises by DEVICE, by its stable node ID, from network.allowed_devices (owner or viewer; empty to start;
// only the owner at a terminal widens it: chaos grant network device <node> --as owner|viewer, or chaos network add). `chaos network serve on` points `tailscale serve` (HTTPS, tailnet only,
// never funnel) at a loopback port of its own (network.port). Every request on that port must prove three things
// before it reaches a page: the connection is tailscale's proxy and not a process of this user (lsof sees only this
// user's processes; the proxy runs as another user, so a visible far end is a local process posing as the tailnet),
// the proxy named a tailnet address (X-Forwarded-For), and whois names an allowed device that isn't this machine.
// An owner device is the owner on the page (its own page session, no `chaos owner login`), a viewer device reads
// only, and anything else gets 403 and a ledger row. The board's own port refuses a forwarded request outright, so a
// tailnet request never reaches it with the loopback page's rights.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { CONFIG, PRODUCT } from "./config";
import { DEFAULTS } from "./defaults";
import { getSetting, NODE_ID, setSetting } from "./settings";
import { may, strip as pluginStrip } from "./plugins";
import { ownerAtTerminalNow } from "./owner-approvals";
import { BoardError, type Ctx } from "./store";
import * as gl from "./grant-ledger";
import { pin, type Peer, type Role } from "./network-peer";

const B = PRODUCT.cli;
const ROLES: readonly Role[] = ["owner", "viewer"];
const HTTPS_PORT = DEFAULTS.tailnetHttpsPort;

// ---- running tailscale and lsof ----

export interface Ran { code: number; out: string }
type Run = (argv: string[], o?: { timeoutMs?: number; interactive?: boolean }) => Promise<Ran>;
const spawnRun: Run = async (argv, o = {}) => {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = Bun.spawn(argv, o.interactive ? { stdio: ["inherit", "inherit", "inherit"] } : { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    t = setTimeout(() => p.kill(), o.timeoutMs ?? 10_000);
    const out = o.interactive ? "" : await new Response(p.stdout as ReadableStream).text();
    return { code: await p.exited, out };
  } catch { return { code: -1, out: "" }; } finally { clearTimeout(t); }
};

/** Who holds the two ends of a loopback connection: the board's own end (still established?) and every far end lsof can see. */
export interface Ends { ours: boolean; others: { pid: number; command: string }[] }
async function lsofEnds(port: number, listen: number): Promise<Ends | null> {
  const r = await deps.run(["lsof", "-nP", `-iTCP@${DEFAULTS.bind}:${port}`, "-FpcnT"], { timeoutMs: 5000 });
  if (r.code === -1) return null; // lsof isn't there: nothing can be proven
  const ours = `${DEFAULTS.bind}:${listen}->${DEFAULTS.bind}:${port}`, far = `${DEFAULTS.bind}:${port}->${DEFAULTS.bind}:${listen}`;
  const out: Ends = { ours: false, others: [] };
  let pid = 0, command = "", name = "";
  for (const l of r.out.split("\n")) {
    const k = l[0], v = l.slice(1);
    if (k === "p") pid = Number(v);
    else if (k === "c") command = v;
    else if (k === "f") name = "";
    else if (k === "n") { name = v; if (name === far) out.others.push({ pid, command: pid === process.pid ? "this board" : command }); }
    else if (k === "T" && v === "ST=ESTABLISHED" && name === ours && pid === process.pid) out.ours = true;
  }
  return out;
}

/** The board's own view of its tailnet listener (GET /api/network on its loopback port), for the CLI. */
async function boardListener(): Promise<{ port: number; up: boolean; error: string | null } | null> {
  try { const r = await fetch(`http://${DEFAULTS.bind}:${CONFIG.port}/api/network`, { signal: AbortSignal.timeout(3000) }); return r.ok ? (await r.json()).listener : null; } catch { return null; }
}

/** Swapped by tests (a fake tailscale, a fake lsof, a fake board) and nothing else. */
export const deps = { run: spawnRun, ends: lsofEnds, listener: boardListener };

/** Every tailscale command the board runs goes through here, and none of them is funnel: the board serves the tailnet only. */
export function tailscale(argv: string[], o?: { timeoutMs?: number; interactive?: boolean }): Promise<Ran> {
  if (argv.some((a) => /funnel/i.test(a))) throw new BoardError("the board never runs tailscale funnel: it serves the tailnet only", "forbidden", `${B} network serve on`);
  return deps.run(["tailscale", ...argv], o);
}
const json = (s: string): any => { try { return JSON.parse(s); } catch { return null; } };

// ---- devices ----

export interface Device { id: string; name: string; host: string; os: string; online: boolean; last_seen: string | null; tags: string[]; ips: string[]; self: boolean; role: Role | null }
/** The device list from `tailscale status --json`: this machine first, then its peers. */
export function devicesOf(status: any, allow: Record<string, Role> = {}): Device[] {
  const one = (n: any, self: boolean): Device | null => {
    const id = String(n?.ID ?? "");
    if (!id) return null;
    const dns = String(n.DNSName ?? "").replace(/\.$/, "");
    const seen = String(n.LastSeen ?? "");
    return { id, name: dns.split(".")[0] || String(n.HostName ?? id), host: String(n.HostName ?? ""), os: String(n.OS ?? ""), online: self || !!n.Online,
      last_seen: !seen || seen.startsWith("0001-") ? null : seen, tags: Array.isArray(n.Tags) ? n.Tags.map(String) : [], ips: Array.isArray(n.TailscaleIPs) ? n.TailscaleIPs.map(String) : [],
      self, role: self ? null : allow[id] ?? null };
  };
  return [one(status?.Self, true), ...Object.values(status?.Peer ?? {}).map((p) => one(p, false))].filter((d): d is Device => !!d);
}

export const allowed = (db: Database): Record<string, Role> => (getSetting(db, "network.allowed_devices") as Record<string, Role>) ?? {};
export const allowCount = (db: Database) => Object.keys(allowed(db)).length;
/** The loopback port tailscale serve forwards to: network.port, or the board's port + 1. */
export const netPort = (db: Database, boardPort = CONFIG.port) => Number(getSetting(db, "network.port")) || boardPort + 1;

const grantLine = `${B} plugin grant tailscale devices.read peers.whois`;
let statusCache: { at: number; v: any } | null = null, selfHost: string | null = null;
/** The board's own tailnet name (its MagicDNS name), once the board has read its tailnet status; the HTTP door accepts it as the board's address. */
export const tailnetHost = () => selfHost;
/** `tailscale status --json`, kept 15 s; null when ungranted or tailscale doesn't answer. */
async function status(db: Database, now = Date.now()): Promise<any | null> {
  if (!may(db, "tailscale", "devices.read")) return null;
  if (statusCache && now - statusCache.at < 15_000) return statusCache.v;
  const r = await tailscale(["status", "--json"]);
  const v = json(r.out);
  if (!v?.Self) return null;
  statusCache = { at: now, v };
  selfHost = String(v.Self.DNSName ?? "").replace(/\.$/, "").toLowerCase() || selfHost;
  return v;
}

/** One device by its stable node ID, its MagicDNS name or its host name (case-insensitive); an error names the candidates. */
export function findDevice(list: Device[], word: string): Device {
  const w = word.trim().toLowerCase();
  const byId = list.find((d) => d.id === word.trim());
  if (byId) return byId;
  const hits = list.filter((d) => d.name.toLowerCase() === w || d.host.toLowerCase() === w);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new BoardError(`"${word}" names ${hits.length} devices`, "invalid", `give its node ID: ${hits.map((d) => `${d.id} (${d.name}, ${d.os})`).join(", ")}`);
  throw new BoardError(`no tailnet device "${word}"`, "not_found", `${B} network devices lists them`);
}

async function deviceList(db: Database): Promise<Device[]> {
  const s = await status(db);
  if (!s) throw new BoardError("the board can't read the tailnet's devices", "forbidden", may(db, "tailscale", "devices.read") ? "is tailscale running? tailscale status" : `the owner types: ${grantLine}`);
  return devicesOf(s, allowed(db));
}

// ---- the allowlist ----

const NOT_HERE = "this is the machine the board runs on: every process on it, agents included, would get those rights. Open the board here on its loopback address instead";

export async function allow(db: Database, ctx: Ctx, word: string, role: string) {
  const line = `${B} grant network device ${word} --as ${role}`;
  if (!ownerAtTerminalNow(ctx)) throw new BoardError("only the owner, at a terminal of their own, allows a device onto the board", "forbidden", `the owner types it: ${line}`);
  if (!ROLES.includes(role as Role)) throw new BoardError(`--as ${role}: owner or viewer`, "invalid", `${B} grant network device ${word} --as viewer`);
  const d = findDevice(await deviceList(db), word);
  if (d.self) throw new BoardError(`${d.name}: ${NOT_HERE}`, "forbidden", `http://${DEFAULTS.bind}:${CONFIG.port}`);
  const next = { ...allowed(db), [d.id]: role as Role };
  gl.inTx(db, () => {
    setSetting(db, ctx, "network.allowed_devices", next, { ledger: false });
    gl.record(db, ctx, { event: "grant", source: "network", ref: d.id, command: `grant network device ${d.name} --as ${role}`, scope: `${d.name} (${d.id}, ${d.os || "?"}) opens the board as ${role}`, holder: `device ${d.name}` });
  });
  const machine = !/^(ios|android)$/i.test(d.os) && role === "owner" ? `\nnote: ${d.name} is a ${d.os || "computer"}; every process on it, agents included, gets owner rights here. A phone is the safer owner device.` : "";
  return { device: d, role, compact: `${d.name} (${d.id}) may open the board as ${role}. Revoke: ${B} network remove ${d.id}${machine}` };
}

/** Take a device off the list (anyone may: it only takes access away), and end its page sessions. */
export function disallowId(db: Database, ctx: Ctx, id: string, name = id) {
  const cur = allowed(db);
  if (!(id in cur)) throw new BoardError(`${name} isn't on the device allowlist`, "not_found", `${B} network devices`);
  const { [id]: _, ...next } = cur;
  gl.inTx(db, () => {
    setSetting(db, ctx, "network.allowed_devices", next, { ledger: false });
    gl.record(db, ctx, { event: "revoke", source: "network", ref: id, command: `network remove ${name}`, holder: `device ${name}` });
    if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'owner_sessions'").get())
      db.run("UPDATE owner_sessions SET revoked_at = unixepoch() WHERE via = ? AND revoked_at IS NULL", [`tailnet:${id}`]);
  });
  return { removed: id, compact: `${name} can't open the board any more` };
}

async function disallow(db: Database, ctx: Ctx, word: string) {
  const w = word.trim();
  if (w in allowed(db)) return disallowId(db, ctx, w);
  let d: Device;
  try { d = findDevice(await deviceList(db), w); } catch (e) {
    if (NODE_ID.test(w)) throw new BoardError(`${w} isn't on the device allowlist`, "not_found", `${B} network devices`);
    throw e;
  }
  return disallowId(db, ctx, d.id, d.name);
}

// ---- proving a request's device ----

/** A tailnet address: 100.64.0.0/10 or fd7a:115c:a1e0::/48. */
export function tailnetIp(ip: string): boolean {
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (m) return +m[1] >= 64 && +m[1] <= 127 && +m[2] <= 255 && +m[3] <= 255;
  return /^fd7a:115c:a1e0:[0-9a-f:]*$/i.test(ip);
}

const whoisCache = new Map<string, { at: number; v: { id: string; name: string; os: string } | null }>();
async function whois(ip: string, now: number) {
  const c = whoisCache.get(ip);
  if (c && now - c.at < 60_000) return c.v;
  const n = json((await tailscale(["whois", "--json", ip], { timeoutMs: 5000 })).out)?.Node;
  const id = String(n?.StableID ?? "");
  const v = id ? { id, name: String(n.Name ?? "").replace(/\.$/, "").split(".")[0] || String(n.ComputedName ?? id), os: String(n.Hostinfo?.OS ?? "") } : null;
  whoisCache.set(ip, { at: now, v });
  return v;
}

export type Admit = { ok: true; peer: Peer } | { ok: false; status: number; code: string; why: string; device?: { id: string; name: string } };
const no = (status: number, code: string, why: string, device?: { id: string; name: string }): Admit => ({ ok: false, status, code, why, ...(device ? { device } : {}) });

/** May this request on the network listener reach a page, and as whom? `from` is the connection's far end, `listen` the listener's port. */
export async function admit(db: Database, req: Request, from: { address: string; port: number } | null, listen: number, now = Date.now()): Promise<Admit> {
  if (!from || from.address !== DEFAULTS.bind) return no(403, "not_proxied", "this port answers tailscale serve only");
  const e = await deps.ends(from.port, listen);
  if (!e) return no(403, "unproven", "the board can't see who connected (lsof isn't installed)");
  if (e.others.length) return no(403, "local_process", `a process on this machine (${e.others.map((o) => `${o.command} ${o.pid}`).join(", ")}) posed as the tailnet`);
  if (!e.ours) return no(403, "unproven", "the connection closed before the board could check it");
  const ip = (req.headers.get("x-forwarded-for") ?? "").trim();
  if (!tailnetIp(ip)) return no(403, "not_tailnet", "the request didn't come through tailscale serve from a tailnet address");
  if (!may(db, "tailscale", "peers.whois", now) || !may(db, "tailscale", "devices.read", now)) return no(503, "not_granted", `the board's tailscale plugin isn't granted (the owner types: ${grantLine})`);
  const w = await whois(ip, now);
  if (!w) return no(403, "unknown_peer", `tailscale doesn't know ${ip}`);
  const s = await status(db, now);
  if (!s?.Self?.ID) return no(503, "no_status", "the board can't read this machine's tailnet status");
  const host = (req.headers.get("host") ?? new URL(req.url).host).replace(/:\d+$/, "").toLowerCase();
  if (!host || host !== tailnetHost()) return no(403, "not_this_board", `Host ${host.slice(0, 80) || "(none)"} is not this board's tailnet name`);
  // The one decision (rules.ts can): network/device open <node ID>.
  const { can } = require("./rules") as typeof import("./rules");
  const d = can<Role | null>(db, { pane: null, agent_token: "no token" }, { action: "open", resource: "network/device", target: w.id, detail: { name: w.name, self: String(s.Self.ID) === w.id } });
  if (d.outcome !== "allow" || !d.hold) return no(403, String(s.Self.ID) === w.id ? "this_machine" : "not_allowed", `${w.name}: ${d.reason}`, w);
  return { ok: true, peer: { id: w.id, name: w.name, os: w.os, role: d.hold } };
}

const told = new Map<string, number>();
/** Drop what the board remembers of tailscale's answers and of refusals already written (tests). */
export function forgetCaches() { statusCache = null; selfHost = null; whoisCache.clear(); told.clear(); }

/** May this node open the board, and as whom? From network.allowed_devices; never this machine (rules.ts asks it). */
export function allowedRole(db: Database, id: string, self: boolean): { role: Role | null; grant: string | null; why: string; self: boolean } {
  if (self) return { role: null, grant: null, why: NOT_HERE, self: true };
  const role = allowed(db)[id] ?? null;
  if (!role) return { role: null, grant: null, why: "not on the device allowlist (network.allowed_devices)", self: false };
  const { grantId } = require("./rules") as typeof import("./rules");
  return { role, grant: grantId(db, "network", id), why: "", self: false };
}
/** One ledger row per device (or local process) per hour for a refused tailnet request. */
function refusalRow(db: Database, a: Extract<Admit, { ok: false }>, now = Date.now()) {
  if (a.code === "unproven" || a.code === "not_granted" || a.code === "no_status") return;
  const key = a.device?.id ?? a.code;
  if (now - (told.get(key) ?? 0) < 3_600_000) return;
  told.set(key, now);
  const caller: gl.Caller = { actor: "board", pane: null, agent_token: "no token", harness: "board", wrapper: null, tty: false, class: "owner-page" };
  try {
    gl.inTx(db, () => gl.record(db, { actor: "board", role: "owner" }, { event: "refused", source: "network", ref: `refused:${key}`,
      command: a.device ? `tailnet request from ${a.device.name} (${a.device.id})` : "tailnet request", scope: `403: ${a.why}` }, Math.floor(now / 1000), caller));
  } catch (e) { console.error("network refusal row", e); }
}

function refusal(a: Extract<Admit, { ok: false }>): Response {
  const fix = a.code === "not_allowed" && a.device ? `\nThe owner allows it, at a terminal of their own: ${B} grant network device ${a.device.id} --as viewer` : "";
  return new Response(`${PRODUCT.name}: ${a.why}.${fix}\n`, { status: a.status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-chaos-network": a.code } });
}

/** A request on the board's own port that tailscale (or anything) forwarded: refused, so the tailnet never gets the loopback page's rights. */
export const forwarded = (req: Request) => req.headers.has("x-forwarded-for") || req.headers.has("tailscale-user-login");
export const forwardedRefusal = () => new Response(`${PRODUCT.name}: tailnet requests reach the board through ${B} network serve on, not its loopback port.\n`,
  { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "x-chaos-network": "forwarded" } });

// ---- the listener ----

type Handler = (req: Request) => Promise<Response>;
let listener: { port: number; up: boolean; error: string | null; server: ReturnType<typeof Bun.serve> | null } = { port: 0, up: false, error: null, server: null };
export const listenerState = () => ({ port: listener.port, up: listener.up, error: listener.error });

/** The network listener's request path: prove the device, pin it to the request, keep a viewer to reads. */
export async function gateway(db: Database, req: Request, from: { address: string; port: number } | null, listen: number, handler: Handler, viewerMay: (req: Request) => Promise<boolean>): Promise<Response> {
  const a = await admit(db, req, from, listen);
  if (!a.ok) { refusalRow(db, a); return refusal(a); }
  // tailscale serve speaks plain http to this port; the page's own address is https (redirects and links built from it).
  const u = new URL(req.url);
  u.protocol = "https:";
  u.port = "";
  const r = new Request(u.toString(), req);
  pin(r, a.peer);
  if (a.peer.role === "viewer" && !(await viewerMay(r)))
    return Response.json({ error: `${a.peer.name} opens this board read-only`, code: "forbidden", fix: `the owner makes it an owner device: ${B} grant network device ${a.peer.id} --as owner` }, { status: 403 });
  return handler(r);
}

/** Run the network listener while a device is allowed (checked every 10 s), on network.port. */
export function startListener(db: Database, boardPort: number, handler: Handler, viewerMay: (req: Request) => Promise<boolean>) {
  const tick = () => {
    const want = allowCount(db) > 0, port = netPort(db, boardPort);
    if (listener.server && (!want || listener.port !== port)) { listener.server.stop(true); listener = { port: 0, up: false, error: null, server: null }; }
    if (!want || listener.server) return;
    try {
      const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: DEFAULTS.bind, port, idleTimeout: 30, fetch: (req, srv) => gateway(db, req, srv.requestIP(req), port, handler, viewerMay) });
      listener = { port, up: true, error: null, server };
    } catch (e) {
      const error = `port ${port}: ${(e as Error).message}`;
      if (listener.error !== error) console.error(`network listener: ${error}`);
      listener = { port, up: false, error, server: null };
    }
  };
  tick();
  setInterval(tick, 10_000);
}

// ---- serving ----

/** The parts of `tailscale serve status --json` the board reads: who serves HTTPS on 443 here, and whether funnel is on. */
export function serveFacts(s: any, dns: string) {
  const host = `${dns}:${HTTPS_PORT}`;
  const target = String(s?.Web?.[host]?.Handlers?.["/"]?.Proxy ?? "") || null;
  const funnel = Object.entries(s?.AllowFunnel ?? {}).some(([k, v]) => !!v && (k === host || k.startsWith(`${dns}:`)));
  return { target, funnel, tcp: !!s?.TCP?.[String(HTTPS_PORT)] };
}
const sameTarget = (t: string | null, port: number) => { try { const u = new URL(String(t)); return u.protocol === "http:" && (DEFAULTS.loopbackHosts as readonly string[]).includes(u.hostname) && Number(u.port) === port; } catch { return false; } };

async function serveView(db: Database) {
  const s = await status(db);
  const dns = String(s?.Self?.DNSName ?? "").replace(/\.$/, "");
  const port = netPort(db);
  if (!dns) return { dns: null, url: null, port, target: null, funnel: false, ours: false };
  const f = serveFacts(json((await tailscale(["serve", "status", "--json"])).out) ?? {}, dns);
  return { dns, url: `https://${dns}/`, port, ...f, ours: sameTarget(f.target, port) };
}

export async function serveOn(db: Database, ctx: Ctx, wait = { tries: 15, ms: 1000 }) {
  if (!ownerAtTerminalNow(ctx)) throw new BoardError("only the owner, at a terminal of their own, puts the board on the tailnet", "forbidden", `the owner types it: ${B} network serve on`);
  const n = allowCount(db);
  if (!n) throw new BoardError("no device is allowed yet, so the board would answer nobody: allow your devices first", "invalid", `${B} network devices, then ${B} grant network device <device> --as owner`);
  if (!may(db, "tailscale", "devices.read") || !may(db, "tailscale", "peers.whois")) throw new BoardError("the board's tailscale plugin isn't granted", "forbidden", `the owner types: ${grantLine}`);
  const s = await status(db);
  if (!s || s.BackendState !== "Running") throw new BoardError("tailscale isn't running here", "invalid", "tailscale up, then again");
  const v = await serveView(db);
  if (v.funnel) throw new BoardError("tailscale funnel is on for this machine: the board serves the tailnet only, never the internet", "forbidden", `turn funnel off first: tailscale funnel --https=${HTTPS_PORT} off`);
  if (v.target && !v.ours) throw new BoardError(`port ${HTTPS_PORT} on the tailnet already serves ${v.target}`, "conflict", `free it first (tailscale serve --https=${HTTPS_PORT} off), or keep it`);
  let l = await deps.listener();
  for (let i = 0; i < wait.tries && !(l?.up && l.port === v.port); i++) { await Bun.sleep(wait.ms); l = await deps.listener(); }
  if (!l) throw new BoardError("the board isn't running here", "invalid", `${B} up, then again`);
  if (!l.up || l.port !== v.port) throw new BoardError(`the board isn't listening for the tailnet on ${v.port}${l.error ? ` (${l.error})` : ""}`, "invalid", "set network.port to a free port, or restart the board, then again");
  const target = `http://${DEFAULTS.bind}:${v.port}`;
  if (!v.ours) {
    const r = await tailscale(["serve", "--bg", `--https=${HTTPS_PORT}`, target], { interactive: true, timeoutMs: 120_000 });
    if (r.code !== 0) throw new BoardError(`tailscale serve failed (exit ${r.code})`, "conflict", `the board's command: tailscale serve --bg --https=${HTTPS_PORT} ${target}`);
  }
  const after = await serveView(db);
  if (!after.ours || after.funnel) throw new BoardError("tailscale doesn't serve the board as asked", "conflict", "tailscale serve status");
  gl.inTx(db, () => gl.record(db, ctx, { event: "grant", source: "network-serve", ref: "serve", command: "network serve on", scope: `the board on the tailnet at ${after.url} (${HTTPS_PORT} → ${target}) for ${n} allowed device${n === 1 ? "" : "s"}` }));
  return { url: after.url, target, devices: n, compact: `The board is on the tailnet at ${after.url} for ${n} allowed device${n === 1 ? "" : "s"}; every other device gets 403.\nOff: ${B} network serve off` };
}

export async function serveOff(db: Database, ctx: Ctx) {
  const v = await serveView(db);
  if (!v.dns) throw new BoardError("the board can't read this machine's tailnet name", "invalid", may(db, "tailscale", "devices.read") ? "tailscale status" : `the owner types: ${grantLine}`);
  if (!v.ours) return { off: true, compact: v.target ? `the board isn't served on the tailnet (port ${HTTPS_PORT} serves ${v.target}; left alone)` : "the board isn't served on the tailnet" };
  const r = await tailscale(["serve", `--https=${HTTPS_PORT}`, "off"], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new BoardError(`tailscale serve off failed (exit ${r.code})`, "conflict", `tailscale serve --https=${HTTPS_PORT} off`);
  gl.inTx(db, () => gl.record(db, ctx, { event: "revoke", source: "network-serve", ref: "serve", command: "network serve off", scope: `the board off the tailnet (${v.url})` }));
  return { off: true, compact: `The board is off the tailnet (${v.url} no longer answers).` };
}

export async function networkView(db: Database) {
  const plugin = pluginStrip(db, "tailscale");
  if (!plugin.found) return { plugin, devices: [], serve: null, listener: listenerState(), allowed: allowCount(db) };
  let devices: Device[] = [], serve = null, error: string | null = null;
  if (may(db, "tailscale", "devices.read")) {
    const s = await status(db);
    if (!s) error = "tailscale didn't answer (is it running?)";
    else {
      const rank = (d: Device) => (d.self ? 0 : d.role === "owner" ? 1 : d.role === "viewer" ? 2 : d.online ? 3 : 4);
      devices = devicesOf(s, allowed(db)).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
      serve = await serveView(db);
    }
  }
  return { plugin, error, devices, serve, listener: listenerState(), allowed: allowCount(db) };
}

const ago = (iso: string | null) => { if (!iso) return ""; const s = (Date.now() - Date.parse(iso)) / 1000; return s < 5400 ? `${Math.round(s / 60)}m ago` : s < 172_800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86_400)}d ago`; };
export function deviceLine(d: Device) {
  return `${d.online ? "●" : "○"} ${d.name.padEnd(24)} ${d.os.padEnd(8)} ${(d.self ? "this machine" : d.role ?? "-").padEnd(12)} ${d.id}${d.online ? "" : `  seen ${ago(d.last_seen)}`}${d.tags.length ? `  ${d.tags.join(",")}` : ""}`;
}

// ---- commands ----

export const COMMANDS: Command[] = [
  {
    name: "network.devices", summary: "The tailnet's devices (from the tailscale plugin): online or not, OS, last seen, tags, node ID, and whether each may open the board (owner, viewer) under network serve. Read-only.",
    props: {}, run: async (db) => {
      const v = await networkView(db);
      if (!v.plugin.found) return { ...v, compact: "tailscale isn't installed here" };
      if (!v.plugin.granted.includes("devices.read")) return { ...v, compact: v.plugin.text };
      return { ...v, compact: [v.plugin.text, v.error, v.serve?.ours ? `served at ${v.serve.url}` : "not served on the tailnet", ...v.devices.map(deviceLine)].filter(Boolean).join("\n") };
    },
  },
  {
    name: "network.add", write: true, noTx: true, summary: "Let a tailnet device open the board under network serve, as owner (the owner's page rights) or viewer (read-only). The owner only, at a terminal of their own. The device is named by its node ID, MagicDNS name or host name and stored by its node ID; never the board's own machine.",
    props: { device: { type: "string", description: "the device: node ID, MagicDNS name or host name (chaos network devices)" }, role: { type: "string", description: "owner or viewer", enum: [...ROLES] } },
    required: ["device", "role"], positional: ["device"], run: (db, a, ctx) => allow(db, ctx, String(a.device), String(a.role)),
  },
  {
    name: "network.remove", write: true, noTx: true, summary: "Take a device off the board's tailnet allowlist; its page sessions end. Anyone may: it only takes access away.",
    props: { device: { type: "string", description: "the device: node ID or name" } }, required: ["device"], positional: ["device"], run: (db, a, ctx) => disallow(db, ctx, String(a.device)),
  },
  {
    name: "network.serve", write: true, noTx: true, summary: "on: serve the board on the tailnet (tailscale serve, HTTPS on 443, tailnet only, never funnel) for the allowed devices; the owner only, at a terminal, and refused while no device is allowed. off: stop (anyone). status: the address, what 443 serves, the listener.",
    props: { action: { type: "string", description: "on, off or status", enum: ["on", "off", "status"] } }, required: ["action"], positional: ["action"],
    run: async (db, a, ctx) => {
      if (a.action === "on") return serveOn(db, ctx);
      if (a.action === "off") return serveOff(db, ctx);
      const v = await networkView(db);
      const s = v.serve;
      return { ...v, compact: [v.plugin.text ?? "tailscale isn't installed here", s ? (s.ours ? `served at ${s.url} → ${DEFAULTS.bind}:${s.port}` : `not served on the tailnet${s.target ? ` (${HTTPS_PORT} serves ${s.target})` : ""}`) : null,
        s?.funnel ? "warning: tailscale funnel is on for this machine" : null, `${v.allowed} device${v.allowed === 1 ? "" : "s"} allowed`].filter(Boolean).join("\n") };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/network") return null;
  return Response.json({ listener: listenerState(), allowed: allowCount(db) }, { headers: { "cache-control": "no-cache" } });
}
