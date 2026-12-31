// The Board's one mapping (public/card-routes.js, docs/board-glance.md "The rule: a card is a door, not a destination"):
// every built-in card and every row kind resolves to a page the server serves, never a card-only path; a db-row card
// opens its link or where its source reads from, and one with neither has no route; a retired /work/board/<card> URL
// redirects to its card's page; and the server's db-row card rows use the same table. The browser check is
// scripts/board-cards-e2e.ts.
import { describe, expect, test } from "bun:test";
import "../public/layout-core.js";
import { CardRoutes } from "../card-routes";
import { isPage } from "../server";

const L = (globalThis as any).LayoutCore;
const pathOf = (href: string) => new URL(href, "http://board.test").pathname;
const served = (href: string | null) => !!href && isPage(pathOf(href));

describe("the card mapping", () => {
  test("every built-in card on the Board has a route, to a page the server serves, never /work/board/<card>", () => {
    const builtins = L.KINDS.filter((k: any) => k.builtin && !k.per).map((k: any) => k.kind);
    expect(CardRoutes.CARDS.slice().sort()).toEqual(builtins.slice().sort());
    for (const c of CardRoutes.CARDS) {
      const href = CardRoutes.card(c, { rows: [] });
      expect(served(href), `${c} → ${href}`).toBe(true);
      expect(pathOf(href!).startsWith("/work/board/"), c).toBe(false);
    }
    expect(CardRoutes.card("health", { rows: [{ state: "green", href: "/x" }, { state: "red", href: "/approvals#grants" }] })).toBe("/approvals#grants"); // its first problem's page
  });
  test("every row kind resolves to a page the server serves", () => {
    const sample: Record<string, Record<string, unknown>> = {
      machine: { key: "build-1" }, cleanup: { machine: "build-1" }, move: { id: 7 }, item: { id: 21 }, run: { item: 44 }, goal: { id: 11 },
      step: { goal: 11, id: 30 }, "goal-review": { goal: 11 }, spend: { id: 48 }, schedule: { key: "launchd:nightly tiles" }, ledger: { id: 474 },
      pane: { id: "workspace:3" }, table: { name: "Launch / ops" }, problem: { href: "/fleet/resources?res=identities" }, connection: { machine: "build-1" },
    };
    expect(CardRoutes.ROWS.slice().sort()).toEqual(Object.keys(sample).sort());
    for (const [kind, r] of Object.entries(sample)) expect(served(CardRoutes.row(kind, r)), `${kind} → ${CardRoutes.row(kind, r)}`).toBe(true);
    expect(CardRoutes.row("machine", { key: "build-1" })).toBe("/fleet/resources?m=build-1");
    expect(CardRoutes.row("cleanup", { machine: "build-1" })).toBe("/work/compute/build-1/cleanup");
    expect(CardRoutes.row("step", { goal: 11, id: 30 })).toBe("/work/goals#g-11-s30");
    expect(CardRoutes.row("run", { id: 9, agent: true })).toBe("/approvals?d=9#ledger");
    expect(CardRoutes.row("run", { id: 9 })).toBe("/fleet/resources#runs");
    expect(CardRoutes.row("schedule", { key: "a b" })).toBe("/work/schedules?item=a%20b");
    expect(CardRoutes.row("nonsense", {})).toBeNull();
  });
  test("a db-row card opens its link, else where its source reads from; with neither it has no route", () => {
    expect(CardRoutes.card({ kind: "query", link: "/fleet/jobs?state=failed", source: "ledger x" })).toBe("/fleet/jobs?state=failed");
    expect(CardRoutes.card({ kind: "query", source: 'ledger link:244 status:"in progress"' })).toBe("/approvals#ledger");
    expect(CardRoutes.card({ kind: "metric", source: "count runs failed" })).toBe("/fleet/jobs");
    expect(CardRoutes.card({ kind: "metric", source: "spend 24h" })).toBe("/fleet/spend");
    expect(CardRoutes.card({ kind: "query", source: "asks" })).toBe("/work/goals#moves");
    expect(CardRoutes.card({ kind: "table", name: "Work" })).toBe("/work/board/t/Work");
    expect(CardRoutes.card({ kind: "note", source: "" })).toBeNull();
  });
  test("a retired card URL redirects to its card's page; a table's URL and an unknown path are no retired card", () => {
    for (const c of CardRoutes.CARDS) expect(CardRoutes.retired(`/work/board/${c}`)).toBe(CardRoutes.card(c));
    expect(CardRoutes.retired("/work/board/t/Work")).toBeNull();
    expect(CardRoutes.retired("/work/board/nonsense")).toBeNull();
    expect(isPage("/work/board/compute")).toBe(false); // no longer served as a page: the redirect answers it
  });
});
