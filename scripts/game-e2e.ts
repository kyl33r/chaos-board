#!/usr/bin/env bun
// Real-browser test of game mode on a throwaway board: off shows nothing; G turns it on; a done from the
// page raises the XP bar, plays confetti and a "+XP". Sound: no AudioContext before a gesture, silent while
// sound is off, then each event plays its theme palette entry (coin rising with the combo, quest, chest,
// level, boss, zone), the Audition buttons play theirs, and another theme plays other notes. The map: M opens
// it, a done lights its node, announces it and advances a quest. A level-up shows a full-screen overlay once,
// skippable, and a still banner under reduced motion; G turns it all off again.
// Usage: bun scripts/game-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
// GAME_THEME=<id> picks the game theme; GAME_SHOTS=<dir> saves screenshots (map, announcement, level-up, audition).
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9337;
const dir = mkdtempSync(`${tmpdir()}/chaos-game-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env }); // no pane: a plain shell is the owner
cli(["item", "add", "Work", "close me for XP"]);
cli(["item", "add", "Work", "and me"]);
for (const t of ["Fix the login redirect", "Rotate the build cache", "Write the release notes", "Answer the vendor email", "Trim the onboarding flow", "Ship the beta"]) cli(["item", "add", "Work", t]);
cli(["item", "update", "8", "--kind", "goal"]);
for (const [id, tags] of [["1", "+frontend"], ["2", "+frontend"], ["3", "+frontend"], ["4", "+infra"], ["5", "+docs"], ["7", "+frontend"]]) cli(["item", "tag", id, tags]);
for (const id of ["3", "5", "7"]) cli(["goal", "link", "8", id, "--contributes", "a step"]);
cli(["settings", "set", "onboarding.done", "true"]);
// #4 is the only infra item and three days old: the boss, and closing it clears a zone.
{ const db = new Database(`${dir}/board.db`); db.run("UPDATE items SET created_at = created_at - 3 * 86400 WHERE id = 4"); db.close(); }
const THEME = process.env.GAME_THEME;
if (THEME) cli(["game", "theme", THEME]);
const SHOTS = process.env.GAME_SHOTS;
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
const G = { key: "G", code: "KeyG", windowsVirtualKeyCode: 71, modifiers: 8, text: "G" };
const pressG = async () => { await send("Input.dispatchKeyEvent", { type: "keyDown", ...G }); await send("Input.dispatchKeyEvent", { type: "keyUp", ...G }); };
const key = async (k: object) => { await send("Input.dispatchKeyEvent", { type: "keyDown", ...k }); await send("Input.dispatchKeyEvent", { type: "keyUp", ...k }); };
const M = { key: "M", code: "KeyM", windowsVirtualKeyCode: 77, modifiers: 8, text: "M" };
const ESC = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
const click = async (sel: string) => {
  const [x, y] = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "center" }); const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
};
const theme = async () => (await fetch(`http://127.0.0.1:${PORT}/api/game/theme`)).json() as Promise<any>;
const game = async () => (await fetch(`http://127.0.0.1:${PORT}/api/game`)).json() as Promise<any>;
const shot = async (name: string) => {
  if (!SHOTS) return;
  const r = await send("Page.captureScreenshot", { format: "png" });
  const f = `${SHOTS}/${THEME ?? "fantasy"}-${name}.png`;
  writeFileSync(f, Buffer.from(r.result.data, "base64"));
  console.log(`     screenshot ${f}`);
};
/** Close open items one by one until the level goes up; returns the new level. */
async function levelUp() {
  const from = (await game()).level;
  for (let i = 0; i < 40; i++) {
    const id = await ev("(async () => { const r = await op('item.add', { table: 'Work', title: 'Grind ' + Math.random().toString(36).slice(2, 7) }, { quiet: true, refresh: false }); const id = r.result.item.id; await op('item.priority', { id, priority: 'P0' }, { quiet: true, refresh: false }); return id; })()");
    await ev(`op('item.done', { id: ${id} }, { quiet: true }).then(() => 1)`);
    if ((await game()).level > from) return from + 1;
    await sleep(300);
  }
  throw new Error("no level-up");
}
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean, got?: unknown) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`); };

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  // A fake AudioContext from the very first script on: counts constructions and lets the synth log each sound.
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.__ac = 0; window.__gameSoundsLog = true; window.__gameSounds = [];
    const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
    const node = (extra) => ({ connect(n) { return n; }, disconnect() {}, start() {}, stop() {}, ...extra });
    class FakeAudioContext {
      constructor() { window.__ac++; this.state = "suspended"; this.currentTime = 0; this.sampleRate = 44100; this.destination = node({}); }
      resume() { this.state = "running"; return Promise.resolve(); }
      createOscillator() { return node({ type: "sine", frequency: param() }); }
      createGain() { return node({ gain: param() }); }
      createBiquadFilter() { return node({ type: "lowpass", frequency: param() }); }
      createBuffer(c, len) { const d = new Float32Array(len); return { getChannelData: () => d }; }
      createBufferSource() { return node({ buffer: null }); }
    }
    window.AudioContext = FakeAudioContext; window.webkitAudioContext = FakeAudioContext;` });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await ev("!!document.querySelector('.item')")) === true);
  await sleep(500);
  check("off: no game bar", (await ev("document.getElementById('game-hud').hidden")) === true);
  const Q = { key: "?", code: "Slash", windowsVirtualKeyCode: 191, modifiers: 8, text: "?" };
  await key(Q);
  await sleep(400);
  check("the ? help lists G: game mode on / off", /G\s*game mode on \/ off/.test(await ev("document.body.innerText")));
  await key(ESC);
  await sleep(300);

  await ev("document.body.focus(); 1");
  await pressG();
  await until(async () => (await ev("!document.getElementById('game-hud').hidden")) === true, 5000).catch(() => {});
  check("G turns it on: the bar shows level 1 and the theme's rank", (await ev("document.getElementById('game-hud').textContent")).includes(`Lv 1 · ${(await game()).rank}`));
  check("and the Map link shows", (await ev("document.getElementById('map-link').hidden")) === false);

  await ev("window.__confetti = 0; new MutationObserver((m) => m.forEach((r) => r.addedNodes.forEach((n) => { if (n.classList?.contains('game-confetti')) window.__confetti++; }))).observe(document.body, { childList: true }); 1");
  await ev("op('item.done', { id: 1 }, { quiet: true }); 1");
  await until(async () => (await ev("window.__confetti")) > 0, 5000).catch(() => {});
  check("a done from the page plays confetti", (await ev("window.__confetti")) > 0);
  check("and a +XP", /^\+\d+ XP$/.test(await ev("document.querySelector('.g-float')?.textContent ?? ''")));
  check("the bar shows the new XP", /^[1-9]\d*\/100 XP$/.test(await ev("document.querySelector('#game-hud .xp').textContent")));
  check("sound off: the score played nothing", (await ev("window.__gameSounds.length")) === 0);

  await key(M);
  await until(async () => (await ev("document.querySelectorAll('#page-map .g-map .g-node').length")) > 0, 5000).catch(() => {});
  check("M opens the map: zones and nodes drawn", (await ev("document.querySelectorAll('#page-map .g-zone').length")) >= 3 && (await ev("document.querySelectorAll('#page-map .g-node').length")) >= 6);
  check("the map shows you are here, pulsing", (await ev("!!document.querySelector('.g-node.here .g-here-pulse') && getComputedStyle(document.querySelector('.g-here-pulse')).animationName")) === "g-here");
  check("the boss gate carries the theme's art and an HP bar", (await ev("!!document.querySelector('.g-node.boss > svg') && !!document.querySelector('.g-node.boss .g-hp')")) === true);
  check("campaigns list their steps", (await ev("document.querySelectorAll('.g-campaigns .g-steps li').length")) === 3);
  check("character card: seven badges, locked ones say how", (await ev("document.querySelectorAll('.g-char .g-badges li').length")) === 7 && (await ev("!!document.querySelector('.g-badges li.locked small')")) === true);
  check("audition buttons wait for sound", (await ev("[...document.querySelectorAll('.g-audition button')].every((b) => b.disabled)")) === true);
  check("no AudioContext before a gesture with sound on (keys pressed while it was off)", (await ev("window.__ac")) === 0);

  await click(".g-controls input[type=checkbox]");
  await until(async () => (await ev("window.__gameSounds.length")) > 0, 5000).catch(() => {});
  check("clicking the sound toggle turns sound on and unlocks audio", (await game()).sound === true && (await ev("window.__ac")) === 1 && (await ev("window.__gameSounds[0]?.name")) === "coin");

  const T0 = await theme();
  const log = async (from: number) => (await ev(`window.__gameSounds.slice(${from})`)) as { name: string; notes: number[] }[];
  const mark = async () => (await ev("window.__gameSounds.length")) as number;
  const pitchOf = (x: { notes: number[] } | undefined, notes: number[]) => (x && x.notes.length === notes.length ? x.notes[0] / notes[0] : 0);
  const sameShape = (x: { notes: number[] } | undefined, notes: number[]) => !!x && notes.every((n, i) => Math.abs(x.notes[i] / n - x.notes[0] / notes[0]) < 1e-9);
  const qsum = "[...document.querySelectorAll('.g-quests .g-qbar')].reduce((n, b) => n + Number(b.getAttribute('aria-valuenow')), 0)";
  const q0 = await ev(qsum);
  await sleep(1500);
  let m0 = await mark();
  await ev("op('item.done', { id: 2 }, { quiet: true }); 1");
  await until(async () => (await log(m0)).some((x) => x.name === "coin"), 5000).catch(() => {});
  await until(async () => (await ev("!!document.querySelector('.g-node.done[data-id=\"2\"]')")) === true, 5000).catch(() => {});
  const coin1 = (await log(m0)).find((x) => x.name === "coin");
  check("one done: its node lights AND the announcement names it AND the coin plays",
    (await ev("!!document.querySelector('.g-node.done[data-id=\"2\"]') && [...document.querySelectorAll('.g-announce')].some((a) => a.textContent.includes('and me'))")) === true && !!coin1);
  check("the coin is the theme's coin notes", sameShape(coin1, T0.sounds.coin.notes) && pitchOf(coin1, T0.sounds.coin.notes) >= 1);
  await until(async () => (await ev(qsum)) > q0, 5000).catch(() => {});
  check("a quest bar advances", (await ev(qsum)) > q0);
  m0 = await mark();
  await ev("op('item.done', { id: 3 }, { quiet: true }); 1");
  await until(async () => (await log(m0)).some((x) => x.name === "coin"), 5000).catch(() => {});
  await sleep(250);
  await shot("announcement");
  const coin2 = (await log(m0)).find((x) => x.name === "coin");
  check("a second fast score: the coin plays higher", pitchOf(coin2, T0.sounds.coin.notes) > pitchOf(coin1, T0.sounds.coin.notes));
  await sleep(3500);
  await shot("map");

  // Two level-ups back to back: the first one's overlay may still be queued or showing when the second lands
  // (on some days the earlier dones already cross a level, since the day's quests pay different XP). Every
  // overlay is recorded with the level its banner names; each level gets its own, in order, once.
  await levelUp();
  const mLevel = await mark();
  await ev("window.__lvs = []; new MutationObserver((m) => m.forEach((r) => r.addedNodes.forEach((n) => { if (n.id === 'game-levelup') window.__lvs.push(Number((n.querySelector('.g-lv-sub')?.textContent.match(/\\d+/) ?? [])[0])); }))).observe(document.body, { childList: true }); 1");
  const lv = await levelUp();
  const current = "Number((document.querySelector('#game-levelup .g-lv-sub')?.textContent.match(/\\d+/) ?? [])[0])";
  await until(async () => (await ev(current)) === lv || undefined, 20_000).catch(() => {});
  check(`level ${lv}: a full-screen overlay`, (await ev("(() => { const o = document.getElementById('game-levelup'); if (!o || o.classList.contains('static')) return false; const r = o.getBoundingClientRect(); return r.width >= innerWidth && r.height >= innerHeight; })()")) === true);
  check("with the crest, rings and a particle burst", (await ev("!!document.querySelector('#game-levelup .crest svg') && document.querySelectorAll('#game-levelup .g-rings i').length > 0 && document.querySelectorAll('canvas.game-confetti').length > 0")) === true);
  check("and the new level in the banner", (await ev(current)) === lv, await ev(current));
  const lvs = (await ev("window.__lvs")) as number[];
  check("two level-ups back to back: each level its own banner, in order", lvs.at(-1) === lv && lvs.every((x, i) => i === 0 || x > lvs[i - 1]), lvs);
  check("a level-up plays level", (await log(mLevel)).some((x) => x.name === "level" && sameShape(x, T0.sounds.level.notes)));
  await sleep(700);
  await shot("levelup");
  await key(ESC);
  await sleep(300);
  check("Escape skips it", (await ev("!document.getElementById('game-levelup')")) === true);
  await sleep(1500);
  check("it played once", ((await ev("window.__lvs")) as number[]).filter((x) => x === lv).length === 1, await ev("window.__lvs"));
  await until(async () => (await game()).quests.some((q: any) => q.done), 15_000).catch(() => {});
  await sleep(3000);
  const names = (await log(0)).map((x) => x.name);
  const qi = names.indexOf("quest");
  check("a quest completion plays quest, then chest", qi >= 0 && names.indexOf("chest", qi) > qi);

  const mBoss = await mark();
  await ev("op('item.done', { id: 4 }, { quiet: true }); 1");
  await until(async () => (await ev("!!document.querySelector('.g-boss.defeated')")) === true, 15_000).catch(() => {});
  check("the boss falls: a defeat on the boss panel and a banner", (await ev("!!document.querySelector('.g-boss.defeated') && !!document.querySelector('.g-announce.boss')")) === true);
  await until(async () => (await log(mBoss)).some((x) => x.name === "zone"), 10_000).catch(() => {});
  const after = (await log(mBoss)).map((x) => x.name);
  check("a boss defeat plays boss", after.includes("boss"));
  check("clearing a zone plays zone, with its banner", after.includes("zone") && (await ev("!!document.querySelector('.g-announce.zone') || !!document.querySelector('.g-zone.cleared')")) === true);
  await sleep(2500);
  check("then the next boss shows", (await ev("!document.querySelector('.g-boss.defeated')")) === true);

  await send("Page.reload");
  await until(async () => (await ev("document.querySelectorAll('#page-map .g-node').length")) > 0, 10_000).catch(() => {});
  await sleep(2000);
  check("a reload doesn't replay anything", (await ev("!document.getElementById('game-levelup') && !document.querySelector('.g-note') && window.__gameSounds.length === 0")) === true);
  check("and makes no AudioContext until a gesture", (await ev("window.__ac")) === 0);

  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await ev("window.__lv = 0; window.__canvas = 0; new MutationObserver((m) => m.forEach((r) => r.addedNodes.forEach((n) => { if (n.id === 'game-levelup') window.__lv++; if (n.tagName === 'CANVAS') window.__canvas++; }))).observe(document.body, { childList: true }); 1");
  const lv2 = await levelUp();
  await until(async () => (await ev("window.__lv")) > 0, 30_000).catch(() => {});
  check(`reduced motion: level ${lv2} is a still banner`, (await ev("(() => { const o = document.getElementById('game-levelup'); return !!o && o.classList.contains('static') && !o.querySelector('.g-rings') && o.getBoundingClientRect().height < innerHeight / 2; })()")) === true);
  check("with no particle canvas", (await ev("window.__canvas")) === 0 && (await ev("document.querySelectorAll('canvas').length")) === 0);
  await click("#game-levelup h2");
  await sleep(300);
  check("one click dismisses it", (await ev("!document.getElementById('game-levelup') && window.__lv === 1")) === true || console.log("    ", await ev("JSON.stringify({ lv: window.__lv, el: document.getElementById('game-levelup')?.getBoundingClientRect() })")) as any);
  await send("Emulation.setEmulatedMedia", { features: [] });
  await until(async () => (await ev("document.querySelectorAll('.g-note').length")) === 0, 10_000).catch(() => {});

  // The click above was a gesture: audio is unlocked again after the reload.
  const want = ["coin", "quest", "chest", "level", "boss", "zone"];
  const played: string[] = [];
  for (const n of want) {
    const m1 = await mark();
    await ev(`document.querySelector('.g-audition button[data-sound="${n}"]').click(); 1`);
    played.push(((await log(m1))[0] as any)?.name);
  }
  check("each Audition button plays its palette entry", JSON.stringify(played) === JSON.stringify(want));
  const mAll = await mark();
  await ev("document.querySelector('.g-audition button[data-sound=\"all\"]').click(); 1");
  await until(async () => (await log(mAll)).length >= want.length, 15_000).catch(() => {});
  check("Play all plays all six in order", JSON.stringify((await log(mAll)).map((x) => x.name)) === JSON.stringify(want));
  await ev("document.querySelector('.g-audition').scrollIntoView({ block: 'center' }); 1");
  await sleep(300);
  await shot("audition");

  const other = T0.id === "plain" ? "fantasy" : "plain";
  await ev(`op('game.theme', { name: '${other}' }, { quiet: true, refresh: false }).then(() => Game.refresh()).then(() => 1)`);
  const T1 = await theme();
  const mT = await mark();
  await ev("document.querySelector('.g-audition button[data-sound=\"coin\"]').click(); 1");
  const coin3 = (await log(mT))[0];
  check(`switching the theme to ${other} changes the notes`, T1.id === other && sameShape(coin3, T1.sounds.coin.notes) && JSON.stringify(coin3?.notes) !== JSON.stringify(coin1?.notes));
  await ev(`op('game.theme', { name: '${T0.id}' }, { quiet: true, refresh: false }).then(() => Game.refresh()).then(() => 1)`);

  await pressG();
  await until(async () => (await ev("document.getElementById('game-hud').hidden")) === true, 5000).catch(() => {});
  check("G turns it off: the bar is gone", (await ev("document.getElementById('game-hud').hidden")) === true);
  check("and the map with it: back on the board, no Map link", (await ev("document.getElementById('page-map').hidden && document.getElementById('map-link').hidden")) === true);
  await key(M);
  await sleep(300);
  check("M does nothing while off", (await ev("document.getElementById('page-map').hidden")) === true);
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
