import { open, BoardError, auditTags } from "./store";
import { CardRoutes } from "./card-routes";
import { uiToken } from "./gate";
import { callerOf, doorRefusal, ownerOnly, OWNER_FIX, refuse } from "./http-gate";
import { call, errorOut, boardState, PAGES, COMMANDS } from "./api";
import { useProjects } from "./filter";
import { projectIndex, projectList } from "./projects";
import { CONFIG, DB_PATH, PRODUCT } from "./config";
import { buildLabel, codeVersion, describeHere, RELEASE, SCHEMA } from "./version";
import { runImport, syncPanes } from "./importer";
import { resources, type Resources } from "./resources";
import { resolveDoc, resolveHandoff, perform } from "./jump";
import { denialDetail, itemDetail, paneDetail } from "./detail";
import { availability, ROW_ACTIONS } from "./actions";
import { getSetting, listSettings, SCHEMA } from "./settings";
import { pageState as layoutsPageState } from "./layouts";
import { load as gameState, status as gameStatus } from "./game";
import { loadTheme } from "./game-theme";
import { noteWatch, startPoller } from "./procs";
import { ensureToken } from "./runs";
import { underService } from "./service";
import { needsReview } from "./perm-journal";
import { PREVIEW_WRITES as LAYOUT_WRITES } from "./layouts";
import { hashOf, overview, serveOverview, snapshot } from "./snapshot";
import { forwarded, forwardedRefusal, startListener } from "./network";

const PUBLIC = `${import.meta.dir}/public`;

/** Build id: newest mtime under public/ at start. Asset URLs carry ?v=<build>; pages reload when it changes. */
function buildId(): string {
  const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
  let newest = 0;
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(`${d}/${e.name}`) : (newest = Math.max(newest, statSync(`${d}/${e.name}`).mtimeMs)); };
  walk(PUBLIC);
  return Math.floor(newest);
}
const BUILD_MS = buildId();
const BUILD = BUILD_MS.toString(36);
const NO_CACHE = { "cache-control": "no-cache" };
/**
 * A file under public/: a URL that carries this build (?v=, index.html adds it) is the same bytes for as long as the
 * build lives, so the browser keeps it and asks again only on a new build; a file edited since the server started, or
 * a URL without the build, is checked each time and answered 304 while its size and mtime are unchanged.
 */
function staticFile(f: ReturnType<typeof Bun.file>, url: URL, req: Request): Response {
  const etag = `"${f.size.toString(36)}-${Math.floor(f.lastModified).toString(36)}"`;
  const pinned = url.searchParams.get("v") === BUILD && f.lastModified <= BUILD_MS;
  const headers = { etag, "cache-control": pinned ? "public, max-age=31536000, immutable" : "no-cache" };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(f, { headers });
}

/** The page URLs (public/nav.js PAGE_META), and the old ones that redirect to them. */
export const PAGE_URLS = ["/", "/approvals", "/work/goals", "/work/board", "/work/schedules", "/fleet", "/fleet/resources", "/fleet/jobs", "/fleet/spend", "/system/secrets", "/system/settings", "/game/map"];
export const OLD_URLS: Record<string, string> = {
  "/board": "/work/board", "/focus": "/work/goals", "/schedules": "/work/schedules", "/compute": "/fleet/resources", "/fleet/machines": "/fleet/resources", "/stats": "/fleet/spend",
  "/secrets": "/system/secrets", "/settings": "/system/settings", "/map": "/game/map",
  // Needs and the Ledger are one page, Approvals (docs/permissions.md, "The Approvals page"); denied calls and
  // the allowlist are sections of it.
  "/needs": "/approvals", "/system/ledger": "/approvals#ledger", "/ledger": "/approvals#ledger",
  "/denied": "/approvals#denied", "/system/permissions": "/approvals#denied", "/permissions": "/approvals#denied",
};

/** Is this path one of the page's routes, served as index.html (the page URLs and the levels under them)? */
export function isPage(pathname: string): boolean {
  return PAGE_URLS.includes(pathname) || /^\/(?:work\/)?item\/\d+$/.test(pathname) || /^\/work\/board\/t\/[^/]+$/.test(pathname) || /^\/work\/move\/\d+$/.test(pathname)
    || /^\/work\/compute\/[^/]+\/cleanup$/.test(pathname) || /^\/map\/[a-z][a-z-]*$/.test(pathname);
}
/** Is this server a read-only preview (CHAOS_PREVIEW=1)? */
export const PREVIEW = () => process.env.CHAOS_PREVIEW === "1";

/** The ops a preview answers over POST /api/op: what the pages read as they load. Everything else is refused. */
const PREVIEW_OPS = new Set(["settings.list", "settings.get", "kinds", "panes.audit", "decisions", "storage.recovery", "storage.autoclean"]);
/** The writes a preview takes: display state of the viewer's own, kept in the copy it serves. */
const PREVIEW_WRITES = new Set(["canvas.state"]);
/** What a viewer device on the tailnet may do (docs/network.md): read pages and run read ops, nothing else. */
async function viewerMay(req: Request): Promise<boolean> {
  if (req.method === "GET" || req.method === "HEAD") return true;
  if (new URL(req.url).pathname !== "/api/op" || req.method !== "POST") return false;
  try { const { op } = (await req.clone().json()) as { op?: string }; const c = COMMANDS.find((x) => x.name === op); return !!c && !c.write; } catch { return false; }
}
export async function readOnlyOp(req: Request): Promise<boolean> {
  const path = new URL(req.url).pathname;
  if (path === "/api/layouts" && req.method === "PUT") return true;
  if (path !== "/api/op") return false;
  try {
    const { op, args } = (await req.clone().json()) as { op?: string; args?: { key?: string } };
    // A layout write touches only the layout tables (layouts.ts), and canvas.state only the viewer's map layout (pins,
    // zoom, direction); a display setting (settings.ts `display`: the page order, folds, theme, filters a page keeps)
    // is page state too. A preview takes all three into its own copy, so its pages keep what the viewer arranges.
    const display = (op === "settings.set" || op === "settings.reset") && !!args?.key && !!SCHEMA[args.key]?.display;
    return (PREVIEW_OPS.has(String(op)) && !COMMANDS.find((x) => x.name === op)?.write) || LAYOUT_WRITES.has(String(op)) || PREVIEW_WRITES.has(String(op)) || display;
  } catch { return false; }
}

/**
 * What the page's first paint needs, put into the served page (public/uistate.js reads it before any page script):
 * every setting (the page order, layout, theme, folds; docs/layout.md "Page state"), the Board's cards and layouts, the
 * project scope row's projects (as GET /api/projects answers) and game mode's HUD (as GET /api/game and /api/game/theme).
 * A part that fails to build is left out, and the page reads it as it loads. `<` is escaped so no value closes the tag.
 */
export function seedJson(db: ReturnType<typeof open>): string {
  const part = <T>(f: () => T): T | undefined => { try { return f(); } catch (e) { console.error("page seed", e); return undefined; } };
  const seed = {
    settings: part(() => listSettings(db).map((s) => ({ key: s.key, value: s.value, kind: s.kind, default: s.default }))),
    layouts: part(() => layoutsPageState(db, "owner")),
    projects: part(() => { const index = projectIndex(db); return { projects: projectList(db, index), index }; }),
    game: part(() => { const state = gameStatus(db); return { state, theme: state.on ? loadTheme(state.theme) : null }; }),
  };
  return JSON.stringify(seed).replace(/</g, "\\u003c");
}
const gameOn = (db: ReturnType<typeof open>) => { try { return !!gameState(db).on; } catch { return false; } };

export function serve(port: number) {
  const db = open();
  const version = codeVersion(); // the source this process runs; chaos up compares it with the files on disk
  const label = buildLabel(describeHere(), RELEASE); // "0.2.0 + 4 commits (9fa1c2e)": the footer and chaos status
  const startedAt = Math.floor(Date.now() / 1000);
  // A server a test (or chaos up --watch) started dies with its parent, so it can never be orphaned
  // holding a port.
  const parent = Number(process.env.CHAOS_PARENT_PID || 0);
  if (parent) setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 1000);
  // Can this server drive cmux? (Its socket only accepts processes started inside cmux.)
  let cmuxOk: boolean | null = null;
  // Bun.spawn throws at once when cmux isn't installed: a board without cmux still serves.
  try { Bun.spawn(["cmux", "identify", "--json"], { stdout: "ignore", stderr: "ignore" }).exited.then((c) => (cmuxOk = c === 0)).catch(() => (cmuxOk = false)); } catch { cmuxOk = false; }
  for (const b of auditTags(db)) console.warn(`tag audit: ${b.shown}: ${b.problem} (rename with: chaos tag rename)`);
  let res: Resources = { hosts: [], status: { lines: [], at: null }, at: 0 };
  // A preview (CHAOS_PREVIEW=1, docs/releasing.md "Preview a change"): a copy of a board served read-only to look at a
  // change before it lands. No loop runs (no import, pane sync, poller, identity checks or grant sweeps) and nothing
  // writes: every request but a GET and a read op is refused, so no button reaches a pane, a host or a store.
  const preview = PREVIEW();
  if (!preview) startLoops();
  function startLoops() {
    const refreshRes = () => resources().then((r) => (res = r)).catch(() => {});
    refreshRes();
    setInterval(refreshRes, 30_000);
    runImport(db).catch((e) => console.error("import", e));
    setInterval(() => runImport(db).catch((e) => console.error("import", e)), 60_000);
    setInterval(() => syncPanes(db).catch(() => {}), 10_000);
    // Identity checks (docs/identities.md): read-only status per login, each at most every identity.check_h.
    const checkIds = () => import("./identities").then((m) => m.verifyIdentities(db, { due: true })).catch((e) => console.error("identity checks", e));
    setTimeout(checkIds, 60_000);
    setInterval(checkIds, 15 * 60_000);
    // Grant expiries (grant-ledger.ts): a grant whose end passed gets its own ledger row, once.
    const sweepGrants = () => import("./grant-ledger").then((m) => m.sweepExpiries(db)).catch((e) => console.error("grant expiries", e));
    setTimeout(sweepGrants, 5_000);
    setInterval(sweepGrants, 60_000);
    // Map snapshots (canvas-snapshots.ts): each map, every canvas.snapshot_min minutes, when it changed.
    const snapshot = () => import("./canvas-snapshots").then((m) => m.snapshotAll(db)).catch((e) => console.error("canvas snapshots", e));
    const snapMin = () => { try { return Number(getSetting(db, "canvas.snapshot_min")) || 30; } catch { return 30; } };
    setTimeout(snapshot, 90_000);
    const snapLoop = () => setTimeout(() => { snapshot().finally(snapLoop); }, snapMin() * 60_000); // the setting is read each round
    snapLoop();
    ensureToken(); // launchers on this machine POST /api/runs/* with it (docs/runs.md)
    startPoller(db); // processes per machine, every procs.poll_s (docs/processes.md)
    // The cleanup scan on its own (storage-autoclean.ts): each machine every storage.autoscan_h, sooner when its disk is low.
    import("./storage-autoclean").then((m) => m.startAutoClean(db)).catch((e) => console.error("auto-clean", e));
    // The connection probe (conn-health.ts): each machine every health.conn_probe_s, this machine's network with it.
    import("./conn-health").then((m) => m.startProbe(db)).catch((e) => console.error("connection probe", e));
  }

  // One request path for both listeners: the board's own port, and the tailnet's (network.ts), which proves the device first.
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    // The door (http-gate.ts): another address (DNS rebinding), another site's write: refused before any handler.
    const shut = doorRefusal(db, req);
    if (shut) return refuse(db, req, `${req.method} ${url.pathname}`, shut);
    if (preview && req.method !== "GET" && req.method !== "HEAD" && !(await readOnlyOp(req))) return Response.json({ error: "preview: read only (this board is a copy shown before a change lands)", code: "forbidden" }, { status: 403 });
    // The page's token, again (after a restart or a daily rotation): same-origin pages only.
    if (url.pathname === "/api/ui-nonce") return req.headers.get("sec-fetch-site") === "same-origin" ? Response.json({ nonce: uiToken() }, { headers: NO_CACHE }) : Response.json({ error: "not found" }, { status: 404 });
    // chaos up / status: is this the board, and is it well?
    // Approvals → Allow rules: the allowlist, the mode and the review journal, read-only (edits stay `chaos perms`, owner, CLI).
    if (url.pathname === "/api/perms") {
      const { loadRules } = await import("./perms");
      const journal = await import("./perm-journal");
      const l = loadRules(db);
      return Response.json({ path: l.path, exists: l.exists, mode: l.mode, trusted: l.trusted, rules: { allow: l.file.allow, ask: l.file.ask, deny: l.file.deny }, journal: { needs_review: journal.needsReview(db), chain: journal.verify(db) } }, { headers: NO_CACHE });
    }
    if (url.pathname === "/api/health") return Response.json({ ok: true, product: PRODUCT.name, pid: process.pid, port, db: DB_PATH, started_at: startedAt, build: BUILD, version, release: RELEASE, label, schema: SCHEMA, cmux: cmuxOk, service: underService() ? "service" : "by hand", ...(preview ? { preview: true } : {}) }, { headers: NO_CACHE });
    // The Compute page is open: read processes at procs.poll_s. The Board's glance (?glance=1) reads the same data at the
    // poller's own pace, so it never speeds the poller up.
    if ((url.pathname === "/api/compute" || url.pathname === "/api/runs") && !url.searchParams.has("glance")) noteWatch();
    // The Board's glance: every widget's data in one answer, from server-side snapshots (snapshot.ts).
    if (url.pathname === "/api/overview") return overview(db, url, req, (path) => self(new Request(`${url.origin}${path}`)));
    if (url.pathname.startsWith("/api/")) {
      useProjects(() => projectIndex(db)); // read only if a project filter is set
      for (const p of PAGES) {
        const r = await p.handle(db, url, req);
        if (r) return r;
      }
    }
    if (url.pathname === "/api/state") {
      // A snapshot (snapshot.ts): rebuilt when a table it read changes, at most 15 s old; the machines (resources, kept
      // in memory by their own loop) are added fresh. An unchanged answer is a 304.
      const { snap } = await snapshot(db, "state", { ttlMs: 15_000, build: () => JSON.stringify({ ...boardState(db), perms_review: needsReview(db) }) });
      const body = `${snap!.body.slice(0, -1)},"resources":${JSON.stringify(res)},"build":${JSON.stringify(BUILD)}}`;
      const etag = `"${hashOf(body)}"`, headers = { "content-type": "application/json", ...NO_CACHE, etag };
      return req.headers.get("if-none-match") === etag ? new Response(null, { status: 304, headers }) : new Response(body, { headers });
    }
    if (url.pathname === "/api/focus" && req.method === "POST") {
      // Docs and handoff notes; items and panes open through the action registry (POST /api/act).
      const a = (await req.json()) as { doc?: string; handoff?: string };
      let j;
      try {
        j = a.doc ? resolveDoc(a.doc) : a.handoff ? resolveHandoff(db, a.handoff) : null;
      } catch (e) {
        return Response.json({ error: e instanceof BoardError ? e.message : String(e) }, { status: 400 });
      }
      if (!j) return Response.json({ error: a.handoff ? `no handoff note for ${a.handoff}` : "no such doc" }, { status: 404 });
      const did = await perform(j);
      const cmuxPart = j.pane || j.doc || j.master;
      if (cmuxPart && !did.length && !j.link) return Response.json({ error: `could not reach ${j.label}` }, { status: 502 });
      return Response.json({ ok: true, link: j.link ?? null, label: j.label, did });
    }
    if (url.pathname === "/api/detail") {
      try {
        const q = url.searchParams;
        if (q.get("denial")) return Response.json(denialDetail(db, Number(q.get("denial"))));
        if (q.get("pane")) return Response.json({ pane: await paneDetail(db, String(q.get("pane"))), history: [] });
        // The item's row actions come with it, so the drawer works for items no Board row holds (goals, steps, deleted).
        const id = Number(q.get("item"));
        return Response.json({ ...(await itemDetail(db, id)), actions: availability(db, { kind: "item", id }, ROW_ACTIONS.item) });
      } catch (e) {
        return Response.json({ error: e instanceof BoardError ? e.message : String(e) }, { status: 400 });
      }
    }
    if (url.pathname === "/api/ops") return Response.json({ ops: COMMANDS.map((c) => c.name) });
    if (url.pathname === "/api/op" && req.method === "POST") {
      const { op, args } = (await req.json().catch(() => ({}))) as { op?: string; args?: any };
      // Who calls (http-gate.ts): the owner's page (marked, so UI-only settings accept it), the owner with a session,
      // or an unknown HTTP agent held to the rules. An owner-only call needs the owner's session.
      const who = callerOf(db, req);
      const owners = ownerOnly(String(op), args ?? {});
      if (owners && who.owner == null) return refuse(db, req, `op ${op}`, `${owners}: it needs the owner's session on the board page`, OWNER_FIX);
      try {
        return Response.json({ ok: true, result: await call(db, String(op), args ?? {}, who.ctx) });
      } catch (e) {
        const out = errorOut(e);
        return Response.json({ ...out, error: out.error.message, code: out.error.code, fix: out.error.fix }, { status: 400 });
      }
    }
    if (url.pathname === "/api/import" && req.method === "POST") return Response.json(await runImport(db));
    if (url.pathname === "/AGENTS.md") return new Response(Bun.file(`${import.meta.dir}/AGENTS.md`), { headers: { "content-type": "text/plain; charset=utf-8", ...NO_CACHE } });
    // The sidebar's URLs (public/nav.js): an old page URL redirects to its new one, with its query.
    const moved = OLD_URLS[url.pathname];
    if (moved) { const [path, hash] = moved.split("#"); return Response.redirect(`${url.origin}${path}${url.search}${hash ? `#${hash}` : ""}`, 301); }
    // The filter module's shared core (filter/core.js) runs in the browser too.
    // The canvas's browser libraries (canvas-vendor.ts), bundled from the pinned packages on first request.
    if (url.pathname === "/vendor/xy.js") return (await import("./canvas")).vendorScript();
    if (url.pathname === "/filter/core.js") return new Response(Bun.file(`${import.meta.dir}/filter/core.js`), { headers: { "content-type": "text/javascript; charset=utf-8", ...NO_CACHE } });
    // The filter's starting state from settings: board.default_filter plus filter.tags / filter.tag_mode.
    // A tag whose focus was closed (and not reopened) is dropped, and named, so a fresh page never starts
    // on a finished focus; Settings flags the stale default until the owner resets it.
    if (url.pathname === "/api/filter-defaults") return Response.json((await import("./settings")).filterDefaults(db));
    // A retired card URL (/work/board/<card>) opens that card's subpage (public/card-routes.js): never an empty Board.
    const subpage = CardRoutes.retired(url.pathname);
    if (subpage) { const [path, hash] = subpage.split("#"); return Response.redirect(`${url.origin}${path}${url.search}${hash ? `#${hash}` : ""}`, 301); }
    const path = isPage(url.pathname) ? "/index.html" : url.pathname;
    if (path.includes("..")) return new Response("no", { status: 400 });
    const f = Bun.file(PUBLIC + path);
    if (!(await f.exists())) return new Response("not found", { status: 404 });
    if (path === "/index.html") {
      // Tag every local asset with the build so a tab never runs stale JS or CSS; the page itself is never cached.
      const html = (await f.text())
        .replace(/(<(?:script|link)[^>]+(?:src|href)="\/[^"?]+\.(?:js|css))"/g, `$1?v=${BUILD}"`)
        .replace("</head>", `<meta name="build" content="${BUILD}">\n<meta name="ui-token" content="${uiToken()}">\n</head>`)
        .replace('<script id="page-seed" type="application/json">{}</script>', () => `<script id="page-seed" type="application/json">${seedJson(db)}</script>`)
        .replace('<body class="no-game">', () => (gameOn(db) ? "<body>" : '<body class="no-game">'));
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", ...NO_CACHE } });
    }
    return staticFile(f, url, req);
  };
  const server = Bun.serve({
    hostname: CONFIG.bind,
    port,
    idleTimeout: 30, // SSE streams ping every 8 s
    // A forwarded request (tailscale serve pointed here) is refused: the tailnet comes in through its own listener only.
    fetch: async (req) => (forwarded(req) ? forwardedRefusal() : handle(req)),
  });
  if (!preview) startListener(db, server.port ?? port, handle, viewerMay);
  /** A request to this server from inside it (the glance's own reads). */
  function self(r: Request): Promise<Response> { return Promise.resolve(server.fetch(r)); }
  serveOverview((path) => self(new Request(`http://${CONFIG.bind}:${server.port}${path}`)));
  // Build the glance's snapshots once at start (its slow reads in the background), so the first Board page paints from
  // them instead of waiting on ssh and fleetq. A read like any page's, so a preview does it too.
  setTimeout(() => self(new Request(`http://${CONFIG.bind}:${server.port}/api/overview`)).catch(() => {}), 1000);
  console.log(`${PRODUCT.name} on http://${CONFIG.bind}:${server.port}`);
}
