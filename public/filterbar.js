// The filter module in the browser: the one store and the one FilterBar, rendered once under the nav.
// Contract (filter/types.ts):
//   page → filter   Filter.view(source, rows) with an adapter from filter/core.js (facts only)
//   filter → page   { visible, counts, applies } — the page renders from it
//   pages also get  Filter.subscribe(page, fn) (re-render on change), Filter.query() (the serialized state,
//                   for a server that aggregates by time) and Filter.link(patch) (an href that sets a filter)
// Only this file and the shell (keys.js, nav.js) change or read the state: Filter.setFilter(patch | string).
// The state is immutable; this module alone syncs it to the URL (?f=) and remembers the viewer's last
// choice in localStorage, so a cleared filter stays cleared after a reload (initialFilter in filter/core.js).
// The project scope (the state's projects, picked in the scope row: scope.js) rides its own URL key (?p=) and
// its own saved choice, so clearing the filter keeps the projects and every page and reload keeps both.
(() => {
  const C = globalThis.ChaosFilterCore;
  const url0 = new URLSearchParams(location.search);
  // Old links: ?tags=a,b&tagmode=any still work.
  const legacy = url0.get("tags") ? (url0.get("tagmode") === "any" ? `tag:${url0.get("tags")}` : url0.get("tags").split(",").map((t) => `tag:${t}`).join(" ")) : "";
  const SCOPE = "chaos.scope";
  const readScope = () => { try { const v = JSON.parse(localStorage.getItem(SCOPE) ?? "[]"); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
  const urlScope = url0.has("p") ? (url0.get("p") ?? "").split(",").filter(Boolean) : null;
  let state = C.parse(url0.get("f") ?? legacy);
  state = C.patch(state, { projects: urlScope ?? (state.projects.length ? state.projects : readScope()) });
  const fromUrl = url0.has("f") || !!legacy;
  const bare = (st) => C.serialize(C.patch(st, { projects: [] })); // the filter without the scope (?f=, the input)
  const subs = new Map(); // page → Set(fn)
  const last = new Map(); // source → latest FilterResult (the bar's status counts)
  const SAVED = "chaos.filter.choice";
  let def = null; // today's settings default, once fetched
  let chosen = false; // the viewer changed the filter (before the default arrived, it stays theirs)
  function readSaved() {
    try { const v = JSON.parse(localStorage.getItem(SAVED) ?? "null"); return v && typeof v.filter === "string" && typeof v.forDefault === "string" ? v : null; } catch { return null; }
  }
  function remember() {
    if (def == null) return; // written once the default is known
    try { localStorage.setItem(SAVED, JSON.stringify({ forDefault: def, filter: bare(state) })); } catch {}
  }

  const page = () => (typeof currentPage === "function" ? currentPage() ?? "board" : "board");

  function syncUrl() {
    const u = new URL(location.href);
    const q = bare(state);
    if (q) u.searchParams.set("f", q); else u.searchParams.delete("f");
    if (state.projects.length) u.searchParams.set("p", state.projects.join(",")); else u.searchParams.delete("p");
    u.searchParams.delete("tags");
    u.searchParams.delete("tagmode");
    history.replaceState(history.state, "", u);
  }

  /** The one way the viewer changes the state: a patch, or a whole filter string. The choice is remembered. */
  function setFilter(p) {
    chosen = true;
    if (replace(p)) remember();
  }

  /** The project scope: [] is every project. Remembered for this viewer, apart from the filter. */
  function setScope(ids) {
    if (replace({ projects: ids.map((x) => String(x).toLowerCase()) })) try { localStorage.setItem(SCOPE, JSON.stringify(state.projects)); } catch {}
  }

  function replace(p) {
    let next = typeof p === "string" ? C.parse(p) : C.patch(state, p);
    // A filter string without project: (typed, a link, the default, clear all) leaves the scope as it is.
    if (typeof p === "string" && !next.projects.length) next = C.patch(next, { projects: state.projects });
    else if (typeof p === "string") try { localStorage.setItem(SCOPE, JSON.stringify(next.projects)); } catch {}
    if (C.serialize(next) === C.serialize(state)) return false;
    state = next;
    syncUrl();
    renderBar();
    notify();
    return true;
  }
  function notify() { for (const [, fns] of subs) for (const fn of fns) try { fn(); } catch {} }

  /** Apply the filter to a page's rows through its adapter. */
  function view(source, rows) {
    const r = C.apply(C.ADAPTERS[source], rows, state);
    last.set(source, r);
    queueCounts();
    return r;
  }

  function subscribe(pg, fn) {
    (subs.get(pg) ?? subs.set(pg, new Set()).get(pg)).add(fn);
    return () => subs.get(pg)?.delete(fn);
  }

  const query = () => C.serialize(state);
  /** An href that adds to the current filter: { tag } or { status }. Clicking it sets the filter in place. */
  const link = (p) => {
    const next = C.patch(state, { ...(p.tag ? { tags: [...state.tags, p.tag] } : {}), ...(p.status ? { is: [...state.is, p.status] } : {}) });
    const u = new URL(location.href);
    const q = bare(next);
    if (q) u.searchParams.set("f", q); else u.searchParams.delete("f");
    return `${u.pathname}?${u.searchParams}`;
  };

  // Links made by Filter.link set the filter in place (no reload).
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[data-filter-link]");
    if (!a || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    e.stopPropagation();
    const to = new URL(a.href, location.href).searchParams;
    setFilter(to.get("f") ?? "");
    if (to.has("p")) setScope((to.get("p") ?? "").split(",").filter(Boolean));
  }, true);

  // ---- the FilterBar ----
  const STATUS = [["running", "▶"], ["queued", "⏸"], ["blocked", "⛔"], ["needs", "⚠"], ["unowned", "○"], ["done", "✓"]];
  const PSTATES = ["moving", "waiting", "denied", "idle", "paused", "exited", "limited"];
  const TIMES = [["", "any time"], ["1h", "last 1 h"], ["24h", "last 24 h"], ["7d", "last 7 days"], ["30d", "last 30 days"]];
  const RISKS = [["", "any risk"], ["any", "high risk"], ["none", "no risk"], ["push", "push"], ["merge", "merge"], ["delete", "delete"], ["credentials", "credentials"], ["publish", "publish"]];
  const board = () => (typeof S !== "undefined" ? S : null);

  function statusCounts() {
    const out = Object.fromEntries(STATUS.map(([k]) => [k, 0]));
    let any = false;
    for (const src of C.PAGES[page()] ?? []) {
      const r = last.get(src);
      if (!r || !C.ADAPTERS[src].fields.includes("is")) continue;
      any = true;
      for (const [k] of STATUS) out[k] += r.counts.status[k] ?? 0;
    }
    return any ? out : null;
  }

  let countsQueued = false;
  function queueCounts() {
    if (countsQueued) return;
    countsQueued = true;
    requestAnimationFrame(() => {
      countsQueued = false;
      const c = statusCounts();
      for (const el of document.querySelectorAll("#filterrow .fchip[data-status]")) el.querySelector("b").textContent = c ? String(c[el.dataset.status]) : "";
    });
  }

  function sel(label, options, value, onchange) {
    return h("label", { class: "fsel", title: label },
      h("select", { "data-op": "ui:filter", "aria-label": label, onchange: (e) => onchange(e.target.value) },
        ...options.map(([v, t]) => h("option", { value: v, ...(v === value ? { selected: true } : {}) }, t))));
  }

  /**
   * The bar shows only the filters the page takes: the fields of the adapters filter/core.js PAGES lists for it (a page
   * declares its filters there and nothing here). A page that takes none has no bar. Filters set on another page stay
   * set, unseen, and apply again there. Drawn once the router (nav.js) knows the page, so the first paint is final.
   */
  function renderBar() {
    const bar = document.getElementById("filterrow");
    const p = typeof currentPage === "function" ? currentPage() : null;
    if (!bar || !p) return;
    if (bar.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return queueCounts(); // don't rebuild under the cursor
    const applies = new Set(C.pageFields(p));
    const takes = (f) => applies.has(f);
    bar.hidden = !C.FIELDS.some((f) => f !== "project" && takes(f)); // the scope row says where projects apply
    if (bar.hidden) return bar.replaceChildren();
    const B = board();
    const known = (B?.tags ?? []).map((t) => t.name).filter((n) => !state.tags.includes(n));
    const panes = [...new Set([...(B?.focus ?? []), ...(B?.parked ?? []), B?.inbox].filter(Boolean).flatMap((t) => (t.panes ?? []).map((p) => p.name)).concat((B?.untagged ?? []).map((p) => p.name)))].sort();
    const counts = statusCounts();
    const pc = B?.paneCounts ?? {};
    const active = bare(state) !== "";
    bar.classList.toggle("empty", !active);
    bar.replaceChildren(...[
      takes("search") && h("input", { "data-op": "ui:filter", id: "filter-input", value: bare(state), placeholder: "filter: words · tag:a,b · is:needs · pane:x · project:x · since:24h", "aria-label": "Filter (shared by every page)",
        onkeydown: (e) => { if (e.key === "Enter") { e.target.blur(); setFilter(e.target.value); } else if (e.key === "Escape") { e.target.value = bare(state); e.target.blur(); } } }),
      takes("tags") && h("span", { class: "fgroup", title: "tags" },
        ...state.tags.map((t) => h("button", { "data-op": "ui:filter", class: "tag tf-chip", title: `remove #${t}`, onclick: () => setFilter({ tags: state.tags.filter((x) => x !== t) }) }, `#${t} ✕`)),
        ...state.notTags.map((t) => h("button", { "data-op": "ui:filter", class: "tag not tf-chip", title: `stop excluding #${t}`, onclick: () => setFilter({ notTags: state.notTags.filter((x) => x !== t) }) }, `-#${t} ✕`)),
        h("select", { "data-op": "ui:filter", "aria-label": "Add a tag", onchange: (e) => e.target.value && setFilter({ tags: [...state.tags, e.target.value] }) },
          h("option", { value: "" }, "+ tag"), ...known.map((n) => h("option", { value: n }, `#${n}`))),
        state.tags.length > 1 ? h("button", { "data-op": "ui:filter", class: "big tf-mode", title: "match all of the tags, or any of them", onclick: () => setFilter({ tagMode: state.tagMode === "all" ? "any" : "all" }) }, state.tagMode === "all" ? "all of" : "any of") : null),
      takes("is") && h("span", { class: "fgroup fstatus", role: "group", "aria-label": "Status" },
        ...STATUS.map(([k, ic]) => {
          const on = state.is.includes(k);
          return h("button", { "data-op": "ui:filter", "data-status": k, class: `fchip st-${k}${on ? " on" : ""}`, "aria-pressed": String(on), title: `is:${k}`,
            onclick: () => setFilter({ is: on ? state.is.filter((x) => x !== k) : [...state.is, k] }) },
            h("span", { "aria-hidden": "true" }, ic), ` ${k === "needs" ? "needs you" : k} `, h("b", {}, counts ? String(counts[k]) : ""));
        })),
      takes("pstate") && sel("Pane state", [["", "pane state ▾"], ...PSTATES.map((x) => [x, `${x}${pc[x] ? ` (${pc[x]})` : ""}`])], state.pstate[0] ?? "", (v) => setFilter({ pstate: v ? [v] : [] })),
      takes("pane") && sel("Pane", [["", "pane ▾"], ...panes.map((x) => [x, x]), ...(state.pane && !panes.includes(state.pane) ? [[state.pane, state.pane]] : [])], state.pane, (v) => setFilter({ pane: v })),
      takes("since") && sel("Time", TIMES, state.since, (v) => setFilter({ since: v })),
      takes("risk") && sel("Risk", RISKS, state.risk, (v) => setFilter({ risk: v })),
      active ? h("button", { "data-op": "ui:filter", class: "big fclear", title: "clear every filter, on every page", onclick: () => setFilter("") }, "clear all") : null,
    ].filter(Boolean));
  }

  /** The settings default, once. Without ?f= the page starts from the viewer's saved choice for it, else from it. */
  async function defaults() {
    try {
      const j = await (await fetch("/api/filter-defaults")).json();
      def = String(j.filter ?? "");
      // A default that names a closed focus is skipped by the server; say so once per tab.
      let told = false;
      try { told = sessionStorage.getItem("chaos:filter-dropped") === "1"; sessionStorage.setItem("chaos:filter-dropped", "1"); } catch {}
      if (j.dropped?.length && !told && typeof toast === "function") toast(`default filter: skipped ${j.dropped.map((d) => `tag:${d.tag}`).join(", ")} (focus closed); reset it in Settings`);
    } catch { return; }
    if (chosen) return remember();
    if (!fromUrl) replace(C.initialFilter({ url: null, saved: readSaved(), def }));
  }

  /** The project index arrived (scope.js): rows get their project facts, so every page renders again. */
  // The project index, read again every 30 s (scope.js): the pages redraw only when it changed, not on every read.
  let projectsSeen = null;
  function projectsLoaded(index) {
    const seen = JSON.stringify(index);
    if (seen === projectsSeen) return;
    projectsSeen = seen;
    C.useProjects(index); for (const src of last.keys()) last.delete(src); notify();
  }

  globalThis.Filter = Object.freeze({ setFilter, setScope, scope: () => state.projects, projectsLoaded, view, subscribe, query, link, state: () => state, renderBar });
  syncUrl();
  renderBar();
  defaults();
})();
