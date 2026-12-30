// The Board's glance (docs/board-glance.md): every subpage as one card at the top of the Board page, so the work in
// flight reads in one look. Row 1 the compute attention line; row 2 Your moves | Running now; row 3 Goals; row 4 the
// tiles (Spend, Schedules, Review, Health, Panes); the table cards follow. Each card is the one frame (Glance.widget):
// a headline, at most three one-line rows, numbers first, and one line when empty. A click anywhere on a card opens its
// own view (/work/board/<card>, public/cardviews.js); a row opens its own page, or a popover when a page would be too
// much. Cards read the data their pages already serve (no new endpoint, no server loop) at a slow pace, only while the
// Board is on screen; GlanceCore (public/glance-core.js) holds the pure folding. The project scope applies to every row.
(() => {
  const root = document.getElementById("glance");
  if (!root) return;
  const C = globalThis.GlanceCore;
  const ROUTE_NOW = Route.parse(location.pathname, location.search) ?? { view: "board", params: {} };
  const D = {}; // source → its last answer
  const at = {}; // source → when it was read (ms)
  // Each source and how often the glance read it on its own. The server's overview (snapshot.ts OVERVIEW_SOURCES)
  // serves the same keys from one answer; a key it does not list is still read here, at this pace.
  const SOURCES = {
    compute: { url: "/api/compute?glance=1", every: 30_000 },
    runs: { url: "/api/runs?glance=1", every: 30_000 },
    failed: { url: "/api/runs?glance=1&state=failed", every: 60_000 },
    active: { url: "/api/decisions/active", every: 30_000 },
    goals: { url: "/api/goals", every: 60_000 },
    schedules: { url: "/api/schedules", every: 300_000 },
    review: { url: "/api/decisions/review", every: 60_000 },
    selfgrants: { url: "/api/grants/self", every: 60_000 },
    grants: { url: "/api/grants", every: 300_000 },
    secrets: { url: "/api/secrets", every: 300_000 },
    health: { url: "/api/health", every: 60_000 },
    spend: { url: "/api/stats?by=item&since=24h", every: 300_000 },
    spend7: { url: "/api/stats?by=item&since=7d", every: 300_000 },
    spendProj: { url: "/api/stats?by=project&since=7d", every: 300_000, only: "spend" }, // the Spend view's per-project table
  };
  // The Panes tile calls `chaos panes audit` only on a board whose registry has it (/api/ops says so).
  const PANES_AUDIT = "panes.audit";
  let hasPanesAudit = null;

  const age = (s) => (s == null ? "–" : s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
  const tok = (n) => (n == null ? "–" : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}K`);
  const usd = (x) => (x == null ? "$–" : `$${x < 10 ? x.toFixed(2) : Math.round(x)}`);
  const inScope = (facts) => globalThis.Projects?.inScope(facts) ?? true;
  const midnight = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return Math.floor(d / 1000); };
  const copy = (line, what) => navigator.clipboard?.writeText(line).then(() => toast(`copied: ${line}${what ? ` (${what})` : ""}`), () => toast("couldn't copy", "err"));
  const pref = (k) => { try { return localStorage.getItem(k); } catch { return null; } }; // per-viewer display choices
  const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const onBoard = () => (typeof currentPage !== "function" || currentPage() === "board") && document.visibilityState !== "hidden";
  const viewHref = (v) => Route.href(v, {});
  const top = (xs, k) => ({ shown: xs.slice(0, k), more: Math.max(0, xs.length - k) });
  const ROWS = 3; // rows a card shows on the overview; the rest are in its view

  // ---- the popover: the detail of a small thing (a machine alert, a stat), with a link to its page ----
  let pop = null;
  function closePopover() { pop?.remove(); pop = null; removeEventListener("mousedown", awayPop, true); }
  function awayPop(e) { if (pop && !pop.contains(e.target)) closePopover(); }
  /** o: { title, state, facts: [[label, value]], text, link: {href, label, op} }. Esc or a click elsewhere closes it. */
  function popover(anchor, o) {
    closePopover();
    pop = h("div", { class: "gpop", role: "dialog", "aria-label": o.title, tabindex: "-1" },
      h("div", { class: "gpophead" }, o.state ? h("span", { class: `gdot s-${o.state}` }) : null, h("b", {}, o.title),
        h("button", { type: "button", class: "gpopx", "data-op": "ui:close", "aria-label": "close", onclick: closePopover }, "✕")),
      o.text ? h("p", { class: "gpoptext" }, o.text) : null,
      o.facts?.length ? h("dl", { class: "gpopfacts" }, ...o.facts.filter(Boolean).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])) : null,
      o.link ? h("a", { "data-op": o.link.op ?? "focus", class: "gpoplink", href: o.link.href }, `${o.link.label} ›`) : null);
    const b = anchor.getBoundingClientRect();
    pop.style.cssText = `top:${b.bottom + scrollY + 4}px;left:${Math.max(8, Math.min(b.left + scrollX, innerWidth - 340))}px`;
    document.body.append(pop);
    pop.focus();
    pop.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closePopover(); anchor.focus?.(); } });
    setTimeout(() => addEventListener("mousedown", awayPop, true));
  }

  // ---- the one frame ----
  /**
   * A card: { id, view (its own view's route name), title, headline, state (green|amber|red), rows (Nodes), more (rows
   * left out), empty (the one line it shows with no rows), body (a Node instead of rows), sub (a muted line), tools (small
   * controls at the head's end), op (the data-op of its links), cls }. A click anywhere on it that isn't a link or a
   * button opens its view; so does Enter when it has focus (j/k move between cards).
   */
  function widget(o) {
    const href = o.view ? viewHref(o.view) : o.href;
    const empty = !o.body && !(o.rows ?? []).length;
    const title = h("a", { "data-op": o.op ?? "focus", class: "gwtitle", href, title: `open ${o.title}` }, o.title);
    const card = (cls, ...kids) => h("section", { class: `gw gw-${o.id}${cls}${o.cls ? ` ${o.cls}` : ""}`, "data-widget": o.id, "data-card": href, tabindex: "0", "aria-label": `${o.title}: ${o.headline ?? o.empty ?? ""}`,
      onclick: (e) => { if (!e.target.closest("a, button, input, select, summary, .gpop")) location.href = href; } }, ...kids);
    if (empty) return card(" gw-empty", o.state ? h("span", { class: `gdot s-${o.state}`, role: "img", "aria-label": o.state }) : null, title, h("span", { class: "muted gwone" }, o.empty ?? "nothing"), h("span", { class: "spacer" }), o.tools ?? null);
    const head = h("div", { class: "gwhead" }, o.state ? h("span", { class: `gdot s-${o.state}`, role: "img", "aria-label": o.state }) : null, title,
      o.headline ? h("span", { class: "gwheadline" }, o.headline) : null, h("span", { class: "spacer" }), o.tools ?? null);
    return card(o.state ? ` s-${o.state}` : "", head,
      o.sub ? h("div", { class: "gwsub muted" }, o.sub) : null,
      o.body ?? h("ol", { class: "gwrows" }, ...o.rows),
      o.more ? h("a", { "data-op": o.op ?? "focus", class: "gwmore", href }, `+${o.more} more`) : null);
  }
  /** A row: its number, its state dot, the text (its own page, or a popover via onclick), muted facts, small actions. One line. */
  function row(o) {
    return h("li", { class: `gwrow${o.state ? ` s-${o.state}` : ""}`, ...(o.n != null ? { value: String(o.n) } : {}), title: o.title ?? null },
      o.n != null ? h("span", { class: "gwn" }, String(o.n)) : null,
      o.state ? h("span", { class: `gdot s-${o.state}`, role: "img", "aria-label": o.state }) : null,
      o.href || o.onclick ? h("a", { "data-op": o.op ?? "focus", class: "gwtext", href: o.href ?? "#", onclick: o.onclick ? (e) => { e.preventDefault(); o.onclick(e.currentTarget); } : null }, o.text) : h("span", { class: "gwtext" }, o.text),
      o.meta?.length ? h("span", { class: "gwmeta muted" }, o.meta.filter(Boolean).join(" · ")) : null,
      o.acts ?? null);
  }

  // ---- row 1: compute, as what needs attention across every machine ----
  const machinesOf = () => (D.compute ? Machines.merge(D.compute, D.runs) : null);
  function computeCard(ms) {
    if (!ms) return widget({ id: "compute", view: "compute", op: "compute", title: "Compute", empty: "reading machines…" });
    const cards = C.strip(ms), alerts = C.attention(cards);
    const ok = cards.filter((c) => c.state === "green").length, bad = new Set(alerts.map((a) => a.key)).size;
    const byKey = new Map(cards.map((c) => [c.key, c]));
    const worst = C.worst(cards.map((c) => c.state));
    const okLine = h("span", { class: "gwmeta muted" }, `${ok} ok`);
    if (!alerts.length) return widget({ id: "compute", view: "compute", op: "compute", title: "Compute", state: "green", empty: `${cards.length} machine${cards.length === 1 ? "" : "s"} ok` });
    // One line: each alert as a chip, worst first; a chip opens the machine's detail in a popover.
    return h("section", { class: `gw gw-compute s-${worst}`, "data-widget": "compute", "data-card": viewHref("compute"), tabindex: "0", "aria-label": `Compute: ${bad} of ${cards.length} machines need a look`,
      onclick: (e) => { if (!e.target.closest("a, button, .gpop")) location.href = viewHref("compute"); } },
      h("span", { class: `gdot s-${worst}` }),
      h("a", { "data-op": "compute", class: "gwtitle", href: viewHref("compute") }, "Compute"),
      h("span", { class: "gwheadline" }, `${bad} of ${cards.length} need a look`),
      h("span", { class: "gattn" }, ...alerts.slice(0, 4).map((a) => h("button", { "data-op": "compute", type: "button", class: `gachip s-${a.state}`, title: a.why,
        onclick: (e) => { e.stopPropagation(); machinePopover(e.currentTarget, byKey.get(a.key)); } }, h("b", {}, a.name), " ", a.short))),
      alerts.length > 4 ? h("a", { "data-op": "compute", class: "gwmore", href: viewHref("compute") }, `+${alerts.length - 4}`) : null,
      okLine);
  }
  function machinePopover(anchor, c) {
    popover(anchor, { title: `${c.name}${c.here ? " (this machine)" : ""}`, state: c.state,
      facts: [...C.cardFacts(c).map(([k, v]) => [k, v]), ...c.alerts.map((a) => [a.state === "red" ? "act now" : "look soon", a.why])],
      link: { href: `/fleet/resources?m=${encodeURIComponent(c.key)}`, label: "open on Resources", op: "compute" } });
  }

  // ---- row 2: Your moves | Running now ----
  /** A move's own page when this board has one (route move {id}); until then its row on Focus. */
  const moveHref = (m) => (globalThis.Moves?.hasPage ? Route.href("move", { id: m.ids?.[0] ?? m.id }) : `/work/goals#move-${m.n}`);
  function moves() {
    if (globalThis.Moves?.data) { // the Your-moves list (public/moves.js, /api/moves): each row opens that move's page
      const ms = Moves.data.moves ?? [];
      const { shown, more } = top(ms, ROWS);
      return widget({ id: "moves", view: "moves", op: "goals", title: "Your moves", headline: `${ms.length} move${ms.length === 1 ? "" : "s"}`, state: ms.length ? "red" : "green",
        more, empty: "nothing waits on you",
        rows: shown.map((m) => row({ n: m.n, text: m.title, href: moveHref(m), op: "goals", title: m.text,
          meta: [m.cost_word, m.unblocks_n ? `unblocks ${m.unblocks_n}` : null] })) });
    }
    if (!S) return widget({ id: "moves", view: "moves", op: "goals", title: "Your moves", empty: "reading the board…" });
    const { moves: list, older } = movesData();
    const { shown, more } = top(list, ROWS);
    return widget({ id: "moves", view: "moves", op: "goals", title: "Your moves", headline: `${list.length} move${list.length === 1 ? "" : "s"}${older.length ? ` · ${older.length} older` : ""}`, state: list.length ? "red" : older.length ? "amber" : "green",
      more, empty: "nothing waits on you",
      rows: shown.map((m) => row({ n: m.n, text: m.title, href: Route.href("item", { id: m.id }), op: "show", title: m.ask || m.title })) });
  }
  function movesData() {
    const all = S ? [...S.focus, ...S.parked, S.inbox].flatMap((t) => t.items.map((i) => ({ ...i, table: t.name }))) : [];
    return C.movesFallback(all.filter((i) => inScope({ item: i.id, pane: i.owner_pane })));
  }
  function hereKey() { return D.compute?.here ? String(D.compute.here).toLowerCase() : ""; }
  function runningData(ms) {
    const runs = (D.runs?.runs ?? []).filter((r) => inScope({ item: r.item, pane: r.pane }));
    const active = (D.active?.rows ?? []).filter((a) => inScope({ item: a.links?.[0], pane: a.by }));
    return C.running(runs, active, { key: machineKey(ms), here: hereKey() });
  }
  /** Where a running row opens: its item's page, else the run record (a run or job) or the Ledger (an agent). */
  const runHref = (r) => (r.item ? Route.href("item", { id: r.item }) : r.kind === "agent" ? `/approvals?d=${r.id}#ledger` : "/fleet/resources#runs");
  function runningNow(ms) {
    const all = runningData(ms);
    const list = all.filter((r) => !r.stale), stale = all.length - list.length; // stale ones: a count, not rows
    const { shown, more } = top(list, ROWS);
    const anyRed = list.some((r) => r.cap && r.cost != null && r.cost >= r.cap);
    const staleChip = stale ? h("a", { "data-op": "run.list", class: "chip gstale", href: viewHref("running"), title: "runs and agents with no heartbeat or report for a while" }, `${stale} stale`) : null;
    return widget({ id: "running", view: "running", op: "jobs", title: "Running now", headline: C.runningHeadline(list), state: anyRed ? "red" : stale ? "amber" : list.length ? "green" : null, more, empty: stale ? `nothing running · ${stale} stale` : "nothing running", tools: staleChip,
      rows: shown.map((r) => row({ n: r.n, state: "green", text: r.what, href: runHref(r), op: r.item ? "show" : r.kind === "agent" ? "decisions" : "run.list", title: r.what,
        meta: [r.machine, age(r.elapsed_s), r.cap ? `$${r.cost ?? 0}/$${r.cap}` : null, r.step ? `${r.step.n}/${r.step.of}` : null] })) });
  }
  /** Fold a machine spelling the way the strip does: every spelling the merged machines carry, to its key. */
  function machineKey(ms) {
    if (!ms) return (n) => String(n ?? "").toLowerCase();
    const by = new Map(ms.flatMap((m) => [[m.key, m.key], ...m.names.map((n) => [n.toLowerCase(), m.key])]));
    return (n) => by.get(String(n ?? "").toLowerCase()) ?? String(n ?? "").toLowerCase();
  }

  // ---- row 3: goals ----
  function goals() {
    const lines = C.goalLines(D.goals?.goals).filter((g) => inScope({ item: g.id }));
    const { shown, more } = top(lines, ROWS);
    const needs = lines.reduce((a, g) => a + g.needs, 0);
    return widget({ id: "goals", view: "goals", op: "goals", title: "Goals", headline: `${lines.length} open${needs ? ` · ${needs} step${needs === 1 ? "" : "s"} need you` : ""}`, more, empty: "no open goals (chaos goal add)",
      rows: shown.map((g) => h("li", { class: "gwrow ggoal", value: String(g.rank) },
        h("span", { class: "gwn" }, String(g.rank)),
        h("a", { "data-op": "goals", class: "gwtext ggname", href: `${viewHref("goals")}#goal-${g.id}`, title: g.title }, g.title),
        h("span", { class: "ggbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(g.total), "aria-valuenow": String(g.done), "aria-label": `${g.done} of ${g.total} done` }, h("span", { style: `width:${g.pct}%` })),
        h("span", { class: "gwmeta muted ggcount" }, `${g.done}/${g.total}`),
        g.next ? h("a", { "data-op": "show", class: "ggnext", href: Route.href("item", { id: g.next.id }), title: `step ${g.next.n} of ${g.total}: ${g.next.title}` },
          h("b", {}, `step ${g.next.n}/${g.total}`), " ", g.next.title) : h("span", { class: "muted" }, g.done >= g.total && g.total ? "all steps done" : "no next step"),
        g.needs ? h("span", { class: "gbadge2 s-red" }, `${g.needs} need you`) : null)) });
  }

  // ---- row 4: the tiles ----
  function sparkline(values, o = {}) {
    if (!values || values.length < 2) return null;
    const W = o.w ?? 80, H = o.h ?? 18, max = Math.max(...values, 1);
    const pts = values.map((v, k) => `${((k / (values.length - 1)) * W).toFixed(1)},${(H - 1 - (v / max) * (H - 2)).toFixed(1)}`).join(" ");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("width", W); svg.setAttribute("height", H); svg.setAttribute("class", "gspark");
    svg.setAttribute("role", "img"); svg.setAttribute("aria-label", o.label ?? `${values.length} samples`);
    const pl = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    pl.setAttribute("points", pts); pl.setAttribute("fill", "none"); pl.setAttribute("stroke", "currentColor"); pl.setAttribute("stroke-width", "1.5");
    svg.append(pl);
    return svg;
  }
  /** Every pane's hourly use over the last 24 h, summed (the Spend page's own sparklines). */
  const burnOf = () => { const lines = D.spend?.sparklines ?? []; return lines.length ? lines[0].points.map((_, k) => lines.reduce((a, l) => a + (l.points?.[k] ?? 0), 0)) : null; };
  const identities = () => [...new Map((D.compute?.hosts ?? []).flatMap((x) => x.identities ?? []).map((i) => [i.id, i])).values()];
  function spend() {
    const day = D.spend?.usage, week = D.spend7?.usage;
    if (!day) return widget({ id: "spend", view: "spend", op: "stats", title: "Spend", empty: "reading usage…" });
    const rows = (day.rows ?? []).filter((r) => r.weighted != null && inScope({ item: r.id, pane: r.owner })).sort((a, b) => b.weighted - a.weighted).slice(0, ROWS);
    const d1 = C.dollars(day, identities()), d7 = C.dollars(week, identities());
    return widget({ id: "spend", view: "spend", op: "stats", title: "Spend", headline: `${usd(d1.usd)} 24 h · ${usd(d7.usd)} 7 d · ${tok(day.total?.weighted)} tokens`,
      tools: sparkline(burnOf(), { label: "use per hour over 24 h" }), empty: "no usage in 24 h",
      rows: rows.map((r, k) => row({ n: k + 1, text: r.name, href: r.id ? Route.href("item", { id: r.id }) : viewHref("spend"), op: "show", title: r.name, meta: [r.spend_usd != null ? `$${r.spend_usd}` : null, tok(r.weighted)] })) });
  }
  const schedulesAll = () => pref("chaos.glance.schedules") === "all";
  function schedulesToggle(s, all) {
    return h("button", { type: "button", class: "chip", "data-op": "ui:display", "aria-pressed": String(all), title: all ? "show only ours" : "also show the system's and others' schedules",
      onclick: (e) => { e.stopPropagation(); setPref("chaos.glance.schedules", all ? "ours" : "all"); render(); } }, all ? "all" : `ours · +${s.others}`);
  }
  function schedulesTile() {
    if (!D.schedules) return widget({ id: "schedules", view: "schedules", op: "schedules", title: "Schedules", empty: "reading schedules…" });
    const all = schedulesAll(), s = C.schedules(D.schedules.schedules, undefined, all);
    const when = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const rows = [
      ...s.failed.map((x) => ({ state: "red", x, meta: ["failed", x.where] })),
      ...s.never.map((x) => ({ state: "amber", x, meta: ["never ran", x.where] })),
      ...s.next.map((x) => ({ state: null, x, meta: [when(x.next_at), x.where] })),
    ];
    const { shown, more } = top(rows, ROWS);
    return widget({ id: "schedules", view: "schedules", op: "schedules", title: "Schedules", state: s.shown ? s.state : null, more, tools: schedulesToggle(s, all),
      empty: all ? "no schedules" : `none of ours · ${s.others} system and other`,
      headline: [s.failed.length ? `${s.failed.length} failed` : null, s.never.length ? `${s.never.length} never ran` : null, `${s.shown} ${all ? "in all" : "ours"}`].filter(Boolean).join(" · "),
      rows: shown.map((r, k) => row({ n: k + 1, state: r.state, text: r.x.name, op: "schedules", meta: r.meta, title: r.x.words,
        onclick: (a) => popover(a, { title: r.x.name, state: r.state, facts: [["when", r.x.words], ["where", r.x.where], ["next", r.x.next_at ? new Date(r.x.next_at * 1000).toLocaleString() : "–"], ["last", `${r.x.last ?? "never"}${r.x.last_at ? ` · ${new Date(r.x.last_at * 1000).toLocaleString()}` : ""}`], ["origin", r.x.origin], r.x.note ? ["note", r.x.note] : null], link: { href: "/work/schedules", label: "open Schedules", op: "schedules" } }) })) });
  }
  function review() {
    const r = D.review, g = D.selfgrants;
    const n = r?.count ?? 0, self = g?.since_review ?? 0;
    const goalsN = Object.entries(r?.goals ?? {}).sort((a, b) => b[1] - a[1]);
    const names = new Map((D.goals?.goals ?? []).map((x) => [String(x.id), x.title]));
    const rows = [
      ...(g?.rows ?? []).map((x) => ({ state: "amber", text: `self-grant: ${x.title ?? x.name ?? "grant"}`, meta: [x.by ?? x.actor] })),
      ...goalsN.map(([id, k]) => ({ state: null, text: names.get(id) ?? `goal #${id}`, meta: [`${k} to review`] })),
    ];
    const { shown, more } = top(rows, ROWS);
    return widget({ id: "review", view: "review", op: "decisions", title: "Review", state: self ? "amber" : n ? "amber" : "green", more, empty: "nothing to review",
      headline: `${n} to review${self ? ` · ${self} self-grant${self === 1 ? "" : "s"}` : ""}`,
      rows: shown.map((x, k) => row({ n: k + 1, state: x.state, text: x.text, href: viewHref("review"), op: "decisions", meta: x.meta })) });
  }
  function healthData() {
    return C.health({ identities: identities(), grants: D.grants?.grants, secrets: D.secrets?.secrets, active: D.active?.rows, stale_h: D.active?.stale_h, failed: D.failed?.runs, midnight: midnight(), service: D.health?.service, autoclean: D.compute?.autoclean });
  }
  function healthTile() {
    const hh = healthData();
    const { shown, more } = top(hh.rows, ROWS);
    return widget({ id: "health", view: "health", op: "secret.list", title: "Health", state: hh.state, more, empty: "all well: logins, grants, secrets, agents, runs, service",
      headline: ((n) => (n ? `${n} to look at` : "all well"))(hh.rows.filter((x) => x.state !== "green").length),
      rows: shown.map((x, k) => row({ n: k + 1, state: x.state, text: x.text, title: x.text, href: viewHref("health"), op: "secret.list" })) });
  }
  function panesTile() {
    if (!hasPanesAudit) return null;
    const a = D.panes;
    if (!a) return widget({ id: "panes", op: "fleet", href: "/fleet#panes", title: "Panes", empty: "reading cmux…" });
    const recs = (a.windows ?? []).flatMap((w) => w.workspaces ?? []).filter((w) => w.rec && w.rec !== "keep");
    const { shown, more } = top(recs, ROWS);
    const c = a.counts ?? {};
    return widget({ id: "panes", op: "fleet", href: "/fleet#panes", title: "Panes", state: recs.length ? "amber" : "green", more, empty: `${c.workspaces ?? 0} workspaces, nothing to close or merge`,
      headline: `${c.close_tabs ?? 0} to close · ${c.merge ?? 0} to merge`,
      rows: shown.map((w, k) => row({ n: k + 1, state: "amber", text: `${w.rec}: ${w.title}`, href: "/fleet#panes", op: "fleet", title: w.why })) });
  }

  // ---- the frame of the glance: toggle, Map link, and the rows ----
  function tools() {
    const compact = document.documentElement.dataset.density === "compact";
    return h("div", { class: "gtools" },
      D.health?.preview ? h("span", { class: "chip gpreview", title: "a copy of the board, read only: nothing you press here reaches a pane, a host or the live board" }, "preview") : null,
      h("button", { type: "button", class: "chip", "data-op": "settings.set", "aria-pressed": String(compact), title: "row density (ui.density)", onclick: () => saveSetting("ui.density", compact ? "comfortable" : "compact").then(render) }, compact ? "compact" : "comfortable"),
      h("a", { "data-op": "game.map", class: "chip", href: "/game/map", title: "the Map page" }, "Map ↗"));
  }
  function render() {
    if (!C) return;
    const ms = machinesOf(); // the Resources page's machines, folded once per render
    const focused = document.activeElement?.closest?.("[data-card]")?.dataset.card;
    if (Route.isCard(ROUTE_NOW) && globalThis.CardViews) {
      root.replaceChildren(CardViews.render(ROUTE_NOW.view, { ...ctx(ms), params: ROUTE_NOW.params }));
      return;
    }
    // The widget registry: the viewer's own layout (public/layout.js, docs/board-layouts.md) places these by id; with
    // the default layout and Customize off, it declines and the rows below are the Board.
    const widgets = { compute: () => computeCard(ms), moves, running: () => runningNow(ms), goals, spend, schedules: schedulesTile, review, health: healthTile, panes: panesTile };
    if (globalThis.BoardLayout?.render(root, { has: (id) => id in widgets, build: (id) => widgets[id](), tools: tools() })) return;
    root.replaceChildren(
      h("div", { class: "grow grow1" }, computeCard(ms), tools()),
      h("div", { class: "grow grow2" }, moves(), runningNow(ms)),
      h("div", { class: "grow grow3" }, goals()),
      h("div", { class: "grow grow4" }, spend(), schedulesTile(), review(), healthTile(), panesTile()));
    if (focused) root.querySelector(`[data-card="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
  /** What a card's view reads: the data, the folded facts and the helpers the cards use. */
  function ctx(ms) {
    return { D, C, ms, render, tick, widget, row, popover, machinePopover, sparkline, copy, age, tok, usd, inScope, pref, setPref, viewHref, runHref, machineKey: () => machineKey(ms),
      movesData, runningData: () => runningData(ms), healthData, burnOf, identities, schedulesAll, schedulesToggle };
  }

  // ---- keys on the overview: j/k move between cards (then the table cards), Enter opens the one with focus ----
  addEventListener("keydown", (e) => {
    if (Route.nested(ROUTE_NOW) || e.metaKey || e.ctrlKey || e.altKey || !onBoard() || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    if (!["j", "k", "Enter"].includes(e.key) || document.getElementById("drawer")?.classList.contains("open")) return;
    const cards = [...document.querySelectorAll("#page-board [data-card]")].filter((el) => el.offsetParent);
    if (!cards.length) return;
    const i = cards.indexOf(document.activeElement);
    if (e.key === "Enter") { if (i < 0) return; e.preventDefault(); e.stopImmediatePropagation(); location.href = cards[i].dataset.card; return; }
    e.preventDefault(); e.stopImmediatePropagation();
    const next = cards[Math.max(0, Math.min(cards.length - 1, i < 0 ? 0 : i + (e.key === "j" ? 1 : -1)))];
    next.focus(); next.scrollIntoView({ block: "nearest" });
  }, true);

  // ---- reading: one answer for every widget, from the server's snapshots (snapshot.ts, docs/performance.md) ----
  // GET /api/overview hands out what each SOURCES url answers, rebuilt on the server only when its tables change or
  // its time runs out; ?have= sends back the mark of what this page holds, so only changed sources come back and
  // nothing changed is a 304. The live stream says `overview` when a source changes (app.js relays it), so the timer
  // below is only a fallback. A source the server does not know (a widget newer than it) is read on its own.
  let busy = false, again = false, mark = "", known = null;
  async function overview() {
    const r = await fetch(`/api/overview${mark ? `?have=${encodeURIComponent(mark)}` : ""}`, { cache: "no-store" });
    if (r.status === 304) return false;
    if (!r.ok) { known = null; return false; }
    const o = await r.json();
    mark = o.mark;
    known = new Set(o.known);
    for (const [k, v] of Object.entries(o.sources)) D[k] = v;
    return Object.keys(o.sources).length > 0;
  }
  async function tick(force = false) {
    if (busy) { again = true; return; }
    if (!onBoard()) return;
    busy = true;
    const now = Date.now();
    try {
      let changed = false;
      try { changed = await overview(); } catch { known = null; /* keep the last answers */ }
      const due = Object.entries(SOURCES).filter(([k, s]) => (!s.only || s.only === ROUTE_NOW.view) && !known?.has(k) && (force || !at[k] || now - at[k] >= s.every));
      await Promise.all(due.map(async ([k, s]) => { at[k] = now; try { const r = await fetch(s.url); if (r.ok) { D[k] = await r.json(); changed = true; } } catch { /* keep the last answer */ } }));
      if (globalThis.Moves?.load && (force || !at.moves || now - at.moves >= 30_000)) { at.moves = now; await Moves.load(); changed = true; }
      if (hasPanesAudit == null) { try { hasPanesAudit = ((await (await fetch("/api/ops")).json()).ops ?? []).includes(PANES_AUDIT); } catch { hasPanesAudit = false; } }
      if (hasPanesAudit && (force || !at.panes || now - at.panes >= 60_000)) { at.panes = now; const r = await op(PANES_AUDIT, {}, { quiet: true, refresh: false }); if (r.ok) { D.panes = r.result; changed = true; } }
      if (changed || force) render();
    } finally { busy = false; if (again) { again = false; tick(); } }
  }
  let pushed = null;
  /** The live stream's `overview` (app.js): a source changed on the server; read once the burst settles. */
  const onPush = () => { clearTimeout(pushed); pushed = setTimeout(() => tick(), 150); };
  globalThis.Glance = { widget, row, render, tick, popover, data: D };
  render();
  addEventListener("DOMContentLoaded", () => { tick(true); setInterval(tick, 30_000); });
  document.addEventListener("live:overview", onPush);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") tick(); });
  document.addEventListener("settingschange", render);
  addEventListener("DOMContentLoaded", () => globalThis.Filter?.subscribe?.("board", render));
})();
