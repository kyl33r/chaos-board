// Page scripts share the browser's global scope with app.js. A bare { } block does not stop a
// function declaration leaking to global (sloppy-mode Annex B), so each page file must be an IIFE.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

const dir = `${import.meta.dir}/../public/pages`;
for (const f of readdirSync(dir).filter((f) => f.endsWith(".js")))
  test(`${f} keeps its names out of the global scope`, () => {
    const code = readFileSync(`${dir}/${f}`, "utf8").split("\n").filter((l) => l.trim() && !l.trim().startsWith("//"));
    expect(code[0].trim()).toBe("(() => {");
    expect(code.at(-1)!.trim()).toBe("})();");
  });
