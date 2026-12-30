// Views from the CLI (docs/views.md). `chaos link` prints a URL and `chaos view` pushes the same URL to open tabs
// over the live stream (deeplink.ts). One function applies it, for a pasted link and a push alike:
//   ?p= and ?f=      project scope and filter (filterbar.js reads them on load; a push sets them in place)
//   ?item=N          scroll to and highlight that item's row (or ?item=<key>: the row with that data-key)
//   ?d=N             open ledger row D<N> (the Approvals Ledger lane)
//   ?media=SHA       open that attachment in the lightbox
//   ?jump=Label      the jump palette's best match for Label on this page (public/jump.js), scrolled to
//   #lane            an Approvals lane
// Consent: a push moves this tab only when "Follow agent views" is on in it (off by default, kept per tab in
// sessionStorage). Otherwise it shows a banner, "<who> suggests: <view> [Go]", and nothing moves. --tab newest
// reaches only the tab used last (localStorage chaos-tab-newest); --tab all reaches every tab.
(() => {
  const FOLLOW = "chaos-follow-views", NEWEST = "chaos-tab-newest";
  const tabId = Math.random().toString(36).slice(2);
  const store = (s, k, v) => { try { if (v === undefined) return s.getItem(k); if (v === null) s.removeItem(k); else s.setItem(k, v); } catch { return null; } };
  const following = () => store(sessionStorage, FOLLOW) === "1";
  const markNewest = () => store(localStorage, NEWEST, tabId);
  const isNewest = () => { const v = store(localStorage, NEWEST); return v == null || v === tabId; };
  if (typeof document !== "undefined") {
    markNewest();
    addEventListener("focus", markNewest);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) markNewest(); });
    document.addEventListener("pointerdown", markNewest, true);
  }

  const HL = "view-hl";
  function clearHighlight() { for (const el of document.querySelectorAll(`.${HL}`)) el.classList.remove(HL); }
  function highlight(el) {
    clearHighlight();
    el.classList.add(HL);
    // A page that just mounted is still drawing what it loaded above the target, which moves it: scroll again once it settles.
    const to = () => { if (el.isConnected) el.scrollIntoView({ block: el.offsetHeight > innerHeight / 2 ? "start" : "center" }); };
    to(); setTimeout(to, 400); setTimeout(to, 1200);
  }
  /** Wait for a page to draw what it loads, then hand back the first match (null after ~4 s). */
  function waitFor(find, ms = 4000) {
    return new Promise((done) => {
      const t0 = Date.now();
      const tick = () => { const el = find(); if (el || Date.now() - t0 > ms) done(el ?? null); else setTimeout(tick, 120); };
      tick();
    });
  }
  const root = () => document.getElementById(`page-${typeof currentPage === "function" ? currentPage() : "board"}`) ?? document;
  /** An item's row on the page: by item id (a number), or by a row's own key (a schedule, a workspace: a string). */
  const itemEl = (id) => (typeof id === "number" ? root().querySelector(`[data-id="${id}"]:not(.grow), #g-${id}, [data-key="${id}"], [data-key="item:${id}"]`) : root().querySelector(`[data-key="${CSS.escape(id)}"]`));
  const jumpTarget = (q) => {
    // The page's own targets only: the page part of --target already chose the page, and a loose match must not navigate away.
    const all = (globalThis.Jump?.targets?.() ?? []).filter((x) => x.group !== "Go to page");
    const lc = q.toLowerCase();
    return all.find((x) => String(x.label).toLowerCase() === lc) ?? globalThis.Jump?.filter?.(all, q)?.[0] ?? null;
  };

  /** Put what a view names in front of the owner on the page that's showing. */
  async function focus(v) {
    const miss = [];
    if (v.lane) { const el = await waitFor(() => document.getElementById(v.lane)); if (el) highlight(el); else miss.push(`lane ${v.lane}`); }
    if (v.decision != null) {
      const el = await waitFor(() => { globalThis.LedgerLane?.open?.(v.decision); return document.getElementById(`ledger-d${v.decision}`); });
      if (el) highlight(el); else miss.push(`D${v.decision}`);
    }
    if (v.item != null) { const el = await waitFor(() => itemEl(v.item)); if (el) highlight(el); else miss.push(`item #${v.item} (not on this page, or filtered out)`); }
    if (v.jump) {
      const t = await waitFor(() => jumpTarget(v.jump));
      if (!t) miss.push(`"${v.jump}" in the jump palette`);
      else if (typeof t.anchor === "function") t.anchor();
      else { globalThis.Jump.go(t.anchor); const el = document.getElementById(t.anchor); if (el) highlight(el); }
    }
    if (v.media) {
      await globalThis.Media?.load?.();
      const a = globalThis.Media?.bySha?.(v.media);
      if (a) globalThis.Media.open(a); else miss.push(`attachment ${v.media.slice(0, 12)}`);
    }
    if (miss.length && typeof toast === "function") toast(`Couldn't show ${miss.join(", ")}`);
  }

  /** Apply a pushed view: switch page, set scope and filter, then focus what it names. */
  function apply(p) {
    const v = p.view;
    const url = new URL(p.path, location.origin);
    if (v.page !== currentPage()) showPage(v.page, true);
    if (v.project.length) globalThis.Filter?.setScope(v.project);
    if (v.filter != null) globalThis.Filter?.setFilter(v.filter);
    const now = new URL(location.href);
    for (const k of ["item", "d", "media", "jump"]) { if (url.searchParams.has(k)) now.searchParams.set(k, url.searchParams.get(k)); else now.searchParams.delete(k); }
    now.hash = url.hash;
    history.replaceState(history.state, "", now);
    return focus(v);
  }

  // ---- the banner (follow off) and the follow chip (follow on) ----
  let banner = null, chip = null;
  function dropBanner() { banner?.remove(); banner = null; }
  function drawChip() {
    chip?.remove(); chip = null;
    if (!following()) return;
    chip = h("div", { class: "view-follow", role: "status" }, "Following agent views ",
      h("button", { type: "button", "data-op": "ui:view", onclick: () => setFollow(false) }, "Stop"));
    document.body.append(chip);
  }
  function setFollow(on) { store(sessionStorage, FOLLOW, on ? "1" : null); drawChip(); }
  function showBanner(p) {
    dropBanner();
    const go = () => { dropBanner(); apply(p); };
    banner = h("div", { class: "view-banner", role: "status", "aria-live": "polite" },
      h("span", {}, h("b", {}, p.by), " suggests: ", p.label),
      h("button", { type: "button", "data-op": "ui:view", class: "primary", onclick: go }, "Go"),
      h("button", { type: "button", "data-op": "ui:view", title: "move this tab to every view agents send, until you stop it", onclick: () => { setFollow(true); go(); } }, "Follow in this tab"),
      h("button", { type: "button", "data-op": "ui:close", class: "x", "aria-label": "Dismiss", onclick: dropBanner }, "✕"));
    document.body.append(banner);
  }

  let seen = 0;
  /** A push from the live stream (this tab's own, or relayed by the tab holding it). */
  function receive(p) {
    if (!p || p.id <= seen) return;
    // A replay (the stream just connected) counts only when it was pushed while this page was loading, not before a reload.
    if (p.replay && p.at * 1000 < (performance.timeOrigin || Date.now()) - 2000) return;
    seen = p.id;
    if (p.tab === "newest" && !isNewest()) return;
    if (p.clear) { clearHighlight(); dropBanner(); return; }
    if (following()) { apply(p); if (typeof toast === "function") toast(`${p.by}: ${p.label}`); }
    else showBanner(p);
  }

  /** A link opened fresh: the page and filter are already set; focus the rest once the page has drawn. */
  function fromUrl() {
    const q = new URLSearchParams(location.search), lane = location.hash.slice(1);
    const v = {
      item: !q.has("item") ? null : /^\d+$/.test(q.get("item")) ? Number(q.get("item")) : q.get("item"), decision: null, media: q.get("media"), jump: q.get("jump"),
      lane: ["decide", "review", "ledger", "grants"].includes(lane) ? lane : null,
    };
    if (v.item != null || v.media || v.jump || v.lane) setTimeout(() => focus(v), 300); // ?d= is the Ledger lane's own
  }

  if (typeof document !== "undefined") {
    addEventListener("load", () => { drawChip(); fromUrl(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && banner) dropBanner(); });
  }
  globalThis.View = { receive, apply, focus, setFollow, following, clearHighlight };
})();
