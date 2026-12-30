// The page's requests (app.js uiFetch): its token on every request, and what a 403 means. A 403 is the server's
// refusal, shown as the server words it (a read-only preview, a human-only action, an owner's rule), unless the
// page's token went stale (a restart or the daily rotation): then a fresh token is fetched and the request sent once
// more, silently. "The board restarted: reload the page" (`gone`) is said only when the board's start time
// (/api/health started_at) changed since the page loaded and the request is still refused.
(() => {
  /**
   * f: a fetch; token: the page's token from its meta tag. o.bootChanged: the page's own "did the board restart?"
   * (app.js asks boardReachable, which also reloads the views); without it, this compares /api/health itself.
   * o.csrf(fresh): the owner session's CSRF token (GET /api/owner/session), sent with every request so an owner-only
   * call counts as the owner (http-gate.ts); fresh asks the server again.
   */
  function create(f, token, o = {}) {
    let tok = token, boot = null;
    const started = () => f("/api/health", { cache: "no-store" }).then((r) => r.json()).then((j) => j.started_at ?? null).catch(() => null);
    const start = () => (boot ??= started());
    const bootChanged = o.bootChanged ?? (async () => {
      const was = await start(), now = await started();
      return was != null && now != null && now !== was;
    });
    async function uiFetch(url, init = {}) {
      let csrf = o.csrf ? await o.csrf(false) : null;
      const send = () => f(url, { ...init, headers: { ...(init.headers ?? {}), "x-chaos-ui": tok, ...(csrf ? { "x-chaos-csrf": csrf } : {}) } });
      let r = await send();
      if (r.status !== 403) return r;
      try {
        const n = await (await f("/api/ui-nonce")).json();
        if (n.nonce && n.nonce !== tok) { tok = n.nonce; r = await send(); }
      } catch {}
      // An owner-only call refused for want of the owner's session: a session started since the page loaded counts.
      if (r.status === 403 && o.csrf) { try { const c = await o.csrf(true); if (c && c !== csrf) { csrf = c; r = await send(); } } catch {} }
      if (r.status === 403 && await bootChanged()) r.gone = true;
      return r;
    }
    return { uiFetch, start, token: () => tok };
  }
  globalThis.UiFetch = { create };
})();
