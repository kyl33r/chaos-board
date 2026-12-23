// The page's scripts are classic scripts in one global scope (public/index.html): a top-level let, const or
// class name declared in two of them stops the later script at load ("already been declared"), and none of
// its code runs. Each script is run in one shared context, in page order: a redeclaration is raised before
// any of a script's code runs, so the DOM the context lacks doesn't hide it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const root = `${import.meta.dir}/..`;

test("no two page scripts declare the same top-level name", () => {
  const html = readFileSync(`${root}/public/index.html`, "utf8");
  const scripts = [...html.matchAll(/<script src="\/([^"]+)"/g)].map((m) => m[1]);
  expect(scripts.length).toBeGreaterThan(10);
  const ctx = vm.createContext({});
  const clashes: string[] = [];
  for (const f of scripts) {
    try { vm.runInContext(readFileSync(`${root}/public/${f}`, "utf8"), ctx, { filename: f }); }
    catch (e) { if (/already been declared|duplicate variable/.test(String((e as Error).message))) clashes.push(`${f}: ${(e as Error).message}`); }
  }
  expect(clashes).toEqual([]);
});
