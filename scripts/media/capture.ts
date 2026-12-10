#!/usr/bin/env bun
// README screenshots from the fictional demo board (seed-demo.ts), headless, 1600×1000 at 2x, then
// optimized with pngquant/oxipng when installed. Every page's visible text is checked for this
// machine's names before it is saved.
//   bun scripts/media/capture.ts [shot-prefix ...]     e.g. `bun scripts/media/capture.ts 06 09` retakes two
import { existsSync, mkdirSync, statSync } from "node:fs";
import { startDemo } from "./seed-demo";
import { Page, sleep } from "./cdp";
import { assertClean, scrub } from "./scrub";

const only = process.argv.slice(2);
const OUT = `${import.meta.dir}/../../docs/media`;
mkdirSync(OUT, { recursive: true });

const demo = await startDemo();
const p = await Page.launch({ width: 1600, height: 1000, scale: 2, port: 9381 });
await scrub(p);
const errors: string[] = [];
const go = (path: string, settle = 1400) => p.goto(`${demo.url}${path}`, settle);
const clickText = (sel: string, text: string) =>
  p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim().startsWith(${JSON.stringify(text)})); if (!e) throw new Error("no ${sel} '${text}'"); e.click(); })()`);

async function shot(name: string) {
  await sleep(350);
  // A headless page never has focus, so the "click here for shortcuts" hint would show.
  await p.eval(`document.getElementById("focus-hint")?.style.setProperty("display", "none", "important")`);
  await assertClean(p, name);
  const f = `${OUT}/${name}.png`;
  await p.screenshot(f);
  optimize(f);
  console.log(`${name}.png  ${(statSync(f).size / 1024).toFixed(0)} KB`);
}

function optimize(f: string) {
  const has = (b: string) => Bun.spawnSync(["/bin/sh", "-c", `command -v ${b}`]).exitCode === 0;
  if (has("pngquant")) Bun.spawnSync(["pngquant", "--force", "--skip-if-larger", "--quality", "70-92", "--speed", "1", "--output", f, f]);
  if (has("oxipng")) Bun.spawnSync(["oxipng", "-o", "3", "--strip", "safe", "-q", f]);
}

const shots: Record<string, () => Promise<void>> = {
  async "01-board"() { await go("/"); await shot("01-board"); },
  async "02-board-columns"() { await go("/board?view=columns"); await shot("02-board-columns"); },
  async "03-board-split"() {
    await go("/board?view=split");
    await p.click(".item[data-id='3'] .title");
    await sleep(700);
    await shot("03-board-split");
  },
  async "04-search"() {
    await go("/");
    await p.key("k", { ctrl: true });
    await sleep(300);
    await p.type("tag:radar ", 20);
    await sleep(700);
    await shot("04-search");
  },
  async "05-tag-picker"() {
    await go("/");
    await clickText("#filterbar button", "+ tag");
    await sleep(600);
    await shot("05-tag-picker");
  },
  async "06-compute"() { await go("/compute", 2200); await shot("06-compute"); },
  async "07-stats"() { await go("/stats", 2200); await shot("07-stats"); },
  async "08-secrets"() { await go("/secrets", 1800); await shot("08-secrets"); },
  async "09-needs-you"() {
    await go("/needs", 1800);
    // Select every denied call and open the batch review.
    await p.eval(`(() => { const all = [...document.querySelectorAll('.denied input[type=checkbox]')][0]; all && all.click(); })()`);
    await sleep(300);
    await clickText(".denied button", "Review");
    await sleep(700);
    await shot("09-needs-you");
  },
  async "10-settings"() { await go("/settings", 1500); await shot("10-settings"); },
  async "11-help"() { await go("/"); await p.key("?"); await sleep(600); await shot("11-help"); },
  async "12-start-guide"() {
    demo.cli(["onboarding", "reset"]);
    await go("/", 1800);
    await p.until(`!!document.querySelector('#tour')`, 6000).catch(() => {});
    await sleep(500);
    await shot("12-start-guide");
    demo.cli(["onboarding", "done"]);
  },
  async "13-theme-night-owl"() { await go("/?theme=night-owl"); await shot("13-theme-night-owl"); },
  async "14-theme-light"() { await go("/?theme=light"); await shot("14-theme-light"); },
  async "15-theme-tokyo-night"() { await go("/stats?theme=tokyo-night", 2200); await shot("15-theme-tokyo-night"); },
};

try {
  for (const [name, take] of Object.entries(shots)) {
    if (only.length && !only.some((o) => name.startsWith(o))) continue;
    try { await take(); } catch (e) { errors.push(`${name}: ${(e as Error).message}`); }
  }
} finally {
  p.close();
  demo.stop();
}
if (errors.length) { console.error(`errors:\n  ${errors.join("\n  ")}`); process.exit(1); }
console.log(`saved to docs/media/ (${existsSync(OUT) ? "ok" : "missing"})`);
