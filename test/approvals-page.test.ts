// Approvals is one page (docs/permissions.md, "The Approvals page"): Needs and the Ledger folded into four lanes
// (Decide, Review, Ledger, Grants) with anchors, one badge for what waits plus the denied calls, and the old
// addresses (/needs, /system/ledger, Permissions) redirecting to it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import "../public/keymap.js";
import { OLD_URLS, PAGE_URLS } from "../server";

const K = (globalThis as any).Keymap;
const root = `${import.meta.dir}/..`;

test("/needs and /system/ledger redirect to Approvals, and are no pages of their own", () => {
  expect(OLD_URLS["/needs"]).toBe("/approvals");
  expect(OLD_URLS["/system/ledger"]).toBe("/approvals#ledger");
  expect(PAGE_URLS).toContain("/approvals");
  for (const gone of ["/needs", "/system/ledger", "/system/permissions"]) expect(PAGE_URLS).not.toContain(gone);
  const nav = readFileSync(`${root}/public/nav.js`, "utf8");
  expect(nav).toContain('approvals: { path: "/approvals", label: "Approvals"');
  expect(nav).toContain('"/needs": "approvals", "/system/ledger": "approvals"'); // the router (back and forward) knows the old paths
  expect(nav).not.toMatch(/^\s*(needs|ledger): \{ path:/m); // the jump palette (Ctrl+J) lists pages from PAGE_META: Approvals, not Needs or Ledger
});

test("the old Permissions and denied-calls addresses redirect to the Denied calls section, with their query", () => {
  for (const old of ["/denied", "/system/permissions", "/permissions"]) expect(OLD_URLS[old]).toBe("/approvals#denied");
  const server = readFileSync(`${root}/server.ts`, "utf8");
  expect(server).toContain("${url.search}${hash ? `#${hash}` : \"\"}"); // the query is kept, before the anchor
});

test("one badge on Approvals: waiting plus denied calls, the split in its tooltip", () => {
  expect(K.needsBadge(3, 2, false)).toEqual({ n: 5, risky: false, title: "3 waiting on you · 2 denied calls awaiting a decision" });
  expect(K.needsBadge(0, 1, true)).toMatchObject({ n: 1, risky: true, title: "0 waiting on you · 1 denied call awaiting a decision" });
});

test("the four lanes in order, each with an anchor; the sections keep theirs", () => {
  const js = readFileSync(`${root}/public/pages/approvals.js`, "utf8");
  expect(js).toContain('const LANES = [["decide", "Decide"], ["review", "Review"], ["ledger", "Ledger"], ["grants", "Grants"]];');
  const at = (s: string) => js.indexOf(s);
  const order = ['lane("decide", "Decide"', 'lane("review", "Review"', 'lane("ledger", "Ledger"', 'lane("grants", "Grants"'].map(at);
  expect(order.every((n) => n > 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(js).toContain('sec("next", "Next 3 per focus", nextEl), sec("waiting", "Waiting on you", choice), sec("denied", "Denied calls", denied)');
  expect(js).toContain('sec("rules", "Allow rules", rulesEl)');
  expect(js).toContain('fetch("/api/grant/list")'); // the Grants lane reads one endpoint for every kind of grant (grant-model.ts)
  expect(js).toContain("LedgerLane.mount(ledgerEl)");
  expect(js).toContain('lane("decide", "Decide", "what waits on you now", cleanAllEl,'); // every clean request in one line, in Decide
  expect(js).toContain('copyBtn(cleanAll, undefined, "Copy all")');
});

test("Approvals is page 1; the Ledger's key 9 is free; Ctrl+J opens the jump palette", () => {
  expect(K.SECTIONS.flatMap((x: any) => x.pages)).not.toContain("needs");
  expect(K.SECTIONS.flatMap((x: any) => x.pages)).not.toContain("ledger");
  expect(K.ACTIONS.some((a: any) => a.id === "page.ledger" || a.id === "page.needs")).toBe(false);
  K.order(K.NUMBERED);
  expect(K.action({ key: "1" })).toBe("page.approvals");
  expect(K.action({ key: "9" })).toBe("page.secrets");
  expect(K.action({ key: "0" })).toBeNull();
  expect(K.action({ key: "j", ctrlKey: true })).toBe("jump.palette");
});
