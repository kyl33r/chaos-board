// Passkeys for owner approvals (docs/owner-approvals.md, step 2): the owner's phone signs each approval with Face ID.
// The private key never leaves the phone, so no agent on this machine can produce an approval this way.
//
//   Enrolment, once. On the phone (the board over Tailscale HTTPS): Approvals → Grants → Enroll this phone. The phone
//   makes a passkey and shows a 6-character code. At the laptop, in a terminal of the owner's own: chaos approval
//   enroll, then type the code. Only then is the key active. The first key needs that terminal step; once a key is
//   active, approvals are phone-only (chaos approve at the terminal is refused) and stay so.
//   Approving. A Decide row's "Approve with Face ID" asks the server for a challenge: the sha256 of the exact action,
//   pane, end, uses and a fresh nonce. The phone signs it; the server checks origin, the signature, user verification
//   and the counter, then writes the approval with the signature as its proof. Every check re-verifies that proof.
//
// WebAuthn is checked here with no dependency: a small CBOR reader for the attestation, and ES256 (P-256) only.
//
// PARKED: off unless the approvals.passkey setting is on. Off, the endpoints refuse, the page shows no passkey
// buttons, and approvals are made at the terminal (chaos approve) whatever keys were enrolled before.
import type { Database } from "bun:sqlite";
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from "node:crypto";
import { BoardError, logEvent, type Ctx } from "./store";
import { append } from "./perm-journal";
import { nowS } from "./clock";
import { getSetting } from "./settings";
import { DEFAULTS } from "./defaults";
import { fromBrowserUi } from "./gate";
import * as oa from "./owner-approvals";
import * as gl from "./grant-ledger";

const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const unb64u = (s: unknown) => Buffer.from(String(s ?? ""), "base64url");
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();
const CHALLENGE_S = 120, ENROL_S = 600;

// ---- CBOR, the subset WebAuthn uses ----

export function cbor(buf: Uint8Array): { value: any; end: number } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const read = (at: number): { value: any; end: number } => {
    const ib = buf[at], major = ib >> 5, info = ib & 31;
    let len: number, next = at + 1;
    if (info < 24) len = info;
    else if (info === 24) { len = buf[next]; next += 1; }
    else if (info === 25) { len = dv.getUint16(next); next += 2; }
    else if (info === 26) { len = dv.getUint32(next); next += 4; }
    else throw new Error("CBOR: lengths above 32 bits aren't used here");
    switch (major) {
      case 0: return { value: len, end: next };
      case 1: return { value: -1 - len, end: next };
      case 2: return { value: buf.slice(next, next + len), end: next + len };
      case 3: return { value: new TextDecoder().decode(buf.slice(next, next + len)), end: next + len };
      case 4: { const a: any[] = []; for (let i = 0; i < len; i++) { const x = read(next); a.push(x.value); next = x.end; } return { value: a, end: next }; }
      case 5: { const m = new Map<any, any>(); for (let i = 0; i < len; i++) { const k = read(next); const v = read(k.end); m.set(k.value, v.value); next = v.end; } return { value: m, end: next }; }
      case 7: return { value: info === 20 ? false : info === 21 ? true : null, end: next };
      default: throw new Error(`CBOR: major type ${major} isn't used here`);
    }
  };
  return read(0);
}

export interface AuthData { rpIdHash: Buffer; up: boolean; uv: boolean; signCount: number; credId: Buffer | null; jwk: JsonWebKey | null }
export function parseAuthData(b: Uint8Array): AuthData {
  if (b.length < 37) throw new Error("authenticator data is too short");
  const flags = b[32];
  const out: AuthData = { rpIdHash: Buffer.from(b.slice(0, 32)), up: !!(flags & 1), uv: !!(flags & 4), signCount: new DataView(b.buffer, b.byteOffset + 33, 4).getUint32(0), credId: null, jwk: null };
  if (flags & 64) {
    const n = (b[53] << 8) | b[54];
    out.credId = Buffer.from(b.slice(55, 55 + n));
    const key = cbor(b.slice(55 + n)).value as Map<number, any>;
    if (key.get(1) !== 2 || key.get(3) !== -7 || key.get(-1) !== 1) throw new Error("only ES256 (P-256) passkeys are supported");
    out.jwk = { kty: "EC", crv: "P-256", x: b64u(key.get(-2)), y: b64u(key.get(-3)) };
  }
  return out;
}

// ---- where the board is reached ----

/** The origin passkeys are bound to: the approvals.origin setting (the board's Tailscale HTTPS address), or a loopback origin. */
export function originOk(db: Database, origin: string): boolean {
  const set = String(getSetting(db, "approvals.origin") ?? "").replace(/\/$/, "");
  if (set) return origin === set;
  try { const u = new URL(origin); return u.protocol === "http:" && (DEFAULTS.loopbackHosts as readonly string[]).includes(u.hostname); } catch { return false; }
}
const rpIdOf = (origin: string) => new URL(origin).hostname;

// ---- tables ----

export function ensure(db: Database) {
  oa.ensure(db);
  db.exec(`CREATE TABLE IF NOT EXISTS passkeys (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, cred_id TEXT NOT NULL UNIQUE, jwk TEXT NOT NULL, rp_id TEXT NOT NULL,
      sign_count INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', code TEXT NOT NULL, journal INTEGER, activated_at INTEGER,
      revoked_at INTEGER, revoked_by TEXT);
    CREATE TABLE IF NOT EXISTS passkey_challenges (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, challenge TEXT NOT NULL, request_id INTEGER,
      nonce TEXT, until INTEGER, uses INTEGER, expires_at INTEGER NOT NULL, used_at INTEGER);`);
}

export interface Passkey { id: number; at: number; cred_id: string; jwk: string; rp_id: string; sign_count: number; label: string; state: "pending" | "active" | "revoked"; code: string; activated_at: number | null }
export const activeKeys = (db: Database): Passkey[] => { ensure(db); return db.query<Passkey, []>("SELECT * FROM passkeys WHERE state = 'active' ORDER BY id").all(); };
/** Once any key has been active, approvals are phone-only: the terminal path stays off even if every key is later revoked. */
export const passkeysOn = (db: Database) => getSetting(db, "approvals.passkey") === true;
export const phoneOnly = (db: Database) => { if (!passkeysOn(db)) return false; ensure(db); return !!db.query("SELECT 1 FROM passkeys WHERE activated_at IS NOT NULL LIMIT 1").get(); };
const PARKED = "passkeys are parked (the approvals.passkey setting is off): approve at a terminal with chaos approve";

const clientData = (raw: Buffer, type: string) => {
  let c: any;
  try { c = JSON.parse(raw.toString("utf8")); } catch { throw new BoardError("clientDataJSON isn't JSON", "invalid", "try again from the board page"); }
  if (c.type !== type) throw new BoardError(`expected a ${type} response`, "invalid", "try again from the board page");
  return c as { type: string; challenge: string; origin: string };
};

// ---- enrolment ----

export function enrolStart(db: Database, origin: string, now = nowS()) {
  ensure(db);
  if (!originOk(db, origin)) throw new BoardError(`passkeys work only at the board's own address (${String(getSetting(db, "approvals.origin")) || "a loopback address"}), not ${origin}`, "forbidden", "chaos approval enroll prints the address to open");
  if (activeKeys(db).length) throw new BoardError("a passkey is already active; another key is added from that phone (planned), not by a new enrolment", "conflict", "chaos approval passkeys");
  const challenge = b64u(randomBytes(32));
  db.run("INSERT INTO passkey_challenges (at, kind, challenge, expires_at) VALUES (?, 'enrol', ?, ?)", [now, challenge, now + ENROL_S]);
  return { challenge, rp: { id: rpIdOf(origin), name: "Chaos Board" }, user: { id: b64u(sha256("owner").slice(0, 16)), name: "owner", displayName: "Board owner" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { userVerification: "required", residentKey: "preferred" }, timeout: CHALLENGE_S * 1000, attestation: "none" };
}

/** The phone's new passkey, pending until the owner types its code at a terminal. Returns the code the phone shows. */
export function enrolFinish(db: Database, origin: string, a: { clientDataJSON?: unknown; attestationObject?: unknown; label?: unknown }, now = nowS()) {
  ensure(db);
  const raw = unb64u(a.clientDataJSON), c = clientData(raw, "webauthn.create");
  if (!originOk(db, c.origin) || c.origin !== origin) throw new BoardError(`the passkey was made for ${c.origin}, not this board`, "forbidden", "open the board at its own address");
  const ch = db.query<{ id: number }, [string, number]>("SELECT id FROM passkey_challenges WHERE kind = 'enrol' AND challenge = ? AND used_at IS NULL AND expires_at > ?").get(c.challenge, now);
  if (!ch) throw new BoardError("that enrolment expired or was already used", "conflict", "tap Enroll this phone again");
  db.run("UPDATE passkey_challenges SET used_at = ? WHERE id = ?", [now, ch.id]);
  const att = cbor(unb64u(a.attestationObject)).value as Map<string, any>;
  const ad = parseAuthData(att.get("authData"));
  if (!ad.rpIdHash.equals(sha256(rpIdOf(origin)))) throw new BoardError("the passkey is for another site", "forbidden", "open the board at its own address");
  if (!ad.up || !ad.uv) throw new BoardError("the phone didn't verify you (Face ID, Touch ID or the passcode)", "forbidden", "enrol again and confirm with Face ID");
  if (!ad.credId || !ad.jwk) throw new BoardError("the phone sent no new key", "invalid", "enrol again");
  const code = createHash("sha256").update(ad.credId).update(c.challenge).digest("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toUpperCase();
  const label = String(a.label ?? "phone").trim().slice(0, 40) || "phone";
  db.run("INSERT INTO passkeys (at, cred_id, jwk, rp_id, sign_count, label, code) VALUES (?, ?, ?, ?, ?, ?, ?)", [now, b64u(ad.credId), JSON.stringify(ad.jwk), rpIdOf(origin), ad.signCount, label, code]);
  return { code, label };
}

/** Pending enrolments of the last 10 minutes (what `chaos approval enroll` offers to confirm). */
export const pendingKeys = (db: Database, now = nowS()): Passkey[] => { ensure(db); return db.query<Passkey, [number]>("SELECT * FROM passkeys WHERE state = 'pending' AND at > ? ORDER BY id DESC").all(now - ENROL_S); };

/** The owner, at a terminal, confirms the code the phone shows: that key becomes active; other pending ones are dropped. */
export function enrolConfirm(db: Database, ctx: Ctx, code: string, now = nowS()): Passkey {
  if (!passkeysOn(db)) throw new BoardError(PARKED, "forbidden", "chaos settings set approvals.passkey true turns them on");
  ensure(db);
  if (activeKeys(db).length) throw new BoardError("a passkey is already active", "conflict", "chaos approval passkeys");
  const want = String(code).trim().toUpperCase();
  const k = pendingKeys(db, now).find((x) => x.code === want);
  if (!k) throw new BoardError("no pending enrolment shows that code (they last 10 minutes)", "not_found", "on the phone: Approvals → Grants → Enroll this phone, then type the code it shows");
  return gl.ledgered(db, ctx, () => ({ event: "grant", source: "passkey", ref: k.id, command: `approval enroll (passkey ${k.id}, ${k.label})`, scope: "this phone approves; approvals become phone-only" }), () => {
    const journal = append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: "", mode: "approval", command: `passkey enrol ${k.cred_id.slice(0, 16)} ${k.label}`, class: "approval", decision: "allowed", by: "owner", exit: 0 });
    db.run("UPDATE passkeys SET state = 'active', activated_at = ?, journal = ? WHERE id = ?", [now, journal, k.id]);
    logEvent(db, ctx, {}, `passkey ${k.id} (${k.label}) enrolled: approvals are phone-only`);
    db.run("UPDATE passkeys SET state = 'revoked', revoked_at = ?, revoked_by = 'not confirmed' WHERE state = 'pending'", [now]);
    return db.query<Passkey, [number]>("SELECT * FROM passkeys WHERE id = ?").get(k.id)!;
  }, now);
}

export function revokeKey(db: Database, ctx: Ctx, id: number, now = nowS()) {
  ensure(db);
  gl.ledgered(db, ctx, () => ({ event: "revoke", source: "passkey", ref: id, command: `approval passkey revoke ${id}` }), () => {
    const n = db.run("UPDATE passkeys SET state = 'revoked', revoked_at = ?, revoked_by = ? WHERE id = ? AND state != 'revoked'", [now, ctx.actor, id]).changes;
    if (!n) throw new BoardError(`no live passkey ${id}`, "not_found", "chaos approval passkeys");
  }, now);
  return { revoked: id, compact: `passkey ${id} revoked: approvals it signed stop counting; approvals stay phone-only (enrol again with chaos approval enroll)` };
}

// ---- approving ----

/** The challenge an approval's signature covers: its exact fields and a one-time nonce. */
export const approvalChallenge = (f: { kind: string; what: string; pane: string; until: number; uses: number; nonce: string }) =>
  b64u(sha256(JSON.stringify(["chaos-owner-approval", f.kind, f.what, f.pane, f.until, f.uses, f.nonce])));

export function approveOptions(db: Database, origin: string, requestId: number, now = nowS()) {
  ensure(db);
  if (!originOk(db, origin)) throw new BoardError("approve from the board's own address", "forbidden", "open the board at its approvals.origin address");
  const keys = activeKeys(db);
  if (!keys.length) throw new BoardError("no passkey is enrolled yet", "conflict", "enrol this phone first: Approvals → Grants → Enroll this phone");
  const r = oa.pendingRequests(db, now).find((x) => x.id === requestId);
  if (!r || r.expired) throw new BoardError(`request ${requestId} isn't pending`, "conflict", "chaos approval list");
  const nonce = b64u(randomBytes(16)), until = now + oa.DEFAULT_S, uses = 1;
  const challenge = approvalChallenge({ kind: r.kind, what: r.what, pane: r.pane, until, uses, nonce });
  db.run("INSERT INTO passkey_challenges (at, kind, challenge, request_id, nonce, until, uses, expires_at) VALUES (?, 'approve', ?, ?, ?, ?, ?, ?)", [now, challenge, r.id, nonce, until, uses, now + CHALLENGE_S]);
  return { challenge, rpId: rpIdOf(origin), allowCredentials: keys.map((k) => ({ type: "public-key", id: k.cred_id })), userVerification: "required", timeout: CHALLENGE_S * 1000,
    shows: { what: r.what, pane: r.pane, until, uses } };
}

export interface Assertion { credentialId?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown }

/** Verify one assertion against a key: the signature over authenticatorData ‖ sha256(clientDataJSON), the site, the person. */
function verifyAssertion(key: Passkey, a: Assertion, expectChallenge: string, origins: (o: string) => boolean) {
  const raw = unb64u(a.clientDataJSON), c = clientData(raw, "webauthn.get");
  if (c.challenge !== expectChallenge) return "the signature is for another approval";
  if (!origins(c.origin)) return `signed at ${c.origin}, not this board`;
  const authData = unb64u(a.authenticatorData), ad = parseAuthData(authData);
  if (!ad.rpIdHash.equals(sha256(key.rp_id))) return "signed for another site";
  if (!ad.up || !ad.uv) return "the phone didn't verify the owner (Face ID)";
  const ok = cryptoVerify("sha256", Buffer.concat([authData, sha256(raw)]), createPublicKey({ key: JSON.parse(key.jwk), format: "jwk" }), unb64u(a.signature));
  return ok ? null : "the signature doesn't verify";
}

export function approveFinish(db: Database, origin: string, a: Assertion & { request?: unknown }, now = nowS()) {
  ensure(db);
  const raw = unb64u(a.clientDataJSON), c = clientData(raw, "webauthn.get");
  const ch = db.query<any, [string, number]>("SELECT * FROM passkey_challenges WHERE kind = 'approve' AND challenge = ? AND used_at IS NULL AND expires_at > ?").get(c.challenge, now);
  if (!ch) throw new BoardError("that approval expired or was already used", "conflict", "tap Approve with Face ID again");
  db.run("UPDATE passkey_challenges SET used_at = ? WHERE id = ?", [now, ch.id]);
  const r = oa.pendingRequests(db, now).find((x) => x.id === ch.request_id);
  if (!r || r.expired) throw new BoardError(`request ${ch.request_id} isn't pending any more`, "conflict", "chaos approval list");
  if (approvalChallenge({ kind: r.kind, what: r.what, pane: r.pane, until: ch.until, uses: ch.uses, nonce: ch.nonce }) !== c.challenge) throw new BoardError("the request changed since the phone saw it", "conflict", "tap Approve with Face ID again");
  const key = activeKeys(db).find((k) => k.cred_id === b64u(unb64u(a.credentialId)));
  if (!key) throw new BoardError("that passkey isn't enrolled, or was revoked", "forbidden", "chaos approval passkeys");
  const why = verifyAssertion(key, a, c.challenge, (o) => o === origin && originOk(db, o));
  if (why) throw new BoardError(`not approved: ${why}`, "forbidden", "approve again on the phone");
  const count = parseAuthData(unb64u(a.authenticatorData)).signCount;
  if ((count || key.sign_count) && count <= key.sign_count) throw new BoardError("the passkey's counter went backwards: a copied key? not approved", "forbidden", "revoke it: chaos approval passkey revoke " + key.id);
  db.run("UPDATE passkeys SET sign_count = ? WHERE id = ?", [count, key.id]);
  const proof = JSON.stringify({ key: key.id, nonce: ch.nonce, clientDataJSON: a.clientDataJSON, authenticatorData: a.authenticatorData, signature: a.signature });
  const ctx: Ctx = { actor: "passkey:owner", role: "owner" };
  return db.transaction(() => oa.record(db, ctx, "passkey:owner", { act: oa.parseAction(r.what), pane: r.pane, until: ch.until, uses: ch.uses, proof, request: r.id }, now))();
}

/** Re-verify a passkey approval's stored proof against its row (owner-approvals.ts whyNot calls this). */
export function proofWhyNot(db: Database, x: oa.Approval): string | null {
  ensure(db);
  let p: any;
  try { p = JSON.parse(x.proof ?? ""); } catch { return `A${x.id} has no passkey proof`; }
  const key = db.query<Passkey, [number]>("SELECT * FROM passkeys WHERE id = ?").get(Number(p.key));
  if (!key || key.state !== "active") return `A${x.id} was signed by a passkey that's revoked or gone`;
  const expect = approvalChallenge({ kind: x.kind, what: x.what, pane: x.pane, until: x.until, uses: x.uses, nonce: String(p.nonce) });
  const why = verifyAssertion(key, p, expect, () => true); // the origin was checked when the phone signed; the setting may move since
  return why ? `A${x.id}'s passkey proof doesn't hold: ${why}` : null;
}

// ---- HTTP: the phone's side; the page token keeps other sites and plain curl out, the signature does the rest ----

const json = (b: unknown, status = 200) => Response.json(b, { status, headers: { "cache-control": "no-store" } });
export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/passkey/")) return null;
  const origin = req.headers.get("origin") ?? `${url.protocol}//${url.host}`;
  if (url.pathname === "/api/passkey/state") {
    if (!passkeysOn(db)) return json({ enabled: false, active: [], phone_only: false, origin_ok: false, origin: "" });
    ensure(db);
    return json({ enabled: true, active: activeKeys(db).map((k) => ({ id: k.id, label: k.label, at: k.activated_at })), phone_only: phoneOnly(db), origin_ok: originOk(db, origin), origin: String(getSetting(db, "approvals.origin") ?? "") });
  }
  if (req.method !== "POST") return json({ error: "not found" }, 404);
  if (!passkeysOn(db)) return json({ error: PARKED, code: "forbidden", fix: "chaos approve <request>" }, 403);
  if (!fromBrowserUi(req)) return json({ error: "only the board page, in a browser", code: "forbidden" }, 403);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    switch (url.pathname) {
      case "/api/passkey/enrol/start": return json(enrolStart(db, origin));
      case "/api/passkey/enrol/finish": return json(enrolFinish(db, origin, body));
      case "/api/passkey/approve/options": return json(approveOptions(db, origin, Number(body.request)));
      case "/api/passkey/approve/finish": { const x = approveFinish(db, origin, body); return json({ ok: true, approval: { id: x.id, what: x.what, pane: x.pane, until: x.until } }); }
      case "/api/passkey/decline": {
        const n = db.run("UPDATE approval_requests SET state = 'declined', decided_at = ?, decided_by = 'ui' WHERE id = ? AND state = 'pending'", [nowS(), Number(body.request)]).changes;
        if (n) logEvent(db, { actor: "ui", role: "owner", browser: true }, {}, `approval request ${Number(body.request)} declined`);
        return json({ ok: true });
      }
      default: return json({ error: "not found" }, 404);
    }
  } catch (e) {
    if (e instanceof BoardError) return json({ error: e.message, code: e.code, fix: e.fix }, e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : e.code === "invalid" ? 400 : 409);
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
}

export const COMMANDS: import("./api").Command[] = [
  {
    name: "approval.passkeys", tool: "approval_passkeys", summary: "The passkeys that approve from the owner's phone, and whether approvals are phone-only. Enrolling and revoking are the owner's, at a terminal: chaos approval enroll, chaos approval passkey revoke <id>.",
    props: {},
    run: (db) => {
      ensure(db);
      const keys = db.query<Passkey, []>("SELECT * FROM passkeys WHERE state != 'pending' OR at > unixepoch() - 600 ORDER BY id").all().map((k) => ({ id: k.id, label: k.label, state: k.state, at: k.at, activated_at: k.activated_at }));
      const only = phoneOnly(db);
      return { passkeys: keys, phone_only: only, compact: [keys.length ? keys.map((k) => `${k.id}  ${k.label}  ${k.state}`).join("\n") : "no passkeys", only ? "approvals are phone-only" : "no passkey yet: the owner approves at a terminal (chaos approve) until one is enrolled (chaos approval enroll)"].join("\n") };
    },
  },
];
