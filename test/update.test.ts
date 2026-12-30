// chaos update (docs/releasing.md, "Seeing a change on your own board"): the build label, what the update
// does with the checkout, and the smoke check that decides whether it stays or rolls back.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildLabel, packagesInstalled, plan, scriptsLoad, smoke } from "../update";
import { OLD_URLS, PAGE_URLS } from "../server";

const temps: string[] = [];
afterAll(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

test("the build label: the release on its tag, else commits past it and the commit", () => {
  expect(buildLabel("v0.2.0-0-g1a2b3c4", "0.2.0")).toBe("0.2.0");
  expect(buildLabel("v0.2.0-4-g9fa1c2e", "0.2.0")).toBe("0.2.0 + 4 commits (9fa1c2e)");
  expect(buildLabel("v0.2.0-1-g9fa1c2e-dirty", "0.2.0")).toBe("0.2.0 + 1 commit (9fa1c2e, changed files)");
  expect(buildLabel(null, "0.2.0")).toBe("0.2.0");
});

test("the plan: fast-forward when behind, keep a local HEAD ahead, refuse when both moved", () => {
  expect(plan(3, 0)).toEqual({ action: "fast-forward", behind: 3 });
  expect(plan(0, 2)).toEqual({ action: "keep", ahead: 2 });
  expect(plan(0, 0)).toEqual({ action: "none" });
  expect(plan(1, 1).action).toBe("refuse");
});

test("the page scripts load together here; a redeclared name in one of them fails the check", () => {
  expect(scriptsLoad().ok).toBe(true);
  const t = mkdtempSync(`${tmpdir()}/chaos-upd-`); temps.push(t);
  mkdirSync(`${t}/public`);
  writeFileSync(`${t}/public/index.html`, '<script src="/a.js"></script><script src="/b.js"></script>');
  writeFileSync(`${t}/public/a.js`, "let shared = 1;\n");
  writeFileSync(`${t}/public/b.js`, "let shared = 2;\n");
  const r = scriptsLoad(t);
  expect(r.ok).toBe(false);
  expect(r.detail).toContain("b.js");
});

/** A board that answers every smoke request, optionally with one thing wrong. */
const board = (o: { code?: string; brokenPage?: string; noPackages?: boolean } = {}): typeof fetch => (async (u: any, init?: any) => {
  const path = new URL(u).pathname;
  if (path === "/api/health") return Response.json({ ok: true, version: o.code ?? "abc" });
  if (PAGE_URLS.includes(path)) return path === o.brokenPage ? new Response("no", { status: 500 }) : new Response('<script src="/nav.js?v=abc123"></script>'); // the server adds a cache-buster
  if (OLD_URLS[path]) return new Response(null, { status: 301, headers: { location: OLD_URLS[path] } });
  if (path === "/vendor/xy.js" && o.noPackages) return new Response("/* not installed */", { status: 503 });
  return new Response("{}");
}) as any;

test("the smoke passes on a board running the expected code, and names what fails otherwise", async () => {
  const ok = await smoke("http://board/", "abc", board());
  expect(ok.filter((c) => !c.ok)).toEqual([]);
  expect(ok.map((c) => c.name)).toEqual(expect.arrayContaining(["health", "page /fleet/resources", "script /nav.js", "page scripts load together"]));
  const old = await smoke("http://board/", "abc", board({ code: "old" }));
  expect(old.find((c) => c.name === "health")).toMatchObject({ ok: false, detail: "code old, expected abc" });
  const broken = await smoke("http://board/", "abc", board({ brokenPage: "/approvals" }));
  expect(broken.filter((c) => !c.ok).map((c) => c.name)).toEqual(["page /approvals"]);
});

test("a package the lockfile declares but nobody installed fails the update", async () => {
  const t = mkdtempSync(`${tmpdir()}/chaos-pkgs-`);
  try {
    writeFileSync(`${t}/package.json`, JSON.stringify({ dependencies: { "left-pad": "1.3.0" } }));
    expect(packagesInstalled(t)).toMatchObject({ ok: false, detail: expect.stringContaining("missing left-pad") });
    mkdirSync(`${t}/node_modules/left-pad`, { recursive: true });
    writeFileSync(`${t}/node_modules/left-pad/package.json`, "{}");
    expect(packagesInstalled(t)).toMatchObject({ ok: true, detail: "1 packages" });
  } finally { rmSync(t, { recursive: true, force: true }); }
  const bad = await smoke("http://board/", "abc", board({ noPackages: true }));
  expect(bad.find((c) => c.name === "script /vendor/xy.js")).toMatchObject({ ok: false, detail: "HTTP 503" });
});
