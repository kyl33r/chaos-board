#!/usr/bin/env bun
// Real-browser test of media in the autonomy trail (docs/media.md) on a throwaway board: an agent attaches
// images to an item, a report, a needs-you ask and a decision (and screenshots a page with `board shot`); the
// page shows each as a loaded thumbnail on the Board row, in the drawer, in Approvals' Decide lane and Ledger
// lane, and in the Ledger lane's gallery; a click opens the lightbox and Esc closes it.
// Usage: bun scripts/media-e2e.ts   (the browser: CHAOS_BROWSER, then common install paths; scripts/media/cdp.ts)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Page, sleep } from "./media/cdp";

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })();
const dir = mkdtempSync(`${tmpdir()}/chaos-media-e2e-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE|CHAOS_MEDIA_DIR$)/.test(k)) delete env[k];
const cli = (args: string[], pane?: string) => {
  const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env: pane ? { ...env, OM_PANE: pane } : env });
  return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
};
const json = (args: string[], pane?: string) => { const r = cli([...args, "--json"], pane); try { return JSON.parse(r.out); } catch { throw new Error(`${args.join(" ")}: ${r.out}${r.err}`); } };
const IMG = (n: string) => `${import.meta.dir}/../docs/media/${n}`;

const work = json(["item", "add", "Work", "Fix the chart layout", "--owner", "worker"]).item.id as number;
const ask = json(["item", "add", "Work", "Approve the new colour scale", "--needs-you", "--ask", "ship the colour scale"]).item.id as number;
cli(["settings", "set", "onboarding.done", "true"]);
json(["attach", "item", String(work), IMG("01-board.png"), "--caption", "the board after the fix"], "worker");
json(["item", "report", String(work), "pushed the fix", "--attach", IMG("02-board-columns.png")], "worker");
json(["attach", "item", String(ask), IMG("03-board-split.png"), "--caption", "both scales side by side"], "worker");
json(["decide", "Use a grid for the gallery", "--project", "demo", "--kind", "design", "--basis", "judgment", "--attach", IMG("06-compute.png")], "worker");

const server = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
const url = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${url}/api/health`)).ok) break; } catch {} await sleep(150); }

const fails: string[] = [];
const check = (ok: unknown, what: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) fails.push(what); };
const page = await Page.launch({ width: 1440, height: 900, scale: 1, port: 9400 + Math.floor(Math.random() * 400) });
try {
  // the capture helper, against this board, attached to the item
  const shot = json(["shot", "approvals", "--attach", `item:${work}`, "--caption", "the approvals page"], "worker");
  check(shot.ok && shot.attachment?.kind === "item", "board shot screenshots the local board and attaches it");
  check(!json(["shot", "https://example.com"], "worker").ok, "board shot refuses a remote URL");

  const loaded = (sel: string) => `[...document.querySelectorAll(${JSON.stringify(sel)})].filter((i) => i.complete && i.naturalWidth > 0).length`;
  await page.goto(`${url}/work/board`, 1500);
  await page.until(`document.querySelectorAll('.mthumb img').length >= 2`, 8000).catch(() => {});
  await page.eval(`Promise.all([...document.querySelectorAll('.mthumb img')].map((i) => i.decode().catch(() => {})))`);
  check(await page.eval(loaded(`[data-id="${work}"] .mthumb img`)) >= 2, "Board row: the item's thumbnails load (its own and its report's)");
  check(!(await page.eval(`document.querySelector('.items')?.innerText.includes('null')`)), "Board rows print no stray text");

  const label = await page.eval<string>(`document.querySelector('[data-id="${work}"] .mthumb').title`);
  await page.click(`[data-id="${work}"] .mthumb`);
  await page.until(`!!document.querySelector('.mlightbox img')`, 4000).catch(() => {});
  check(await page.eval(`(() => { const i = document.querySelector('.mlightbox img'); return !!i && i.complete && i.naturalWidth > 0; })()`), "a click opens the lightbox with the full image");
  check(label && await page.eval(`document.querySelector('.mlightbox')?.innerText.includes(${JSON.stringify(label)})`), `the lightbox shows the caption ("${label}")`);
  await page.key("Escape");
  await sleep(200);
  check(await page.eval(`!document.querySelector('.mlightbox')`), "Esc closes the lightbox");

  await page.goto(`${url}/item/${work}`, 1500);
  await page.until(`[...document.querySelectorAll('.drawer h3, .drawer .sect h3, h3')].some((x) => x.textContent.startsWith('Media'))`, 5000).catch(() => {});
  check(await page.eval(`[...document.querySelectorAll('h3')].some((x) => x.textContent.startsWith('Media'))`), "the drawer has a Media section");
  check(await page.eval(`document.querySelectorAll('.reports .mthumb').length`) >= 1, "the report carries its thumbnail in the drawer");

  await page.goto(`${url}/approvals`, 1800);
  await page.until(`document.querySelectorAll('.mthumb').length >= 2`, 8000).catch(() => {});
  check(await page.eval(`[...document.querySelectorAll('.mthumb')].some((b) => b.closest('[data-key], .nrow, .nline'))`), "Approvals, Decide: the ask's row shows its thumbnail");
  await page.until(`document.querySelectorAll('#ledger-media .mcell').length >= 1`, 8000).catch(() => {});
  check(await page.eval(`document.querySelectorAll('.lrow > .mthumbs .mthumb').length`) >= 1, "Approvals, Ledger: the decision row shows its thumbnail");
  check(await page.eval(`document.querySelectorAll('#ledger-media .mcell').length`) >= 4, "Approvals, Ledger: the gallery lists every attachment");
  await page.eval(`(() => { const s = document.querySelector('#ledger-media select[aria-label=kind]'); s.value = 'decision'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(150);
  check(await page.eval(`document.querySelectorAll('#ledger-media .mcell').length`) === 1, "the gallery filters by kind");
  check(json(["media", "verify"]).ok, "board media verify: every file matches its hash");
} finally {
  page.close();
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(fails.length ? `\n${fails.length} failed` : "\nall passed");
process.exit(fails.length ? 1 : 0);
