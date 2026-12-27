// Ledger (System; docs/decisions.md): the decision ledger from /api/decisions. What was decided or done, the
// recommended path, what was chosen, on what basis (the owner's word, his grant, a standing grant, the default,
// an agent's judgment, a step only he takes), by whom, and the status. Filter pills by project and kind, status
// and basis, a search, sort, group by project, and history (superseded rows) in the URL. The grants sit on top
// with the rows that cite each. Read-only: rows are added with board decide; ?d=<id> opens one row.
(() => {
  const POLL_MS = 30_000;
  let root = null, timer = null, data = null, resultsEl = null, searchEl = null;
  const q = () => new URLSearchParams(location.search);
  function setParam(k, v, full = true) {
    const u = new URL(location.href);
    v ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
    full ? render() : renderResults();
  }
  const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
  const BASES = ["owner", "grant", "standing", "default", "judgment", "owner-only"];
  const STATUSES = ["applied", "in progress", "pending", "pending owner", "held", "reversed", "superseded"];
  const SORTS = [["at", "newest"], ["project", "project"], ["kind", "kind"], ["status", "status"]];
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "none";
  const countBy = (rows, f) => rows.reduce((m, r) => m.set(f(r), (m.get(f(r)) ?? 0) + 1), new Map());

  /** The rows the URL's filters keep; `skip` leaves one filter out (for that filter's own counts). */
  function kept(skip) {
    const p = q(), proj = p.get("project"), kind = p.get("kind"), basis = p.get("basis"), status = p.get("status"), grant = p.get("grant");
    const text = (skip === "text" ? "" : searchEl?.value ?? p.get("q") ?? "").trim().toLowerCase();
    const hist = p.get("all") === "1" || STATUSES.slice(5).includes(status ?? "");
    return data.rows.filter((r) => (hist || r.current || String(r.id) === p.get("d"))
      && (skip === "project" || !proj || r.project === proj) && (skip === "kind" || !kind || r.kind === kind)
      && (skip === "basis" || !basis || r.basis === basis) && (skip === "status" || !status || r.shown_status === status)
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

  function grantsView() {
    if (!data.grants.length) return h("p", { class: "muted small" }, "No grant recorded. The owner records one at a terminal: ", h("code", {}, 'board decide grant <name> --scope "…" --exclude "…; …"'));
    return h("div", { class: "lgrants" }, data.grants.map((g) => {
      const n = data.rows.filter((r) => r.current && r.basis === "grant" && r.basis_ref === g.title).length;
      return h("div", { class: "lgrant", id: `ledger-grant-${slug(g.title)}` },
        h("div", { class: "lgname" }, h("b", {}, g.title), h("span", { class: "muted small" }, ` D${g.id} · ${day(g.at)} · ${g.project}`)),
        h("div", {}, h("span", { class: "muted" }, "Scope: "), g.scope),
        g.excludes.length ? h("div", {}, h("span", { class: "muted" }, "Not covered: "), g.excludes.join(" · ")) : null,
        h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => setParam("grant", q().get("grant") === g.title ? "" : g.title) }, `${n} row${n === 1 ? "" : "s"} under it`));
    }));
  }

  function strip(rows) {
    const cur = rows.filter((r) => r.current);
    const by = countBy(cur, (r) => r.basis), pend = cur.filter((r) => r.shown_status === "pending owner").length;
    return h("div", { class: "lstrip" },
      ...BASES.map((b) => h("button", { type: "button", "data-op": "ui:view", class: `cstat${q().get("basis") === b ? " on" : ""}`, onclick: () => setParam("basis", q().get("basis") === b ? "" : b) },
        h("div", { class: "clabel" }, data.bases[b]), h("div", { class: "cval" }, String(by.get(b) ?? 0)))),
      h("button", { type: "button", "data-op": "ui:view", class: `cstat${pend ? " hot" : ""}${q().get("status") === "pending owner" ? " on" : ""}`, onclick: () => setParam("status", q().get("status") === "pending owner" ? "" : "pending owner") },
        h("div", { class: "clabel" }, "pending owner"), h("div", { class: "cval" }, String(pend))));
  }

  const open = new Set();
  function rowEl(r) {
    const isOpen = open.has(r.id) || String(r.id) === q().get("d");
    const toggle = () => { isOpen ? open.delete(r.id) : open.add(r.id); if (String(r.id) === q().get("d")) setParam("d", "", false); else renderResults(); };
    const fact = (k, v) => (v ? h("div", {}, h("span", { class: "muted" }, `${k}: `), v) : null);
    return h("div", { class: `lrow s-${slug(r.shown_status)}${r.current ? "" : " old"}${isOpen ? " open" : ""}`, id: `ledger-d${r.id}` },
      h("button", { class: "lhead", type: "button", "data-op": "decision", "aria-expanded": String(isOpen), onclick: toggle },
        h("span", { class: "lid mono" }, `D${r.id}`), h("span", { class: "muted lday" }, day(r.at)),
        h("span", { class: "ltag" }, r.project), h("span", { class: "ltag" }, r.kind),
        h("span", { class: `chip lst` }, r.shown_status),
        h("span", { class: "ltitle" }, r.title),
        h("span", { class: "lchosen muted" }, r.kind === "grant" ? r.scope : r.chosen || (r.recommended ? `recommends ${r.recommended}` : "")),
        h("span", { class: "lbasis", title: data.bases[r.basis] }, r.basis_text), h("span", { class: "muted lby" }, r.by)),
      isOpen ? h("div", { class: "ldetail" },
        fact("Recommended", r.recommended), fact("Chosen", r.chosen),
        fact("Basis", `${data.bases[r.basis]}${r.basis_ref ? `: ${r.basis_ref}` : ""}${r.grant_id ? ` (D${r.grant_id})` : ""}`),
        fact("Status", `${r.shown_status}${r.status_why ? ` (${r.status_why})` : ""}`),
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
    if (!data) { root.replaceChildren(h("section", {}, h("h2", {}, "Ledger"), h("p", { class: "muted" }, "Loading…"))); return; }
    const p = q();
    const projects = countBy(kept("project").filter((r) => r.kind !== "grant"), (r) => r.project), kinds = countBy(kept("kind"), (r) => r.kind);
    searchEl = h("input", { type: "search", "data-op": "decisions", placeholder: "Search titles, choices, evidence…", "aria-label": "Search the ledger", value: p.get("q") ?? "",
      oninput: (e) => setParam("q", e.target.value.trim(), false) });
    const c = data.chain;
    resultsEl = h("div", { class: "lresults" });
    root.replaceChildren(h("section", { class: "ledger" },
      h("div", { class: "sect-head" }, h("h2", {}, "Ledger ", h("span", { class: "muted" }, "what was decided, on what basis, and what followed")),
        h("span", { class: c.ok ? "muted small" : "chip hot" }, c.ok ? `chain intact (${c.rows} rows)` : `chain broken: ${c.why}`)),
      h("div", { id: "ledger-grants" }, h("h3", {}, "Grants"), grantsView()),
      h("div", { id: "ledger-basis" }, h("h3", {}, "By basis"), strip(data.rows)),
      p.get("grant") ? h("p", { class: "small" }, `under grant ${p.get("grant")} `, h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => setParam("grant", "") }, "× every basis")) : null,
      h("div", { class: "lfilters", id: "ledger-rows" },
        pills("project", [["", "All projects"], ...[...projects.keys()].sort().map((x) => [x, x])], projects),
        pills("kind", [["", "All kinds"], ...[...kinds.keys()].sort().map((x) => [x, x])], kinds),
        h("div", { class: "lctl" }, searchEl,
          h("select", { "data-op": "decisions", "aria-label": "status", onchange: (e) => setParam("status", e.target.value) }, h("option", { value: "" }, "status: current"),
            ...STATUSES.map((s) => h("option", { value: s, ...(p.get("status") === s ? { selected: true } : {}) }, s))),
          h("select", { "data-op": "decisions", "aria-label": "sort", onchange: (e) => setParam("sort", e.target.value === "at" ? "" : e.target.value) },
            ...SORTS.map(([v, l]) => h("option", { value: v, ...((p.get("sort") ?? "at") === v ? { selected: true } : {}) }, `sort: ${l}`))),
          h("label", { class: "small" }, h("input", { type: "checkbox", "data-op": "ui:view", checked: p.get("group") === "project", onchange: (e) => setParam("group", e.target.checked ? "project" : "") }), " group by project"),
          h("label", { class: "small" }, h("input", { type: "checkbox", "data-op": "ui:view", checked: p.get("all") === "1", onchange: (e) => setParam("all", e.target.checked ? "1" : "") }), " history"))),
      resultsEl));
    renderResults();
  }

  async function load() {
    try { const r = await fetch("/api/decisions"); if (r.ok) { data = await r.json(); render(); } } catch (e) { if (root) toast(`ledger: ${e.message}`); }
  }
  globalThis.Jump?.register("ledger", () => {
    if (!data) return [];
    const rows = sorted(kept());
    return [
      { label: "Grants", anchor: "ledger-grants", group: "Section" },
      { label: "By basis", anchor: "ledger-basis", group: "Section" },
      { label: "Pending owner", anchor: () => setParam("status", "pending owner"), group: "Filter", badge: String(data.counts.pending_owner) },
      ...[...new Set(data.rows.map((r) => r.project))].sort().map((p) => ({ label: `Project ${p}`, anchor: () => { setParam("project", p); }, group: "Filter" })),
      ...rows.slice(0, 200).map((r) => ({ label: `D${r.id} ${r.title}`, anchor: () => setParam("d", String(r.id)), group: r.project, badge: r.shown_status })),
    ];
  });
  (globalThis.Pages ??= {}).ledger = {
    mount(el) { root = el; render(); load(); timer = setInterval(load, POLL_MS); },
    unmount() { clearInterval(timer); timer = null; root = null; resultsEl = null; searchEl = null; },
  };
})();
