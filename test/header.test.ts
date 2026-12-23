// The minimal header (docs/layout.md "The header"): the page tabs (or nothing, with the sidebar), the
// Settings button and the freshness clock, nothing else; the top bar's tabs stay on one row that scrolls
// sideways, and the current tab is brought into view. The search palette is gone; its keys with it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import "../public/keymap.js";

const K = (globalThis as any).Keymap;
const root = `${import.meta.dir}/..`;
const html = readFileSync(`${root}/public/index.html`, "utf8");

test("the header holds the tabs, the sidebar's menu button, Settings and the clock: no other control", () => {
  const header = /<header>([\s\S]*?)<\/header>/.exec(html)![1];
  const ids = [...header.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  expect(ids).toEqual(["topnav", "nav-menu", "settings-link", "clock"]);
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
