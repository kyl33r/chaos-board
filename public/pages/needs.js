// Needs You (page 5): everything waiting on the owner, side by side.
//   left  "Permission denied": the Denied list (public/pages/denied.js), mounted as it is;
//   right "Your choice": needs-you items, imported prompts, and panes waiting for input (chaos needs).
// Stacked (narrow screens, zoom), Permission denied comes first. Shared filters (pane, tag, time) apply
// to both; each table has its own sort, and Your choice a text filter. The filters live in the URL.
// [ focuses the left table and ] the right one (the keymap's table.rank_up/down keys, so rebinding
// follows), Tab toggles; j/k move inside the focused table; Enter or i opens its details. Left is focused first.
(() => {
  let unsubscribe = null;
  let root = null, choice = null, denied = null, deletedEl = null, timer = null, rows = [], focusSide = "denied", selChoice = 0, selDenied = 0;
  const q = new URLSearchParams(location.search);
  // Sort is this page's own (a view, not a filter); every filter is the bar's under the nav.
  const st = { sort: q.get("nsort") ?? "", desc: q.get("ndesc") !== "0" };
  let shown = []; // the rows the filter module says are visible
  const picked = new Set(); // ticked row keys (the selection bar)
  const keyOf = (r) => r.key ?? r.id ?? `pane:${r.pane}`;

  function syncUrl() {
    const u = new URL(location.href);
    for (const [k, v, def] of [["nsort", st.sort, "created"], ["ndesc", st.desc ? "1" : "0", "1"]])
      v && v !== def ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
  }

  async function load() {
    const p = new URLSearchParams({ sort: st.sort || "created", desc: st.desc ? "1" : "0" });
    try { const j = await (await fetch(`/api/needs?${p}`)).json(); rows = j.needs ?? []; focusInfo = j.focus ?? null; cleanAll = j.clean_all ?? null; } catch { rows = []; }
    renderChoice();
    renderTop();
    if (nextEl) NextView.cards(nextEl);
    Actions.deleted(deletedEl, { needs: true, after: load });
    if (typeof refreshNeedsBadge === "function") refreshNeedsBadge();
  }

  const ago = (t) => { const s = Math.floor(Date.now() / 1000) - t; return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
  const SRC = { item: "item", prompt: "prompt", pane: "pane waiting", close: "close request", clean: "clean request", decision: "decision" };
  // A ledger row pending the owner (decisions.ts): decided on the Ledger page, recorded with board decide supersede.
  const decisionRow = (r) => Row({
    ref: null, cls: "nrow needs ndecisionrow", attrs: { "data-key": r.key, "data-n": shown.indexOf(r) },
    title: [h("span", { class: "nsrc src-decision" }, SRC.decision), " ", r.title],
    brief: r.brief,
    pills: [h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)), r.pane ? h("span", { class: "muted small" }, `from ${r.pane}`) : null],
    cta: [h("a", { "data-op": "decisions", href: r.link }, "Open in Ledger")],
  });
  // An agent's clean request (storage-clean.ts): the owner applies it by typing the line at a terminal.
  const cleanRow = (r) => Row({
    ref: null, cls: "nrow needs ncleanrow", attrs: { "data-key": r.key, "data-n": shown.indexOf(r) },
    title: [h("span", { class: "nsrc src-clean" }, SRC.clean), " ", r.title],
    brief: r.brief,
    pills: [h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)), r.pane ? h("span", { class: "muted small" }, `from ${r.pane}`) : null],
    cta: [
      h("code", { class: "nlinetext" }, r.clean.apply),
      h("button", { "data-op": "ui:copy-text", type: "button", title: "the owner types it at a terminal", onclick: () => navigator.clipboard?.writeText(r.clean.apply).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, "Copy"),
      h("a", { "data-op": "open", href: "/fleet/resources?res=storage" }, "Review"),
    ],
  });
  // An agent's request to close a focus (focus-close.ts): one row; Apply defaults applies it as asked. A request
  // that expired or whose items changed is refused, and the Focus page opens the fresh preview.
  const closeRow = (r) => Row({
    ref: r.request.goal != null ? { kind: "item", id: r.request.goal } : null, // the focus's goal: its details
    cls: "nrow needs ncloserow", attrs: { "data-key": r.key, "data-n": shown.indexOf(r) },
    title: [h("span", { class: "nsrc src-close" }, SRC.close), " ", r.title],
    brief: r.brief,
    pills: [h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)), r.pane ? h("span", { class: "muted small" }, `from ${r.pane}`) : null, h("span", { class: "tag" }, `#${r.request.tag}`)],
    cta: [
      h("button", { class: "primary", "data-op": "focus.close", onclick: async () => {
        const x = await op("focus.close", { tag: r.request.tag, request: r.request.id, apply: true });
        if (x.ok) toast(x.result.applied.summary);
        else if (x.code === "conflict") location.href = `/work/goals?close=${encodeURIComponent(r.request.tag)}`;
        load();
      } }, "Apply defaults"),
      h("a", { "data-op": "open", href: `/work/goals?close=${encodeURIComponent(r.request.tag)}&request=${r.request.id}` }, "Review"),
    ],
  });

  function title() {
    return h("div", { class: "sect-head nhead" },
      h("h2", {}, "Needs ", h("span", { class: "muted" }, "what waits on you, denied tool calls, and the rules for agents")));
  }

  // ---- one page, four sections (docs/permissions.md, "The Needs page"): Next 3 per focus (public/next.js),
  // Waiting on you, Denied calls, Allow rules. A summary line and pills at the top jump to each (#next, #waiting,
  // #denied, #rules). ----
  let summaryEl = null, pillsEl = null, rulesEl = null, nextEl = null, perms = null, deniedCount = 0;
  const SECTIONS = [["next", "Next 3"], ["waiting", "Waiting on you"], ["denied", "Denied calls"], ["rules", "Allow rules"]];
  function jump(id) {
    document.getElementById(id)?.scrollIntoView({ block: "start" });
    history.replaceState(history.state, "", `${location.pathname}${location.search}#${id}`);
  }
  function renderTop() {
    if (!summaryEl) return;
    // Every pending clean request in one line, applied in order (each re-checked; a refused one doesn't stop the rest).
    summaryEl.parentElement?.querySelector(".ncleanall")?.remove();
    if (cleanAll) summaryEl.after(h("p", { class: "ncleanall" }, "All clean requests: ", h("code", { class: "nlinetext" }, cleanAll), " ",
      h("button", { "data-op": "ui:copy-text", type: "button", title: "the owner types it at a terminal", onclick: () => navigator.clipboard?.writeText(cleanAll).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, "Copy all")));
    const waiting = rows.length, audit = perms?.mode === "audit";
    summaryEl.textContent = `${waiting} waiting, ${deniedCount} denied, audit mode ${audit ? "on" : "off"}${perms?.journal?.needs_review ? `, ${perms.journal.needs_review} journal entr${perms.journal.needs_review === 1 ? "y" : "ies"} to review` : ""}`;
    const count = { waiting, denied: deniedCount, rules: perms ? perms.rules.allow.length + perms.rules.ask.length + perms.rules.deny.length : null };
    pillsEl.replaceChildren(...SECTIONS.map(([id, label]) => h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => jump(id) }, label, count[id] != null ? h("b", {}, ` ${count[id]}`) : null)));
  }
  async function loadRules() {
    try { perms = await (await fetch("/api/perms")).json(); } catch { perms = null; }
    try { deniedCount = (await (await fetch("/api/denials?count=1")).json()).new ?? 0; } catch {}
    renderRules();
    renderTop();
  }
  /** The allowlist, the mode and the review journal. Only the owner at a terminal changes them (chaos perms …). */
  function renderRules() {
    if (!rulesEl) return;
    if (!perms) { rulesEl.replaceChildren(h("p", { class: "muted" }, "couldn't read the rules")); return; }
    const list = (kind, why) => h("div", { class: "nrlist" }, h("h4", {}, `${kind} `, h("span", { class: "muted" }, why)),
      perms.rules[kind].length ? h("ul", {}, perms.rules[kind].map((r) => h("li", {}, h("code", {}, r)))) : h("p", { class: "muted small" }, "none"));
    const chain = perms.journal.chain;
    rulesEl.replaceChildren(
      h("p", {}, h("b", {}, `Mode: ${perms.mode}`), h("span", { class: "muted" }, perms.mode === "audit" ? " · an agent's command with no rule goes by its class" : " · each command's own checks apply; owner-only commands refuse agents"),
        perms.trusted ? null : h("span", { class: "chip hot" }, "the file changed outside the board: only deny counts until chaos perms accept")),
      h("div", { class: "nrgrid" }, list("allow", "runs as the owner"), list("ask", "refused, and put on Needs with the command"), list("deny", "refused, always")),
      h("p", {}, h("b", {}, "Review journal: "), `${perms.journal.needs_review} to review`, " · ", chain.ok ? `chain intact (${chain.rows} entries)` : h("span", { class: "chip hot" }, `chain broken: ${chain.why}`)),
      h("p", { class: "muted small" }, "Change them at a terminal (the owner only): ", h("code", {}, "chaos perms allow \"<command>\""), ", ", h("code", {}, "chaos perms deny …"), ", ", h("code", {}, "chaos perms mode audit|explicit"), ", ", h("code", {}, "chaos perms review"), ". File: ", h("code", {}, perms.path)));
  }

  /** One choice as the full Row: its buttons are its declared pane actions (rows.js / actions.ts). */
  function fullRow(r, n) {
    if (r.source === "close") return closeRow(r);
    if (r.source === "clean") return cleanRow(r);
    if (r.source === "decision") return decisionRow(r);
    const ref = r.id !== null ? { kind: "item", id: r.id, rev: r.revision } : { kind: "pane", pane: r.pane };
    // ✓ approves (its pane is told, or the master when it has none), ✗ deletes (nothing sent; Undo), and the
    // reply box answers in words. Only the owner can run it (a password, a login, sudo): Copy command and
    // Open terminal, no ✓.
    const declared = r.owner_runs ? ["copy", "terminal", ...(r.pane ? ["open"] : []), "done", "trash"]
      : r.id !== null ? ["approve", "trash", "submit", ...(r.pane ? ["open", "paste"] : []), "copy", "ask-master", "done"] : ["open", "submit"];
    const el = Row({
      cls: `nrow${r.status === "needs" || r.source !== "pane" ? " needs" : ""}${focusSide === "choice" && n === selChoice ? " sel" : ""}`,
      attrs: { "data-n": n },
      ref, report: r.last_report,
      lead: [
        h("input", { "data-op": "ui:quick-reply", type: "checkbox", "aria-label": `Select ${r.title}`, checked: picked.has(keyOf(r)), onchange: (e) => { e.target.checked ? picked.add(keyOf(r)) : picked.delete(keyOf(r)); renderChoice(); } }),
      ],
      title: [h("span", { class: `nsrc src-${r.source}` }, SRC[r.source]), " ", r.title],
      brief: r.brief,
      pills: [
        h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)),
        r.pane ? h("span", { class: "muted small" }, `pane ${r.pane}`) : null,
        r.closed_owner ? ownerClosed(r.closed_owner, r.handoff) : null,
        r.table ? h("span", { class: "muted small" }, r.table) : null,
        ...(r.tags ?? []).slice(0, 4).map((t) => h("span", { class: "tag" }, `#${t}`)),
      ],
      cta: [r.owner_runs ? h("span", { class: "spill ownrun", title: "an agent can't run this (a password, a login or sudo)" }, "run it yourself") : null,
        ...Actions.buttons(ref, r.actions, declared, { pane: r.pane, kind: "needs-you", reason: !r.owner_runs, queued: r.queued, labels: { open: r.pane ? `Open ${r.pane}` : "Open", ...(r.owner_runs ? { copy: "📋 Copy command" } : {}) }, after: load })],
    });
    return el;
  }

  // ---- Waiting on you, by kind of ask (needs-view.ts gives each row its kind, line, unblocks, focus, live):
  // Type this line, Decide, FYI; at most 5 live rows, focus first, then "+N more"; the rest folded under
  // "Older, not this focus". ?nview=list shows every row in full instead. ----
  const KIND = { type: "Type this line", decide: "Decide", fyi: "FYI" }, ORDER = ["type", "decide", "fyi"], LIVE_MAX = 5;
  const byKind = () => new URLSearchParams(location.search).get("nview") !== "list";
  let allLive = false, focusInfo = null, cleanAll = null;
  const opened = new Set(); // rows expanded to their full Row
  const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  // A blocking alert first, then focus, then the server's one ranking (needs-view.ts compareNeeds "needs": the
  // ask kind before what waits on it, then the oldest), the same code Next 3 and board next rank with.
  const rank = (a, b) => (b.view?.pinned ? 1 : 0) - (a.view?.pinned ? 1 : 0) || (b.view?.focus ? 1 : 0) - (a.view?.focus ? 1 : 0)
    || (a.view?.rank ?? Infinity) - (b.view?.rank ?? Infinity) || a.created_at - b.created_at;
  function lineRow(r) {
    const v = r.view ?? { ask_kind: "decide", line: r.title }, key = keyOf(r), n = shown.indexOf(r);
    const ref = r.id !== null ? { kind: "item", id: r.id, rev: r.revision } : r.request?.goal != null ? { kind: "item", id: r.request.goal } : null;
    const isOpen = opened.has(key);
    const toggle = () => { isOpen ? opened.delete(key) : opened.add(key); renderChoice(); };
    const cta = r.source === "close" ? h("button", { class: "primary", "data-op": "focus.close", onclick: async () => { const x = await op("focus.close", { tag: r.request.tag, request: r.request.id, apply: true }); if (x.ok) toast(x.result.applied.summary); else if (x.code === "conflict") location.href = `/work/goals?close=${encodeURIComponent(r.request.tag)}`; load(); } }, "Apply defaults")
      : r.source === "clean" ? h("button", { "data-op": "ui:copy-text", type: "button", title: "the owner types it at a terminal", onclick: () => navigator.clipboard?.writeText(r.clean.apply).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, "Copy")
      : r.source === "decision" ? h("a", { "data-op": "decisions", href: r.link }, "Ledger")
      : v.ask_kind === "type" ? h("button", { "data-op": "ui:copy-text", type: "button", title: "copy the line", onclick: () => navigator.clipboard?.writeText(v.line).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, "Copy")
      : null;
    return [h("div", { class: `nline k-${v.ask_kind}${v.focus ? " infocus" : ""}${isOpen ? " open" : ""}`, "data-key": key, "data-n": n },
      h("input", { "data-op": "ui:quick-reply", type: "checkbox", "aria-label": `Select ${r.title}`, checked: picked.has(key), onchange: (e) => { e.target.checked ? picked.add(key) : picked.delete(key); renderChoice(); } }),
      h("button", { class: "nid", "data-op": "show", type: "button", title: ref ? "open its details" : SRC[r.source], onclick: () => (ref ? openDetails(ref) : toggle()) }, r.id !== null ? `#${r.id}` : SRC[r.source]),
      h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)),
      h(v.ask_kind === "type" ? "code" : "span", { class: "nlinetext", title: v.line }, clip(v.line, 100)),
      v.unblocks ? h("span", { class: "nunb muted", title: `unblocks ${v.unblocks}` }, `→ ${clip(v.unblocks, 40)}`) : h("span", { class: "nunb" }),
      cta,
      h("button", { class: "nmore", "data-op": "ui:view", type: "button", "aria-expanded": String(isOpen), title: isOpen ? "hide the actions" : "all its actions", onclick: toggle }, isOpen ? "▾" : "▸")),
      isOpen ? (r.source === "close" ? closeRow(r) : r.source === "clean" ? cleanRow(r) : r.source === "decision" ? decisionRow(r) : fullRow(r, n)) : null];
  }
  function grouped() {
    const live = shown.filter((r) => r.view?.live).sort(rank), older = shown.filter((r) => !r.view?.live).sort((a, b) => b.created_at - a.created_at);
    const top = allLive ? live : live.slice(0, LIVE_MAX);
    const f = focusInfo?.table ? `focus ${focusInfo.table}${focusInfo.goals?.length ? ` (${focusInfo.goals.slice(0, 2).map((g) => `#${g.id} ${clip(g.title, 30)}`).join(", ")})` : ""}` : "no focus table";
    const out = [h("p", { class: "nviewsum muted small" }, `${f} · ${live.length} live, ${older.length} older`)];
    for (const k of ORDER) {
      const rs = top.filter((r) => (r.view?.ask_kind ?? "decide") === k);
      if (rs.length) out.push(h("div", { class: `ngroup g-${k}` }, h("h4", { class: "ngh" }, `${KIND[k]} `, h("span", { class: "muted" }, `(${live.filter((r) => (r.view?.ask_kind ?? "decide") === k).length})`)), ...rs.flatMap(lineRow)));
    }
    if (!live.length) out.push(h("p", { class: "muted pad" }, "Nothing live waits on you."));
    if (live.length > LIVE_MAX) out.push(h("button", { class: "chip nplus", "data-op": "ui:view", type: "button", onclick: () => { allLive = !allLive; renderChoice(); } }, allLive ? "show 5" : `+${live.length - LIVE_MAX} more`));
    if (older.length) {
      const d = h("details", { class: "nolder" }, h("summary", {}, `Older, not this focus (${older.length})`), h("div", {}, ...older.flatMap(lineRow)));
      if (olderOpen) d.open = true;
      d.addEventListener("toggle", () => { olderOpen = d.open; });
      out.push(d);
    }
    return out;
  }
  let olderOpen = false;
  function setView(list) {
    const u = new URL(location.href);
    list ? u.searchParams.set("nview", "list") : u.searchParams.delete("nview");
    history.replaceState(history.state, "", u);
    selChoice = 0;
    renderChoice();
  }

  function renderChoice() {
    if (!choice) return;
    const ids = new Set(Filter.view("needs", rows).visible);
    shown = rows.filter((r) => ids.has(keyOf(r)));
    selChoice = Math.min(selChoice, Math.max(0, shown.length - 1));
    const head = h("div", { class: "thead" },
      h("span", { class: "tname" }, "Your choice"), h("span", { class: "count" }, shown.length === rows.length ? String(rows.length) : `${shown.length} of ${rows.length}`),
      ...bulkBar(),
      h("span", { class: "spacer" }),
      h("div", { class: "cviews", role: "tablist", "aria-label": "How the choices show" },
        h("button", { "data-op": "ui:view", class: `chip${byKind() ? " on" : ""}`, role: "tab", type: "button", title: "grouped by what you do: type a line, decide, or just know", onclick: () => setView(false) }, "By kind"),
        h("button", { "data-op": "ui:view", class: `chip${byKind() ? "" : " on"}`, role: "tab", type: "button", title: "every choice as a full row with all its buttons", onclick: () => setView(true) }, "Full rows")),
      h("select", { "data-op": "needs", "aria-label": "Sort your choices", onchange: (e) => { const [k, d] = e.target.value.split(":"); st.sort = k; st.desc = d === "desc"; syncUrl(); load(); } },
        ...[["created:desc", "newest first"], ["created:asc", "oldest first"], ["updated:desc", "recently updated"], ["updated:asc", "least recently updated"]].map(([v, t]) => h("option", { value: v, ...(v === `${st.sort}:${st.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t))));
    // Each choice is the one Row; its buttons are its declared pane actions (rows.js / actions.ts).
    const empty = [h("p", { class: "muted pad" }, rows.length ? "Nothing matches the filters." : "Nothing waits on you.")];
    const body = !shown.length ? empty : byKind() ? grouped() : shown.map((r, n) => fullRow(r, n));

    choice.replaceChildren(h("div", { class: `table ntable${focusSide === "choice" ? " focused" : ""}` }, head, h("div", { class: "items" }, body)));
    if (byKind()) choice.querySelectorAll(".nline").forEach((el, n) => el.classList.toggle("sel", focusSide === "choice" && n === selChoice));
  }

  // ---- the selection: every row can be ticked; the bar counts what each action would do ----
  const pickedRows = () => rows.filter((x) => picked.has(keyOf(x)));
  const refOfRow = (x) => (x.id !== null ? { kind: "item", id: x.id, rev: x.revision } : { kind: "pane", pane: x.pane });
  function bulkBar() {
    if (!picked.size) return [];
    const sel = pickedRows();
    const can = (id) => sel.filter((x) => x.actions?.[id]?.ok).length;
    const noPane = sel.filter((x) => !x.pane).length;
    const btn = (id, label, title, fn, n) => h("button", { "data-op": "ui:act", "data-act": id, class: `big${n ? "" : " off"}`, "aria-label": `${title}: ${n} of ${sel.length}`, title: `${title}: ${n} of ${sel.length} selected can`, onclick: () => (n ? fn() : toast(`${title}: none of the selected rows can`)) }, `${label} ${n}`);
    return [h("span", { class: "nbulk" },
      h("span", { class: "muted small" }, `${sel.length} selected`),
      btn("approve", Actions.approveLabel(), "Approve", () => bulk("approve"), can("approve")),
      noPane ? h("span", { class: "muted small" }, `(${noPane} with no pane: ✓ goes to the master)`) : null,
      btn("trash", Actions.icon("trash"), "Delete", () => bulk("trash"), can("trash")),
      btn("done", Actions.icon("done"), "Done", () => bulk("done"), can("done")),
      h("button", { "data-op": "ui:act", class: "big", title: "clear the selection (Esc)", "aria-label": "Clear the selection", onclick: () => { picked.clear(); renderChoice(); } }, "⊘"))];
  }
  /** Run one action over the selection, row by row; report what was sent, queued or skipped, and why. */
  async function bulk(id, extra = {}) {
    const out = { sent: [], queued: [], skipped: [] };
    for (const x of pickedRows()) {
      const tag = x.id !== null ? `#${x.id}` : x.pane;
      if (!x.actions?.[id]?.ok) { out.skipped.push(`${tag}: ${x.actions?.[id]?.why ?? "not possible"}`); continue; }
      const j = await Actions.run(id, refOfRow(x), { ...extra, quiet: true });
      if (!j) out.skipped.push(`${tag}: refused`);
      else if (j.queued === "board") out.queued.push(`${tag} (board, for ${j.pane})`);
      else if (j.queued === "pane") out.queued.push(`${tag} (in ${j.to ?? j.pane})`);
      else out.sent.push(j.to ? `${tag} → ${j.to}` : tag);
    }
    picked.clear();
    toast([`sent ${out.sent.length}${out.sent.length ? `: ${out.sent.join(", ")}` : ""}`, out.queued.length ? `queued ${out.queued.length}: ${out.queued.join(", ")}` : "", out.skipped.length ? `skipped ${out.skipped.length}: ${out.skipped.join("; ")}` : ""].filter(Boolean).join(" · "));
    load();
  }

  // ---- keyboard: [ left (Permission denied), ] right (Your choice), Tab toggles, j/k move, Enter opens ----
  function onKey(e) {
    if (!root || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, select, textarea")) return;
    if (document.querySelector("#help.open")) return;
    const act = Keymap.action(e);
    const tab = e.key === "Tab" && !e.shiftKey && document.activeElement === document.body;
    if (act === "table.rank_up" || act === "table.rank_down" || tab) {
      e.preventDefault(); e.stopImmediatePropagation();
      focusSide = act === "table.rank_up" ? "choice" : act === "table.rank_down" ? "denied" : focusSide === "denied" ? "choice" : "denied";
      paint();
      return;
    }
    const step = act === "row.next" || act === "row.next.alt" ? 1 : act === "row.prev" || act === "row.prev.alt" ? -1 : 0;
    if (!step && act !== "item.details" && e.key !== "i") return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (focusSide === "choice") {
      const lines = choice.querySelectorAll(choiceSel());
      if (!step) { const el = lines[selChoice]; (el?.querySelector(".dbtn") ?? el?.querySelector(".nmore"))?.click(); return; } // Enter or i: details (by kind: expand)
      selChoice = Math.max(0, Math.min(lines.length - 1, selChoice + step));
    } else {
      if (!step) { denied.querySelectorAll(".drow")[selDenied]?.querySelector(".dbtn")?.click(); return; } // Enter or i: details
      selDenied = Math.max(0, Math.min(denied.querySelectorAll(".drow").length - 1, selDenied + step));
    }
    paint();
  }
  const choiceSel = () => (byKind() ? ".nline" : ".nrow");
  function paint() {
    choice?.querySelector(".ntable")?.classList.toggle("focused", focusSide === "choice");
    denied?.classList.toggle("focused", focusSide === "denied");
    choice?.querySelectorAll(choiceSel()).forEach((el, n) => el.classList.toggle("sel", focusSide === "choice" && n === selChoice));
    denied?.querySelectorAll(".drow").forEach((el, n) => el.classList.toggle("sel", focusSide === "denied" && n === selDenied));
    (focusSide === "choice" ? choice?.querySelectorAll(choiceSel())[selChoice] : denied?.querySelectorAll(".drow")[selDenied])?.scrollIntoView({ block: "nearest" });
  }

  (globalThis.Pages ??= {}).needs = {
    mount(el) {
      root = el;
      if (!st.sort) st.sort = S?.prefs?.needs_sort ?? "created";
      focusSide = "choice";
      denied = h("div", { class: "ncol ndenied" });
      choice = h("div", { class: "ncol nchoice focused" });
      deletedEl = h("div", { class: "ndeleted" });
      summaryEl = h("p", { class: "nsummary" });
      pillsEl = h("div", { class: "cviews njump", role: "navigation", "aria-label": "Sections" });
      rulesEl = h("div", { class: "nrules" });
      nextEl = h("div", { class: "x3cards" });
      const sec = (id, label, body) => h("section", { id, class: "nsec", "aria-label": label }, h("h3", { class: "nsech" }, label), body);
      el.replaceChildren(h("section", { class: "needs" }, title(), summaryEl, pillsEl,
        sec("next", "Next 3 per focus", nextEl), sec("waiting", "Waiting on you", choice), sec("denied", "Denied calls", denied), sec("rules", "Allow rules", rulesEl), deletedEl));
      Pages.denied?.mount(denied);
      load();
      loadRules();
      timer = { i: setInterval(() => { load(); loadRules(); }, 30_000) };
      if (location.hash) requestAnimationFrame(() => jump(location.hash.slice(1)));
      addEventListener("keydown", onKey, true);
      unsubscribe = Filter.subscribe("needs", () => renderChoice());
    },
    reload() { load(); Pages.denied?.reload?.(); },
    unmount() {
      clearInterval(timer?.i);
      Pages.denied?.unmount();
      removeEventListener("keydown", onKey, true);
      unsubscribe?.();
      root = choice = denied = deletedEl = summaryEl = pillsEl = rulesEl = nextEl = null;
    },
    reload: () => load(),
  };
})();
