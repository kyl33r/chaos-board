// Needs You (page 5): everything waiting on the owner, side by side.
//   left  "Your choice": needs-you items, imported prompts, and panes waiting for input (chaos needs);
//   right "Permission denied": the Denied list (public/pages/denied.js), mounted as it is.
// Shared filters (pane, tag, time) apply to both; each table has its own sort and text filter. The
// filters live in the URL. [ and ] (or Tab) switch tables; j/k move inside one; Enter opens the row.
(() => {
  let root = null, left = null, right = null, timer = null, rows = [], focusSide = "left", selLeft = 0, selRight = 0;
  const q = new URLSearchParams(location.search);
  const st = {
    pane: q.get("pane") ?? "", tag: q.get("tag") ?? "", since: q.get("since") ?? "7d",
    sort: q.get("nsort") ?? "", desc: q.get("ndesc") !== "0", text: "",
  };

  function syncUrl() {
    const u = new URL(location.href);
    for (const [k, v, def] of [["pane", st.pane, ""], ["tag", st.tag, ""], ["since", st.since, "7d"], ["nsort", st.sort, "created"], ["ndesc", st.desc ? "1" : "0", "1"]])
      v && v !== def ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
  }

  async function load() {
    const p = new URLSearchParams(Object.entries({ sort: st.sort, desc: st.desc ? "1" : "0", pane: st.pane, tag: st.tag, since: st.since, text: st.text }).filter(([, v]) => v));
    try { rows = (await (await fetch(`/api/needs?${p}`)).json()).needs ?? []; } catch { rows = []; }
    renderLeft();
    if (typeof refreshNeedsBadge === "function") refreshNeedsBadge();
  }

  const ago = (t) => { const s = Math.floor(Date.now() / 1000) - t; return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
  const SRC = { item: "item", prompt: "prompt", pane: "pane waiting" };

  function sharedBar() {
    const panes = [...new Set([...rows.map((r) => r.pane).filter(Boolean), ...[...(S?.focus ?? []), ...(S?.parked ?? []), S?.inbox].filter(Boolean).flatMap((t) => (t.panes ?? []).map((p) => p.name))])].sort();
    const tags = (S?.tags ?? []).map((t) => t.name);
    const sel = (label, key, opts) => h("label", { class: "dfilter" }, `${label} `, h("select", { "data-op": "needs", "aria-label": label, onchange: (e) => { st[key] = e.target.value; syncUrl(); shareDown(); load(); } },
      ...opts.map(([v, t]) => h("option", { value: v, ...(v === st[key] ? { selected: true } : {}) }, t))));
    return h("div", { class: "sect-head nhead" },
      h("h2", {}, "Needs You ", h("span", { class: "muted" }, "your choices, and tool calls waiting on your yes")),
      h("div", { class: "dbar" },
        sel("Pane", "pane", [["", "all"], ...panes.map((p) => [p, p])]),
        sel("Tag", "tag", [["", "all"], ...tags.map((t) => [t, `#${t}`])]),
        sel("Time", "since", [["1h", "1 h"], ["24h", "24 h"], ["7d", "7 days"], ["30d", "30 days"], ["", "all"]])));
  }
  /** Pane and time also filter the denied table. */
  function shareDown() { Pages.denied?.setShared?.({ pane: st.pane, since: st.since }); }

  function renderLeft() {
    if (!left) return;
    selLeft = Math.min(selLeft, Math.max(0, rows.length - 1));
    const head = h("div", { class: "thead" },
      h("span", { class: "tname" }, "Your choice"), h("span", { class: "count" }, String(rows.length)),
      h("span", { class: "spacer" }),
      h("input", { "data-op": "needs", class: "ntext", placeholder: "filter", "aria-label": "Filter your choices", value: st.text, oninput: (e) => { st.text = e.target.value; clearTimeout(timer?.t); timer = { ...timer, t: setTimeout(load, 200) }; } }),
      h("select", { "data-op": "needs", "aria-label": "Sort your choices", onchange: (e) => { const [k, d] = e.target.value.split(":"); st.sort = k; st.desc = d === "desc"; syncUrl(); load(); } },
        ...[["created:desc", "newest first"], ["created:asc", "oldest first"], ["updated:desc", "recently updated"], ["updated:asc", "least recently updated"]].map(([v, t]) => h("option", { value: v, ...(v === `${st.sort}:${st.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t))));
    const body = rows.length ? rows.map((r, n) => h("div", { class: `nrow${focusSide === "left" && n === selLeft ? " sel" : ""}`, "data-n": n },
      h("div", { class: "ntop" },
        h("span", { class: `nsrc src-${r.source}` }, SRC[r.source]),
        h("span", { class: "ntitle" }, r.title),
        h("span", { class: "muted nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at))),
      r.brief ? h("div", { class: "nbrief" }, r.brief) : null,
      h("div", { class: "nfoot" },
        r.pane ? h("span", { class: "muted" }, `pane ${r.pane}`) : null,
        r.table ? h("span", { class: "muted" }, r.table) : null,
        ...(r.tags ?? []).slice(0, 4).map((t) => h("span", { class: "tag" }, `#${t}`)),
        h("span", { class: "spacer" }),
        r.pane ? h("button", { "data-op": "open", class: "big open", onclick: () => jump({ pane: r.pane }) }, `Open ${r.pane}`) : null,
        r.id ? h("button", { "data-op": "prompt", class: "big", title: "Copy prompt", "aria-label": "Copy prompt", onclick: () => copyPrompt(r.id) }, "📋") : null,
        r.id ? h("button", { "data-op": "ask-master", class: "big", title: "Ask master", "aria-label": "Ask master", onclick: () => askMaster(r.id) }, "✉") : null,
        r.id ? h("button", { "data-op": "item.done", class: "big", title: "Done: clears it from your choices (yours only)", onclick: async () => { if (confirmed("done", `Done: ${r.title}?`)) { await op("item.done", { id: r.id, on: true }); load(); } } }, "✓ Done") : null)))
      : [h("p", { class: "muted pad" }, st.text || st.pane || st.tag ? "Nothing matches the filters." : "Nothing waits on you.")];
    left.replaceChildren(h("div", { class: `table ntable${focusSide === "left" ? " focused" : ""}` }, head, h("div", { class: "items" }, body)));
  }

  // ---- keyboard: [ ] or Tab switch tables, j/k move, Enter opens ----
  function onKey(e) {
    if (!root || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, select, textarea")) return;
    if (document.querySelector("#palette.open, #help.open")) return;
    const k = e.key;
    if (k === "[" || k === "]" || (k === "Tab" && !e.shiftKey && document.activeElement === document.body)) {
      e.preventDefault(); e.stopImmediatePropagation();
      focusSide = k === "[" ? "left" : k === "]" ? "right" : focusSide === "left" ? "right" : "left";
      paint();
      return;
    }
    if (k !== "j" && k !== "k" && k !== "Enter") return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (focusSide === "left") {
      if (k === "Enter") { const r = rows[selLeft]; if (r?.pane) jump({ pane: r.pane }); return; }
      selLeft = Math.max(0, Math.min(rows.length - 1, selLeft + (k === "j" ? 1 : -1)));
    } else {
      const n = right.querySelectorAll(".drow").length;
      if (k === "Enter") return;
      selRight = Math.max(0, Math.min(n - 1, selRight + (k === "j" ? 1 : -1)));
    }
    paint();
  }
  function paint() {
    left?.querySelector(".ntable")?.classList.toggle("focused", focusSide === "left");
    right?.classList.toggle("focused", focusSide === "right");
    left?.querySelectorAll(".nrow").forEach((el, n) => el.classList.toggle("sel", focusSide === "left" && n === selLeft));
    right?.querySelectorAll(".drow").forEach((el, n) => el.classList.toggle("sel", focusSide === "right" && n === selRight));
    (focusSide === "left" ? left?.querySelectorAll(".nrow")[selLeft] : right?.querySelectorAll(".drow")[selRight])?.scrollIntoView({ block: "nearest" });
  }

  (globalThis.Pages ??= {}).needs = {
    mount(el) {
      root = el;
      if (!st.sort) st.sort = S?.prefs?.needs_sort ?? "created";
      left = h("div", { class: "ncol nleft" });
      right = h("div", { class: "ncol nright" });
      el.replaceChildren(h("section", { class: "needs" }, sharedBar(), h("div", { class: "ngrid" }, left, right)));
      Pages.denied?.mount(right);
      shareDown();
      load();
      timer = { i: setInterval(load, 30_000) };
      addEventListener("keydown", onKey, true);
    },
    unmount() {
      clearInterval(timer?.i);
      Pages.denied?.unmount();
      removeEventListener("keydown", onKey, true);
      root = left = right = null;
    },
    reload: () => load(),
  };
})();
