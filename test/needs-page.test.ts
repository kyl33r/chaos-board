// Needs is one page (docs/permissions.md, "The Needs page"): Waiting on you, Denied calls and Allow rules as
// sections with anchors, one badge for what waits plus the denied calls, Permissions no longer its own page
// (its addresses redirect to the section), and the number keys renumbered without it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import "../public/keymap.js";
import { OLD_URLS, PAGE_URLS } from "../server";

const K = (globalThis as any).Keymap;
const root = `${import.meta.dir}/..`;

test("the old Permissions and denied-calls addresses redirect to the Denied calls section", () => {
  for (const old of ["/denied", "/system/permissions", "/permissions"]) expect(OLD_URLS[old]).toBe("/needs#denied");
  expect(PAGE_URLS).not.toContain("/system/permissions");
  const server = readFileSync(`${root}/server.ts`, "utf8");
  expect(server).toContain("${url.search}${hash ? `#${hash}` : \"\"}"); // the query is kept, before the anchor
});

test("one badge on Needs: waiting plus denied calls, the split in its tooltip", () => {
  expect(K.needsBadge(3, 2, false)).toEqual({ n: 5, risky: false, title: "3 waiting on you · 2 denied calls awaiting a decision" });
  expect(K.needsBadge(0, 1, true)).toMatchObject({ n: 1, risky: true, title: "0 waiting on you · 1 denied call awaiting a decision" });
});

test("the page's sections have anchors, and the summary names waiting, denied and the audit mode", () => {
  const js = readFileSync(`${root}/public/pages/needs.js`, "utf8");
  expect(js).toContain('sec("waiting", "Waiting on you", choice), sec("denied", "Denied calls", denied), sec("rules", "Allow rules", rulesEl)');
  expect(js).toContain("waiting, ${deniedCount} denied, audit mode ${audit ? \"on\" : \"off\"}");
});

test("Permissions is gone from the pages, and the number keys close up", () => {
  expect(K.SECTIONS.flatMap((x: any) => x.pages)).not.toContain("permissions");
  expect(K.ACTIONS.some((a: any) => a.id === "page.permissions")).toBe(false);
  K.order(K.NUMBERED);
  expect(K.action({ key: "1" })).toBe("page.needs");
  expect(K.action({ key: "8" })).toBe("page.secrets");
  expect(K.action({ key: "9" })).toBe("page.ledger");
});
