// The HTTP door (http-gate.ts, docs/permissions.md "Who an HTTP request is"): another address or another site's write is
// refused before any handler, with a ledger row; a request without the page's proof is an unknown HTTP agent, never the
// owner; and an owner-only call (an apply, a force, a security setting, a grant, a review, an approval) needs the owner's
// session too, which the page token alone is not.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { uiToken } from "../gate";
import * as os from "../owner-session";
import { terminal } from "../owner-approvals";
import { callerOf, doorRefusal, ownerOnly, viewSetting, HTTP_AGENT, PAGE_CTX } from "../http-gate";
import { handle as actHandle } from "../actions";
import { handle as layoutsHandle } from "../layouts";

const dir = mkdtempSync(`${tmpdir()}/chaos-http-gate-`);
const db = open(`${dir}/t.db`);
const realCheck = terminal.check;
afterAll(() => { terminal.check = realCheck; closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const BIND = "127.0.0.1";
const at = (headers: Record<string, string>, method = "POST", host = `${BIND}:4900`) => new Request(`http://${host}/api/op`, { method, headers });

async function login() {
  terminal.check = () => null;
  const { url } = os.mintLogin(db, OWNER);
  terminal.check = realCheck;
  const res = (await os.handle(db, new URL(url), new Request(url)))!;
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  const s = await (await os.handle(db, new URL("http://b/api/owner/session"), new Request("http://b/api/owner/session", { headers: { cookie, "sec-fetch-site": "same-origin" } })))!.json();
  return { cookie, csrf: s.csrf as string, session: s.session as number };
}
const PAGE = () => ({ "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" });

describe("the door", () => {
  test("a Host that isn't the board's address is refused (DNS rebinding); the bind address and loopback names pass", () => {
    expect(doorRefusal(db, at({}, "GET", "evil.example:4900"), BIND)).toMatch(/not this board's address/);
    expect(doorRefusal(db, at({ host: "evil.example" }, "GET"), BIND)).toMatch(/not this board's address/);
    for (const h of [`${BIND}:4900`, "localhost:4900", "[::1]:4900"]) expect(doorRefusal(db, at({}, "GET", h), BIND)).toBeNull();
    expect(doorRefusal(db, at({}, "GET", "10.1.2.3:4900"), "10.1.2.3")).toBeNull();
  });

  test("a write from another origin or another site is refused; the page's own and a plain client's pass", () => {
    expect(doorRefusal(db, at({ origin: "https://evil.example" }), BIND)).toMatch(/Origin/);
    expect(doorRefusal(db, at({ origin: "http://localhost:3000" }), BIND)).toMatch(/Origin/); // another local app is another origin
    expect(doorRefusal(db, at({ origin: "null" }), BIND)).toMatch(/Origin/);
    expect(doorRefusal(db, at({ "sec-fetch-site": "cross-site" }), BIND)).toMatch(/cross-site write/);
    expect(doorRefusal(db, at({ "sec-fetch-site": "same-site" }), BIND)).toMatch(/same-site write/);
    expect(doorRefusal(db, at({ origin: `http://${BIND}:4900`, "sec-fetch-site": "same-origin" }), BIND)).toBeNull();
    expect(doorRefusal(db, at({}), BIND)).toBeNull(); // curl: no Origin; the caller check makes it an agent
  });
});

describe("who a request is", () => {
  test("no proof is an unknown HTTP agent; the page token is the page; the page with the owner's session is the owner, proven", async () => {
    expect(callerOf(db, at({})).ctx).toEqual(HTTP_AGENT);
    expect(callerOf(db, at({ "x-chaos-ui": uiToken() })).ctx).toEqual(HTTP_AGENT); // no Sec-Fetch-Site
    expect(callerOf(db, at(PAGE())).ctx).toEqual(PAGE_CTX);
    const s = await login();
    const c = callerOf(db, at({ ...PAGE(), cookie: s.cookie, "x-chaos-csrf": s.csrf }));
    expect(c).toMatchObject({ page: true, owner: s.session, ctx: { actor: "ui", role: "owner", browser: true, session: `owner-page:${s.session}` } });
    expect(callerOf(db, at({ ...PAGE(), cookie: s.cookie, "x-chaos-csrf": "guess" })).owner).toBeNull();
  });

  test("the owner's calls: applies and forces, security settings, grants and reviews, merge trains; not previews or view settings", () => {
    expect(ownerOnly("panes.close", { apply: true })).toMatch(/owner's/);
    expect(ownerOnly("panes.close", { force: true })).toMatch(/owner's/);
    expect(ownerOnly("panes.close", {})).toBeNull();
    expect(ownerOnly("panes.merge", { apply: true })).toMatch(/owner's/);
    expect(ownerOnly("focus.close", { tag: "x" })).toBeNull();
    expect(ownerOnly("focus.close", { tag: "x", apply: true })).toMatch(/owner's/);
    for (const key of ["agents.tokens", "approvals.passkey", "approvals.origin", "spawn.command", "server.bind", "no.such.key"]) expect(ownerOnly("settings.set", { key, value: "x" })).toMatch(/security setting/);
    expect(ownerOnly("settings.reset", {})).toMatch(/every setting/);
    for (const key of ["ui.theme", "page.sidebar.folded", "board.poll_ms", "filter.tags"]) { expect(viewSetting(key)).toBe(true); expect(ownerOnly("settings.set", { key, value: "x" })).toBeNull(); }
    for (const op of ["grants.reviewed", "decide.ok", "backup.restore", "secrets.allow", "table.delete"]) expect(ownerOnly(op, { name: "x", ids: "1", id: 1 })).toMatch(/owner's/);
    expect(ownerOnly("train.run", { name: "t", dry_run: true })).toBeNull();
    expect(ownerOnly("train.run", { name: "t" })).toMatch(/owner's/);
    for (const op of ["item.add", "item.pin", "settings.list", "onboarding.done", "panes.audit"]) expect(ownerOnly(op, {})).toBeNull();
    // A pane move (Panes → Move to…): the dry run is the page's, the move and its cancel the owner's; the moving pane's ready mark is its own.
    expect(ownerOnly("move", { pane: "p", to: "m", dry_run: true })).toBeNull();
    expect(ownerOnly("move", { pane: "p", to: "m" })).toMatch(/owner's/);
    expect(ownerOnly("move.cancel", { pane: "p" })).toMatch(/owner's/);
    expect(ownerOnly("move.ready", { pane: "p" })).toBeNull();
    expect(ownerOnly("storage.apply", { machine: "m" })).toBeNull(); // a P-go class: the same for the page as for an agent's CLI
  });
});

describe("the handlers take their caller from the door", () => {
  test("POST /api/act: an approval needs the owner's session (the page token alone is refused, with a ledger row); a plain client is no owner", async () => {
    const item = ((await call(db, "item.add", { table: "Work", title: "Approve the plan", needs_you: true, ask: "yes?" }, OWNER)) as any).item.id;
    const act = (h: Record<string, string>, action = "approve") => actHandle(db, new URL("http://b/api/act"), new Request("http://b/api/act", { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ action, item: Number(item) }) }));
    const r = (await act(PAGE()))!;
    expect(r.status).toBe(403);
    expect((await r.json()).error).toMatch(/owner's session/);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM decisions WHERE title LIKE 'Refused over HTTP: act approve%'").get()!.n).toBe(1);
    expect((await act({}))!.status).toBe(403); // owner actions need the page at all
    expect((await act({}, "copy"))!.status).toBe(200); // agent-safe, as an unknown HTTP agent
  });

  test("PUT /api/layouts without the page's proof saves the caller's own layout, never the owner's", async () => {
    const put = (h: Record<string, string>) => layoutsHandle(db, new URL("http://b/api/layouts"), new Request("http://b/api/layouts", { method: "PUT", headers: h, body: JSON.stringify({ breakpoint: "laptop", diff: { moves: { w: 12 } } }) }));
    expect((await put({}))!.status).toBe(200);
    const owners = db.query<{ n: number }, []>("SELECT COUNT(*) n FROM layouts WHERE user = 'owner'").get();
    expect(owners?.n ?? 0).toBe(0);
    expect((await put(PAGE()))!.status).toBe(200);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM layouts WHERE user = 'owner'").get()!.n).toBeGreaterThan(0);
  });
});

describe("the server", () => {
  const env = { ...process.env, CHAOS_DB: `${dir}/srv.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PARENT_PID: String(process.pid), CHAOS_NO_NOTIFY: "1" };
  for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|BOARD_DB$)/.test(k)) delete (env as any)[k];
  const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };

  test("curl and other sites get no owner: owner ops are refused with 403, settings stay, and a foreign Host reads nothing", async () => {
    const port = freePort(), base = `http://${BIND}:${port}`;
    const p = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve", "--port", String(port)], { env, stdout: "ignore", stderr: "ignore" });
    try {
      let up = false;
      for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(`${base}/api/health`)).ok; } catch { await Bun.sleep(100); } }
      expect(up).toBe(true);
      const op = (op: string, args: unknown, headers: Record<string, string> = {}) => fetch(`${base}/api/op`, { method: "POST", headers, body: JSON.stringify({ op, args }) });
      // A plain local client: an unknown agent. Owner-only calls are refused at the door.
      for (const [name, args] of [["panes.close", { apply: true, force: true }], ["settings.set", { key: "agents.tokens", value: "off" }], ["settings.set", { key: "approvals.passkey", value: "false" }], ["grants.reviewed", {}]] as const) {
        const r = await op(name, args);
        expect(r.status).toBe(403);
        expect((await r.json()).code).toBe("forbidden");
      }
      // The page token alone (scraped from the page) is still not the owner's session.
      const html = await (await fetch(`${base}/`)).text();
      const tok = /<meta name="ui-token" content="([^"]+)">/.exec(html)![1];
      expect((await op("settings.set", { key: "agents.tokens", value: "off" }, { "x-chaos-ui": tok, "sec-fetch-site": "same-origin" })).status).toBe(403);
      // A page on another site (a no-cors text/plain POST) and a renamed host (DNS rebinding) are refused at the door.
      expect((await op("item.add", { table: "Work", title: "x" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" })).status).toBe(403);
      const rebound = await fetch(`${base}/`, { headers: { host: `evil.example:${port}` } });
      expect(rebound.status).toBe(403);
      expect(await rebound.text()).not.toContain("ui-token");
      // A view setting from the page works without a session; the security settings did not move.
      expect((await op("settings.set", { key: "ui.density", value: "compact" }, { "x-chaos-ui": tok, "sec-fetch-site": "same-origin" })).ok).toBe(true);
      const got = await (await op("settings.get", { key: "agents.tokens" })).json();
      expect(got.result.value).toBe("warn");
    } finally { p.kill(); await p.exited; }
  }, 30_000);
});
