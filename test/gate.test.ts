// The browser gate's token lives in the database: a server restart keeps open pages working, a daily
// rotation keeps the previous token valid, and anything but a same-origin page request is refused.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open } from "../store";
import { fromBrowserUi, rotateUiToken, uiToken } from "../gate";

const dir = mkdtempSync(`${tmpdir()}/chaos-gate-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const req = (h: Record<string, string>) => new Request("http://x/api/act", { method: "POST", headers: h });

test("the token is stored, so a restarted server (a fresh read) accepts an open page's token", () => {
  const t = uiToken();
  expect(uiToken()).toBe(t);
  const row = db.query<{ value: string }, []>("SELECT value FROM cache WHERE key = 'ui-token'").get()!;
  expect(JSON.parse(row.value).current).toBe(t); // in the database, not in process memory
  expect(fromBrowserUi(req({ "x-chaos-ui": t, "sec-fetch-site": "same-origin" }))).toBe(true);
});

test("after a rotation the previous token still works; a made-up token, another site or another actor don't", () => {
  const old = uiToken();
  rotateUiToken();
  expect(uiToken()).not.toBe(old);
  expect(fromBrowserUi(req({ "x-chaos-ui": old, "sec-fetch-site": "same-origin" }))).toBe(true);
  expect(fromBrowserUi(req({ "x-chaos-ui": "guess", "sec-fetch-site": "same-origin" }))).toBe(false);
  expect(fromBrowserUi(req({ "x-chaos-ui": uiToken(), "sec-fetch-site": "cross-site" }))).toBe(false);
  expect(fromBrowserUi(req({ "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin", "x-chaos-actor": "cli:x" }))).toBe(false);
});
