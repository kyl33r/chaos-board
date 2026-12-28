// Passkeys for owner approvals (passkey.ts): a software P-256 authenticator stands in for the phone, so the real
// WebAuthn checks run: enrolment confirmed at the terminal, Face ID approvals bound to the exact action, and the
// refusals (no page token, another site, no user verification, a replay, another approval's signature, a counter
// that goes backwards, a revoked key, an edited row). After enrolment the terminal can't approve.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { uiToken } from "../gate";
import { approve as terminalApprove, terminal } from "../owner-approvals";
import { enrolConfirm, ensure as ensurePasskeys, handle, phoneOnly } from "../passkey";
import { handle as needsApi } from "../needs";

const root = mkdtempSync(`${tmpdir()}/chaos-passkey-`);
const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const alpha: Ctx = { actor: "mcp:pane-alpha", role: "agent" };
beforeEach(() => { terminal.check = () => null; });
const HOST = `localhost:${8000 + (process.pid % 900)}`, ORIGIN = `http://${HOST}`;
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

// ---- a software authenticator ----
function cborEnc(v: any): Buffer {
  const head = (major: number, n: number) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cborEnc(k), cborEnc(x)])]);
  throw new Error("unsupported");
}
class Phone {
  key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  credId = Buffer.from(Array.from({ length: 16 }, (_, i) => i + 7));
  count = 0;
  authData(rpId: string, o: { uv?: boolean; attested?: boolean } = {}) {
    const flags = 1 | (o.uv === false ? 0 : 4) | (o.attested ? 64 : 0);
    const ctr = Buffer.alloc(4); ctr.writeUInt32BE(++this.count);
    const parts: Buffer[] = [sha(rpId), Buffer.from([flags]), ctr];
    if (o.attested) {
      const jwk = this.key.publicKey.export({ format: "jwk" }) as any;
      const cose = cborEnc(new Map<number, any>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
      parts.push(Buffer.alloc(16), Buffer.from([0, this.credId.length]), this.credId, cose);
    }
    return Buffer.concat(parts);
  }
  create(o: { challenge: string; rp: { id: string } }, opts: { uv?: boolean; origin?: string } = {}) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: o.challenge, origin: opts.origin ?? ORIGIN }));
    const attestationObject = cborEnc(new Map<string, any>([["fmt", "none"], ["attStmt", new Map()], ["authData", this.authData(o.rp.id, { uv: opts.uv, attested: true })]]));
    return { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(attestationObject), label: "test phone" };
  }
  get(challenge: string, rpId: string, key: KeyObject = this.key.privateKey) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN }));
    const authenticatorData = this.authData(rpId);
    const signature = sign("sha256", Buffer.concat([authenticatorData, sha(clientDataJSON)]), key);
    return { credentialId: b64u(this.credId), clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature) };
  }
}

const page = (path: string, body: unknown, o: { token?: boolean; origin?: string } = {}) => handle(db, new URL(`${ORIGIN}${path}`), new Request(`${ORIGIN}${path}`, {
  method: "POST", body: JSON.stringify(body ?? {}),
  headers: { "content-type": "application/json", origin: o.origin ?? ORIGIN, "sec-fetch-site": "same-origin", ...(o.token === false ? {} : { "x-chaos-ui": uiToken() }) },
})).then(async (r) => ({ status: r!.status, body: (await r!.json()) as any }));

const phone = new Phone();
const ITEM = ((await call(db, "item.add", { table: "Work", title: "Launch checklist", reason: "fixture" }, OWNER)) as any).item.id as number;

test("parked by default: the page gets no passkey, the endpoints refuse, and the terminal approves even with a key enrolled before", async () => {
  const st = await handle(db, new URL(`${ORIGIN}/api/passkey/state`), new Request(`${ORIGIN}/api/passkey/state`));
  expect(await st!.json()).toMatchObject({ enabled: false, active: [] });
  expect((await page("/api/passkey/enrol/start", {})).body.error).toMatch(/passkeys are parked/);
  ensurePasskeys(db); // nothing makes the table while passkeys are parked
  db.run("INSERT INTO passkeys (at, cred_id, jwk, rp_id, label, state, code, activated_at) VALUES (unixepoch(), 'old-key', '{}', 'localhost', 'old phone', 'active', 'X', unixepoch())");
  expect(phoneOnly(db)).toBe(false);
  expect(terminalApprove(db, OWNER, { what: `go #${ITEM}`, for: "pane-alpha" }).by).toBe("cli:owner");
  expect(() => enrolConfirm(db, OWNER, "ABCDEF")).toThrow(/passkeys are parked/);
  const r = ((await call(db, "approval.request", { what: `hold #${ITEM}` }, alpha)) as any).request.id;
  const needs = await (await needsApi(db, new URL("http://x/api/needs")))!.json();
  expect(needs.needs.find((x: any) => x.key === `approval:${r}`).clean).toMatchObject({ passkey: false, apply: `chaos approve ${r}` });
  db.run("DELETE FROM passkeys WHERE cred_id = 'old-key'");
  await call(db, "approval.decline", { request: r }, OWNER);
  await call(db, "settings.set", { key: "approvals.passkey", value: "true" }, OWNER); // the rest of this file: passkeys on
});

describe("enrolment", () => {
  test("only the board page, at the board's own address, starts one; the phone must verify the owner", async () => {
    expect((await page("/api/passkey/enrol/start", {}, { token: false })).status).toBe(403);
    expect((await page("/api/passkey/enrol/start", {}, { origin: "http://evil.example:80" })).body.error).toMatch(/only at the board's own address/);
    const o = (await page("/api/passkey/enrol/start", {})).body;
    expect((await page("/api/passkey/enrol/finish", phone.create(o, { uv: false }))).body.error).toMatch(/didn't verify you/);
  });

  test("the phone shows a code; until the owner types it at a terminal the key does nothing and the terminal still approves", async () => {
    const o = (await page("/api/passkey/enrol/start", {})).body;
    const { code } = (await page("/api/passkey/enrol/finish", phone.create(o))).body;
    expect(code).toMatch(/^[A-Z0-9]{6}$/);
    expect(phoneOnly(db)).toBe(false);
    expect(() => enrolConfirm(db, OWNER, "ZZZZZZ")).toThrow(/no pending enrolment shows that code/);
    const k = enrolConfirm(db, OWNER, code);
    expect(k.state).toBe("active");
    expect(phoneOnly(db)).toBe(true);
    expect(() => terminalApprove(db, OWNER, { what: `go #${ITEM}`, for: "pane-alpha" })).toThrow(/approvals are phone-only/);
    expect((await page("/api/passkey/enrol/start", {})).body.error).toMatch(/already active/);
  });
});

describe("approving with Face ID", () => {
  let reqId = 0;
  test("the phone signs the exact action; the pane's check then passes once", async () => {
    reqId = ((await call(db, "approval.request", { what: "merge !123", sha: "aa618261" }, alpha)) as any).request.id;
    const o = (await page("/api/passkey/approve/options", { request: reqId })).body;
    expect(o.shows).toMatchObject({ what: "merge !123 at aa618261", pane: "pane-alpha", uses: 1 });
    const fin = await page("/api/passkey/approve/finish", phone.get(o.challenge, o.rpId));
    expect(fin.status).toBe(200);
    expect(fin.body.approval).toMatchObject({ what: "merge !123 at aa618261", pane: "pane-alpha" });
    const used = (await call(db, "approval.check", { what: "merge !123 at aa618261", use: true }, alpha)) as any;
    expect(used.approval.by).toBe("passkey:owner");
  });

  test("a replayed signature, another approval's signature, another key, or a counter going backwards is refused", async () => {
    const r = ((await call(db, "approval.request", { what: `go #${ITEM}` }, alpha)) as any).request.id;
    const o = (await page("/api/passkey/approve/options", { request: r })).body;
    const other = new Phone();
    other.credId = phone.credId;
    expect((await page("/api/passkey/approve/finish", phone.get(o.challenge.replace(/^./, (c: string) => (c === "A" ? "B" : "A")), o.rpId))).body.error).toMatch(/expired or was already used/);
    expect((await page("/api/passkey/approve/finish", other.get(o.challenge, o.rpId))).body.error).toMatch(/signature doesn't verify/);
    const o2 = (await page("/api/passkey/approve/options", { request: r })).body;
    phone.count -= 5;
    expect((await page("/api/passkey/approve/finish", phone.get(o2.challenge, o2.rpId))).body.error).toMatch(/counter went backwards/);
    phone.count += 10;
    const o3 = (await page("/api/passkey/approve/options", { request: r })).body;
    const good = phone.get(o3.challenge, o3.rpId);
    expect((await page("/api/passkey/approve/finish", good)).status).toBe(200);
    expect((await page("/api/passkey/approve/finish", good)).body.error).toMatch(/expired or was already used/);
  });

  test("a row edited after signing, or signed by a key since revoked, doesn't count", async () => {
    const r = ((await call(db, "approval.request", { what: `hold #${ITEM}` }, alpha)) as any).request.id;
    const o = (await page("/api/passkey/approve/options", { request: r })).body;
    const id = (await page("/api/passkey/approve/finish", phone.get(o.challenge, o.rpId))).body.approval.id;
    expect(((await call(db, "approval.check", { what: `hold #${ITEM}` }, alpha)) as any).ok).toBe(true);
    db.run("UPDATE owner_approvals SET uses = 3 WHERE id = ?", [id]);
    await expect(call(db, "approval.check", { what: `hold #${ITEM}` }, alpha)).rejects.toThrow(/doesn't match its digest/);
    db.run("UPDATE owner_approvals SET uses = 1 WHERE id = ?", [id]);
    db.run("UPDATE passkeys SET state = 'revoked' WHERE state = 'active'");
    await expect(call(db, "approval.check", { what: `hold #${ITEM}` }, alpha)).rejects.toThrow(/passkey that's revoked/);
    expect(phoneOnly(db)).toBe(true); // revoking every key doesn't turn the terminal path back on
  });
});
