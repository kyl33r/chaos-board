import { open, BoardError, UI, auditTags } from "./store";
import { fromBrowserUi, uiToken } from "./gate";
import { call, errorOut, boardState, PAGES, COMMANDS } from "./api";
import { masterSurface } from "./jump";
import { CONFIG, PRODUCT } from "./config";
import { runImport, syncPanes } from "./importer";
import { resources, type Resources } from "./resources";
import { resolveItem, resolvePane, resolveDoc, resolveHandoff, perform, askMaster } from "./jump";
import { itemDetail, searchIndex } from "./detail";
import { item } from "./store";
import { itemPrompt } from "./prompt";
import { getSetting } from "./settings";

const PUBLIC = `${import.meta.dir}/public`;

/** Build id: newest mtime under public/ at start. Asset URLs carry ?v=<build>; pages reload when it changes. */
function buildId(): string {
  const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
  let newest = 0;
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(`${d}/${e.name}`) : (newest = Math.max(newest, statSync(`${d}/${e.name}`).mtimeMs)); };
  walk(PUBLIC);
  return Math.floor(newest).toString(36);
}
const BUILD = buildId();
const NO_CACHE = { "cache-control": "no-cache" };

export function serve(port: number) {
  const db = open();
  for (const b of auditTags(db)) console.warn(`tag audit: ${b.shown}: ${b.problem} (rename with: chaos tag rename)`);
  let res: Resources = { hosts: [], status: { lines: [], at: null }, at: 0 };
  const refreshRes = () => resources().then((r) => (res = r)).catch(() => {});
  refreshRes();
  setInterval(refreshRes, 30_000);
  runImport(db).catch((e) => console.error("import", e));
  setInterval(() => runImport(db).catch((e) => console.error("import", e)), 60_000);
  setInterval(() => syncPanes(db).catch(() => {}), 10_000);

  const server = Bun.serve({
    hostname: CONFIG.bind,
    port,
    idleTimeout: 30, // SSE streams ping every 8 s
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/")) {
        for (const p of PAGES) {
          const r = await p.handle(db, url, req);
          if (r) return r;
        }
      }
      if (url.pathname === "/api/state") {
        const s = boardState(db);
        return Response.json({ ...s, resources: res, build: BUILD }, { headers: NO_CACHE });
      }
      if (url.pathname === "/api/prompt" || ((url.pathname === "/api/copy" || url.pathname === "/api/ask") && req.method === "POST")) {
        const id = url.pathname !== "/api/prompt" ? ((await req.json()) as { item: number }).item : Number(url.searchParams.get("item"));
        let text: string;
        try {
          text = itemPrompt(db, item(db, id));
        } catch (e) {
          return Response.json({ error: e instanceof BoardError ? e.message : String(e) }, { status: 400 });
        }
        if (url.pathname === "/api/prompt") return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });
        if (url.pathname === "/api/ask" && !masterSurface()) return Response.json({ ok: false, error: "no master pane configured" }, { status: 400 });
        let focused: string | null = null, why: string | undefined;
        if (url.pathname === "/api/ask") {
          const r = await askMaster(text); // pastes, then focuses the master pane either way
          if (r.sent) return Response.json({ ok: true, focused: r.focused, why: r.why });
          focused = r.focused; why = r.why;
        }
        const p = Bun.spawn(["/usr/bin/pbcopy"], { stdin: "pipe" });
        p.stdin.write(text);
        p.stdin.end();
        if ((await p.exited) !== 0) return Response.json({ error: "pbcopy failed" }, { status: 500 });
        return Response.json(url.pathname === "/api/ask" ? { ok: false, copied: true, focused, error: `master composer busy, prompt copied to clipboard instead${focused ? "; the master pane is focused" : `; couldn't focus the master pane: ${why}`}` } : { ok: true });
      }
      if (url.pathname === "/api/focus" && req.method === "POST") {
        const a = (await req.json()) as { item?: number; pane?: string; doc?: string; handoff?: string };
        let j;
        try {
          j = a.item != null ? resolveItem(db, item(db, a.item)) : a.pane ? resolvePane(db, a.pane) : a.doc ? resolveDoc(a.doc) : a.handoff ? resolveHandoff(db, a.handoff) : null;
        } catch (e) {
          return Response.json({ error: e instanceof BoardError ? e.message : String(e) }, { status: 400 });
        }
        if (!j) return Response.json({ error: a.pane ? `no pane ${a.pane}` : a.handoff ? `no handoff note for ${a.handoff}` : "no pane for this item" }, { status: 404 });
        const did = await perform(j);
        const cmuxPart = j.pane || j.doc || j.master;
        if (cmuxPart && !did.length && !j.link) return Response.json({ error: `could not reach ${j.label}` }, { status: 502 });
        return Response.json({ ok: true, link: j.link ?? null, label: j.label, did });
      }
      if (url.pathname === "/api/detail") {
        try {
          return Response.json(await itemDetail(db, Number(url.searchParams.get("item"))));
        } catch (e) {
          return Response.json({ error: e instanceof BoardError ? e.message : String(e) }, { status: 400 });
        }
      }
      if (url.pathname === "/api/index") return Response.json(searchIndex(db));
      if (url.pathname === "/api/ops") return Response.json({ ops: COMMANDS.map((c) => c.name) });
      if (url.pathname === "/api/op" && req.method === "POST") {
        const { op, args } = (await req.json()) as { op: string; args: any };
        try {
          // The page in a browser is marked, so UI-only settings (settings.ts) accept it and nothing else.
          return Response.json({ ok: true, result: await call(db, op, args ?? {}, fromBrowserUi(req) ? { ...UI, browser: true } : UI) });
        } catch (e) {
          const out = errorOut(e);
          return Response.json({ ...out, error: out.error.message, code: out.error.code, fix: out.error.fix }, { status: 400 });
        }
      }
      if (url.pathname === "/api/import" && req.method === "POST") return Response.json(await runImport(db));
      if (url.pathname === "/AGENTS.md") return new Response(Bun.file(`${import.meta.dir}/AGENTS.md`), { headers: { "content-type": "text/plain; charset=utf-8", ...NO_CACHE } });
      if (url.pathname === "/denied") return Response.redirect(`${url.origin}/needs${url.search}`, 301);
      // The filter module's shared core (filter/core.js) runs in the browser too.
      if (url.pathname === "/filter/core.js") return new Response(Bun.file(`${import.meta.dir}/filter/core.js`), { headers: { "content-type": "text/javascript; charset=utf-8", ...NO_CACHE } });
      // The filter's starting state from settings: board.default_filter plus filter.tags / filter.tag_mode.
      if (url.pathname === "/api/filter-defaults") {
        const tags = (getSetting(db, "filter.tags") as string[]) ?? [];
        const t = !tags.length ? "" : getSetting(db, "filter.tag_mode") === "any" ? `tag:${tags.join(",")}` : tags.map((x) => `tag:${x}`).join(" ");
        return Response.json({ filter: [String(getSetting(db, "board.default_filter") ?? ""), t].join(" ").trim() });
      }
      const path = ["/", "/board", "/compute", "/stats", "/secrets", "/settings", "/needs"].includes(url.pathname) || /^\/item\/\d+$/.test(url.pathname) ? "/index.html" : url.pathname;
      if (path.includes("..")) return new Response("no", { status: 400 });
      const f = Bun.file(PUBLIC + path);
      if (!(await f.exists())) return new Response("not found", { status: 404 });
      if (path === "/index.html") {
        // Tag every local asset with the build so a tab never runs stale JS or CSS; the page itself is never cached.
        const html = (await f.text())
          .replace(/(<(?:script|link)[^>]+(?:src|href)="\/[^"?]+\.(?:js|css))"/g, `$1?v=${BUILD}"`)
          .replace("</head>", `<meta name="build" content="${BUILD}">\n<meta name="ui-token" content="${uiToken()}">\n</head>`);
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", ...NO_CACHE } });
      }
      return new Response(f, { headers: NO_CACHE });
    },
  });
  console.log(`${PRODUCT.name} on http://${CONFIG.bind}:${server.port}`);
}
