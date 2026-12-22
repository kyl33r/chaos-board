// Focus (page 2): the owner's major asks (items of kind goal) and how each step moves them forward.
// views.ts answers it (GET /api/goals, `chaos goals`): each goal's progress and its steps in order (done
// with evidence and date, then by run state: running, queued, blocked, needs you, unowned), each saying what it
// contributes. Steps are work items like any other: the shared Row, the shared status mark, and the shared
// filter ("steps" adapter: the Board's facts), so the status pills count and filter them as on the Board.
// The page's policy only shows done steps by default. Polls every 30 s. Two views (docs/work-items.md): List,
// one row per step under phase headers (the default with a tag filter), and Cards, one card per goal.
(() => {
  const POLL_MS = 30_000;
  const OPEN = ["approve", "trash", "submit", "open"];
  let root = null, timer = null, unsubscribe = null, data = { goals: [] }, loaded = false;
  let closing = null; // the "Close focus" panel open now: { goal, tag, preview, chosen: Map id → action, request? }
  let fromUrl = new URLSearchParams(location.search).get("close"); // ?close=<tag>[&request=N]: open that close once loaded
  const collapsed = new Set(); // phases the owner folded in the list view; kept across polls

  const day = (t) => new Date(t * 1000).toLocaleDateString([], { month: "short", day: "numeric" });

  async function load() {
    try { data = await (await fetch("/api/goals")).json(); loaded = true; } catch { toast("couldn't load the focus goals", "err"); }
    if (fromUrl) {
      const tag = fromUrl, req = (data.requests ?? []).find((r) => r.tag === tag && String(r.id) === new URLSearchParams(location.search).get("request"));
      fromUrl = null;
      if (req) review(req); else return openTag(tag);
    }
    render();
  }

  function step(s) {
    const ref = { kind: "item", id: s.id, rev: s.revision };
    const word = s.state === "needs" ? "needs you" : s.state;
    const meta = s.state === "done" ? `done ${day(s.done_at)}${s.evidence ? ` · ${s.evidence}` : ""}` : s.pane && s.state !== "unowned" ? `${word} · ${s.pane}` : word;
    return Row({
      ref, report: s.last_report, cls: `gstep s-${s.state}`, attrs: { "data-id": s.id },
      lead: Actions.statusMark(s.state),
      title: [h("span", { class: "muted" }, `#${s.id} `), s.link ? h("a", { "data-op": "open", href: s.link, target: "_blank", rel: "noreferrer" }, s.title) : s.title],
      brief: s.contributes ? h("span", { class: "gcontrib" }, s.contributes) : null,
      pills: [h("span", { class: `spill st-${s.state}`, title: meta }, meta), h("span", { class: "muted small" }, s.kind)],
      cta: s.state === "done" ? [] : Actions.buttons(ref, s.actions, OPEN, { compact: true, reason: false, pane: s.pane ?? undefined, kind: s.kind, after: load }),
    });
  }

  function goal(g, shown) {
    const pct = g.progress.total ? Math.round((100 * g.progress.done) / g.progress.total) : 0;
    return h("section", { class: "goal", "data-id": g.id },
      h("div", { class: "ghead opens", "data-ref": `item:${g.id}`, title: "details", onclick: (e) => { if (!e.target.closest("button, a, input")) openDetails({ kind: "item", id: g.id }); } },
        h("h3", {}, h("span", { class: "gid" }, `#${g.id} `), g.title),
        h("span", { class: "gcount", title: `${g.progress.done} of ${g.progress.total} steps done${g.dropped ? `; ${g.dropped} dropped` : ""}` },
          `${g.progress.done} of ${g.progress.total} done${g.dropped ? ` · ${g.dropped} dropped` : ""}`),
        g.status === "done" ? h("span", { class: "spill st-done" }, "goal done") : null,
        g.status === "open" && focusTag(g) ? h("button", { class: "fclose-btn", "data-op": "focus.close", onclick: () => openClose(g) }, "Close focus") : null),
      h("div", { class: "gbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct), "aria-label": `${g.title}: ${pct}% done` }, h("span", { style: `width:${pct}%` })),
      summary(g),
      closing?.goal === g.id ? closePanel() : null,
      g.note ? h("p", { class: "gnote" }, g.note) : null,
      shown.length ? h("div", { class: "items" }, shown.map(step)) : g.steps.length ? h("p", { class: "muted small" }, "No step matches the filters.") : h("p", { class: "muted small" }, `No steps yet: chaos item update <id> --parent ${g.id} --contributes "…"`));
  }

  // A goal's live counts (brief.ts goalSummary): worked out on every load, so they never go stale like a note.
  const summary = (g) => g.summary ? h("p", { class: "gsum", title: "open steps (with its phases' items), needs-you by pane, runs in flight" }, g.summary.text) : null;

  // Who is waiting on whom: every needs-you item grouped by pane, each with its exact line, so the owner
  // clears a whole pane in one visit.
  function waitingBlock() {
    const w = data.waiting ?? [];
    if (!w.length) return null;
    const n = w.reduce((k, p) => k + p.items.length, 0);
    return h("details", { class: "gwaiting", open: true },
      h("summary", {}, h("b", {}, `Waiting on you: ${n}`), h("span", { class: "muted" }, ` in ${w.length} pane${w.length === 1 ? "" : "s"}`)),
      ...w.map((p) => h("div", { class: "gwpane" },
        h("div", { class: "gwhead" }, h("b", {}, p.pane ?? "no pane"), h("span", { class: "muted" }, ` ${p.items.length}`)),
        ...p.items.map((i) => h("div", { class: "gwitem opens", "data-ref": `item:${i.id}`, title: i.title, onclick: (e) => { if (!e.target.closest("button, a, input")) openDetails({ kind: "item", id: i.id }); } },
          h("span", { class: "gid" }, `#${i.id} `), h("code", {}, i.line))))));
  }

  // ---- Close focus (focus-close.ts): the preview with every row's action already chosen; the owner changes
  // only the rows they disagree with, then one click applies. Nothing changes until Apply.
  // A goal's focus tag: the filter's tag when it carries it; else the tag that has phases (launch over web,
  // when other goals carry launch-p1…); else its first tag without a phase.
  function focusTag(g) {
    const tags = g.tags ?? [];
    const f = filterTags().find((t) => tags.includes(t));
    if (f) return f;
    const phased = (t) => data.goals.some((o) => (o.tags ?? []).some((x) => x.toLowerCase().startsWith(`${t.toLowerCase()}-p`) && /-p\d+$/i.test(x)));
    return tags.find((t) => !/-p\d+$/i.test(t) && phased(t)) ?? tags.find((t) => !/-p\d+$/i.test(t)) ?? tags[0] ?? null;
  }
  const ACTS = ["carry", "park", "close", "keep"];
  async function openClose(g) {
    const tag = focusTag(g);
    const r = await op("focus.close", { tag }, { refresh: false });
    if (!r.ok) return;
    closing = { goal: g.id, tag, preview: r.result.preview, chosen: new Map() };
    render();
  }
  // A fresh preview with no goal card under it (a request was out of date): shown with the requests.
  async function openTag(tag) {
    const r = await op("focus.close", { tag }, { refresh: false });
    if (r.ok) closing = { goal: null, tag, preview: r.result.preview, chosen: new Map() };
    render();
  }
  // An agent's request, its frozen preview opened for review: the caller's rows show as theirs.
  function review(req) { closing = { goal: null, tag: req.tag, preview: req.preview, chosen: new Map(), request: req.id }; render(); }
  function closePanel() {
    const p = closing.preview;
    const yours = [...closing.chosen].filter(([id, a]) => p.rows.find((r) => r.id === id)?.action !== a);
    const actOf = (r) => closing.chosen.get(r.id) ?? r.action;
    const row = (r) => {
      const mine = actOf(r) !== r.action;
      const sel = h("select", { "data-op": "focus.close", "aria-label": `#${r.id} action`, onchange: (e) => { closing.chosen.set(r.id, e.target.value); render(); } },
        ACTS.filter((a) => a !== "carry" || p.target).map((a) => h("option", { value: a }, a === "carry" ? `carry → ${p.target.title}` : a === "keep" && r.also.length ? `keep (also #${r.also.join(" #")})` : a)));
      sel.value = actOf(r); // the chosen action shows as the selection: the default, the caller's, or yours
      return h("div", { class: `fcrow${mine ? " yours" : ""}` }, h("span", { class: "gid" }, `#${r.id}`), sel,
        h("span", { class: "fcchoice muted small" }, mine ? "yours" : r.choice === "yours" && closing.request ? "caller's" : "default"), h("span", { class: "muted small" }, `${r.age_d}d`),
        h("span", { class: "fctitle" }, r.title, r.blocks.length ? h("span", { class: "muted small" }, ` · blocks #${r.blocks.join(" #")}`) : r.for ? h("span", { class: "muted small" }, ` · for: ${r.for}`) : null));
    };
    const groups = [["Needs you", p.rows.filter((r) => r.needs_you)], ["By pane", p.rows.filter((r) => !r.needs_you && r.owner)], ["No owner", p.rows.filter((r) => !r.needs_you && !r.owner)]];
    const blocked = p.runs.running.length > 0;
    const list = (ids) => ids.join(",");
    const apply = async () => {
      // A request reviewed without a change applies as asked; else every row that isn't its default is sent.
      const asAsked = closing.request && !yours.length;
      const args = asAsked ? { tag: closing.tag, request: closing.request, apply: true } : { tag: closing.tag, apply: true };
      const explicit = p.rows.filter((r) => actOf(r) !== r.action || r.choice !== "default");
      if (!asAsked) for (const a of ACTS) { const ids = explicit.filter((r) => actOf(r) === a).map((r) => r.id); if (ids.length) args[a] = list(ids); }
      const r = await op("focus.close", args);
      if (!r.ok) { if (asAsked && r.code === "conflict") openTag(closing.tag); return; }
      toast(r.result.applied.summary);
      closing = null;
      load();
    };
    return h("div", { class: "fclose" },
      h("p", {}, h("b", {}, `Close focus "${p.title}"`), h("span", { class: "muted" }, ` · every row has its action chosen; change only what you disagree with. ${p.done} done items stay done.`)),
      p.runs.running.map((x) => h("p", { class: "fcwarn" }, `Run ${x.id} on #${x.item} is running (${x.label}): it blocks the close.`)),
      p.runs.stale.map((x) => h("p", { class: "muted small" }, `Stale run ${x.id} on #${x.item} (${x.label}): a warning only.`)),
      ...groups.filter(([, rs]) => rs.length).map(([name, rs]) => h("div", { class: "fcgroup" }, h("div", { class: "fcghead" }, `${name} (${rs.length})`), rs.map(row))),
      h("p", { class: "muted small" }, `Goals closed with it: ${p.goals.map((g) => `#${g}`).join(" ")}`),
      h("div", { class: "fcbar" },
        h("button", { class: "primary", "data-op": "focus.close", disabled: blocked ? "" : null, onclick: apply }, yours.length ? `Apply (${yours.length} yours)` : closing.request ? "Apply as asked" : "Apply defaults"),
        h("button", { "data-op": "focus.close", onclick: () => { closing = null; render(); } }, "Cancel")));
  }
  // Agents' close requests (focus close request): one row each, applied by the owner here or on Needs You.
  const requestLines = () => {
    const reqs = data.requests ?? [];
    if (!reqs.length && !(closing && closing.goal === null)) return null;
    return h("div", { class: "freqs" }, reqs.map((q) => h("div", { class: "freq" },
      h("p", {}, h("b", {}, `Close ${q.title}: ${q.items} items, defaults pre-selected`),
        h("span", { class: "muted" }, ` · ${q.by} asks: ${q.reason}${q.expired ? " · expired: Apply shows a fresh preview" : ""}`), " ",
        h("button", { class: "primary", "data-op": "focus.close", onclick: async () => {
          const r = await op("focus.close", { tag: q.tag, request: q.id, apply: true });
          if (r.ok) { toast(r.result.applied.summary); closing = null; load(); } else if (r.code === "conflict") openTag(q.tag);
        } }, "Apply defaults"), " ",
        h("button", { "data-op": "focus.close", onclick: () => review(q) }, "Review")),
      closing?.request === q.id ? closePanel() : null)),
      closing && closing.goal === null && !closing.request ? closePanel() : null);
  };
  // Closed focuses: one line each, reopenable.
  const closedLines = () => (data.closed ?? []).length ? h("div", { class: "fclosed" }, data.closed.map((c) =>
    h("p", { class: "muted" }, c.summary, " ", h("button", { class: "link", "data-op": "focus.reopen", onclick: async () => { const r = await op("focus.reopen", { tag: c.tag }); if (r.ok) { toast(r.result.compact.split("\n")[0]); load(); } } }, "Reopen")))) : null;

  // The view: "list" (one row per step, under phase headers) or "cards" (one card per goal). ?view= wins;
  // with no ?view=, a tag filter opens the list and no tag filter opens the cards.
  const urlView = () => { const v = new URLSearchParams(location.search).get("view"); return v === "list" || v === "cards" ? v : null; };
  // The tags the filter keeps, read from its serialized query (pages never read the filter's state).
  const filterTags = () => [...Filter.query().matchAll(/(?:^|\s)tag:([^\s]+)/g)].flatMap((m) => m[1].split(","));
  const viewNow = () => urlView() ?? (filterTags().length ? "list" : "cards");
  function setView(v) {
    const u = new URL(location.href);
    u.searchParams.set("view", v);
    history.replaceState(history.state, "", u);
    render();
  }

  // A step's phase: its tag "<filter tag>-p<N>" (launch-p1 under tag:launch), or any "<tag>-p<N>" when no tag is set.
  function phaseOf(tags, bases) {
    for (const t of tags ?? []) {
      const m = /^(.+)-p(\d+)$/.exec(t);
      if (m && (!bases.length || bases.includes(m[1]))) return Number(m[2]);
    }
    return null;
  }

  function listRow(s, phase) {
    const row = step(s);
    const chips = h("span", { class: "fchips" },
      phase != null ? h("span", { class: "fphase" }, `P${phase}`) : null,
      s.needs_you && s.state !== "done" ? h("span", { class: "fneeds" }, "needs you") : null,
      h("span", { class: "fowner muted small" }, s.owner_pane || s.claimed_by || "no owner"));
    row.classList.add("frow");
    row.querySelector(".pills").prepend(chips);
    return row;
  }

  function listBody(visibleIds) {
    const bases = filterTags();
    const seen = new Set(), steps = [];
    for (const g of data.goals) for (const s of g.steps) if (visibleIds.has(s.id) && !seen.has(s.id)) { seen.add(s.id); steps.push(s); }
    const groups = new Map();
    for (const s of steps) { const p = phaseOf(s.tags, bases); if (!groups.has(p)) groups.set(p, []); groups.get(p).push(s); }
    const order = [...groups.keys()].sort((a, b) => (a == null) - (b == null) || a - b);
    // The goals that carry the tag but no phase (an umbrella goal) give the list its intro line.
    const intro = data.goals.filter((g) => g.status !== "done" && bases.length && bases.every((t) => g.tags?.includes(t)) && phaseOf(g.tags, bases) == null);
    const headGoal = (p) => data.goals.find((g) => phaseOf(g.tags, bases) === p);
    return [
      ...intro.map((g) => h("div", { class: "fintro opens", "data-ref": `item:${g.id}`, onclick: (e) => { if (!e.target.closest("button, a, input, select, .fclose")) openDetails({ kind: "item", id: g.id }); } },
        h("h3", {}, h("span", { class: "gid" }, `#${g.id} `), g.title,
          focusTag(g) ? h("button", { class: "fclose-btn", "data-op": "focus.close", onclick: () => openClose(g) }, "Close focus") : null),
        summary(g), closing?.goal === g.id ? closePanel() : null, g.note ? h("p", { class: "gnote" }, g.note) : null)),
      ...order.map((p) => {
        const rows = groups.get(p).slice().sort((a, b) => (a.state === "done") - (b.state === "done"));
        const g = headGoal(p);
        const done = rows.filter((s) => s.state === "done").length;
        const key = p == null ? "" : String(p);
        return h("details", { class: "fphase-group", open: !collapsed.has(key), "data-phase": key, ontoggle: (e) => { if (e.target.open) collapsed.delete(key); else collapsed.add(key); } },
          h("summary", { class: "fphase-head" },
            h("b", {}, p == null ? "Other steps" : `P${p}`),
            g ? h("span", {}, ` · ${g.title.replace(/^.*?P\d+:\s*/, "")} `, h("span", { class: "gid" }, `#${g.id}`)) : null,
            h("span", { class: "gcount" }, ` ${done} of ${rows.length} done`)),
          g?.note ? h("p", { class: "gnote" }, g.note) : null,
          h("div", { class: "items" }, rows.map((s) => listRow(s, p))));
      }),
    ];
  }

  function render() {
    if (!root) return;
    // The filter applies to the steps (the same facts and status pills as the Board); a goal shows while
    // any of its steps does, or while it has none yet.
    const ids = new Set(Filter.view("steps", data.goals.flatMap((g) => g.steps)).visible);
    const shown = data.goals.map((g) => [g, g.steps.filter((s) => ids.has(s.id))]).filter(([g, st]) => st.length || !g.steps.length);
    const view = viewNow();
    const toggle = h("span", { class: "fview" }, ["list", "cards"].map((v) =>
      h("button", { "data-op": "goals", class: v === view ? "on" : "", "data-view": v, "aria-pressed": String(v === view), onclick: () => setView(v) }, v === "list" ? "List" : "Cards")));
    const head = h("div", { class: "sect-head" }, h("h2", {}, "Focus ", h("span", { class: "muted" }, "your major asks, and the steps getting each one there")), toggle);
    const empty = h("div", { class: "muted pad gempty" }, !loaded ? "Loading…" : data.goals.length ? "Nothing matches the filters." :
      h("p", {}, "No goals yet. Make one: ", h("code", {}, 'chaos item add Work "Ship the beta" --kind goal'), ", then attach its steps: ", h("code", {}, 'chaos item update <id> --parent <goal> --contributes "what it adds"')));
    const body = !shown.length ? empty : view === "list" ? listBody(ids) : shown.map(([g, st]) => goal(g, st));
    root.replaceChildren(h("section", { class: `goals view-${view}` }, head, waitingBlock(), requestLines(), ...[].concat(body), closedLines()));
  }

  (globalThis.Pages ??= {}).goals = {
    mount(el) {
      root = el;
      render();
      load();
      timer = setInterval(load, POLL_MS);
      unsubscribe = Filter.subscribe("goals", render);
    },
    reload: () => load(),
    unmount() { clearInterval(timer); unsubscribe?.(); root = null; },
  };
})();
