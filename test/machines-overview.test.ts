// The Machines overview (docs/processes.md, "Machines"): each machine's worst state with its causes as plain
// facts, the fleet line's counts, and the device and resource pills in the URL.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import "../public/fleet-health.js";

const F = (globalThis as any).FleetHealth;
const gb = (b: number) => `${(b / 2 ** 30).toFixed(1)}G`, num = (n: number) => n.toFixed(1);
const G = 2 ** 30;
const host = (o: any = {}) => ({ probe: { ok: true, error: null }, load: { l1: 1, cores: 8 }, alerts: [], ...o });

test("ok when nothing is wrong", () => {
  expect(F.of(host(), gb, num)).toEqual({ level: "ok", causes: [] });
});

test("the worst state wins, and every cause is one fact", () => {
  const x = host({ load: { l1: 20, cores: 8 }, storage: { level: "low", main: { free_pct: 5.3, free: 24 * G, total: 460 * G }, swap: { used: 8 * G, total: 8 * G } } });
  expect(F.of(x, gb, num)).toEqual({ level: "low", causes: ["storage 5.3% free (24.0G of 460.0G)", "swap full (8.0G of 8.0G)", "load 20.0 of 8 cores"] });
  expect(F.of(host({ probe: { ok: false, error: "ssh did not answer" } }), gb, num)).toEqual({ level: "down", causes: ["probe failed: ssh did not answer"] });
  expect(F.of(host({ mem: { stats: { pressure: { level: "warn" } } } }), gb, num)).toEqual({ level: "warning", causes: ["memory pressure warn"] });
});

test("the fleet line counts machines per state", () => {
  expect(F.counts(["ok", "low", "warning", "low"])).toEqual({ ok: 1, warning: 1, low: 2, down: 0 });
});

test("the page keeps the machine and resource choices in the URL, and the top bar above the cards", () => {
  const js = readFileSync(`${import.meta.dir}/../public/pages/compute.js`, "utf8");
  expect(js).toContain('key ? u.searchParams.set("m", key) : u.searchParams.delete("m");');
  expect(js).toContain('v === "all" ? u.searchParams.delete("res") : u.searchParams.set("res", v);');
  expect(js).toContain("controlBar(machines, shown, sel),\n      shown.length > 1 ? overview(shown) : null,\n      ...shown.map(card),");
});
