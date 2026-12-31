// UI ⇄ CLI parity: everything the web UI can do is a registered op, so the CLI can do it too.
// Fails when the UI calls an op or endpoint the registry doesn't back, when the server grows an
// unregistered /api route, or when AGENTS.md's generated op list is stale.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { BY_NAME, COMMANDS, opsMarkdown } from "../api";
import { HUMAN_ONLY, UI_ONLY } from "./ui-only";

const root = `${import.meta.dir}/..`;
const read = (p: string) => readFileSync(`${root}/${p}`, "utf8");
const ui = ["public", "public/pages"].flatMap((d) => readdirSync(`${root}/${d}`).filter((f) => f.endsWith(".js")).map((f) => read(`${d}/${f}`))).join("\n");

/** Each HTTP endpoint the UI uses, and the registry op(s) that do the same thing from the CLI. */
const ENDPOINT_OPS: Record<string, string[]> = {
  "/api/state": ["focus", "tag.list"],
  "/api/cards/data": ["card.data"], // what the Board's query and metric cards show (cards.ts)
  "/api/layouts": ["layout.show", "layout.save"], // the Board's layouts (layouts.ts): GET every breakpoint, PUT the autosave
  "/api/media": ["media.list"], // media.js: the attachments and their links (media.ts handle)
  "/api/storage/find": ["storage.find"], // compute.js: where each Scan now run stands (storage-autoclean.ts handle)
  "/api/storage/recovery": ["storage.recovery"],
  "/api/storage/cleanup": ["storage.autoclean"], // cleanup-page.js: one machine's cleanup page (storage-autoclean.ts handle) // compute.js: Cleanup history, the recovery cards (storage-recovery.ts handle)
  "/api/op": [], // dispatches straight into the registry (checked op by op below)
  "/api/detail": ["show", "denials.show", "panes"], // an item, a denied call (?denial=) or a pane (?pane=)
  "/api/focus": ["open"],
  "/api/panes": ["panes"],
  "/api/compute": ["compute"],
  "/api/connection": ["health.connection"], // connection.js: the Resources graph; glance.js: the Health rows (conn-health.ts handle)
  "/api/procs": ["procs"],
  "/api/runs": ["run.list"],
  "/api/jobs": ["jobs"],
  "/api/fleet": ["fleet"],
  "/api/jobs/rollup": ["jobs.rollup"],
  "/api/decisions": ["decisions"],
  "/api/decisions/active": ["decisions"],
  "/api/decisions/review": ["decide.review"],
  "/api/canvas": ["canvas", "canvas.node", "canvas.views", "canvas.snapshots", "canvas.at"], // canvas.js: a view's spec and SVG, a node's details (canvas.ts handle)
  "/api/grants": ["grants"],
  "/api/grant/list": ["grant.list"], // Approvals → Grants: every grant of every kind (grant-commands.ts)
  "/api/grant/can": ["grant.can"], // Approvals → Grants: what one pane can do
  "/api/cleanup": ["cleanup"],
  "/api/runs/start": ["run.start"], // launchers, with this machine's run token (docs/runs.md)
  "/api/runs/beat": ["run.beat"],
  "/api/runs/end": ["run.end"],
  "/api/stats": ["stats"],
  "/api/secrets": ["secret.list", "secret.show", "secret.add", "secret.update"],
  "/api/secrets/check": ["secret.check"],
  "/api/secrets/copy": ["secret.show"], // the CLI shows the fix command; the server copies it
  "/api/import": [], // `chaos import`, a CLI built-in
  "/api/ops": ["ops.list"],
  "/api/events": ["events"],
  "/api/needs": ["needs"],
  "/api/next": ["next"],
  "/api/moves": ["ask.list"], // moves.js: Your moves (moves.ts handle); /api/moves/<id> is ask.show, /api/moves/<id>/act the owner's page actions (move-actions.ts, human only)
  "/api/owner/session": [], // the owner's browser session (owner-session.ts): human only
  "/api/storage/owner": [], // cleanup-page.js: the owner's own cleanup clicks (clean-path, caches) under an owner session: human only
  "/api/projects": ["projects"],
  "/api/schedules": ["schedules"],
  "/api/goals": ["goals"],
  "/api/overview": ["compute", "run.list", "decisions", "goals", "schedules", "decide.review", "grants.review", "grants", "secret.list", "stats"], // the glance's reads in one answer (snapshot.ts)
  "/api/central-secrets": ["secrets.status"],
  "/api/game": ["game.status"],
  "/api/game/map": ["game.map"],
  "/api/game/theme": ["game.theme"],
  "/api/act": [],
  "/api/health": [],
  "/api/ui-nonce": [], // the page's token again after a restart (same-origin only) // chaos up / status: is the board up (no op; the CLI asks it over HTTP) // the action registry: owner actions human only; copy/open also the act op
  "/api/filter-defaults": ["settings.get"], // the filter's starting state: board.default_filter + filter.tags
  "/api/denials": ["denials.list", "denials.show"],
  "/api/passkey/state": ["approval.passkeys"],
  "/api/grants/self": ["grants.review"], // Approvals → Grants, the agent self-grants filter
  "/api/perms": [], // Approvals → Allow rules, read-only: `chaos perms list` and `chaos perms review`, CLI built-ins
  // Human-only (docs/permissions.md): no registry op on purpose; agents get 403. See HUMAN_ONLY below.
};

test("approving a denial has no registry op, so no CLI, MCP or agent path", () => {
  expect(COMMANDS.filter((c) => c.name.startsWith("denials.")).map((c) => c.name).sort()).toEqual(["denials.list", "denials.show"]);
  expect(COMMANDS.filter((c) => !c.name.startsWith("secrets.") && /approve|allow|denial.*(send|copy|rule|dismiss)|^denials?\.dismiss/.test(c.name))).toEqual([]);
  for (const c of COMMANDS.filter((c) => c.name.startsWith("denials."))) expect(!!c.write).toBe(false);
  for (const k of ["ui:denial-approve", "ui:denial-send", "ui:act"]) expect(UI_ONLY[k]).toMatch(/human only|agents must not approve themselves/);
  for (const e of HUMAN_ONLY) expect(ENDPOINT_OPS[e]).toEqual([]);
});

test("every op the UI calls is registered", () => {
  const called = [...new Set([...ui.matchAll(/\bop\("([a-z.-]+)"/g)].map((m) => m[1]))];
  expect(called.length).toBeGreaterThan(5);
  expect(called.filter((n) => !BY_NAME.has(n))).toEqual([]);
});

test("every endpoint the UI fetches maps to registered ops", () => {
  const used = [...new Set([...ui.matchAll(/fetch\(\s*[`"](\/api\/[a-z/-]+)/g)].map((m) => m[1].replace(/\/$/, "")))];
  expect(used.filter((e) => !(e in ENDPOINT_OPS))).toEqual([]);
  for (const ops of Object.values(ENDPOINT_OPS)) expect(ops.filter((o) => !BY_NAME.has(o))).toEqual([]);
});

test("the server has no /api route outside the map", () => {
  const src = ["server.ts", "compute.ts", "procs.ts", "runs.ts", "stats.ts", "secrets.ts", "panes.ts", "admin.ts", "denials.ts"].map(read).join("\n");
  const routes = [...new Set([...src.matchAll(/["'`](\/api\/[a-z/-]+)["'`]/g)].map((m) => m[1].replace(/\/$/, "")))];
  expect(routes.filter((r) => !(r in ENDPOINT_OPS) && r !== "/api/")).toEqual([]);
});

test("every op has a CLI form", () => {
  const builtins = new Set(["serve", "import", "seed", "docs", "mcp", "help"]);
  for (const c of COMMANDS) {
    expect(c.name).toMatch(/^[a-z-]+(\.[a-z-]+)*$/); // dotted names map to CLI words
    // `import <word>` reaches the registry (the bare `import` is the built-in).
    expect(builtins.has(c.name.split(".")[0]) && !(c.name.startsWith("import.") && c.name.includes("."))).toBe(false);
  }
});

test("AGENTS.md lists every op (run `chaos docs` after changing the registry)", () => {
  const md = read("AGENTS.md");
  const section = /<!-- ops:begin[^>]*-->\n([\s\S]*?)\n<!-- ops:end -->/.exec(md)?.[1];
  expect(section).toBe(opsMarkdown());
});

// ---- every UI control names the op that does the same from the CLI ----

const validOp = (op: string) => BY_NAME.has(op) || op in UI_ONLY;

test("every control in the UI source carries data-op", () => {
  const files = ["public", "public/pages"].flatMap((d) => readdirSync(`${root}/${d}`).filter((f) => f.endsWith(".js")).map((f) => `${d}/${f}`));
  const missing: string[] = [];
  for (const f of files)
    read(f).split("\n").forEach((line, n) => {
      for (const m of line.matchAll(/\b(?:h|el)\("(button|input|select|textarea|a)", \{([^}]*)/g))
        if (!/"data-op"/.test(m[2])) missing.push(`${f}:${n + 1} ${m[1]}`);
    });
  for (const m of read("public/index.html").matchAll(/<(button|input|select|textarea|a)\b([^>]*)>/g))
    if (!/data-op=/.test(m[2])) missing.push(`index.html <${m[1]}${m[2].slice(0, 40)}>`);
  expect(missing).toEqual([]);
});

test("every data-op names a registry op (with a CLI form) or an allowlisted UI-only control", () => {
  const src = [...readdirSync(`${root}/public`).filter((f) => f.endsWith(".js")).map((f) => read(`public/${f}`)),
    ...readdirSync(`${root}/public/pages`).filter((f) => f.endsWith(".js")).map((f) => read(`public/pages/${f}`)), read("public/index.html")].join("\n");
  const ops = new Set([...src.matchAll(/data-op"?[:=] ?"([a-z.:-]+)"/g)].map((m) => m[1]));
  expect(ops.size).toBeGreaterThan(20);
  expect([...ops].filter((o) => !validOp(o))).toEqual([]);
});

test("every keyboard action names an op", async () => {
  await import("../public/keymap.js");
  const K = (globalThis as any).Keymap;
  const bad = K.ACTIONS.filter((a: any) => !a.op || !validOp(a.op)).map((a: any) => a.id);
  expect(bad).toEqual([]);
});
