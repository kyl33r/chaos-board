// Every page renders work items through the one Row, and the Row owns click-to-open: a row that names
// its work item (`ref`) opens the shared drawer on any page. This checks each Row call in the page code
// names one; scripts/keys-e2e.ts clicks a row on every page and checks the drawer opens on that item.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

const files = ["public/app.js", "public/rows.js", ...readdirSync(`${import.meta.dir}/../public/pages`).filter((f) => f.endsWith(".js")).map((f) => `public/pages/${f}`)];

test("every Row({ … }) call in the page code passes the row's ref", () => {
  const missing: string[] = [];
  let calls = 0;
  for (const f of files) {
    const src = readFileSync(`${import.meta.dir}/../${f}`, "utf8");
    for (const m of src.matchAll(/\bRow\(\{/g)) {
      calls++;
      const head = src.slice(m.index!, m.index! + 400);
      if (!/\bref\b\s*[:,]/.test(head)) missing.push(`${f}:${src.slice(0, m.index).split("\n").length}`);
    }
  }
  expect(calls).toBeGreaterThanOrEqual(5);
  expect(missing).toEqual([]);
});
