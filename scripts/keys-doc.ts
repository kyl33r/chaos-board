#!/usr/bin/env bun
// Writes docs/keys.md from the keymap (public/keymap.js): every action, its default key and what it does.
// test/keys-doc.test.ts fails when the file and the keymap disagree; rerun this script then.
import { writeFileSync } from "node:fs";
import "../public/keymap.js";

export function keysDoc(): string {
  const K = (globalThis as any).Keymap;
  K.order(K.NUMBERED);
  K.use({});
  const groups = new Map<string, any[]>();
  for (const a of K.ACTIONS) (groups.get(a.group) ?? groups.set(a.group, []).get(a.group)!).push(a);
  const cell = (s: string) => s.replace(/\|/g, "\\|");
  const out = [
    "# Keys",
    "",
    "Generated from `public/keymap.js` by `bun scripts/keys-doc.ts`; do not edit by hand. These are the built-in",
    "keys. Change any of them in Settings → Keyboard shortcuts (presets, or click a key and press the new one);",
    "`?` on any page shows the keys in use.",
    "",
    "The page keys 1–9 follow the order on screen: the top bar's tabs left to right, or the sidebar top to",
    "bottom (docs/layout.md, \"Order\"). The numbers below are the built-in order.",
  ];
  const num = (a: any) => (/^[1-9]$/.test(K.keyFor(a.id) ?? "") ? Number(K.keyFor(a.id)) : 10);
  for (const [g, all] of groups) {
    const acts = [...all].sort((a, b) => num(a) - num(b)); // the numbered pages first, in key order; the rest as declared
    out.push("", `## ${g}`, "", "| Key | Action | What it does |", "|---|---|---|");
    for (const a of acts) out.push(`| ${K.keyFor(a.id) ? `\`${cell(K.display(K.keyFor(a.id)))}\`` : "none"} | \`${a.id}\` | ${cell(a.label)} |`);
  }
  return `${out.join("\n")}\n`;
}

if (import.meta.main) { writeFileSync(`${import.meta.dir}/../docs/keys.md`, keysDoc()); console.log("wrote docs/keys.md"); }
