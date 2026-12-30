// The Board's glance (docs/board-glance.md): every subpage as one widget at the top of the Board page, so the work in
// flight reads in one look. Row 1 the compute strip; row 2 Your moves | Running now; row 3 Goals; row 4 the tiles
// (Spend, Schedules, Review, Health, Panes); the tables follow. Each widget is the one frame (Glance.widget): a
// headline, its top rows numbered, a link through to its page, and one line when empty. Widgets read the data their
// pages already serve (no new endpoint, no new server loop) at a slow pace, and only while the Board is on screen;
// GlanceCore (public/glance-core.js) holds the pure folding. The project scope applies to every row it can name.
(() => {
  const root = document.getElementById("glance");
  if (!root) return;
  const C = globalThis.GlanceCore;
  const D = {}; // source → its last answer
  const at = {}; // source → when it was read (ms)
  // Each source and how often the glance reads it. The subpages' own cadence is the same or faster.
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
  };
  // The Panes tile calls `chaos panes audit` only on a board whose registry has it (/api/ops says so).
  const PANES_AUDIT = "panes.audit";
  let hasPanesAudit = null;

  const age = (s) => (s == null ? "–" : s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
  const tok = (n) => (n == null ? "–" : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}K`);
  const inScope = (facts) => globalThis.Projects?.inScope(facts) ?? true;
  const midnight = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return Math.floor(d / 1000); };
  const copy = (line, what) => navigator.clipboard?.writeText(line).then(() => toast(`copied: ${line}${what ? ` (${what})` : ""}`), () => toast("couldn't copy", "err"));
  const pref = (k) => { try { return localStorage.getItem(k); } catch { return null; } }; // per-viewer display choices
  const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const onBoard = () => (typeof currentPage !== "function" || currentPage() === "board") && document.visibilityState !== "hidden";

  // ---- the one frame ----
  /**
   * A widget: { id, title, href (its page, filtered), headline, state (green|amber|red), rows (Nodes), more (how many
   * rows it left out), empty (the one line it shows with no rows), body (a Node instead of rows), sub (a muted line under
   * the head), tools (small controls at the head's end), op (the data-op of its links), cls }.
   */
  function widget(o) {
    const empty = !o.body && !(o.rows ?? []).length;
    const title = h("a", { "data-op": o.op ?? "focus", class: "gwtitle", href: o.href, title: `open ${o.title}` }, o.title);
    if (empty) return h("section", { class: `gw gw-${o.id} gw-empty${o.cls ? ` ${o.cls}` : ""}`, "data-widget": o.id },
      o.state ? h("span", { class: `gdot s-${o.state}`, role: "img", "aria-label": o.state }) : null, title, h("span", { class: "muted" }, o.empty ?? "nothing"), h("span", { class: "spacer" }), o.tools ?? null);
    const head = h("div", { class: "gwhead" }, o.state ? h("span", { class: `gdot s-${o.state}`, role: "img", "aria-label": o.state }) : null, title,
      o.headline ? h("span", { class: "gwheadline" }, o.headline) : null, h("span", { class: "spacer" }), o.tools ?? null);
    return h("section", { class: `gw gw-${o.id}${o.state ? ` s-${o.state}` : ""}${o.cls ? ` ${o.cls}` : ""}`, "data-widget": o.id }, head,
      o.sub ? h("div", { class: "gwsub muted" }, o.sub) : null,
      o.body ?? h("ol", { class: "gwrows" }, ...o.rows),
      o.more ? h("a", { "data-op": o.op ?? "focus", class: "gwmore", href: o.href }, `+${o.more} more`) : null);
  }
  /** A widget row: its number, its state dot, the text (a link through), muted facts after it, small actions at the end. */
  function row(o) {
    return h("li", { class: `gwrow${o.state ? ` s-${o.state}` : ""}`, ...(o.n != null ? { value: String(o.n) } : {}), title: o.title ?? null },
      o.n != null ? h("span", { class: "gwn" }, String(o.n)) : null,
      o.state ? h("span", { class: `gdot s-${o.state}`, role: "img", "aria-label": o.state }) : null,
      o.href || o.onclick ? h("a", { "data-op": o.op ?? "focus", class: "gwtext", href: o.href ?? "#", onclick: o.onclick ? (e) => { e.preventDefault(); o.onclick(); } : null }, o.text) : h("span", { class: "gwtext" }, o.text),
      o.meta?.length ? h("span", { class: "gwmeta muted" }, o.meta.filter(Boolean).join(" · ")) : null,
      o.acts ?? null);
  }
  const top = (xs, k) => ({ shown: xs.slice(0, k), more: Math.max(0, xs.length - k) });

  // ---- row 1: the compute strip ----
  function computeStrip(ms) {
    if (!ms) return h("section", { class: "gw gw-compute gw-empty" }, h("span", { class: "gwtitle" }, "Compute"), h("span", { class: "muted" }, "reading machines…"));
    const cards = C.strip(ms);
    const worst = C.worst(cards.map((c) => c.state));
    return h("section", { class: `gw gw-compute s-${worst}`, "data-widget": "compute", "aria-label": "Compute" },
      h("a", { "data-op": "compute", class: "gwtitle", href: "/fleet/resources", title: "open Resources" }, "Compute"),
      h("div", { class: "gcards" }, cards.map((c) => h("a", { "data-op": "compute", class: `gcard s-${c.state}${c.here ? " here" : ""}`, href: `/fleet/resources?m=${encodeURIComponent(c.key)}`,
        title: `${C.cardTitle(c)}\nclick: this machine on Resources` },
        h("span", { class: `gdot s-${c.state}` }), h("b", { class: "gcname" }, c.name),
        ...C.cardFacts(c).map(([k, v]) => h("span", { class: "gcfact" }, h("span", { class: "muted" }, k), " ", v))))));
  }

  // ---- row 2: Your moves | Running now ----
  /** A move's own page when this board has one (route move {id}); until then its row on Focus. */
  const moveHref = (m) => (globalThis.Moves?.hasPage ? Route.href("move", { id: m.ids?.[0] ?? m.id }) : `/work/goals#move-${m.n}`);
  function moves() {
    const focusMoves = "/work/goals#moves"; // every move, in order, on Focus
    if (globalThis.Moves?.data) { // the Your-moves list (public/moves.js, /api/moves): each row opens that move's page
      const ms = Moves.data.moves ?? [];
      const { shown, more } = top(ms, 5);
      return widget({ id: "moves", title: "Your moves", href: focusMoves, op: "goals", headline: `${ms.length} move${ms.length === 1 ? "" : "s"}`, state: ms.length ? "red" : "green",
        more, empty: "nothing waits on you",
        rows: shown.map((m) => row({ n: m.n, text: m.title, href: moveHref(m), op: "goals", title: m.text,
          meta: [m.cost_word, m.where_word, m.unblocks_n ? `unblocks ${m.unblocks_n}` : null],
          acts: m.text ? h("button", { class: "gwact", type: "button", "data-op": "ui:copy-text", title: `copy: ${m.text}`, onclick: () => copy(m.text) }, "Copy") : null })) });
    }
    if (!S) return widget({ id: "moves", title: "Your moves", href: focusMoves, op: "goals", empty: "reading the board…" });
    const all = [...S.focus, ...S.parked, S.inbox].flatMap((t) => t.items.map((i) => ({ ...i, table: t.name })));
    const { moves: list, older } = C.movesFallback(all.filter((i) => inScope({ item: i.id, pane: i.owner_pane })));
    const { shown, more } = top(list, 5);
    const moveRow = (m) => row({ n: m.n, text: m.title, meta: [m.ask && m.ask !== m.title ? m.ask : null], href: Route.href("item", { id: m.id }), op: "show", title: m.ask || m.title,
        acts: m.ask ? h("button", { class: "gwact", type: "button", "data-op": "ui:copy-text", title: `copy: ${m.ask}`, onclick: () => copy(m.ask) }, "Copy") : null });
    // The rest, and the older ones (untouched for 3 days), are a link to Focus, where every move is listed in order.
    const moreLink = (label, xs) => (xs.length ? h("a", { "data-op": "goals", class: "gwmore", href: focusMoves }, label) : null);
    return widget({ id: "moves", title: "Your moves", href: focusMoves, op: "goals", headline: `${list.length} move${list.length === 1 ? "" : "s"}${older.length ? ` · ${older.length} older` : ""}`, state: list.length ? "red" : older.length ? "amber" : "green",
      empty: "nothing waits on you",
      body: list.length || older.length ? h("div", {}, h("ol", { class: "gwrows" }, ...shown.map(moveRow)), h("div", { class: "gwmores" }, moreLink(`+${more} more (#${shown.length + 1}–#${list.length})`, list.slice(5)), moreLink(`+${older.length} older`, older))) : null });
  }
  function hereKey() { return D.compute?.here ? String(D.compute.here).toLowerCase() : ""; }
  function runningNow(ms) {
    const runs = (D.runs?.runs ?? []).filter((r) => inScope({ item: r.item, pane: r.pane }));
    const active = (D.active?.rows ?? []).filter((a) => inScope({ item: a.links?.[0], pane: a.by }));
    const key = machineKey(ms);
    const all = C.running(runs, active, { key, here: hereKey() });
    const list = all.filter((r) => !r.stale), stale = all.length - list.length; // stale ones: a count with its link, not rows
    const { shown, more } = top(list, 6);
    const anyRed = list.some((r) => r.cap && r.cost != null && r.cost >= r.cap);
    const staleChip = stale ? h("a", { "data-op": "run.list", class: "chip gstale", href: "/fleet/resources#runs", title: "runs and agents with no heartbeat or report for a while: open the run record" }, `${stale} stale`) : null;
    return widget({ id: "running", title: "Running now", op: "jobs", href: "/fleet/jobs?state=running", headline: C.runningHeadline(list), state: anyRed ? "red" : stale ? "amber" : list.length ? "green" : null, more, empty: stale ? `nothing running · ${stale} stale` : "nothing running", tools: staleChip,
      // A row opens its item's page when it names one; else the run record (a run or job) or the Ledger (an agent).
      rows: shown.map((r) => row({ n: r.n, state: r.stale ? "amber" : "green", text: r.what, href: r.item ? Route.href("item", { id: r.item }) : r.kind === "agent" ? "/approvals#ledger" : "/fleet/resources#runs", op: r.item ? "show" : r.kind === "agent" ? "decisions" : "run.list",
        title: `${r.kind === "agent" ? `agent row D${r.id}` : r.kind === "job" ? "fleetq job" : `run #${r.id}`}: ${r.what}`,
        meta: [r.kind === "agent" ? "agent" : r.kind, r.machine, age(r.elapsed_s), r.cap ? `$${r.cost ?? 0} of $${r.cap}` : r.cost != null ? `$${r.cost}` : null, r.step ? `step ${r.step.n} of ${r.step.of}` : null, r.stale ? "stale" : null],
        acts: r.stop ? h("button", { class: "gwact", type: "button", "data-op": "ui:copy-text", title: `copy the line that stops it: ${r.stop.line} (${r.stop.how})`, onclick: () => copy(r.stop.line, r.stop.how) }, "stop") : null })) });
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
    const { shown, more } = top(lines, 6);
    const needs = lines.reduce((a, g) => a + g.needs, 0);
    return widget({ id: "goals", title: "Goals", op: "goals", href: "/work/goals", headline: `${lines.length} open${needs ? ` · ${needs} step${needs === 1 ? "" : "s"} need you` : ""}`, more, empty: "no open goals (chaos goal add)",
      rows: shown.map((g) => h("li", { class: "gwrow ggoal", value: String(g.rank) },
        h("span", { class: "gwn" }, String(g.rank)),
        h("a", { "data-op": "goals", class: "gwtext ggname", href: `/work/goals#g-${g.id}`, title: g.title }, g.title),
        h("span", { class: "ggbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(g.total), "aria-valuenow": String(g.done), "aria-label": `${g.done} of ${g.total} done` }, h("span", { style: `width:${g.pct}%` })),
        h("span", { class: "gwmeta muted ggcount" }, `${g.done}/${g.total}`),
        g.next ? h("a", { "data-op": "goals", class: "ggnext", href: `/work/goals#g-${g.id}-s${g.next.id}`, title: `next: step ${g.next.n} of ${g.total}: ${g.next.title}` },
          h("b", {}, `step ${g.next.n} of ${g.total}`), " ", g.next.title) : h("span", { class: "muted" }, g.done >= g.total && g.total ? "all steps done" : "no next step"),
        g.needs ? h("span", { class: "gbadge2 s-red" }, `${g.needs} need you`) : null)) });
  }

  // ---- row 4: the tiles ----
  function sparkline(values) {
    if (!values || values.length < 2) return null;
    const W = 80, H = 18, max = Math.max(...values, 1);
    const pts = values.map((v, k) => `${((k / (values.length - 1)) * W).toFixed(1)},${(H - 1 - (v / max) * (H - 2)).toFixed(1)}`).join(" ");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("width", W); svg.setAttribute("height", H); svg.setAttribute("class", "gspark");
    svg.setAttribute("role", "img"); svg.setAttribute("aria-label", `use per hour over the last ${values.length} hours`);
    const pl = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    pl.setAttribute("points", pts); pl.setAttribute("fill", "none"); pl.setAttribute("stroke", "currentColor"); pl.setAttribute("stroke-width", "1.5");
    svg.append(pl);
    return svg;
  }
  function spend() {
    const day = D.spend?.usage, week = D.spend7?.usage;
    if (!day) return widget({ id: "spend", title: "Spend", op: "stats", href: "/fleet/spend", empty: "reading usage…" });
    // The burn: every pane's hourly use over the last 24 h, summed (the Spend page's own sparklines).
    const lines = D.spend.sparklines ?? [], burn = lines.length ? lines[0].points.map((_, k) => lines.reduce((a, l) => a + (l.points?.[k] ?? 0), 0)) : null;
    const rows = (day.rows ?? []).filter((r) => r.weighted != null && inScope({ item: r.id, pane: r.owner })).sort((a, b) => b.weighted - a.weighted).slice(0, 3);
    const ids = (D.compute?.hosts ?? []).flatMap((x) => x.identities ?? []);
    const d1 = C.dollars(day, ids), d7 = C.dollars(week, ids);
    const usd = (x) => (x == null ? "$–" : `$${x < 10 ? x.toFixed(2) : Math.round(x)}`);
    const head = `${usd(d1.usd)} in 24 h · ${usd(d7.usd)} in 7 d${d1.cap ? ` of $${d1.cap}/month caps` : ""}`;
    return widget({ id: "spend", title: "Spend", op: "stats", href: "/fleet/spend", headline: head, cls: "gw-wrap",
      sub: `tokens: 24 h ${tok(day.total?.weighted)} · 7 d ${tok(week?.total?.weighted)}${d1.usd == null ? " · dollars come from runs' spend logs; none in 24 h" : ""}`,
      tools: sparkline(burn), empty: "no usage in 24 h",
      rows: rows.map((r, k) => row({ n: k + 1, text: r.name, href: r.id ? `/item/${r.id}` : "/fleet/spend", op: "show", meta: [r.spend_usd != null ? `$${r.spend_usd}` : null, `${tok(r.weighted)} tokens`] })) });
  }
  function schedulesTile() {
    if (!D.schedules) return widget({ id: "schedules", title: "Schedules", op: "schedules", href: "/work/schedules", empty: "reading schedules…" });
    const all = pref("chaos.glance.schedules") === "all";
    const s = C.schedules(D.schedules.schedules, undefined, all);
    const toggle = h("button", { type: "button", class: "chip", "data-op": "ui:display", "aria-pressed": String(all), title: all ? "show only ours" : "also show the system's and others' schedules",
      onclick: () => { setPref("chaos.glance.schedules", all ? "ours" : "all"); render(); } }, all ? "all" : `ours · +${s.others}`);
    const when = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const rows = [
      ...s.failed.map((x) => ({ state: "red", text: x.name, meta: [`failed`, x.where] })),
      ...s.never.map((x) => ({ state: "amber", text: x.name, meta: ["never ran", x.where] })),
      ...s.next.map((x) => ({ state: null, text: x.name, meta: [`next ${when(x.next_at)}`, x.where] })),
    ];
    const { shown, more } = top(rows, 3);
    return widget({ id: "schedules", title: "Schedules", op: "schedules", href: "/work/schedules", state: s.shown ? s.state : null, more, tools: toggle,
      empty: all ? "no schedules" : `none of ours · ${s.others} system and other`,
      headline: [s.failed.length ? `${s.failed.length} failed` : null, s.never.length ? `${s.never.length} never ran` : null, `${s.shown} ${all ? "in all" : "ours"}`].filter(Boolean).join(" · "),
      rows: shown.map((r, k) => row({ n: k + 1, state: r.state, text: r.text, href: "/work/schedules", op: "schedules", meta: r.meta })) });
  }
  function review() {
    const r = D.review, g = D.selfgrants;
    const n = r?.count ?? 0, self = g?.since_review ?? 0;
    const goalsN = Object.entries(r?.goals ?? {}).sort((a, b) => b[1] - a[1]);
    const names = new Map((D.goals?.goals ?? []).map((x) => [String(x.id), x.title]));
    const rows = [
      ...(g?.rows ?? []).slice(0, 3).map((x) => ({ state: "amber", text: `self-grant: ${x.title ?? x.name ?? "grant"}`, meta: [x.by ?? x.actor] })),
      ...goalsN.map(([id, k]) => ({ state: null, text: names.get(id) ?? `goal #${id}`, meta: [`${k} to review`], href: `/work/goals#g-${id}` })),
    ];
    const { shown, more } = top(rows, 3);
    return widget({ id: "review", title: "Review", op: "decisions", href: "/approvals#ledger", state: self ? "amber" : n ? "amber" : "green", more, empty: "nothing to review",
      headline: `${n} to review${self ? ` · ${self} new self-grant${self === 1 ? "" : "s"}` : ""}`,
      rows: shown.map((x, k) => row({ n: k + 1, state: x.state, text: x.text, href: x.href ?? "/approvals#ledger", op: "decisions", meta: x.meta })) });
  }
  function healthTile() {
    const ids = (D.compute?.hosts ?? []).flatMap((x) => x.identities ?? []);
    const uniq = [...new Map(ids.map((i) => [i.id, i])).values()];
    const hh = C.health({ identities: uniq, grants: D.grants?.grants, secrets: D.secrets?.secrets, active: D.active?.rows, stale_h: D.active?.stale_h, failed: D.failed?.runs, midnight: midnight(), service: D.health?.service });
    const { shown, more } = top(hh.rows, 3);
    return widget({ id: "health", title: "Health", op: "secret.list", href: "/system/secrets", state: hh.state, more, empty: "all well: logins, grants, secrets, agents, runs, service",
      headline: hh.rows.length ? `${hh.rows.length} to look at` : "all well",
      rows: shown.map((x, k) => row({ n: k + 1, state: x.state, text: x.text, href: x.href })) });
  }
  function panesTile() {
    if (!hasPanesAudit) return null;
    const a = D.panes;
    if (!a) return widget({ id: "panes", title: "Panes", op: "fleet", href: "/fleet#panes", empty: "reading cmux…" });
    const recs = (a.windows ?? []).flatMap((w) => w.workspaces ?? []).filter((w) => w.rec && w.rec !== "keep");
    const { shown, more } = top(recs, 3);
    const c = a.counts ?? {};
    return widget({ id: "panes", title: "Panes", op: "fleet", href: "/fleet#panes", state: recs.length ? "amber" : "green", more, empty: `${c.workspaces ?? 0} workspaces, nothing to close or merge`,
      headline: `${c.close_tabs ?? 0} to close · ${c.merge ?? 0} to merge`,
      rows: shown.map((w, k) => row({ n: k + 1, state: "amber", text: `${w.rec}: ${w.title}`, href: "/fleet#panes", op: "fleet", meta: [w.why] })) });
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
    const ms = D.compute ? Machines.merge(D.compute, D.runs) : null; // the Resources page's machines, folded once per render
    root.replaceChildren(
      h("div", { class: "grow grow1" }, computeStrip(ms), tools()),
      h("div", { class: "grow grow2" }, moves(), runningNow(ms)),
      h("div", { class: "grow grow3" }, goals()),
      h("div", { class: "grow grow4" }, spend(), schedulesTile(), review(), healthTile(), panesTile()));
  }

  // ---- reading: each source at its own pace, only while the Board is on screen ----
  let busy = false;
  async function tick(force = false) {
    if (busy || !onBoard()) return;
    busy = true;
    const now = Date.now(), due = Object.entries(SOURCES).filter(([k, s]) => force || !at[k] || now - at[k] >= s.every);
    try {
      await Promise.all(due.map(async ([k, s]) => { at[k] = now; try { const r = await fetch(s.url); if (r.ok) D[k] = await r.json(); } catch { /* keep the last answer */ } }));
      if (globalThis.Moves?.load && (force || !at.moves || now - at.moves >= 30_000)) { at.moves = now; await Moves.load(); }
      if (hasPanesAudit == null) { try { hasPanesAudit = ((await (await fetch("/api/ops")).json()).ops ?? []).includes(PANES_AUDIT); } catch { hasPanesAudit = false; } }
      if (hasPanesAudit && (force || !at.panes || now - at.panes >= 60_000)) { at.panes = now; const r = await op(PANES_AUDIT, {}, { quiet: true, refresh: false }); if (r.ok) D.panes = r.result; }
      render();
    } finally { busy = false; }
  }
  globalThis.Glance = { widget, row, render, tick, data: D };
  render();
  addEventListener("DOMContentLoaded", () => { tick(true); setInterval(tick, 10_000); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") tick(); });
  document.addEventListener("settingschange", render);
  addEventListener("DOMContentLoaded", () => globalThis.Filter?.subscribe?.("board", render));
})();
