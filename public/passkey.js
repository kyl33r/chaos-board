// Passkeys for owner approvals (passkey.ts, docs/owner-approvals.md): enrol this phone, and approve a pane's request
// with Face ID. The phone signs the exact action; the server checks the signature before it writes the approval.
//   Passkey.enrol()          make a passkey on this device; resolves to { code } to type at the laptop (chaos approval enroll)
//   Passkey.approve(id)      approve request <id> with Face ID; resolves to { approval }
//   Passkey.decline(id)      decline it (taking nothing away needs no signature)
//   Passkey.state()          { active, phone_only, origin_ok, origin }
(() => {
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  async function post(path, body) {
    const r = await uiFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ? `${j.error}${j.fix ? ` · ${j.fix}` : ""}` : `HTTP ${r.status}`);
    return j;
  }
  const supported = () => !!(globalThis.PublicKeyCredential && navigator.credentials && globalThis.isSecureContext);

  async function enrol() {
    const o = await post("/api/passkey/enrol/start");
    const cred = await navigator.credentials.create({ publicKey: { ...o, challenge: unb64(o.challenge), user: { ...o.user, id: unb64(o.user.id) } } });
    const label = /iPhone|iPad|Android|Macintosh/.exec(navigator.userAgent)?.[0] ?? "phone";
    return post("/api/passkey/enrol/finish", { clientDataJSON: b64(cred.response.clientDataJSON), attestationObject: b64(cred.response.attestationObject), label });
  }

  async function approve(request) {
    const o = await post("/api/passkey/approve/options", { request });
    const a = await navigator.credentials.get({ publicKey: {
      challenge: unb64(o.challenge), rpId: o.rpId, userVerification: o.userVerification, timeout: o.timeout,
      allowCredentials: o.allowCredentials.map((c) => ({ type: c.type, id: unb64(c.id) })),
    } });
    return post("/api/passkey/approve/finish", { credentialId: b64(a.rawId), clientDataJSON: b64(a.response.clientDataJSON), authenticatorData: b64(a.response.authenticatorData), signature: b64(a.response.signature) });
  }

  const decline = (request) => post("/api/passkey/decline", { request });
  const state = () => fetch("/api/passkey/state").then((r) => r.json()).catch(() => null);
  globalThis.Passkey = Object.freeze({ supported, enrol, approve, decline, state });
})();
