// The page's autosave (public/autosave.js): debounced to the latest value, one save at a time, and a failed save tried
// again until it lands unless a newer change replaces it.
import { expect, test } from "bun:test";
import "../public/autosave.js";

const A = (globalThis as any).Autosave;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("changes in quick succession save once, with the latest value", async () => {
  const saved: number[] = [], states: string[] = [];
  const s = A.create({ delay: 30, save: async (v: number) => { saved.push(v); return true; }, onState: (st: string) => states.push(st) });
  s.queue(1); s.queue(2); s.queue(3);
  expect(s.dirty).toBe(true);
  await wait(80);
  expect(saved).toEqual([3]);
  expect(states.at(-1)).toBe("saved");
  expect(s.dirty).toBe(false);
});

test("flush saves now; a change made during a save is saved after it", async () => {
  const saved: number[] = [];
  let release!: () => void;
  const s = A.create({ delay: 10_000, save: async (v: number) => { saved.push(v); if (v === 1) await new Promise<void>((r) => (release = r)); return true; } });
  s.queue(1);
  const first = s.flush();
  await wait(5);
  s.queue(2);
  release();
  await first;
  await s.flush();
  expect(saved).toEqual([1, 2]);
});

test("a failed save is retried until it lands, and says so", async () => {
  let tries = 0;
  const states: { st: string; info: any }[] = [];
  const s = A.create({ delay: 5, save: async () => { tries++; if (tries === 1) throw new Error("offline"); return tries > 1; }, onState: (st: string, info: any) => states.push({ st, info }) });
  s.queue("layout");
  await wait(40);
  const err = states.find((x) => x.st === "error");
  expect(err?.info.retryIn).toBe(1000);
  await wait(1100);
  expect(tries).toBe(2);
  expect(states.at(-1)?.st).toBe("saved");
});

test("a save answering false counts as not saved; cancel drops what waits", async () => {
  const saved: string[] = [];
  const s = A.create({ delay: 5, save: async (v: string) => { saved.push(v); return false; } });
  s.queue("a");
  await wait(30);
  expect(s.state).toBe("error");
  s.cancel();
  await wait(1100);
  expect(saved).toEqual(["a"]);
});
