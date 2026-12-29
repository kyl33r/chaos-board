// The Ledger lane of Approvals (docs/decisions.md; docs/permissions.md, "The Approvals page"): the decision
// ledger from /api/decisions. What was decided or done, the recommended path, what was chosen, on what basis (the
// owner's word, his grant, a standing grant, the default, an agent's judgment, a step only he takes), by whom, and
// the status. Append-only: filter pills by project, kind and actor, status and basis, counts per basis, a search, sort,
// group by project, and history (superseded rows) in the URL. The grants themselves are the Grants lane's
// (public/pages/approvals.js); ?grant=<name> keeps the rows that cite one. Read-only: rows are added with board
// decide; ?d=<id> opens one row. approvals.js mounts it with LedgerLane.mount(el). On top, Active agents: every row
// still in progress (a background agent at work, chaos decide start), with its age, project and agent, and a stale
// mark after ledger.active_stale_h hours (docs/decisions.md, "Agent activity").
(() => {
  const POLL_MS = 30_000;
  let root = null, timer = null, data = null, resultsEl = null, searchEl = null, unsubscribe = null;
  const q = () => new URLSearchParams(location.search);
  function setParam(k, v, full = true) {
    const u = new URL(location.href);
    v ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
    full ? render() : renderResults();
  }
  const day = (s) => { const d = new Date(s * 1000), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }; // local, like every date on the board
  const BASES = ["owner", "grant", "standing", "default", "judgment", "owner-only"];
  const STATUSES = ["applied", "in progress", "pending", "pending owner", "held", "reversed", "superseded"];
  const SORTS = [["at", "newest"], ["project", "project"], ["kind", "kind"], ["status", "status"]];
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "none";
  const countBy = (rows, f) => rows.reduce((m, r) => m.set(f(r), (m.get(f(r)) ?? 0) + 1), new Map());

  /** The rows the URL's filters keep; `skip` leaves one filter out (for that filter's own counts). */
  function kept(skip) {
    const p = q(), proj = p.get("project"), kind = p.get("kind"), basis = p.get("basis"), status = p.get("status"), grant = p.get("grant"), actor = p.get("actor");
    const text = (skip === "text" ? "" : searchEl?.value ?? p.get("q") ?? "").trim().toLowerCase();
    const hist = p.get("all") === "1" || STATUSES.slice(5).includes(status ?? "");
    const scoped = new Set(Filter.view("ledger", data.rows).visible); // the project scope (scope.js); a grant for all stays
    return data.rows.filter((r) => scoped.has(r.id) && (hist || r.current || String(r.id) === p.get("d"))
      && (skip === "project" || !proj || r.project === proj) && (skip === "kind" || !kind || r.kind === kind)
      && (skip === "basis" || !basis || r.basis === basis) && (skip === "status" || !status || r.shown_status === status)
      && (skip === "actor" || !actor || r.by === actor)
      && (!grant || (r.basis === "grant" && r.basis_ref === grant))
      && (!text || [r.title, r.recommended, r.chosen, r.evidence, r.basis_ref, r.status_why, r.by].some((s) => s.toLowerCase().includes(text))));
  }
  function sorted(rows) {
    const s = q().get("sort") ?? "at";
    const key = (r) => (s === "status" ? String(STATUSES.indexOf(r.shown_status)).padStart(2, "0") : s === "at" ? "" : r[s].toLowerCase());
    return [...rows].sort((a, b) => key(a).localeCompare(key(b)) || b.at - a.at || b.id - a.id);
  }

  const pills = (key, opts, counts) => h("div", { class: "cviews", role: "tablist", "aria-label": key }, opts.map(([v, label]) =>
    h("button", { "data-op": "ui:view", class: `chip${(q().get(key) ?? "") === v ? " on" : ""}`, role: "tab", type: "button", onclick: () => setParam(key, v) }, label, counts?.get(v) != null || !v ? h("b", {}, ` ${v ? counts.get(v) : [...(counts?.values() ?? [])].reduce((a, b) => a + b, 0)}`) : null)));

  function strip(rows) {
    const cur = rows.filter((r) => r.current);
    const by = countBy(cur, (r) => r.basis), pend = cur.filter((r) => r.shown_status === "pending owner").length;
    return h("div", { class: "lstrip" },
      ...BASES.map((b) => h("button", { type: "button", "data-op": "ui:view", class: `cstat${q().get("basis") === b ? " on" : ""}`, onclick: () => setParam("basis", q().get("basis") === b ? "" : b) },
        h("div", { class: "clabel" }, data.bases[b]), h("div", { class: "cval" }, String(by.get(b) ?? 0)))),
      h("button", { type: "button", "data-op": "ui:view", class: `cstat${pend ? " hot" : ""}${q().get("status") === "pending owner" ? " on" : ""}`, onclick: () => setParam("status", q().get("status") === "pending owner" ? "" : "pending owner") },
        h("div", { class: "clabel" }, "pending owner"), h("div", { class: "cval" }, String(pend))));
  }

  const span = (s) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)}m` : ""}` : `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600) ? ` ${Math.floor((s % 86400) / 3600)}h` : ""}`);
  /** Active agents: the rows in progress in the project scope, oldest first; a click opens the row. */
  function activeStrip() {
    const scoped = new Set(Filter.view("ledger", data.rows).visible);
    const rows = (data.active ?? []).filter((r) => scoped.has(r.id)), stale = rows.filter((r) => r.stale).length;
    return h("div", { id: "ledger-active", class: "lactive" },
      h("h4", {}, "Active agents ", h("span", { class: "muted" }, `${rows.length}`), stale ? h("span", { class: "chip hot", title: `in progress for over ${data.stale_h} h (ledger.active_stale_h): finished, or still going?` }, ` ${stale} stale`) : null),
      rows.length ? h("div", { class: "lagents" }, ...rows.map((r) => h("button", { type: "button", "data-op": "decision", class: `lagent${r.stale ? " stale" : ""}`, title: `${r.title}${r.stale ? ` · stale: over ${data.stale_h} h in progress; finish it: chaos decide finish ${r.id} --status …` : ""}`, onclick: () => setParam("d", String(r.id)) },
        h("span", { class: "lid mono" }, `D${r.id}`), h("b", { class: "lagentname" }, r.agent || r.by),
        h("span", { class: `lage${r.stale ? " hot" : ""}` }, span(r.age_s)), h("span", { class: "ltag" }, r.project),
        r.stale ? h("span", { class: "chip hot" }, "stale") : null,
        h("span", { class: "ltitle muted" }, r.title))))
        : h("p", { class: "muted small" }, "No agent is at work. An agent opens its row with chaos decide start, and ends it with chaos decide finish."));
  }

  const open = new Set();
  function rowEl(r) {
    const isOpen = open.has(r.id) || String(r.id) === q().get("d");
    const toggle = () => { isOpen ? open.delete(r.id) : open.add(r.id); if (String(r.id) === q().get("d")) setParam("d", "", false); else renderResults(); };
    const fact = (k, v) => (v ? h("div", {}, h("span", { class: "muted" }, `${k}: `), v) : null);
    return h("div", { class: `lrow s-${slug(r.shown_status)}${r.current ? "" : " old"}${isOpen ? " open" : ""}`, id: `ledger-d${r.id}` },
      h("button", { class: "lhead", type: "button", "data-op": "decision", "aria-expanded": String(isOpen), onclick: toggle },
        h("span", { class: "lid mono" }, `D${r.id}`), h("span", { class: "muted lday" }, day(r.at)),
        h("span", { class: "ltag", style: Projects.of({ name: r.project }).length ? `--pc:${Projects.color(Projects.of({ name: r.project })[0])};border-left:3px solid var(--pc)` : "" }, r.project), h("span", { class: "ltag" }, r.kind),
        h("span", { class: `chip lst` }, r.shown_status),
        h("span", { class: "ltitle" }, r.title),
        h("span", { class: "lchosen muted" }, r.kind === "grant" ? r.scope : r.chosen || (r.recommended ? `recommends ${r.recommended}` : "")),
        h("span", { class: "lbasis", title: data.bases[r.basis] }, r.basis_text), h("span", { class: "muted lby" }, r.by)),
      Media.thumbs("decision", r.id, 3), // beside the head, not in it: a button can't hold buttons
      isOpen ? h("div", { class: "ldetail" },
        fact("Recommended", r.recommended), fact("Chosen", r.chosen),
        fact("Basis", `${data.bases[r.basis]}${r.basis_ref ? `: ${r.basis_ref}` : ""}${r.grant_id ? ` (D${r.grant_id})` : ""}`),
        fact("Status", `${r.shown_status}${r.status_why ? ` (${r.status_why})` : ""}`),
        fact("Agent", r.agent), fact("Running", r.current && r.active_since != null ? `for ${span(Math.max(0, Math.floor(Date.now() / 1000) - r.active_since))}` : ""), fact("Ran", r.ran_s != null ? span(r.ran_s) : ""),
        fact("Scope", r.scope), fact("Not covered", r.excludes.join(" · ")), fact("Evidence", r.evidence),
        r.links.length ? h("div", {}, h("span", { class: "muted" }, "Links: "), ...r.links.map((id) => h("a", { "data-op": "show", class: "ichip", href: `/item/${id}`, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id }); } }, `#${id}`))) : null,
        r.supersedes ? h("div", {}, h("span", { class: "muted" }, "Supersedes: "), h("a", { "data-op": "decision", href: `?d=${r.supersedes}&all=1` }, `D${r.supersedes}`)) : null,
        r.superseded_by ? h("div", {}, h("span", { class: "muted" }, `${r.shown_status === "reversed" ? "Reversed" : "Superseded"} by: `), h("a", { "data-op": "decision", href: `?d=${r.superseded_by}` }, `D${r.superseded_by}`)) : null,
        r.current && r.kind !== "grant" ? h("p", { class: "muted small" }, "Change it at a terminal: ", h("code", {}, `board decide supersede ${r.id} --status applied --basis owner`)) : null) : null);
  }

  function renderResults() {
    if (!resultsEl || !data) return;
    const rows = sorted(kept());
    const group = q().get("group") === "project";
    const cur = rows.filter((r) => r.current), by = countBy(cur, (r) => r.basis);
    const tally = BASES.filter((b) => by.get(b)).map((b) => `${data.bases[b]} ${by.get(b)}`).join(" · ");
    const body = !rows.length ? [h("p", { class: "muted" }, data.rows.length ? "Nothing matches." : "No decisions yet. Agents add them with board decide.")]
      : group ? [...countBy(rows, (r) => r.project).keys()].sort().map((p) => h("section", { class: "lgroup", id: `ledger-p-${slug(p)}` },
        h("h3", {}, p, h("span", { class: "muted" }, ` ${rows.filter((r) => r.project === p).length}`)), ...rows.filter((r) => r.project === p).map(rowEl)))
      : rows.map(rowEl);
    resultsEl.replaceChildren(h("p", { class: "muted small" }, `${rows.length} row${rows.length === 1 ? "" : "s"}${tally ? `: ${tally}` : ""}`), ...body);
    const d = q().get("d");
    if (d) document.getElementById(`ledger-d${d}`)?.scrollIntoView({ block: "center" });
  }

  function render() {
    if (!root) return;
    if (!data) { root.replaceChildren(h("p", { class: "muted" }, "Loading…")); return; }
    const p = q();
    const projects = countBy(kept("project").filter((r) => r.kind !== "grant"), (r) => r.project), kinds = countBy(kept("kind"), (r) => r.kind), actors = countBy(kept("actor"), (r) => r.by);
    searchEl = h("input", { type: "search", "data-op": "decisions", placeholder: "Search titles, choices, evidence…", "aria-label": "Search the ledger", value: p.get("q") ?? "",
      oninput: (e) => setParam("q", e.target.value.trim(), false) });
    const c = data.chain;
    resultsEl = h("div", { class: "lresults" });
    root.replaceChildren(h("div", { class: "ledger" },
      h("p", { class: "small" }, h("span", { class: "muted" }, "What was decided, on what basis, and what followed. "),
        h("span", { class: c.ok ? "muted small" : "chip hot" }, c.ok ? `chain intact (${c.rows} rows)` : `chain broken: ${c.why}`)),
      activeStrip(),
      h("div", { id: "ledger-basis" }, h("h4", {}, "By basis"), strip(data.rows)),
      p.get("grant") ? h("p", { class: "small" }, `under grant ${p.get("grant")} `, h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => setParam("grant", "") }, "× every basis")) : null,
      h("div", { class: "lfilters", id: "ledger-rows" },
        pills("project", [["", "All projects"], ...[...projects.keys()].sort().map((x) => [x, x])], projects),
        pills("kind", [["", "All kinds"], ...[...kinds.keys()].sort().map((x) => [x, x])], kinds),
        pills("actor", [["", "Anyone"], ...[...actors.keys()].sort().map((x) => [x, `by ${x}`])], actors),
        h("div", { class: "lctl" }, searchEl,
          h("select", { "data-op": "decisions", "aria-label": "status", onchange: (e) => setParam("status", e.target.value) }, h("option", { value: "" }, "status: current"),
            ...STATUSES.map((s) => h("option", { value: s, ...(p.get("status") === s ? { selected: true } : {}) }, s))),
          h("select", { "data-op": "decisions", "aria-label": "sort", onchange: (e) => setParam("sort", e.target.value === "at" ? "" : e.target.value) },
            ...SORTS.map(([v, l]) => h("option", { value: v, ...((p.get("sort") ?? "at") === v ? { selected: true } : {}) }, `sort: ${l}`))),
          h("label", { class: "small" }, h("input", { type: "checkbox", "data-op": "ui:view", checked: p.get("group") === "project", onchange: (e) => setParam("group", e.target.checked ? "project" : "") }), " group by project"),
          h("label", { class: "small" }, h("input", { type: "checkbox", "data-op": "ui:view", checked: p.get("all") === "1", onchange: (e) => setParam("all", e.target.checked ? "1" : "") }), " history"))),
      resultsEl, Media.gallery()));
    renderResults();
  }

  async function load() {
    try { const r = await fetch("/api/decisions"); if (r.ok) { data = await r.json(); render(); root?.dispatchEvent(new CustomEvent("ledgerload", { bubbles: true })); } } catch (e) { if (root) toast(`ledger: ${e.message}`); }
  }
  /** The jump palette's targets in this lane (approvals.js adds them to the page's). */
  function jumpTargets() {
    if (!data) return [];
    const rows = sorted(kept());
    return [
      { label: "Ledger: active agents", anchor: "ledger-active", group: "Section", badge: String(data.active?.length ?? 0) },
      { label: "Ledger: by basis", anchor: "ledger-basis", group: "Section" },
      { label: "Ledger: media", anchor: "ledger-media", group: "Section" },
      { label: "Pending owner", anchor: () => setParam("status", "pending owner"), group: "Filter", badge: String(data.counts.pending_owner) },
      ...[...new Set(data.rows.map((r) => r.project))].sort().map((p) => ({ label: `Project ${p}`, anchor: () => { setParam("project", p); }, group: "Filter" })),
      ...rows.slice(0, 200).map((r) => ({ label: `D${r.id} ${r.title}`, anchor: () => setParam("d", String(r.id)), group: r.project, badge: r.shown_status })),
    ];
  }
  globalThis.LedgerLane = {
    mount(el) { root = el; el.classList.add("ledger-lane"); render(); load(); timer = setInterval(load, POLL_MS); unsubscribe = Filter.subscribe("ledger", render); },
    unmount() { clearInterval(timer); timer = null; root = null; resultsEl = null; searchEl = null; unsubscribe?.(); unsubscribe = null; },
    jumpTargets,
    /** Open one row (D<id>), history shown if it was superseded, and bring it into view. */
    open(id) {
      const r = data?.rows.find((x) => x.id === Number(id));
      const u = new URL(location.href);
      u.searchParams.set("d", String(id));
      if (r && !r.current) u.searchParams.set("all", "1");
      history.replaceState(history.state, "", u);
      render();
      document.getElementById(`ledger-d${id}`)?.scrollIntoView({ block: "center" });
    },
    /** Keep only the rows that cite this grant (the Grants lane's "rows under it"); the same name again clears it. */
    filterGrant(name) { setParam("grant", q().get("grant") === name ? "" : name); document.getElementById("ledger")?.scrollIntoView({ block: "start" }); },
    /** Rows that cite a grant by name (current rows only). */
    rowsUnder(name) { return data ? data.rows.filter((r) => r.current && r.basis === "grant" && r.basis_ref === name).length : null; },
    counts() { return data ? { rows: data.rows.filter((r) => r.current).length, pending_owner: data.counts.pending_owner, active: data.active?.length ?? 0 } : null; },
  };
})();
