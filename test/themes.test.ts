// WCAG 2.x contrast for every theme, plus the generated CSS staying in sync with the token maps.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CSS_PATH, THEMES, contrast, themeCss } from "../themes";

const BODY: [string, string][] = [["text", "bg"], ["text", "surface"], ["muted", "surface"], ["on-accent", "accent"]]; // on-accent: primary buttons' text
const UI: [string, string][] = [
  ["accent", "surface"], ["ok", "surface"], ["warn", "surface"], ["err", "surface"],
  ...Array.from({ length: 8 }, (_, i): [string, string] => [`tag-${i + 1}`, "surface"]),
];
const REQUIRED = ["bg", "surface", "text", "muted", "border", "accent", "on-accent", "focus", "select",
  "ok", "warn", "err", "warn-bg", "idle", "busy", "shadow", "scrim", ...Array.from({ length: 8 }, (_, i) => `tag-${i + 1}`)];

test("the contrast maths matches known WCAG values", () => {
  expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
  expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
});

test("theme ids are unique and include light and dark", () => {
  const ids = THEMES.map((t) => t.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain("light");
  expect(ids).toContain("dark");
});

for (const t of THEMES) {
  describe(t.name, () => {
    test("defines every token", () => expect(REQUIRED.filter((k) => !(k in t.tokens))).toEqual([]));
    for (const [fg, bg] of BODY)
      test(`${fg} on ${bg} >= 4.5:1`, () => expect(contrast(t.tokens[fg], t.tokens[bg])).toBeGreaterThanOrEqual(4.5));
    for (const [fg, bg] of UI)
      test(`${fg} on ${bg} >= 3:1`, () => expect(contrast(t.tokens[fg], t.tokens[bg])).toBeGreaterThanOrEqual(3));
  });
}

test("public/themes.css is up to date (run `bun themes.ts`)", () => {
  expect(readFileSync(CSS_PATH, "utf8")).toBe(themeCss());
});
