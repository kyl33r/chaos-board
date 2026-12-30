// The minimal header (docs/layout.md "The header"): the page tabs (or nothing, with the sidebar), the
// Settings button and the freshness clock, nothing else; the top bar's tabs stay on one row that scrolls
// sideways, and the current tab is brought into view. The search palette is gone; its keys with it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import "../public/keymap.js";

const K = (globalThis as any).Keymap;
const root = `${import.meta.dir}/..`;
const html = readFileSync(`${root}/public/index.html`, "utf8");

test("the header holds the tabs, the sidebar's menu button, the Board's Customize pen, Settings, game mode's off button and the clock: no other control", () => {
  const header = /<header>([\s\S]*?)<\/header>/.exec(html)![1];
  const ids = [...header.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  expect(ids).toEqual(["topnav", "nav-menu", "customize-btn", "settings-link", "game-off-btn", "clock"]); // the pen sits just left of the gear, game mode's off button just right of it (the owner's asks)
  for (const gone of ["search-btn", "popout-btn", "theme-btn", "help-btn", 'id="palette"', "themepick"]) expect(html).not.toContain(gone);
});

test("the search palette's keys are gone; the new window and help keep theirs, listed in Help", () => {
  for (const id of ["search", "search.ctrl", "search.meta"]) expect(K.ACTIONS.some((a: any) => a.id === id)).toBe(false);
  expect(K.action({ key: "W" })).toBe("view.popout");
  expect(K.action({ key: "?" })).toBe("help");
  expect(K.action({ key: "k", ctrlKey: true })).toBeNull();
});

test("the tab strip: an edge shows more only where tabs are hidden past it", () => {
  expect(K.stripEdges(0, 1000, 600)).toEqual({ left: false, right: true });
  expect(K.stripEdges(200, 1000, 600)).toEqual({ left: true, right: true });
  expect(K.stripEdges(400, 1000, 600)).toEqual({ left: true, right: false });
  expect(K.stripEdges(0, 500, 600)).toEqual({ left: false, right: false });
});

test("the tab strip: the current tab is brought fully into view, moving as little as possible", () => {
  expect(K.stripScrollTo(100, 80, 0, 600)).toBe(0); // already in view
  expect(K.stripScrollTo(700, 80, 0, 600)).toBe(204); // past the right edge: its right side plus room
  expect(K.stripScrollTo(50, 80, 300, 600)).toBe(26); // past the left edge
});

// The top bar's scrolling (measured 2026-12-23): a badge refresh rebuilt the strip and jumped it back to the
// current tab mid-swipe, and scroll-snap pulled each small trackpad step back to the same tab edge. These
// guard the fix where a test without a browser can see it.
const nav = readFileSync(`${root}/public/nav.js`, "utf8");
const css = readFileSync(`${root}/public/style.css`, "utf8");
test("the tab strip has no scroll-snap (it swallowed small trackpad steps)", () => {
  expect(css).not.toMatch(/scroll-snap/);
});
test("a badge or a page change updates the tabs in place; only a change of tabs rebuilds the strip", () => {
  expect(nav).toContain("if (sig === topSig && host.querySelector(\".tstrip\")) return updateTabs(host);");
  expect(nav).toMatch(/function updateTabs\(host\) \{[\s\S]*?\n {2}\}/);
  expect(/function updateTabs\(host\) \{([\s\S]*?)\n {2}\}/.exec(nav)![1]).not.toMatch(/reveal|scrollLeft|scrollTo|scrollIntoView|replaceChildren/);
});
test("the strip's scroll listener is passive and updates the edges at most once a frame; nothing scrolls on hover", () => {
  expect(nav).toContain('strip.addEventListener("scroll", edges, { passive: true });');
  expect(nav).toContain("edgeFrame ||= requestAnimationFrame(");
  expect(nav).not.toMatch(/addEventListener\("(mouseover|mouseenter|pointermove|pointerover)"/);
});
