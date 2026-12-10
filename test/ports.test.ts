// Tests never touch the live board: no test or script names the live port (or any fixed board port),
// and every server they spawn dies with the run that started it (CHAOS_PARENT_PID).
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { DEFAULTS } from "../defaults";

const ROOT = `${import.meta.dir}/..`;
const files = [...readdirSync(`${ROOT}/test`).filter((f) => f.endsWith(".ts")).map((f) => `test/${f}`), ...readdirSync(`${ROOT}/scripts`).filter((f) => f.endsWith(".ts")).map((f) => `scripts/${f}`)]
  .filter((f) => f !== "test/ports.test.ts");

test("no test or script uses the live port or a fixed 47xx board port", () => {
  const hits: string[] = [];
  for (const f of files) readFileSync(`${ROOT}/${f}`, "utf8").split("\n").forEach((l, n) => {
    if (new RegExp(`\\b(${DEFAULTS.port}|479\\d)\\b`).test(l)) hits.push(`${f}:${n + 1}`);
  });
  expect(hits).toEqual([]);
});

test("every spawned board server carries CHAOS_PARENT_PID, so it can't outlive its test", () => {
  for (const f of files) {
    const s = readFileSync(`${ROOT}/${f}`, "utf8");
    if (/cli\.ts`?,\s*"serve"/.test(s)) expect([f, /CHAOS_PARENT_PID/.test(s)]).toEqual([f, true]);
  }
});
