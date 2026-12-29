#!/usr/bin/env bun
// Real-browser test of the Ledger's review (docs/decisions.md, "Review" and "A goal's Ledger") on a throwaway board:
// /approvals?review=1#ledger shows the rows agents wrote as cards (Recommended and Chosen side by side, the differs
// badge, evidence links), a run folded under its finish row; the keys move and OK a card; Question files a needs-you
// item; Reverse records a reversal; Link to goal puts an unlinked row under a goal; the Focus page's head and the
// goal's header count what waits, and the goal's own Ledger opens in review mode with only its rows.
// Usage: bun scripts/review-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
// REVIEW_SHOTS=<dir> saves screenshots.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9341;
const dir = mkdtempSync(`${tmpdir()}/chaos-review-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[], pane?: string) => {
  const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args, "--json"], { env: pane ? { ...env, OM_PANE: pane } : env });
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
};
const agent = (args: string[]) => cli(args, "pane-a");
const did = (r: any) => (r?.decision?.id ?? r?.id) as number;

// The board: a domain goal with a step that references MR !5; rows agents wrote: one whose chosen differs and whose
// evidence names !5 (auto), a run (start, a part-of push, finish) linked to the goal, an unlinked row, and a row on
// the owner's word that review leaves out.
const goal = cli(["item", "add", "Work", "Delta", "--kind", "goal", "--key", "domain:delta"])?.item?.id as number;
const step = cli(["item", "add", "Work", "Review !5", "--link", "https://example.com/acme/app/-/merge_requests/5"])?.item?.id as number;
cli(["goal", "link", String(goal), String(step), "--contributes", "the MR"]);
cli(["settings", "set", "onboarding.done", "true"]);
const differs = did(agent(["decide", "Pick the slow path", "--project", "other", "--kind", "decision", "--recommended", "take the fast path", "--chosen", "took the slow path, it was safer", "--basis", "judgment", "--evidence", "merged !5 at 1a2b3c4d"]));
const start = did(agent(["decide", "start", "builder: build delta", "--project", "other", "--link", String(goal)]));
const push = did(agent(["decide", "builder: pushed", "--project", "other", "--kind", "publish", "--basis", "default", "--evidence", `abc1234def; part of D${start}`]));
const finish = did(agent(["decide", "finish", String(start), "--status", "applied", "--chosen", "landed", "--evidence", "abc1234def"]));
const loose = did(agent(["decide", "Rename a flag", "--project", "other", "--kind", "decision", "--basis", "default", "--chosen", "renamed"]));
const ownersWord = did(agent(["decide", "Merge it", "--project", "other", "--kind", "merge", "--basis", "owner:merge it"]));
const ownersOwn = did(cli(["decide", "Owner's own call", "--project", "other", "--kind", "decision", "--basis", "owner"]));

const server = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
const browser = Bun.spawn([BROWSER, "--headless=new", `--remote-debugging-port=${CDP}`, `--user-data-dir=${dir}/profile`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdout: "ignore", stderr: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { try { const v = await f(); if (v) return v; } catch {} if (Date.now() > end) throw new Error("timed out"); await sleep(200); }
}
let ws: WebSocket, seq = 0;
const pending = new Map<number, (v: any) => void>();
const send = (method: string, params: object = {}): Promise<any> => { const id = ++seq; ws.send(JSON.stringify({ id, method, params })); return new Promise((r) => pending.set(id, r)); };
const ev = async (e: string) => (await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true })).result?.result?.value;
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean, got?: unknown) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`); };
const SHOTS = process.env.REVIEW_SHOTS;
const shot = async (name: string) => {
  if (!SHOTS) return;
  const r = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(`${SHOTS}/review-${name}.png`, Buffer.from(r.result.data, "base64"));
};
const cards = (scope = "#ledger") => ev(`[...document.querySelectorAll('${scope} article.lcard')].map(c => Number(c.dataset.id))`);
const key = (k: string) => ev(`(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true })); return 1; })()`);
const queue = () => (cli(["decide", "review"])?.units ?? []).flatMap((u: any) => u.rows.map((r: any) => r.id)) as number[];

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 1600, deviceScaleFactor: 1, mobile: false });

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/approvals?review=1#ledger` });
  await until(async () => ((await cards()) as number[])?.length || undefined);
  await ev("document.querySelector('#ledger .lrevbar').scrollIntoView(); 1");
  await sleep(300);
  await shot("lane");
  const c0 = (await cards()) as number[];
  check("review shows every row an agent wrote, oldest first, the owner's word included; the owner's own row stays out", c0[0] === differs && c0.includes(finish) && c0.includes(push) && c0.includes(loose) && c0.includes(ownersWord) && !c0.includes(ownersOwn), c0);
  check("the run shows once, headed by its finish row, its push inside", !c0.includes(start) && (await ev(`!!document.querySelector('#ledger .lrununit article.lcard[data-id="${finish}"]') && !!document.querySelector('#ledger .lrunrows article.lcard[data-id="${push}"]')`)) === true);
  const card = await ev(`(() => { const c = document.querySelector('#ledger article.lcard[data-id="${differs}"]'); return { sides: [...c.querySelectorAll('.lside .clabel')].map(x => x.textContent), chosen: c.querySelector('.lcho .lsidetext')?.textContent, badge: !!c.querySelector('.ldiffers'), mr: c.querySelector('.levidence a.lref')?.getAttribute('href') }; })()`);
  check("a card has Recommended and Chosen side by side, in full", JSON.stringify(card.sides) === '["Recommended","Chosen"]' && card.chosen === "took the slow path, it was safer", card);
  check("chosen differs from recommended: the badge", card.badge === true, card);
  check("evidence: !5 links to the MR its step references", card.mr === "https://example.com/acme/app/-/merge_requests/5", card);
  check("the cursor says never reviewed, and how many wait", /never reviewed · \d+ to review/.test(String(await ev("document.querySelector('#ledger .lcursor').textContent"))), await ev("document.querySelector('#ledger .lcursor').textContent"));
  await ev("document.querySelector('#ledger .lrevbar .chip:nth-of-type(1)'); [...document.querySelectorAll('#ledger .lrevbar > .chip')].find(b => b.textContent.includes('differs')).click(); 1");
  await sleep(200);
  check("≠ differs only keeps that one card", JSON.stringify(await cards()) === JSON.stringify([differs]), await cards());
  await ev("[...document.querySelectorAll('#ledger .lrevbar > .chip')].find(b => b.textContent.includes('differs')).click(); 1");
  await sleep(200);

  // Link to goal, on the unlinked row.
  await ev(`document.querySelector('#ledger article.lcard[data-id="${loose}"] button[data-op="decide.link"]').click(); 1`);
  await sleep(100);
  await ev(`(() => { const c = document.querySelector('#ledger article.lcard[data-id="${loose}"]'); c.querySelector('.lform select').value = "${goal}"; c.querySelector('.lform button.primary').click(); return 1; })()`);
  await until(async () => (cli(["decide", "list", "--goal", String(goal)])?.decisions ?? []).some((r: any) => r.id === loose) || undefined);
  check("Link to goal puts the row under the goal (an owner row; the row unchanged)", (cli(["decision", String(loose)])?.decision?.links ?? []).length === 0);

  // Keys: j moves, o marks the selected card reviewed.
  await ev("document.querySelector('#ledger .ledger').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); 1");
  await key("j");
  await sleep(100);
  const selId = Number(await ev("document.querySelector('#ledger article.lcard.sel')?.dataset.id"));
  check("j selects the next card", selId === c0[1], selId);
  await key("o");
  await until(async () => !queue().includes(selId) || undefined);
  check("o marks it reviewed (an owner row)", !queue().includes(selId));

  // Question on the first card.
  await ev(`document.querySelector('#ledger article.lcard[data-id="${differs}"] button[data-op="decide.question"]').click(); 1`);
  await sleep(150);
  await ev(`(() => { const c = document.querySelector('#ledger article.lcard[data-id="${differs}"]'); c.querySelector('textarea').value = "why not the fast path?"; c.querySelector('.lform button.primary').click(); return 1; })()`);
  await until(async () => !queue().includes(differs) || undefined);
  const needs = (cli(["needs"])?.needs ?? []).map((n: any) => n.title);
  check("Question files a needs-you item linked to the row", needs.includes(`Question on D${differs}: why not the fast path?`), needs);

  // Reverse the next card left.
  await sleep(500);
  const left = (await cards()) as number[];
  const rev = left.find((id) => id !== finish && id !== push) ?? left[0];
  await ev(`document.querySelector('#ledger article.lcard[data-id="${rev}"] button[data-op="decide.reverse"]').click(); 1`);
  await sleep(150);
  await shot("reverse-form");
  await ev(`(() => { const c = document.querySelector('#ledger article.lcard[data-id="${rev}"]'); c.querySelector('.lrwhy').value = "keep the old name"; c.querySelector('.lform button.primary').click(); return 1; })()`);
  await until(async () => cli(["decision", String(rev)])?.decision?.shown_status === "reversed" || undefined);
  check("Reverse records the owner's reversal", cli(["decision", String(rev)])?.decision?.shown_status === "reversed");

  // The Focus page: the head counts what waits; the goal's header too; its Ledger opens in review mode.
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/focus?view=cards` });
  await until(async () => (await ev(`!!document.querySelector('#page-goals .freview') && !!document.querySelector('#g-${goal}')`)) || undefined);
  await sleep(300);
  const head = String(await ev("document.querySelector('#page-goals .freview').textContent"));
  check("the Focus head says how many decisions wait for review", /\d+ decisions? to review/.test(head), head);
  const chip = await ev(`document.querySelector('#g-${goal} .ghead .gtoreview')?.textContent ?? ''`);
  check("the goal's header says N to review", /\d+ to review/.test(String(chip)), chip);
  await ev(`document.querySelector('#g-${goal} .ghead .gtoreview').click(); 1`);
  await until(async () => ((await cards(`#g-${goal}-ledger`)) as number[])?.length || undefined);
  await sleep(300);
  await shot("goal");
  const gc = (await cards(`#g-${goal}-ledger`)) as number[];
  check("the goal's Ledger opens in review mode with only its rows (the run)", gc.includes(finish) && !gc.includes(ownersWord), gc);
  check("its run rows are in the goal by run", (await ev(`document.querySelector('#g-${goal}-ledger article.lcard[data-id="${push}"] .lhowchip')?.textContent ?? ''`)) === "run");
} finally {
  try { ws!?.close(); } catch {}
  browser.kill();
  server.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed || !results.length ? 1 : 0);
