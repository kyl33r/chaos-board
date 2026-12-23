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
    try { const j = await (await fetch(`/api/needs?${p}`)).json(); rows = j.needs ?? []; } catch { rows = []; }
    renderChoice();
    renderTop();
    Actions.deleted(deletedEl, { needs: true, after: load });
    if (typeof refreshNeedsBadge === "function") refreshNeedsBadge();
  }

  const ago = (t) => { const s = Math.floor(Date.now() / 1000) - t; return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
  const SRC = { item: "item", prompt: "prompt", pane: "pane waiting", close: "close request", clean: "clean request" };
  // An agent's request to remove worktrees (storage-clean.ts): Apply runs it (the owner only), in measured batches.
  const cleanRow = (r) => Row({
    ref: null, cls: "nrow needs ncleanrow", attrs: { "data-key": r.key, "data-n": shown.indexOf(r) },
    title: [h("span", { class: "nsrc src-clean" }, SRC.clean), " ", r.title],
    brief: r.brief,
    pills: [h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)), r.pane ? h("span", { class: "muted small" }, `from ${r.pane}`) : null],
    cta: [
      h("button", { "data-op": "storage.clean", class: "primary", onclick: async () => {
        const x = await op("storage.clean", { request: r.clean.id, apply: true });
        if (x.ok) toast(x.result.compact.split("\n")[0]);
        load();
      } }, "Apply"),
      h("a", { "data-op": "open", href: "/fleet/machines?res=storage" }, "Review"),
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

  // ---- one page, three sections (docs/permissions.md, "The Needs page"): Waiting on you, Denied calls,
  // Allow rules. A summary line and pills at the top jump to each (#waiting, #denied, #rules). ----
  let summaryEl = null, pillsEl = null, rulesEl = null, perms = null, deniedCount = 0;
  const SECTIONS = [["waiting", "Waiting on you"], ["denied", "Denied calls"], ["rules", "Allow rules"]];
  function jump(id) {
    document.getElementById(id)?.scrollIntoView({ block: "start" });
    history.replaceState(history.state, "", `${location.pathname}${location.search}#${id}`);
  }
  function renderTop() {
    if (!summaryEl) return;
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

  function renderChoice() {
    if (!choice) return;
    const ids = new Set(Filter.view("needs", rows).visible);
    shown = rows.filter((r) => ids.has(keyOf(r)));
    selChoice = Math.min(selChoice, Math.max(0, shown.length - 1));
    const head = h("div", { class: "thead" },
      h("span", { class: "tname" }, "Your choice"), h("span", { class: "count" }, shown.length === rows.length ? String(rows.length) : `${shown.length} of ${rows.length}`),
      ...bulkBar(),
      h("span", { class: "spacer" }),
      h("select", { "data-op": "needs", "aria-label": "Sort your choices", onchange: (e) => { const [k, d] = e.target.value.split(":"); st.sort = k; st.desc = d === "desc"; syncUrl(); load(); } },
        ...[["created:desc", "newest first"], ["created:asc", "oldest first"], ["updated:desc", "recently updated"], ["updated:asc", "least recently updated"]].map(([v, t]) => h("option", { value: v, ...(v === `${st.sort}:${st.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t))));
    // Each choice is the one Row; its buttons are its declared pane actions (rows.js / actions.ts).
    const body = shown.length ? shown.map((r, n) => {
      if (r.source === "close") return closeRow(r);
      if (r.source === "clean") return cleanRow(r);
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
    })
      : [h("p", { class: "muted pad" }, rows.length ? "Nothing matches the filters." : "Nothing waits on you.")];
    choice.replaceChildren(h("div", { class: `table ntable${focusSide === "choice" ? " focused" : ""}` }, head, h("div", { class: "items" }, body)));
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
      if (!step) { choice.querySelectorAll(".nrow")[selChoice]?.querySelector(".dbtn")?.click(); return; } // Enter or i: details
      selChoice = Math.max(0, Math.min(shown.length - 1, selChoice + step));
    } else {
      if (!step) { denied.querySelectorAll(".drow")[selDenied]?.querySelector(".dbtn")?.click(); return; } // Enter or i: details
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
      focusSide = "choice";
      denied = h("div", { class: "ncol ndenied" });
      choice = h("div", { class: "ncol nchoice focused" });
      deletedEl = h("div", { class: "ndeleted" });
      summaryEl = h("p", { class: "nsummary" });
      pillsEl = h("div", { class: "cviews njump", role: "navigation", "aria-label": "Sections" });
      rulesEl = h("div", { class: "nrules" });
      const sec = (id, label, body) => h("section", { id, class: "nsec", "aria-label": label }, h("h3", { class: "nsech" }, label), body);
      el.replaceChildren(h("section", { class: "needs" }, title(), summaryEl, pillsEl,
        sec("waiting", "Waiting on you", choice), sec("denied", "Denied calls", denied), sec("rules", "Allow rules", rulesEl), deletedEl));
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
      root = choice = denied = deletedEl = summaryEl = pillsEl = rulesEl = null;
    },
    reload: () => load(),
  };
})();
