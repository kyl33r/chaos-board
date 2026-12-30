// The filter module's implementation (types: filter/types.ts). Pure and shared: the browser loads it as
// /filter/core.js, Bun imports it through filter/index.ts. It owns the model, the one parser/serializer
// (URL, settings defaults, CLI flags), the one matcher, and every page's adapter. Nothing else filters.
(() => {
  const FIELDS = ["search", "is", "tags", "pane", "pstate", "since", "risk", "project"];
  const STATUSES = ["running", "queued", "blocked", "needs", "unowned", "parked", "done"];
  const freeze = (s) => Object.freeze({ ...s, is: Object.freeze([...s.is]), tags: Object.freeze([...s.tags]), notTags: Object.freeze([...s.notTags]), pstate: Object.freeze([...s.pstate]), projects: Object.freeze([...(s.projects ?? [])]) });
  const EMPTY = freeze({ search: "", is: [], tags: [], tagMode: "all", notTags: [], pane: "", pstate: [], since: "", risk: "", projects: [] });
  const uniq = (xs) => [...new Set(xs.map((x) => String(x).trim()).filter(Boolean))];

  /** The one parser: a filter string (URL ?f=, settings default, CLI --filter) → FilterState. */
  function parse(raw) {
    const s = { search: [], is: [], tags: [], anyTags: false, notTags: [], pane: "", pstate: [], since: "", risk: "", projects: [] };
    let tagTokens = 0;
    for (const tok of String(raw ?? "").match(/-?[a-z]+:"[^"]*"|\S+/gi) ?? []) {
      const m = /^(-?)(is|tag|pane|pstate|ostate|since|risk|project):(?:"([^"]*)"|(\S*))$/i.exec(tok);
      if (!m) { s.search.push(tok); continue; }
      const [, neg, k0, quoted, bare] = m;
      const k = k0.toLowerCase(), v = (quoted ?? bare ?? "").toLowerCase();
      const list = v.split(",").map((x) => x.replace(/^#/, "")).filter(Boolean);
      if (k === "tag") {
        if (neg) s.notTags.push(...list);
        else { tagTokens++; if (list.length > 1) s.anyTags = true; s.tags.push(...list); }
      } else if (k === "is") s.is.push(...list.filter((x) => STATUSES.includes(x)));
      else if (k === "pstate" || k === "ostate") s.pstate.push(...list);
      else if (k === "pane") s.pane = v;
      else if (k === "since") s.since = v;
      else if (k === "risk") s.risk = v;
      else if (k === "project" && !neg) s.projects.push(...list);
    }
    return freeze({
      search: s.search.join(" "), is: uniq(s.is), tags: uniq(s.tags), tagMode: s.anyTags || (tagTokens === 1 && s.tags.length > 1) ? "any" : "all",
      notTags: uniq(s.notTags), pane: s.pane, pstate: uniq(s.pstate), since: s.since, risk: s.risk, projects: uniq(s.projects),
    });
  }

  /** The one serializer: FilterState → the canonical filter string (parse(serialize(s)) equals s). */
  function serialize(st) {
    const q = (v) => (/\s/.test(v) ? `"${v}"` : v);
    const out = [];
    if (st.projects?.length) out.push(`project:${st.projects.join(",")}`);
    if (st.is.length) out.push(`is:${st.is.join(",")}`);
    if (st.tags.length) out.push(...(st.tagMode === "any" && st.tags.length > 1 ? [`tag:${st.tags.join(",")}`] : st.tags.map((t) => `tag:${t}`)));
    out.push(...st.notTags.map((t) => `-tag:${t}`));
    if (st.pane) out.push(`pane:${q(st.pane)}`);
    if (st.pstate.length) out.push(`pstate:${st.pstate.join(",")}`);
    if (st.since) out.push(`since:${st.since}`);
    if (st.risk) out.push(`risk:${st.risk}`);
    if (st.search) out.push(st.search);
    return out.join(" ");
  }

  /** A new state with some fields changed (the only way state changes). */
  function patch(st, p) {
    const next = { ...st, ...p };
    for (const k of ["is", "tags", "notTags", "pstate", "projects"]) next[k] = uniq(next[k] ?? []);
    if (!["all", "any"].includes(next.tagMode)) next.tagMode = "all";
    for (const k of ["search", "pane", "since", "risk"]) next[k] = String(next[k] ?? "").trim();
    return freeze(next);
  }

  /**
   * The filter a page starts with. `url`: the ?f= value, or null when the URL has none (a shareable link
   * wins). `saved`: the viewer's last choice, { forDefault, filter }, or null. `def`: today's settings
   * default. A saved choice, even an empty one, beats the default it was made under; a changed default
   * applies again.
   */
  function initialFilter({ url, saved, def }) {
    if (url != null) return String(url);
    if (saved && typeof saved.filter === "string" && saved.forDefault === def) return saved.filter;
    return String(def ?? "");
  }

  /** CLI flags → FilterState: --filter "<grammar>" plus the per-field flags, through the same parser. */
  function fromFlags(a = {}) {
    const arr = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]).flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);
    let st = parse(a.filter ?? "");
    const tags = arr(a.tag);
    if (tags.length) st = patch(st, { tags: [...st.tags, ...tags], tagMode: a.tag_mode === "any" || a.any ? "any" : a.tag_mode === "all" ? "all" : st.tagMode });
    else if (a.tag_mode === "any" || a.any) st = patch(st, { tagMode: "any" });
    const is = [...arr(a.status), ...arr(a.is)].filter((x) => STATUSES.includes(x));
    if (is.length) st = patch(st, { is: [...st.is, ...is] });
    const ps = [...arr(a.pane_state), ...arr(a.owner_state)];
    if (ps.length) st = patch(st, { pstate: [...st.pstate, ...ps] });
    const projects = arr(a.project);
    if (projects.length) st = patch(st, { projects: [...st.projects, ...projects.map((x) => x.toLowerCase())] });
    for (const k of ["pane", "since", "risk"]) if (a[k] != null && a[k] !== "") st = patch(st, { [k]: String(a[k]).toLowerCase() });
    if (a.text) st = patch(st, { search: [st.search, a.text].filter(Boolean).join(" ") });
    return st;
  }

  /** "30m", "24h", "7d" → seconds (0 = no window). */
  function windowSeconds(v) {
    const m = /^(\d+)\s*([mhd])$/.exec(String(v ?? "").trim());
    return m ? Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2]] : 0;
  }

  function fuzzy(q, s) {
    s = s.toLowerCase();
    if (s.includes(q)) return true;
    let i = 0;
    for (const c of q) { i = s.indexOf(c, i); if (i < 0) return false; i++; }
    return true;
  }

  /** Does one row's facts pass one field? Undefined facts never exclude. */
  function passes(field, x, st, now, hide) {
    switch (field) {
      case "search": return !st.search || st.search.toLowerCase().split(/\s+/).filter(Boolean).every((w) => fuzzy(w, x.text ?? ""));
      case "is": return x.status === undefined || (st.is.length ? st.is.includes(x.status) || (st.is.includes("needs") && x.needs === true) : !(hide ?? ["done"]).includes(x.status));
      case "tags": {
        if (x.tags === undefined) return true;
        if (st.notTags.some((t) => x.tags.includes(t))) return false;
        if (!st.tags.length) return true;
        return st.tagMode === "any" ? st.tags.some((t) => x.tags.includes(t)) : st.tags.every((t) => x.tags.includes(t));
      }
      case "pane": return !st.pane || x.pane === undefined || (x.pane ?? "").toLowerCase().includes(st.pane);
      case "pstate": return !st.pstate.length || x.paneState === undefined || st.pstate.some((p) => x.paneState.includes(p));
      case "since": { const w = windowSeconds(st.since); return !w || x.time === undefined || x.time >= now - w; }
      case "project": return !st.projects?.length || x.projects === undefined || st.projects.some((p) => x.projects.includes(p));
      case "risk": return !st.risk || x.risk === undefined || (st.risk === "any" ? x.risk.length > 0 : st.risk === "none" ? x.risk.length === 0 : x.risk.includes(st.risk));
    }
    return true;
  }

  /** The one matcher: rows → which are visible, the status counts (under every other filter), what applies. */
  function apply(adapter, rows, st, now = Math.floor(Date.now() / 1000)) {
    projectWanted = !!st.projects?.length;
    try { return match(adapter, rows, st, now); } finally { projectWanted = false; }
  }
  function match(adapter, rows, st, now) {
    const fields = adapter.fields;
    const status = Object.fromEntries(STATUSES.map((k) => [k, 0]));
    const visible = [];
    for (const row of rows) {
      const x = adapter.facts(row);
      const others = fields.every((f) => f === "is" || passes(f, x, st, now));
      if (others && x.status) { status[x.status]++; if (x.needs && x.status !== "needs") status.needs++; }
      if (others && (!fields.includes("is") || passes("is", x, st, now, adapter.hide))) visible.push(x.id);
    }
    return { visible, counts: { status, total: rows.length, visible: visible.length }, applies: Object.fromEntries(FIELDS.map((f) => [f, fields.includes(f)])) };
  }

  // ---- adapters: one per kind of row; facts only. Rows are the API's JSON shapes (the same on the server
  // and in the browser), enriched server-side with pane_tags / pane_states where a row has a pane. ----
  const lc = (v) => (v == null ? "" : String(v));
  // Projects (projects.ts): which projects an item, a pane or a ledger row's project name belongs to. The browser
  // sets the index from /api/projects, the server per command (lazily); until then project facts are undefined,
  // so the project field excludes nothing.
  // A lazy source (a function: the server's, per request) is read only while a filter with project: applies, so a
  // read without one never builds the index.
  let projectSource = null, projectIx = null, projectWanted = false;
  function useProjects(src) { projectSource = src; projectIx = null; }
  const ix = () => {
    if (projectIx == null && typeof projectSource === "function" && !projectWanted) return null;
    return (projectIx ??= typeof projectSource === "function" ? projectSource() : projectSource);
  };
  const P = {
    item: (id) => ix()?.items?.[String(id)] ?? [],
    pane: (name) => (name ? ix()?.panes?.[name] ?? [] : []),
    name: (n) => { const p = n ? ix()?.names?.[String(n).trim().toLowerCase()] : null; return p ? [p] : []; },
  };
  /** A row's projects: the union of what its item, pane and project name say (undefined before the index loads). */
  const projectsOf = ({ item, pane, name, items } = {}) => {
    if (!ix()) return undefined;
    const out = new Set([...(item != null ? P.item(item) : []), ...(items ?? []).flatMap(P.item), ...P.name(name)]);
    if (!out.size) for (const p of P.pane(pane)) out.add(p); // a pane speaks for a row only when nothing closer does
    return [...out];
  };
  // A work item's facts, the same on every page that shows work items (Board rows, Focus steps): its run
  // state is its status, so the status pills count and filter it the same way everywhere.
  const itemFacts = (i) => ({ id: i.id, text: `${i.title} ${lc(i.meta ?? i.note)} ${lc(i.contributes)} ${lc(i.goal_title)} ${lc(i.claimed_by ?? i.owner_pane ?? i.owner)} ${(i.tags ?? []).join(" ")}`,
    status: i.run_state ?? "unowned", needs: !!i.needs_you, tags: i.tags ?? [], pane: i.claimed_by || i.owner_pane || i.owner || i.pane || "", paneState: i.owner_states ?? i.pane_states ?? [], time: i.updated_at,
    projects: projectsOf({ item: i.id, pane: i.claimed_by || i.owner_pane || i.owner || i.pane }) });
  // `hide`: what a page leaves out until a status pill asks for it (the page's policy; default: done).
  const ADAPTERS = {
    board: { page: "board", source: "board items", fields: ["search", "is", "tags", "pane", "pstate", "since", "project"], facts: itemFacts },
    steps: { page: "goals", source: "goal steps", fields: ["search", "is", "tags", "pane", "pstate", "since", "project"], hide: [], facts: itemFacts },
    panes: { page: "board", source: "board panes", fields: ["search", "tags", "pane", "pstate", "project"],
      facts: (p) => ({ id: p.name, text: `${p.name} ${lc(p.table)} ${(p.tags ?? []).join(" ")}`, tags: p.pane_tags ?? p.tags ?? [], pane: p.name, paneState: p.states ?? [], projects: projectsOf({ pane: p.name }) }) },
    needs: { page: "approvals", source: "your choices", fields: ["search", "is", "tags", "pane", "pstate", "since", "risk", "project"],
      facts: (r) => ({ id: r.key ?? r.id ?? `pane:${r.pane}`, text: `${r.title} ${lc(r.brief)} ${lc(r.pane)} ${lc(r.table)} ${(r.tags ?? []).join(" ")}`, status: r.status ?? "needs", needs: true,
        tags: r.source === "pane" ? r.pane_tags ?? [] : r.tags ?? [], pane: r.pane ?? r.closed_owner ?? "", paneState: r.pane_states ?? [], time: r.updated_at, risk: [],
        projects: projectsOf({ item: typeof r.id === "number" ? r.id : null, pane: r.pane ?? r.closed_owner, name: r.project ?? r.decision?.project }) }) },
    denials: { page: "approvals", source: "denied calls", fields: ["search", "tags", "pane", "pstate", "since", "risk", "project"],
      facts: (d) => ({ id: d.id, text: `${d.tool} ${lc(d.input?.command ?? d.input?.path ?? d.input?.args)} ${lc(d.reason)} ${lc(d.pane)}`,
        tags: d.pane_tags ?? [], pane: d.pane ?? "", paneState: d.pane_states ?? [], time: d.at, risk: d.risk ?? [], projects: projectsOf({ pane: d.pane }) }) },
    stats: { page: "stats", source: "token usage", fields: ["is", "tags", "pane", "pstate", "since", "project"],
      facts: (r) => r.kind === "table" ? { id: `t:${r.name}`, text: r.name }
        : r.kind === "project" ? { id: `j:${r.name}`, text: r.name, projects: r.project ? [r.project] : [] }
        : r.kind === "item" ? { id: `i:${r.id}`, text: r.name, status: r.run_state ?? undefined, tags: r.tags ?? [], pane: r.owner ?? "", paneState: r.pane_states ?? [], projects: projectsOf({ item: r.id, pane: r.owner }) }
        : { id: `p:${r.pane ?? r.name}:${r.at ?? ""}`, text: r.pane ?? r.name, tags: r.pane_tags ?? [], pane: r.pane ?? r.name, paneState: r.pane_states ?? [], projects: projectsOf({ pane: r.pane ?? r.name }) } },
    schedules: { page: "schedules", source: "schedules", fields: ["search", "pane", "since", "project"],
      facts: (s) => ({ id: s.key, text: `${s.name} ${lc(s.where)} ${lc(s.words)} ${lc(s.note)} ${lc(s.owner)} ${s.source}`, pane: s.owner ?? "", time: s.last_at ?? s.next_at ?? undefined, projects: projectsOf({ pane: s.owner }) }) },
    compute: { page: "compute", source: "running jobs", fields: ["tags", "pane", "pstate", "since", "project"],
      facts: (j) => ({ id: j.id, text: `${lc(j.repo)} ${lc(j.check)} ${lc(j.label)} ${lc(j.pane)}`, tags: j.pane_tags ?? [], pane: j.pane ?? "", paneState: j.pane_states ?? [], time: j.started_at, projects: projectsOf({ item: j.item, items: j.items, pane: j.pane }) }) },
    // Jobs and the Ledger keep their own filters; the project scope narrows them too.
    jobs: { page: "jobs", source: "jobs and runs", fields: ["project"],
      facts: (j) => ({ id: j.id, text: `${lc(j.what ?? j.label)} ${lc(j.pane)}`, projects: projectsOf({ item: j.item, items: j.items, pane: j.pane }) }) },
    ledger: { page: "approvals", source: "ledger rows", fields: ["project"],
      facts: (r) => ({ id: r.id, text: `${lc(r.title)} ${lc(r.project)}`, projects: r.project === "all" ? undefined : projectsOf({ name: r.project, items: r.links }) }) },
  };

  /** Which adapters each page renders; a page with none shows that filters don't apply there. */
  const PAGES = { board: ["board", "panes"], approvals: ["needs", "denials", "ledger"], stats: ["stats"], compute: ["compute"], fleet: [], jobs: ["jobs"], schedules: ["schedules"], goals: ["steps"], move: [], secrets: [], settings: [], map: [], canvas: [] }; // jobs: its own filters (state, class, machine, pane); the scope narrows it
  const pageFields = (page) => FIELDS.filter((f) => (PAGES[page] ?? []).some((a) => ADAPTERS[a].fields.includes(f)));

  globalThis.ChaosFilterCore = { FIELDS, STATUSES, EMPTY, parse, serialize, patch, fromFlags, initialFilter, apply, windowSeconds, ADAPTERS, PAGES, pageFields, useProjects, projectsOf };
})();
