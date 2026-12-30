// The canvas page (/map/<view>?<params>, docs/canvas.md): one canvas view, full size, with the trail to it
// (Ledger › #244 › D331). A node's page is a view name plus params, so every double-click lands here or on the
// board page that embeds the same view. Not in the sidebar: you reach it from a map, a link or a URL.
(() => {
  let root = null, map = null, trailEl = null, shown = null, keyShown = false, atShown = false;
  const viewOf = () => /^\/map\/([a-z][a-z-]*)$/.exec(location.pathname)?.[1] ?? "ledger";
  const params = () => Object.fromEntries(new URLSearchParams(location.search));
  function crumbs(spec) {
    if (!trailEl) return;
    const t = spec.trail ?? [];
    trailEl.replaceChildren(...t.flatMap((c, i) => [i ? h("span", { class: "muted cv-sep" }, " › ") : null,
      i === t.length - 1 ? h("b", {}, c.label) : h("a", { "data-op": "canvas", href: c.href, onclick: (e) => { e.preventDefault(); Canvas.go(c.href); } }, c.label)]).filter(Boolean));
    // ?node=<id> opens that node's details once the map is drawn (a link to one row on its page).
    const node = new URLSearchParams(location.search).get("node");
    if (node && node !== shown) { shown = node; map?.show(node); }
    // ?at=<unix seconds> opens History there (&changed=1 marks today's map): a link to the map as it was.
    const at = Number(new URLSearchParams(location.search).get("at"));
    if (at && !atShown) { atShown = true; requestAnimationFrame(() => map?.historyAt(at, new URLSearchParams(location.search).get("changed") === "1")); }
    // ?key=1 opens the Key once (a link that explains the icons).
    if (new URLSearchParams(location.search).get("key") === "1" && !keyShown) { keyShown = true; requestAnimationFrame(() => map?.toggleKey()); }
    document.title = `${t.map((c) => c.label).join(" › ")} · ${document.querySelector("meta[name=product]")?.content ?? "Chaos Board"}`;
  }
  const onPop = () => { if (root && location.pathname.startsWith("/map/")) map?.refit(); };
  (globalThis.Pages ??= {}).canvas = {
    mount(el) {
      root = el;
      trailEl = h("nav", { class: "cv-trail", "aria-label": "where you are" });
      const host = h("div", { class: "cv-page" });
      el.replaceChildren(h("div", { class: "cv-pagehead" }, trailEl,
        h("a", { "data-op": "decisions", class: "chip", href: "/approvals?lv=list#ledger" }, "The ledger as a list")), host);
      map = Canvas.mount(host, { view: viewOf, params, onSpec: crumbs });
      addEventListener("popstate", onPop);
    },
    reload() { map?.refit(); },
    unmount() { removeEventListener("popstate", onPop); root = map = trailEl = shown = null; keyShown = false; atShown = false; },
  };
})();
