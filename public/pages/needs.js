// Needs You (page 5): everything waiting on the owner, side by side.
//   left  "Permission denied": the Denied list (public/pages/denied.js), mounted as it is;
//   right "Your choice": needs-you items, imported prompts, and panes waiting for input (chaos needs).
// Stacked (narrow screens, zoom), Permission denied comes first. Shared filters (pane, tag, time) apply
// to both; each table has its own sort, and Your choice a text filter. The filters live in the URL.
// [ focuses the left table and ] the right one (the keymap's table.rank_up/down keys, so rebinding
// follows), Tab toggles; j/k move inside the focused table; Enter opens the row's pane. Left is focused first.
(() => {
  let unsubscribe = null;
  let root = null, choice = null, denied = null, timer = null, rows = [], focusSide = "denied", selChoice = 0, selDenied = 0;
  const q = new URLSearchParams(location.search);
  // Sort is this page's own (a view, not a filter); every filter is the bar's under the nav.
  const st = { sort: q.get("nsort") ?? "", desc: q.get("ndesc") !== "0" };
  let shown = []; // the rows the filter module says are visible
  let QR = []; // quick replies (setting needs.quick_replies): [{ label, text }]
  const picked = new Set(); // row keys ticked for "Continue N"
  const keyOf = (r) => r.id ?? `pane:${r.pane}`;

  function syncUrl() {
    const u = new URL(location.href);
    for (const [k, v, def] of [["nsort", st.sort, "created"], ["ndesc", st.desc ? "1" : "0", "1"]])
      v && v !== def ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
  }

  async function load() {
    const p = new URLSearchParams({ sort: st.sort || "created", desc: st.desc ? "1" : "0" });
    try { const j = await (await fetch(`/api/needs?${p}`)).json(); rows = j.needs ?? []; QR = j.quick_replies ?? []; } catch { rows = []; }
    renderChoice();
    if (typeof refreshNeedsBadge === "function") refreshNeedsBadge();
  }

  const ago = (t) => { const s = Math.floor(Date.now() / 1000) - t; return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
  const SRC = { item: "item", prompt: "prompt", pane: "pane waiting" };

  function title() {
    return h("div", { class: "sect-head nhead" },
      h("h2", {}, "Needs You ", h("span", { class: "muted" }, "your choices, and tool calls waiting on your yes")));
  }

  function renderChoice() {
    if (!choice) return;
    const ids = new Set(Filter.view("needs", rows).visible);
    shown = rows.filter((r) => ids.has(r.id ?? `pane:${r.pane}`));
    selChoice = Math.min(selChoice, Math.max(0, shown.length - 1));
    const head = h("div", { class: "thead" },
      h("span", { class: "tname" }, "Your choice"), h("span", { class: "count" }, shown.length === rows.length ? String(rows.length) : `${shown.length} of ${rows.length}`),
      QR[0] ? h("button", { "data-op": "ui:quick-reply", class: "big", disabled: !picked.size, title: `submit "${QR[0].text}" into each ticked row's pane; any that isn't at its prompt is skipped and listed`, onclick: continueAll }, `${QR[0].label} ${picked.size}`) : null,
      h("span", { class: "spacer" }),
      h("select", { "data-op": "needs", "aria-label": "Sort your choices", onchange: (e) => { const [k, d] = e.target.value.split(":"); st.sort = k; st.desc = d === "desc"; syncUrl(); load(); } },
        ...[["created:desc", "newest first"], ["created:asc", "oldest first"], ["updated:desc", "recently updated"], ["updated:asc", "least recently updated"]].map(([v, t]) => h("option", { value: v, ...(v === `${st.sort}:${st.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t))));
    const body = shown.length ? shown.map((r, n) => h("div", { class: `nrow${focusSide === "choice" && n === selChoice ? " sel" : ""}`, "data-n": n },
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
        ...replyControls(r),
        r.id ? h("button", { "data-op": "prompt", class: "big", title: "Copy prompt", "aria-label": "Copy prompt", onclick: () => copyPrompt(r.id) }, "📋") : null,
        r.id ? h("button", { "data-op": "ask-master", class: "big", title: "Ask master", "aria-label": "Ask master", onclick: () => askMaster(r.id) }, "✉") : null,
        r.id ? h("button", { "data-op": "item.done", class: "big", title: "Done: clears it from your choices (yours only)", onclick: async () => { if (confirmed("done", `Done: ${r.title}?`)) { await op("item.done", { id: r.id, on: true }); load(); } } }, "✓ Done") : null)))
      : [h("p", { class: "muted pad" }, rows.length ? "Nothing matches the filters." : "Nothing waits on you.")];
    choice.replaceChildren(h("div", { class: `table ntable${focusSide === "choice" ? " focused" : ""}` }, head, h("div", { class: "items" }, body)));
  }

  // ---- quick replies: paste + Enter into the row's pane, only when it's idle at its prompt ----
  async function submit(r, text) {
    try {
      const res = await fetch("/api/needs/reply", { method: "POST", headers: { "content-type": "application/json", "x-chaos-ui": UI_TOKEN }, body: JSON.stringify(r.id ? { item: r.id, text } : { pane: r.pane, text }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { toast(j.error ?? "not submitted"); return { ok: false, why: j.error ?? "not submitted" }; }
      toast(`sent to ${j.pane}: "${j.text.slice(0, 60)}"`);
      return { ok: true };
    } catch { toast("offline"); return { ok: false, why: "offline" }; }
  }
  function replyControls(r) {
    if (!r.pane) return [];
    const ok = !!r.reply?.ok, why = r.reply?.why ?? "";
    const input = h("input", { "data-op": "ui:quick-reply", class: "nreply", placeholder: "reply…", "aria-label": `Reply to ${r.pane}`, disabled: !ok, title: ok ? `submitted into ${r.pane} with Enter` : why,
      onkeydown: (e) => { if (e.key === "Enter" && e.target.value.trim()) { e.preventDefault(); submit(r, e.target.value).then((x) => { if (x.ok) { e.target.value = ""; load(); } }); } } });
    return [
      h("span", { class: "nqr", title: ok ? `quick reply: pasted and submitted into ${r.pane}` : why },
        h("input", { "data-op": "ui:quick-reply", type: "checkbox", "aria-label": `Tick ${r.title} for Continue N`, checked: picked.has(keyOf(r)), disabled: !ok, onchange: (e) => { e.target.checked ? picked.add(keyOf(r)) : picked.delete(keyOf(r)); renderChoice(); } }),
        ...QR.map((q) => h("button", { "data-op": "ui:quick-reply", class: "big", disabled: !ok, onclick: () => submit(r, q.text).then((x) => x.ok && load()) }, q.label)),
        input,
        h("button", { "data-op": "ui:quick-reply", class: "big", disabled: !ok, onclick: () => input.value.trim() && submit(r, input.value).then((x) => { if (x.ok) { input.value = ""; load(); } }) }, "Submit")),
      ok ? null : h("span", { class: "muted small nwhy" }, why),
    ];
  }
  /** Continue N: the first quick reply into each ticked row's pane; rows that aren't safe now are skipped. */
  async function continueAll() {
    const text = QR[0]?.text;
    if (!text) return toast("no quick replies set (needs.quick_replies)");
    const list = rows.filter((r) => picked.has(keyOf(r)));
    const skipped = [];
    let sent = 0;
    for (const r of list) {
      if (!r.reply?.ok) { skipped.push(`${r.pane ?? r.title}: ${r.reply?.why ?? "no pane"}`); continue; }
      const x = await submit(r, text);
      if (x.ok) sent++; else skipped.push(`${r.pane}: ${x.why}`);
      picked.delete(keyOf(r));
    }
    toast(`${QR[0].label}: sent to ${sent}${skipped.length ? `; skipped ${skipped.length} (${skipped.join("; ")})` : ""}`);
    load();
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
      if (!step) { const r = shown[selChoice]; if (r?.pane) jump({ pane: r.pane }); return; }
      selChoice = Math.max(0, Math.min(shown.length - 1, selChoice + step));
    } else {
      if (!step) { denied.querySelectorAll(".drow")[selDenied]?.querySelector('button[data-act="open"]:not(:disabled)')?.click(); return; } // Enter opens the row's pane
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
      el.replaceChildren(h("section", { class: "needs" }, title(), h("div", { class: "ngrid" }, denied, choice)));
      Pages.denied?.mount(denied);
      load();
      timer = { i: setInterval(load, 30_000) };
      addEventListener("keydown", onKey, true);
      unsubscribe = Filter.subscribe("needs", () => renderChoice());
    },
    unmount() {
      clearInterval(timer?.i);
      Pages.denied?.unmount();
      removeEventListener("keydown", onKey, true);
      unsubscribe?.();
      root = choice = denied = null;
    },
    reload: () => load(),
  };
})();
