// A machine's cleanup page (/work/compute/<machine>/cleanup, public/cleanup-page.js) is drawn with the glance's ctx
// (public/glance.js). A name in it that the file no longer defines throws at render, and the route shows the overview
// instead of the page, silently.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("every shorthand name the cleanup page's ctx hands over is defined in glance.js", () => {
  const src = readFileSync(`${import.meta.dir}/../public/glance.js`, "utf8");
  const body = /function ctx\([^)]*\) \{\s*return \{([\s\S]*?)\};/.exec(src)?.[1];
  expect(body).toBeTruthy();
  const shorthand = body!.split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
  const defined = (n: string) => new RegExp(`(?:const|let|var|function)\\s+(?:\\{[^}]*\\b${n}\\b[^}]*\\}|${n}\\b)|\\b${n}\\s*=\\s*`).test(src) || ["C", "D"].includes(n) && new RegExp(`\\b${n}\\b`).test(src);
  expect(shorthand.filter((n) => !defined(n))).toEqual([]);
});
