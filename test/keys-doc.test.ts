// docs/keys.md is the keymap written out (scripts/keys-doc.ts): a key added, moved or renamed in
// public/keymap.js without regenerating the doc fails here.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { keysDoc } from "../scripts/keys-doc";

test("docs/keys.md matches the keymap (run `bun scripts/keys-doc.ts` after changing a key)", () => {
  expect(readFileSync(`${import.meta.dir}/../docs/keys.md`, "utf8")).toBe(keysDoc());
});
