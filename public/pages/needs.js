// Needs You (page 5): everything waiting on the owner, side by side.
//   left  "Permission denied": the Denied list (public/pages/denied.js), mounted as it is;
//   right "Your choice": needs-you items, imported prompts, and panes waiting for input (chaos needs).
// Stacked (narrow screens, zoom), Permission denied comes first. Shared filters (pane, tag, time) apply
// to both; each table has its own sort, and Your choice a text filter. The filters live in the URL.
// [ focuses the left table and ] the right one (the keymap's table.rank_up/down keys, so rebinding
// follows), Tab toggles; j/k move inside the focused table; Enter opens a choice's pane. Left is focused first.
(() => {
  let root = null, choice = null, denied = null, timer = null, rows = [], focusSide = "denied", selChoice = 0, selDenied = 0;
  const q = new URLSearchParams(location.search);
  const st = {
    pane: q.get("pane") ?? "", since: q.get("since") ?? "7d",
    sort: q.get("nsort") ?? "", desc: q.get("ndesc") !== "0", text: "",
  };

  function syncUrl() {
    const u = new URL(location.href);
    for (const [k, v, def] of [["pane", st.pane, ""], ["since", st.since, "7d"], ["nsort", st.sort, "created"], ["ndesc", st.desc ? "1" : "0", "1"]])
      v && v !== def ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
  }

  async function load() {
    const p = new URLSearchParams(Object.entries({ sort: st.sort, desc: st.desc ? "1" : "0", pane: st.pane, since: st.since, text: st.text }).filter(([, v]) => v));
    const tp = TagFilter.params();
    try { rows = (await (await fetch(`/api/needs?${p}${tp ? `&${tp}` : ""}`)).json()).needs ?? []; } catch { rows = []; }
    renderChoice();
    if (typeof refreshNeedsBadge === "function") refreshNeedsBadge();
  }

  const ago = (t) => { const s = Math.floor(Date.now() / 1000) - t; return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
  const SRC = { item: "item", prompt: "prompt", pane: "pane waiting" };

  function sharedBar() {
    const panes = [...new Set([...rows.map((r) => r.pane).filter(Boolean), ...[...(S?.focus ?? []), ...(S?.parked ?? []), S?.inbox].filter(Boolean).flatMap((t) => (t.panes ?? []).map((p) => p.name))])].sort();
    const sel = (label, key, opts) => h("label", { class: "dfilter" }, `${label} `, h("select", { "data-op": "needs", "aria-label": label, onchange: (e) => { st[key] = e.target.value; syncUrl(); shareDown(); load(); } },
      ...opts.map(([v, t]) => h("option", { value: v, ...(v === st[key] ? { selected: true } : {}) }, t))));
    return h("div", { class: "sect-head nhead" },
      h("h2", {}, "Needs You ", h("span", { class: "muted" }, "your choices, and tool calls waiting on your yes")),
      h("div", { class: "dbar" },
        sel("Pane", "pane", [["", "all"], ...panes.map((p) => [p, p])]),
        TagFilter.picker(),
        sel("Time", "since", [["1h", "1 h"], ["24h", "24 h"], ["7d", "7 days"], ["30d", "30 days"], ["", "all"]])));
  }
  /** The shared tag filter changed: redraw the bar (its picker) and reload both tables. */
  function onTags() {
    if (!root) return;
    root.querySelector(".nhead")?.replaceWith(sharedBar());
    Pages.denied?.setShared?.({});
    load();
  }
  /** Pane and time also filter the denied table. */
  function shareDown() { Pages.denied?.setShared?.({ pane: st.pane, since: st.since }); }

  function renderChoice() {
    if (!choice) return;
    selChoice = Math.min(selChoice, Math.max(0, rows.length - 1));
    const head = h("div", { class: "thead" },
      h("span", { class: "tname" }, "Your choice"), h("span", { class: "count" }, String(rows.length)),
      h("span", { class: "spacer" }),
      h("input", { "data-op": "needs", class: "ntext", placeholder: "filter", "aria-label": "Filter your choices", value: st.text, oninput: (e) => { st.text = e.target.value; clearTimeout(timer?.t); timer = { ...timer, t: setTimeout(load, 200) }; } }),
      h("select", { "data-op": "needs", "aria-label": "Sort your choices", onchange: (e) => { const [k, d] = e.target.value.split(":"); st.sort = k; st.desc = d === "desc"; syncUrl(); load(); } },
        ...[["created:desc", "newest first"], ["created:asc", "oldest first"], ["updated:desc", "recently updated"], ["updated:asc", "least recently updated"]].map(([v, t]) => h("option", { value: v, ...(v === `${st.sort}:${st.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t))));
    const body = rows.length ? rows.map((r, n) => h("div", { class: `nrow${focusSide === "choice" && n === selChoice ? " sel" : ""}`, "data-n": n },
      h("div", { class: "ntop" },
        h("span", { class: `nsrc src-${r.source}` }, SRC[r.source]),
        h("span", { class: "ntitle" }, r.title),
        h("span", { class: "muted nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at))),
      r.brief ? h("div", { class: "nbrief" }, r.brief) : null,
      h("div", { class: "nfoot" },
        r.pane ? h("span", { class: "muted" }, `pane ${r.pane}`) : null,
        r.closed_owner ? ownerClosed(r.closed_owner, r.handoff) : null,
        r.table ? h("span", { class: "muted" }, r.table) : null,
        ...(r.tags ?? []).slice(0, 4).map((t) => h("span", { class: "tag" }, `#${t}`)),
        h("span", { class: "spacer" }),
        r.pane ? h("button", { "data-op": "open", class: "big open", onclick: () => jump({ pane: r.pane }) }, `Open ${r.pane}`) : null,
        r.id ? h("button", { "data-op": "prompt", class: "big", title: "Copy prompt", "aria-label": "Copy prompt", onclick: () => copyPrompt(r.id) }, "📋") : null,
        r.id ? h("button", { "data-op": "ask-master", class: "big", title: "Ask master", "aria-label": "Ask master", onclick: () => askMaster(r.id) }, "✉") : null,
        r.id ? h("button", { "data-op": "item.done", class: "big", title: "Done: clears it from your choices (yours only)", onclick: async () => { if (confirmed("done", `Done: ${r.title}?`)) { await op("item.done", { id: r.id, on: true }); load(); } } }, "✓ Done") : null)))
      : [h("p", { class: "muted pad" }, st.text || st.pane || TagFilter.tags.length ? "Nothing matches the filters." : "Nothing waits on you.")];
    choice.replaceChildren(h("div", { class: `table ntable${focusSide === "choice" ? " focused" : ""}` }, head, h("div", { class: "items" }, body)));
  }

  // ---- keyboard: [ left (Permission denied), ] right (Your choice), Tab toggles, j/k move, Enter opens ----
  function onKey(e) {
    if (!root || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, select, textarea")) return;
    if (document.querySelector("#palette.open, #help.open")) return;
    const act = Keymap.action(e);
    const tab = e.key === "Tab" && !e.shiftKey && document.activeElement === document.body;
    if (act === "table.rank_up" || act === "table.rank_down" || tab) {
      e.preventDefault(); e.stopImmediatePropagation();
      focusSide = act === "table.rank_up" ? "denied" : act === "table.rank_down" ? "choice" : focusSide === "denied" ? "choice" : "denied";
      paint();
      return;
    }
    const step = act === "row.next" || act === "row.next.alt" ? 1 : act === "row.prev" || act === "row.prev.alt" ? -1 : 0;
    if (!step && act !== "item.details") return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (focusSide === "choice") {
      if (!step) { const r = rows[selChoice]; if (r?.pane) jump({ pane: r.pane }); return; }
      selChoice = Math.max(0, Math.min(rows.length - 1, selChoice + step));
    } else {
      if (!step) return;
      selDenied = Math.max(0, Math.min(denied.querySelectorAll(".drow").length - 1, selDenied + step));
    }
    paint();
  }
  function paint() {
    choice?.querySelector(".ntable")?.classList.toggle("focused", focusSide === "choice");
    denied?.classList.toggle("focused", focusSide === "denied");
    choice?.querySelectorAll(".nrow").forEach((el, n) => el.classList.toggle("sel", focusSide === "choice" && n === selChoice));
    denied?.querySelectorAll(".drow").forEach((el, n) => el.classList.toggle("sel", focusSide === "denied" && n === selDenied));
    (focusSide === "choice" ? choice?.querySelectorAll(".nrow")[selChoice] : denied?.querySelectorAll(".drow")[selDenied])?.scrollIntoView({ block: "nearest" });
  }

  (globalThis.Pages ??= {}).needs = {
    mount(el) {
      root = el;
      if (!st.sort) st.sort = S?.prefs?.needs_sort ?? "created";
      focusSide = "denied";
      denied = h("div", { class: "ncol ndenied focused" });
      choice = h("div", { class: "ncol nchoice" });
      el.replaceChildren(h("section", { class: "needs" }, sharedBar(), h("div", { class: "ngrid" }, denied, choice)));
      Pages.denied?.mount(denied);
      shareDown();
      load();
      timer = { i: setInterval(load, 30_000) };
      addEventListener("keydown", onKey, true);
      TagFilter.on(onTags);
    },
    unmount() {
      clearInterval(timer?.i);
      Pages.denied?.unmount();
      removeEventListener("keydown", onKey, true);
      TagFilter.off(onTags);
      root = choice = denied = null;
    },
    reload: () => load(),
  };
})();
