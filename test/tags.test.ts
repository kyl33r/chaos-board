// The tag-name gate: one function (store.tagName) on every write path.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, tagName, auditTags, type Ctx } from "../store";
import { call } from "../api";

const REJECT: [string, string, RegExp][] = [
  ["zero-width space", "a​b", /U\+200B zero-width space/],
  ["zero-width joiner", "a‍b", /U\+200D/],
  ["byte-order mark", "﻿ab", /U\+FEFF/],
  ["word joiner", "a⁠b", /U\+2060/],
  ["bidi override", "ab‮cd", /U\+202E right-to-left override/],
  ["bidi isolate", "ab⁦cd", /U\+2066/],
  ["control char", "a\u0007b", /U\+0007 control character/],
  ["combining mark", "a\u0336b", /U\+0336 combining mark/],
  ["composed accent (NFKC)", "e\u0301", /U\+00E9 non-ASCII letter/],
  ["emoji", "ship🚀", /U\+1F680 emoji/],
  ["space", "a b", /U\+0020 whitespace/],
  ["tab", "a\tb", /U\+0009/],
  ["no-break space", "a b", /U\+00A0/],
  ["Cyrillic a (homoglyph)", "аrena", /U\+0430 Cyrillic letter/],
  ["Greek omicron (homoglyph)", "rοadmap", /U\+03BF Greek letter/],
  ["mixed scripts", "roadмap", /Cyrillic/],
  ["accented letter", "café", /U\+00E9 non-ASCII letter/],
  ["CJK", "任务", /non-ASCII letter/],
  ["punctuation", "a/b", /U\+002F punctuation/],
  ["too long", "a".repeat(25), /25 chars; the limit is 24/],
  ["leading separator", "-ab", /separator/],
  ["trailing separator", "ab.", /separator/],
  ["doubled separator", "a--b", /separator/],
  ["empty", "#", /empty/],
];
for (const [label, input, why] of REJECT)
  test(`rejects ${label}`, () => expect(() => tagName(input)).toThrow(why));

const ACCEPT: [string, string][] = [
  ["Roadmap", "roadmap"],
  ["#q3-goals", "q3-goals"],
  ["a.b_c-d", "a.b_c-d"],
  ["ＡＢＣ１", "abc1"], // fullwidth → ASCII by NFKC
  ["x".repeat(24), "x".repeat(24)],
  ["7", "7"],
];
for (const [input, want] of ACCEPT) test(`accepts ${JSON.stringify(input)} as ${want}`, () => expect(tagName(input)).toBe(want));

const dir = mkdtempSync(`${tmpdir()}/chaos-tags-`);
const db = open(`${dir}/t.db`);
const ctx: Ctx = { actor: "test", role: "owner" };
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

test("every write path refuses a bad tag", async () => {
  await call(db, "table.new", { name: "Roadmap" }, ctx);
  const { item } = (await call(db, "item.add", { table: "Roadmap", title: "x" }, ctx)) as any;
  await call(db, "item.tag", { id: item.id, tags: "+good" }, ctx);
  const bad = "b​ad";
  const paths: [string, object][] = [
    ["item.tag", { id: item.id, tags: `+${bad}` }],
    ["item.tag", { id: item.id, add: [bad] }],
    ["tag.rename", { name: "good", to: bad }],
    ["tag.merge", { name: "good", into: bad }],
    ["tag.color", { name: bad, color: "#123" }],
    ["tag.priority", { name: bad, priority: 1 }],
    ["pane.tags", { pane: "p", tags: `+${bad}` }],
  ];
  for (const [op, input] of paths) await expect(call(db, op, input as any, ctx)).rejects.toThrow(/U\+200B/);
  expect(db.query("SELECT name FROM tags").all()).toEqual([{ name: "good" }]);
});

test("the audit reports a legacy bad tag without renaming it", () => {
  db.run("INSERT INTO tags (name) VALUES (?)", ["leg​acy"]);
  const bad = auditTags(db);
  expect(bad.map((b) => b.shown)).toEqual(["leg⟦U+200B⟧acy"]);
  expect(db.query("SELECT COUNT(*) AS n FROM tags WHERE name = ?").get("leg​acy")).toEqual({ n: 1 });
});

test("an agent can't clear a needs-you flag", async () => {
  const { item } = (await call(db, "item.add", { table: "Roadmap", title: "ask", needs_you: true }, ctx)) as any;
  await expect(call(db, "item.update", { id: item.id, needs_you: false }, { actor: "cli:p", role: "agent" })).rejects.toThrow(/only the owner or the master/);
  await call(db, "item.update", { id: item.id, needs_you: false }, { actor: "cli:m", role: "master" });
});
