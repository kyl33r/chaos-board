// The Ledger (docs/decisions.md): one component, mounted as the Ledger lane of Approvals and as the Ledger section
// of each goal on the Focus page. The rows come from /api/decisions, one fetch shared by every mounted Ledger.
// What was decided or done, the recommended path, what was chosen, on what basis (the owner's word, his grant, a
// standing grant, the default, an agent's judgment, a step only he takes), by whom, and the status. Append-only:
// filter pills by project, kind and actor, status and basis, counts per basis, a search, sort, group by project or
// by run, and history (superseded rows). The lane keeps its filters in the URL (?d=<id> opens one row; ?grant=<name>
// keeps the rows that cite one); a goal's Ledger keeps them to itself and shows only the rows that belong to the
// goal (review.ts goalsOf: linked, auto, by run, by project). On top, Active agents: every row still in progress.
//
// Map | List (?lv=list keeps List): Map, the default, is the canvas service's ledger view (canvas.ts, public/canvas.js):
// goals, the agent runs under them and each run's rows, drawn as a map; a click on a node opens its details. The
// filters above apply to both.
//
// Review (?review=1, docs/decisions.md "Review"): the rows agents wrote on their own that the owner hasn't
// reviewed, oldest first, each a card with Recommended and Chosen side by side, a run folded under its start row.
// OK, Question and Reverse each write the owner's own row (review.ts); j/k move, o OK, q question, r reverse,
// A marks every shown row reviewed.
(() => {
  const POLL_MS = 30_000;
  // ---- the rows, fetched once for every mounted Ledger ----
  const shared = { data: null, subs: new Set(), timer: null };
  async function loadShared() {
    try { const r = await fetch("/api/decisions"); if (r.ok) { shared.data = await r.json(); for (const f of shared.subs) f(); } }
    catch (e) { toast(`ledger: ${e.message}`); }
  }
  function subscribe(fn) {
    shared.subs.add(fn);
    if (!shared.timer) { shared.timer = setInterval(loadShared, POLL_MS); loadShared(); } else if (shared.data) fn();
    return () => { shared.subs.delete(fn); if (!shared.subs.size) { clearInterval(shared.timer); shared.timer = null; } };
  }

  const day = (s) => { const d = new Date(s * 1000), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }; // local, like every date on the board
  const stamp = (s) => { const d = new Date(s * 1000), p = (n) => String(n).padStart(2, "0"); return `${day(s)} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  const BASES = ["owner", "grant", "standing", "default", "judgment", "owner-only"];
  const STATUSES = ["applied", "in progress", "pending", "pending owner", "held", "reversed", "superseded"];
  const SORTS = [["at", "newest"], ["project", "project"], ["kind", "kind"], ["status", "status"]];
  const HOW = { link: "", auto: "auto", run: "run", project: "by project" };
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "none";
  const countBy = (rows, f) => rows.reduce((m, r) => m.set(f(r), (m.get(f(r)) ?? 0) + 1), new Map());
  const span = (s) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)}m` : ""}` : `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600) ? ` ${Math.floor((s % 86400) / 3600)}h` : ""}`);
  const ago = (t) => span(Math.max(0, Math.floor(Date.now() / 1000) - t));
  /**
   * A field as the page shows it (docs/decisions.md, "Fields"): recorded, or muted for a row written before rows had
   * to carry it. An action row reads a blank recommended as "action" and a blank chosen from its evidence; a chosen
   * its status doesn't call for yet (in progress, held) reads "not yet". Null for a grant or a review.
   */
  const ONLY_PATH = "only path";
  const clip = (s, w) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);
  function shown(r, k) {
    if (r[k]) return { text: r[k], recorded: true };
    if (r.kind === "grant" || r.kind === "review") return null;
    if (k === "recommended" && r.action) return { text: "action", title: "an action row: no other path was recorded" };
    if (k === "chosen" && !(r.missing ?? []).includes("chosen")) return { text: "not yet", title: `a row ${r.shown_status} says what was chosen when it ends` };
    if (k === "chosen" && r.action && r.evidence) return { text: `action: ${clip(r.evidence, 90)}`, title: "not recorded at write time; this is its evidence" };
    return { text: "not recorded", title: "not recorded at write time" };
  }
  const shownEl = (f) => (f.recorded ? f.text : h("span", { class: "muted lunrec", title: f.title }, f.text));
  /** A row the review asks about (review.ts reviewable): current, by an agent, not a grant, not a review. */
  const reviewable = (r) => r.current && !r.review && r.kind !== "review" && r.kind !== "grant" && r.by !== "owner";

  // The Ledger that keys go to: the last one put in review mode or clicked in.
  let keyOwner = null;

  /**
   * One Ledger. opts.goal: only that goal's rows (and its state kept to itself, not in the URL). opts.review: open
   * in review mode. The lane (no goal) keeps its state in the URL, so a link restores it.
   */
  function create(opts = {}) {
    const goal = opts.goal ?? null, inUrl = goal == null;
    const own = new URLSearchParams(opts.review ? "review=1" : "");
    let root = null, resultsEl = null, searchEl = null, unsubData = null, unsubScope = null, sel = 0, mapHost = null, map = null, mapD = null;
    const self = {};
    const q = () => (inUrl ? new URLSearchParams(location.search) : own);
    function setParam(k, v, full = true) {
      if (inUrl) {
        const u = new URL(location.href);
        v ? u.searchParams.set(k, v) : u.searchParams.delete(k);
        history.replaceState(history.state, "", u);
      } else v ? own.set(k, v) : own.delete(k);
      full ? render() : renderResults();
    }
    const data = () => shared.data;
    const facts = (r) => data().review?.facts?.[r.id] ?? { reviewed: null, run: null, run_head: null, goals: [], differs: false, linked: [] };
    const inGoal = (r) => goal == null || facts(r).goals.some((x) => x.goal === goal);
    const howIn = (r) => facts(r).goals.find((x) => x.goal === goal)?.how ?? null;
    /** The rows this Ledger covers before its filters: the project scope in the lane, the goal's rows on a goal. */
    function base() {
      const d = data();
      if (goal != null) return d.rows.filter(inGoal);
      const scoped = new Set(Filter.view("ledger", d.rows).visible); // the project scope (scope.js); a grant for all stays
      return d.rows.filter((r) => scoped.has(r.id));
    }
    const reviewing = () => q().get("review") === "1";
    const mapMode = () => !reviewing() && q().get("lv") !== "list";

    /** The rows the filters keep; `skip` leaves one filter out (for that filter's own counts). */
    function kept(skip) {
      const p = q(), proj = p.get("project"), kind = p.get("kind"), basis = p.get("basis"), status = p.get("status"), grant = p.get("grant"), actor = p.get("actor");
      const text = (skip === "text" ? "" : searchEl?.value ?? p.get("q") ?? "").trim().toLowerCase();
      const hist = p.get("all") === "1" || STATUSES.slice(5).includes(status ?? "");
      return base().filter((r) => (hist || r.current || String(r.id) === p.get("d"))
        && (r.kind !== "review" || kind === "review") // the owner's review rows show when asked for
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
      const cur = rows.filter((r) => r.current && r.kind !== "review");
      const by = countBy(cur, (r) => r.basis), pend = cur.filter((r) => r.shown_status === "pending owner").length;
      return h("div", { class: "lstrip" },
        ...BASES.map((b) => h("button", { type: "button", "data-op": "ui:view", class: `cstat${q().get("basis") === b ? " on" : ""}`, onclick: () => setParam("basis", q().get("basis") === b ? "" : b) },
          h("div", { class: "clabel" }, data().bases[b]), h("div", { class: "cval" }, String(by.get(b) ?? 0)))),
        h("button", { type: "button", "data-op": "ui:view", class: `cstat${pend ? " hot" : ""}${q().get("status") === "pending owner" ? " on" : ""}`, onclick: () => setParam("status", q().get("status") === "pending owner" ? "" : "pending owner") },
          h("div", { class: "clabel" }, "pending owner"), h("div", { class: "cval" }, String(pend))));
    }

    /** Active agents: the rows in progress this Ledger covers, oldest first; a click opens the row. */
    function activeStrip() {
      const ids = new Set(base().map((r) => r.id));
      const rows = (data().active ?? []).filter((r) => ids.has(r.id)), stale = rows.filter((r) => r.stale).length;
      if (goal != null && !rows.length) return null;
      return h("div", { id: goal == null ? "ledger-active" : null, class: "lactive" },
        h("h4", {}, "Active agents ", h("span", { class: "muted" }, `${rows.length}`), stale ? h("span", { class: "chip hot", title: `in progress for over ${data().stale_h} h (ledger.active_stale_h): finished, or still going?` }, ` ${stale} stale`) : null),
        rows.length ? h("div", { class: "lagents" }, ...rows.map((r) => h("button", { type: "button", "data-op": "decision", class: `lagent${r.stale ? " stale" : ""}`, title: `${r.title}${r.stale ? ` · stale: over ${data().stale_h} h in progress; finish it: chaos decide finish ${r.id} --status …` : ""}`, onclick: () => setParam("d", String(r.id)) },
          h("span", { class: "lid mono" }, `D${r.id}`), h("b", { class: "lagentname" }, r.agent || r.by),
          h("span", { class: `lage${r.stale ? " hot" : ""}` }, span(r.age_s)), h("span", { class: "ltag" }, r.project),
          r.stale ? h("span", { class: "chip hot" }, "stale") : null,
          h("span", { class: "ltitle muted" }, r.title))))
          : h("p", { class: "muted small" }, "No agent is at work. An agent opens its row with chaos decide start, and ends it with chaos decide finish."));
    }

    // ---- evidence: MR/PR numbers, item ids, D ids and links become clickable; a sha copies ----
    function linkify(text) {
      const refs = data().review?.refs ?? {};
      const out = [];
      let last = 0;
      const re = /https?:\/\/[^\s,;)]+|(?<![\w/])D(\d+)\b|(?<![\w/])[#!](\d+)\b|\b[0-9a-f]{7,40}\b/g;
      for (const m of text.matchAll(re)) {
        if (m.index > last) out.push(text.slice(last, m.index));
        const t = m[0];
        if (/^https?:/.test(t)) out.push(h("a", { href: t, target: "_blank", rel: "noreferrer", "data-op": "open" }, t.length > 60 ? `${t.slice(0, 59)}…` : t));
        else if (m[1]) out.push(h("a", { "data-op": "decision", href: `/approvals?d=${m[1]}#ledger`, class: "lref", onclick: (e) => { e.preventDefault(); openRow(Number(m[1])); } }, t));
        else if (m[2]) {
          const x = refs[t];
          out.push(!x ? h("span", { class: "mono" }, t) : t.startsWith("!") && x.link ? h("a", { href: x.link, target: "_blank", rel: "noreferrer", "data-op": "open", class: "lref", title: `#${x.item} ${x.title}` }, t)
            : h("a", { "data-op": "show", href: `/item/${x.item}`, class: "lref", title: x.title, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id: x.item }); } }, t));
        } else out.push(h("button", { type: "button", class: "lsha mono", "data-op": "ui:copy-text", title: "copy", onclick: () => navigator.clipboard?.writeText(t).then(() => toast("copied"), () => {}) }, t.slice(0, 12)));
        last = m.index + t.length;
      }
      if (last < text.length) out.push(text.slice(last));
      return out;
    }
    /** D<id>: this Ledger's row if it holds it, else the lane's. */
    function openRow(id) {
      const r = data()?.rows.find((x) => x.id === id);
      if (r && (goal == null || inGoal(r))) { if (reviewing()) setParam("review", ""); self.open(id); return; }
      if (globalThis.LedgerLane && location.pathname.startsWith("/approvals")) { LedgerLane.open(id); return; }
      location.href = `/approvals?d=${id}${r && !r.current ? "&all=1" : ""}#ledger`;
    }
    const goalTitle = (id) => data().review?.goals?.find((g) => g.id === id)?.title ?? `#${id}`;
    function goalBadges(r) {
      const gs = facts(r).goals.filter((x) => x.goal !== goal);
      return gs.length ? h("span", { class: "lgoals" }, ...gs.map((x) => h("a", { "data-op": "goals", class: "ltag lgoal", href: `/work/goals#g-${x.goal}`, title: `${goalTitle(x.goal)}${HOW[x.how] ? ` (${HOW[x.how]})` : ""}` },
        `#${x.goal} ${goalTitle(x.goal).slice(0, 24)}`, HOW[x.how] ? h("i", { class: "lhow" }, ` ${HOW[x.how]}`) : null))) : null;
    }
    const howMark = (r) => (goal != null && HOW[howIn(r)] ? h("span", { class: "chip lhowchip", title: { auto: "its evidence names an item under this goal, or an MR or PR one of them references", run: "part of a run already in this goal", project: "its project is this goal's (no link)" }[howIn(r)] }, HOW[howIn(r)]) : null);

    const open = new Set();
    function rowEl(r, children = null) {
      const isOpen = open.has(r.id) || String(r.id) === q().get("d");
      const toggle = () => { isOpen ? open.delete(r.id) : open.add(r.id); if (String(r.id) === q().get("d")) setParam("d", "", false); else renderResults(); };
      const fact = (k, v) => (v ? h("div", {}, h("span", { class: "muted" }, `${k}: `), v) : null);
      const field = (k, name) => { const f = shown(r, name); return f ? fact(k, shownEl(f)) : null; };
      const f = facts(r);
      return h("div", { class: `lrow s-${slug(r.shown_status)}${r.current ? "" : " old"}${isOpen ? " open" : ""}`, id: `ledger${goal ?? ""}-d${r.id}` },
        h("button", { class: "lhead", type: "button", "data-op": "decision", "aria-expanded": String(isOpen), onclick: toggle },
          h("span", { class: "lid mono" }, `D${r.id}`), h("span", { class: "muted lday" }, day(r.at)),
          h("span", { class: "ltag", style: Projects.of({ name: r.project }).length ? `--pc:${Projects.color(Projects.of({ name: r.project })[0])};border-left:3px solid var(--pc)` : "" }, r.project), h("span", { class: "ltag" }, r.kind),
          h("span", { class: `chip lst` }, r.shown_status),
          h("span", { class: "ltitle" }, r.title, f.differs ? h("span", { class: "chip ldiff", title: "chosen differs from recommended" }, " ≠") : null, f.reviewed ? h("span", { class: "chip lrev", title: `reviewed ${f.reviewed.v} (D${f.reviewed.by})` }, ` ✓`) : null),
          h("span", { class: "lchosen muted" }, r.kind === "grant" ? r.scope : r.chosen || (r.recommended && r.recommended !== ONLY_PATH ? `recommends ${r.recommended}` : shown(r, "chosen")?.text ?? "")),
          h("span", { class: "lbasis", title: data().bases[r.basis] }, r.basis_text), h("span", { class: "muted lby" }, r.by)),
        Media.thumbs("decision", r.id, 3), // beside the head, not in it: a button can't hold buttons
        isOpen ? h("div", { class: "ldetail" },
          field("Recommended", "recommended"), field("Chosen", "chosen"),
          fact("Basis", `${data().bases[r.basis]}${r.basis_ref ? `: ${r.basis_ref}` : ""}${r.grant_id ? ` (D${r.grant_id})` : ""}`),
          fact("Status", `${r.shown_status}${r.status_why ? ` (${r.status_why})` : ""}`),
          fact("Agent", r.agent), fact("Running", r.current && r.active_since != null ? `for ${span(Math.max(0, Math.floor(Date.now() / 1000) - r.active_since))}` : ""), fact("Ran", r.ran_s != null ? span(r.ran_s) : ""),
          fact("Scope", r.scope), fact("Not covered", r.excludes.join(" · ")), r.evidence ? h("div", {}, h("span", { class: "muted" }, "Evidence: "), ...linkify(r.evidence)) : null,
          f.goals.length ? h("div", {}, h("span", { class: "muted" }, "Goals: "), goalBadges(r) ?? `#${goal}`) : null,
          f.reviewed ? fact("Reviewed", `${f.reviewed.v}${f.reviewed.text ? `: ${f.reviewed.text}` : ""} (D${f.reviewed.by}, ${stamp(f.reviewed.at)})`) : null,
          r.links.length ? h("div", {}, h("span", { class: "muted" }, "Links: "), ...r.links.map((id) => h("a", { "data-op": "show", class: "ichip", href: `/item/${id}`, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id }); } }, `#${id}`))) : null,
          r.supersedes ? h("div", {}, h("span", { class: "muted" }, "Supersedes: "), h("a", { "data-op": "decision", href: `?d=${r.supersedes}&all=1`, onclick: (e) => { e.preventDefault(); openRow(r.supersedes); } }, `D${r.supersedes}`)) : null,
          r.superseded_by ? h("div", {}, h("span", { class: "muted" }, `${r.shown_status === "reversed" ? "Reversed" : "Superseded"} by: `), h("a", { "data-op": "decision", href: `?d=${r.superseded_by}`, onclick: (e) => { e.preventDefault(); openRow(r.superseded_by); } }, `D${r.superseded_by}`)) : null,
          r.current && r.kind !== "grant" ? h("p", { class: "muted small" }, "Change it at a terminal: ", h("code", {}, `board decide supersede ${r.id} --status applied --basis owner`)) : null) : null,
        children?.length ? h("details", { class: "lrun", open: open.has(`run${r.id}`) }, h("summary", { onclick: (e) => { e.preventDefault(); open.has(`run${r.id}`) ? open.delete(`run${r.id}`) : open.add(`run${r.id}`); renderResults(); } }, `${children.length} row${children.length === 1 ? "" : "s"} in this run`),
          h("div", { class: "lrunrows" }, ...children.map((c) => rowEl(c)))) : null);
    }
    /** Group by run: a run's rows fold under its head (the current end of its start row's chain). */
    function byRun(rows) {
      const ids = new Set(rows.map((r) => r.id)), under = new Map(), out = [];
      for (const r of rows) {
        const hd = facts(r).run_head;
        if (hd != null && hd !== r.id && ids.has(hd)) (under.get(hd) ?? under.set(hd, []).get(hd)).push(r);
      }
      for (const r of rows) { const hd = facts(r).run_head; if (hd == null || hd === r.id || !ids.has(hd)) out.push(rowEl(r, under.get(r.id))); }
      return out;
    }

    // ---- review mode ----
    const reviewBases = () => (q().get("rbasis") ?? data().review?.bases?.join(",") ?? BASES.join(",")).split(",").filter(Boolean);
    /** The units review shows, oldest first: a run (its head and the unreviewed rows in it) or one row. */
    function units() {
      const bases = new Set(reviewBases()), differsOnly = q().get("differs") === "1", missingOnly = q().get("missing") === "1";
      const rows = kept().filter((r) => reviewable(r) && bases.has(r.basis) && !facts(r).reviewed && (!differsOnly || facts(r).differs) && (!missingOnly || r.missing?.length));
      const all = data().rows, m = new Map();
      for (const r of rows) {
        const f = facts(r), k = f.run != null ? `r${f.run}` : `d${r.id}`;
        const u = m.get(k) ?? { run: f.run, head: f.run != null ? all.find((x) => x.id === f.run_head) ?? r : r, rows: [] };
        u.rows.push(r);
        m.set(k, u);
      }
      return [...m.values()].sort((a, b) => Math.min(...a.rows.map((r) => r.at)) - Math.min(...b.rows.map((r) => r.at)) || a.rows[0].id - b.rows[0].id);
    }
    const shownIds = () => units().flatMap((u) => u.rows.map((r) => r.id));
    const forms = new Map(); // row id → "question" | "reverse" | "link": the open form on a card
    async function act(name, args, done) {
      const r = await op(name, args, { refresh: false });
      if (r.ok) { toast(r.result.compact?.split("\n")[0] ?? "done"); done?.(); await loadShared(); }
      return r.ok;
    }
    const markOk = (ids) => act("decide.ok", { ids: ids.join(",") });
    function cardForm(r) {
      const kind = forms.get(r.id);
      if (!kind) return null;
      const close = () => { forms.delete(r.id); renderResults(); };
      const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
      if (kind === "question") {
        const ta = h("textarea", { "data-op": "decide.question", class: "lqtext", rows: "3", placeholder: `Your question to ${r.by} about D${r.id}…`, "aria-label": "Your question", onkeydown: (e) => { esc(e); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); } });
        const send = () => { if (ta.value.trim()) act("decide.question", { id: r.id, text: ta.value.trim() }, () => forms.delete(r.id)); };
        requestAnimationFrame(() => ta.focus());
        return h("div", { class: "lform" }, h("p", { class: "muted small" }, `A needs-you item for ${r.by}, linked to D${r.id}.`), ta,
          h("div", { class: "lformbtns" }, h("button", { type: "button", class: "primary", "data-op": "decide.question", onclick: send }, "Ask"), h("button", { type: "button", "data-op": "ui:view", onclick: close }, "Cancel")));
      }
      if (kind === "reverse") {
        const why = h("input", { "data-op": "decide.reverse", type: "text", class: "lrwhy", placeholder: "why (required)", "aria-label": "Why it is reversed", onkeydown: (e) => { esc(e); if (e.key === "Enter") send(); } });
        const instead = h("input", { "data-op": "decide.reverse", type: "text", placeholder: "what should be done instead", "aria-label": "Instead", value: facts(r).differs ? r.recommended : "", onkeydown: esc });
        const ev = h("input", { "data-op": "decide.reverse", type: "text", placeholder: "evidence (optional)", "aria-label": "Evidence", onkeydown: esc });
        const send = () => { if (!why.value.trim()) { toast("say why"); why.focus(); return; } act("decide.reverse", { id: r.id, why: why.value.trim(), chosen: instead.value.trim(), evidence: ev.value.trim() }, () => forms.delete(r.id)); };
        requestAnimationFrame(() => why.focus());
        return h("div", { class: "lform" }, h("p", { class: "small" }, h("b", {}, `Supersede D${r.id}`), " · status ", h("span", { class: "chip lst" }, "reversed"), h("span", { class: "muted" }, " · records your call; it doesn't undo the work")),
          h("label", { class: "lfield" }, "Why ", why), h("label", { class: "lfield" }, "Instead ", instead), h("label", { class: "lfield" }, "Evidence ", ev),
          h("div", { class: "lformbtns" }, h("button", { type: "button", class: "primary", "data-op": "decide.reverse", onclick: send }, "Record reversal"), h("button", { type: "button", "data-op": "ui:view", onclick: close }, "Cancel")));
      }
      const gs = data().review?.goals ?? [];
      const pick = h("select", { "data-op": "decide.link", "aria-label": "Goal", onkeydown: esc }, ...gs.map((g) => h("option", { value: String(g.id), ...(g.id === goal ? { selected: true } : {}) }, `#${g.id} ${g.title}`)));
      requestAnimationFrame(() => pick.focus());
      return h("div", { class: "lform" }, h("span", { class: "small" }, `Put D${r.id} under `), pick,
        h("button", { type: "button", class: "primary", "data-op": "decide.link", onclick: () => act("decide.link", { id: r.id, goal: Number(pick.value) }, () => forms.delete(r.id)) }, "Link"),
        h("button", { type: "button", "data-op": "ui:view", onclick: close }, "Cancel"));
    }
    const showForm = (id, kind) => { forms.get(id) === kind ? forms.delete(id) : forms.set(id, kind); renderResults(); };
    /** One review card: the row in full, Recommended and Chosen side by side, and the owner's actions. */
    function card(r, n, extra = {}) {
      const f = facts(r), pending = !f.reviewed && reviewable(r);
      const side = (label, name, cls) => { const v = shown(r, name) ?? { text: "not recorded" };
        return h("div", { class: `lside ${cls}` }, h("div", { class: "clabel" }, label), v.recorded ? h("div", { class: "lsidetext" }, v.text) : h("div", { class: "muted small lunrec", title: v.title ?? "" }, v.text)); };
      const unlinked = !f.goals.some((x) => x.how === "link");
      return h("article", { class: `lcard s-${slug(r.shown_status)}${f.differs ? " differs" : ""}${pending ? "" : " done"}${n === sel ? " sel" : ""}${extra.child ? " child" : ""}`, "data-n": n ?? "", "data-id": r.id, id: `lcard${goal ?? ""}-${r.id}`,
        onclick: (e) => { if (n != null && !e.target.closest("button, a, input, textarea, select")) { sel = n; keyOwner = self; paintSel(); } } },
        h("header", { class: "lcardhead" },
          h("a", { "data-op": "decision", class: "lid mono", href: `/approvals?d=${r.id}#ledger`, onclick: (e) => { e.preventDefault(); openRow(r.id); } }, `D${r.id}`),
          h("b", { class: "lcardtitle" }, r.title),
          f.differs ? h("span", { class: "chip hot ldiffers", title: "chosen was set and differs from the recommended path" }, "differs from recommended") : null,
          howMark(r),
          r.missing?.length ? h("span", { class: "chip lmissing", title: "written before rows had to carry these fields" }, `${r.missing.join(", ")} not recorded`) : null,
          f.reviewed ? h("span", { class: "chip lrev" }, `reviewed: ${f.reviewed.v}`) : null),
        h("div", { class: "lcardmeta small" },
          h("span", { class: "ltag", style: Projects.of({ name: r.project }).length ? `--pc:${Projects.color(Projects.of({ name: r.project })[0])};border-left:3px solid var(--pc)` : "" }, r.project),
          h("span", { class: "ltag" }, r.kind), h("span", {}, r.agent ? `${r.agent} · ${r.by}` : r.by),
          h("span", { class: "muted", title: new Date(r.at * 1000).toLocaleString() }, `${stamp(r.at)} (${ago(r.at)} ago)`), goalBadges(r)),
        h("div", { class: "lsides" }, side("Recommended", "recommended", "lrec"), side("Chosen", "chosen", "lcho")),
        h("div", { class: "lcardfacts small" },
          h("div", {}, h("span", { class: "muted" }, "Basis: "), `${data().bases[r.basis]}${r.basis_ref ? `: ${r.basis_ref}` : ""}${r.grant_id ? ` (D${r.grant_id})` : ""}`),
          h("div", {}, h("span", { class: "muted" }, "Status: "), h("span", { class: "chip lst" }, r.shown_status), r.status_why ? ` ${r.status_why}` : "", r.ran_s != null ? h("span", { class: "muted" }, ` · ran ${span(r.ran_s)}`) : null),
          r.evidence ? h("div", { class: "levidence" }, h("span", { class: "muted" }, "Evidence: "), ...linkify(r.evidence)) : null),
        Media.thumbs("decision", r.id, 6),
        pending ? h("div", { class: "lcardbtns" },
          h("button", { type: "button", class: "primary", "data-op": "decide.ok", title: "mark reviewed (o)", onclick: () => markOk([r.id]) }, "OK"),
          h("button", { type: "button", "data-op": "decide.question", title: "ask the pane that wrote it (q)", onclick: () => showForm(r.id, "question") }, "Question"),
          h("button", { type: "button", "data-op": "decide.reverse", title: "record that you reverse it (r)", onclick: () => showForm(r.id, "reverse") }, "Reverse"),
          unlinked ? h("button", { type: "button", "data-op": "decide.link", title: "put it under a goal", onclick: () => showForm(r.id, "link") }, "Link to goal") : null,
          extra.okRun ? h("button", { type: "button", "data-op": "decide.ok", title: "mark the run's head and every row shown in it reviewed", onclick: () => markOk(extra.okRun) }, `OK run (${extra.okRun.length})`) : null) : null,
        pending ? cardForm(r) : null);
    }
    function renderReview() {
      const us = units(), d = data(), cur = d.review?.cursor, n = us.reduce((k, u) => k + u.rows.length, 0);
      const newSince = cur ? us.flatMap((u) => u.rows).filter((r) => r.id > cur.id).length : n;
      const bases = new Set(reviewBases());
      let i = 0;
      const cards = us.map((u) => {
        if (u.run == null) return card(u.rows[0], i++);
        const kids = u.rows.filter((r) => r.id !== u.head.id), headPending = u.rows.some((r) => r.id === u.head.id);
        const okRun = u.rows.map((r) => r.id);
        return h("section", { class: "lrununit" },
          h("div", { class: "lrunlabel muted small" }, `run D${u.run}${kids.length ? ` · ${kids.length} row${kids.length === 1 ? "" : "s"} to review in it` : ""}`),
          headPending ? card(u.head, i++, { okRun: kids.length ? okRun : null }) : card(u.head, null, {}),
          kids.length ? h("details", { class: "lrunkids", open: !open.has(`fold${u.run}`) }, h("summary", { onclick: (e) => { e.preventDefault(); open.has(`fold${u.run}`) ? open.delete(`fold${u.run}`) : open.add(`fold${u.run}`); renderResults(); } }, `${kids.length} row${kids.length === 1 ? "" : "s"} in this run`, !headPending ? h("button", { type: "button", class: "chip", "data-op": "decide.ok", onclick: (e) => { e.stopPropagation(); e.preventDefault(); markOk(okRun); } }, ` OK all ${kids.length}`) : null),
            h("div", { class: "lrunrows" }, ...kids.map((r) => card(r, i++, { child: true })))) : null);
      });
      sel = Math.max(0, Math.min(sel, i - 1));
      resultsEl.replaceChildren(
        h("div", { class: "lrevbar" },
          h("span", { class: "lcursor" }, cur ? `last reviewed ${stamp(cur.at)} (D${cur.id}), ${newSince} new since` : "never reviewed", " · ", h("b", {}, `${n} to review`)),
          h("span", { class: "lrevbases" }, ...BASES.map((b) => h("button", { type: "button", "data-op": "ui:view", class: `chip${bases.has(b) ? " on" : ""}`, title: `show rows on the basis ${d.bases[b]}`,
            onclick: () => { const nb = new Set(bases); nb.has(b) ? nb.delete(b) : nb.add(b); setParam("rbasis", [...nb].join(",") === (d.review?.bases ?? []).join(",") ? "" : [...nb].join(",") || "none", false); } }, d.bases[b]))),
          h("button", { type: "button", "data-op": "ui:view", class: `chip${q().get("differs") === "1" ? " on" : ""}`, title: "only rows whose chosen differs from recommended", onclick: () => setParam("differs", q().get("differs") === "1" ? "" : "1", false) }, "≠ differs only"),
          h("button", { type: "button", "data-op": "ui:view", class: `chip${q().get("missing") === "1" ? " on" : ""}`, title: "only rows missing recommended or chosen (written before rows had to carry them)", onclick: () => setParam("missing", q().get("missing") === "1" ? "" : "1", false) }, "missing fields"),
          h("button", { type: "button", class: "chip", "data-op": "decide.ok", disabled: !n, title: "mark every row shown here reviewed (A)", onclick: () => markAll() }, `Mark all shown reviewed (${n})`)),
        h("p", { class: "muted small lkeys" }, "j/k move · o OK · q question · r reverse · A mark all shown reviewed"),
        ...(cards.length ? cards : [h("p", { class: "muted pad" }, data().rows.length ? "Nothing waits for your review here." : "No decisions yet.")]));
    }
    function markAll() {
      const ids = shownIds();
      if (!ids.length) return;
      if (ids.length > 1 && !confirm(`Mark ${ids.length} rows reviewed?`)) return;
      markOk(ids);
    }
    const cardsEls = () => [...(resultsEl?.querySelectorAll("article.lcard[data-n]:not([data-n=''])") ?? [])].sort((a, b) => a.dataset.n - b.dataset.n);
    function paintSel() {
      for (const el of resultsEl?.querySelectorAll("article.lcard") ?? []) el.classList.toggle("sel", el.dataset.n === String(sel));
      cardsEls()[sel]?.scrollIntoView({ block: "nearest" });
    }
    /** The review's keys, while this Ledger has them: j/k move, o OK, q question, r reverse, A mark all shown. */
    function onKey(e) {
      if (!self.wantsKeys() || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, select, textarea") || document.querySelector("#help.open")) return;
      const k = e.key, els = cardsEls(), id = Number(els[sel]?.dataset.id);
      const handled = () => { e.preventDefault(); e.stopImmediatePropagation(); };
      if (k === "j" || k === "k") { handled(); sel = Math.max(0, Math.min(els.length - 1, sel + (k === "j" ? 1 : -1))); paintSel(); }
      else if (k === "o" && id) { handled(); markOk([id]); }
      else if (k === "q" && id) { handled(); forms.set(id, "question"); renderResults(); }
      else if (k === "r" && id) { handled(); forms.set(id, "reverse"); renderResults(); }
      else if (k === "A") { handled(); markAll(); }
    }

    /** The map's params: this Ledger's filters, its goal, and the project scope (as the projects it keeps). */
    function mapParams() {
      const p = q(), out = {};
      if (goal != null) out.goal = String(goal);
      for (const k of ["project", "kind", "actor", "status"]) if (p.get(k)) out[k] = p.get(k);
      const text = (searchEl?.value ?? p.get("q") ?? "").trim();
      if (text) out.text = text;
      if (p.get("all") === "1") out.all = "1";
      if (goal == null && data()) { const b = base(); if (b.length < data().rows.length) out.projects = [...new Set(b.map((r) => r.project))].join(",") || "none"; }
      return out;
    }
    function renderMap() {
      if (!mapHost) { mapHost = h("div", { class: "lmap" }); map = Canvas.mount(mapHost, { view: "ledger", params: mapParams }); } else map.load();
      resultsEl.replaceChildren(mapHost);
      const d = q().get("d");
      if (d && d !== mapD) map.show(`v${d}`);
      mapD = d;
    }

    function renderResults() {
      if (!resultsEl || !data()) return;
      if (reviewing()) { renderReview(); return; }
      if (mapMode()) { renderMap(); return; }
      const rows = sorted(kept());
      const group = q().get("group");
      const cur = rows.filter((r) => r.current), by = countBy(cur, (r) => r.basis);
      const tally = BASES.filter((b) => by.get(b)).map((b) => `${data().bases[b]} ${by.get(b)}`).join(" · ");
      const body = !rows.length ? [h("p", { class: "muted" }, base().length ? "Nothing matches." : goal != null ? "No ledger row belongs to this goal yet." : "No decisions yet. Agents add them with board decide.")]
        : group === "project" ? [...countBy(rows, (r) => r.project).keys()].sort().map((p) => h("section", { class: "lgroup", id: `ledger${goal ?? ""}-p-${slug(p)}` },
          h("h3", {}, p, h("span", { class: "muted" }, ` ${rows.filter((r) => r.project === p).length}`)), ...rows.filter((r) => r.project === p).map((r) => rowEl(r))))
        : group === "run" ? byRun(rows) : rows.map((r) => rowEl(r));
      resultsEl.replaceChildren(h("p", { class: "muted small" }, `${rows.length} row${rows.length === 1 ? "" : "s"}${tally ? `: ${tally}` : ""}`), ...body);
      const d = q().get("d");
      if (d) document.getElementById(`ledger${goal ?? ""}-d${d}`)?.scrollIntoView({ block: "center" });
    }

    function render() {
      if (!root) return;
      if (!data()) { root.replaceChildren(h("p", { class: "muted" }, "Loading…")); return; }
      const p = q(), rev = reviewing();
      const projects = countBy(kept("project").filter((r) => r.kind !== "grant"), (r) => r.project), kinds = countBy(kept("kind"), (r) => r.kind), actors = countBy(kept("actor"), (r) => r.by);
      searchEl = h("input", { type: "search", "data-op": "decisions", placeholder: "Search titles, choices, evidence…", "aria-label": "Search the ledger", value: p.get("q") ?? "",
        oninput: (e) => setParam("q", e.target.value.trim(), false) });
      const c = data().chain;
      resultsEl = h("div", { class: "lresults" });
      const toReview = base().filter((r) => reviewable(r) && !facts(r).reviewed && (data().review?.bases ?? []).includes(r.basis)).length;
      const reviewBtn = h("button", { type: "button", "data-op": "ui:view", class: `chip lreviewbtn${rev ? " on" : ""}${toReview ? " hot" : ""}`, "aria-pressed": String(rev), title: "only the rows you haven't reviewed, oldest first, as cards",
        onclick: () => { keyOwner = self; sel = 0; setParam("review", rev ? "" : "1"); } }, rev ? "Review on" : "Review", h("b", {}, ` ${toReview}`));
      const shown = mapMode() ? "map" : "list";
      const lv = rev ? null : h("span", { class: "lv", role: "tablist", "aria-label": "map or list" }, ...[["map", "Map"], ["list", "List"]].map(([v, l]) =>
        h("button", { "data-op": "ui:view", type: "button", role: "tab", class: `chip${shown === v ? " on" : ""}`, "aria-selected": String(shown === v), title: v === "map" ? "goals, runs and rows as a map; click a node for its details" : "every row as a table", onclick: () => setParam("lv", v === "map" ? "" : "list") }, l)));
      root.replaceChildren(h("div", { class: `ledger${rev ? " reviewing" : ""}` },
        h("p", { class: "small lintro" }, lv, " ", reviewBtn, " ", h("span", { class: "muted" }, goal != null ? "The ledger rows that belong to this goal. " : "What was decided, on what basis, and what followed. "),
          h("span", { class: c.ok ? "muted small" : "chip hot" }, c.ok ? `chain intact (${c.rows} rows)` : `chain broken: ${c.why}`)),
        shown === "map" && !rev ? resultsEl : null, // the map comes first; the strips and filters below still steer it
        rev ? null : activeStrip(),
        rev ? null : h("div", { id: goal == null ? "ledger-basis" : null }, h("h4", {}, "By basis"), strip(base())),
        p.get("grant") ? h("p", { class: "small" }, `under grant ${p.get("grant")} `, h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => setParam("grant", "") }, "× every basis")) : null,
        h("div", { class: "lfilters", id: goal == null ? "ledger-rows" : null },
          pills("project", [["", "All projects"], ...[...projects.keys()].sort().map((x) => [x, x])], projects),
          pills("kind", [["", "All kinds"], ...[...kinds.keys()].sort().map((x) => [x, x])], kinds),
          pills("actor", [["", "Anyone"], ...[...actors.keys()].sort().map((x) => [x, `by ${x}`])], actors),
          h("div", { class: "lctl" }, searchEl,
            rev ? null : h("select", { "data-op": "decisions", "aria-label": "status", onchange: (e) => setParam("status", e.target.value) }, h("option", { value: "" }, "status: current"),
              ...STATUSES.map((s) => h("option", { value: s, ...(p.get("status") === s ? { selected: true } : {}) }, s))),
            rev || shown === "map" ? null : h("select", { "data-op": "decisions", "aria-label": "sort", onchange: (e) => setParam("sort", e.target.value === "at" ? "" : e.target.value) },
              ...SORTS.map(([v, l]) => h("option", { value: v, ...((p.get("sort") ?? "at") === v ? { selected: true } : {}) }, `sort: ${l}`))),
            rev || shown === "map" ? null : h("select", { "data-op": "ui:view", "aria-label": "group", onchange: (e) => setParam("group", e.target.value) },
              ...[["", "no grouping"], ["project", "group by project"], ["run", "group by agent run"]].map(([v, l]) => h("option", { value: v, ...((p.get("group") ?? "") === v ? { selected: true } : {}) }, l))),
            rev ? null : h("label", { class: "small" }, h("input", { type: "checkbox", "data-op": "ui:view", checked: p.get("all") === "1", onchange: (e) => setParam("all", e.target.checked ? "1" : "") }), " history"))),
        shown === "map" && !rev ? null : resultsEl, goal == null ? Media.gallery() : null));
      renderResults();
    }

    /** The jump palette's targets in this Ledger (approvals.js adds the lane's to the page's). */
    function jumpTargets() {
      if (!data()) return [];
      const rows = sorted(kept());
      return [
        { label: "Ledger: review", anchor: () => { keyOwner = self; setParam("review", "1"); }, group: "Filter" },
        { label: "Ledger: active agents", anchor: "ledger-active", group: "Section", badge: String(data().active?.length ?? 0) },
        { label: "Ledger: by basis", anchor: "ledger-basis", group: "Section" },
        { label: "Ledger: media", anchor: "ledger-media", group: "Section" },
        { label: "Pending owner", anchor: () => setParam("status", "pending owner"), group: "Filter", badge: String(data().counts.pending_owner) },
        ...[...new Set(data().rows.map((r) => r.project))].sort().map((p) => ({ label: `Project ${p}`, anchor: () => { setParam("project", p); }, group: "Filter" })),
        ...rows.slice(0, 200).map((r) => ({ label: `D${r.id} ${r.title}`, anchor: () => setParam("d", String(r.id)), group: r.project, badge: r.shown_status })),
      ];
    }
    Object.assign(self, {
      mount(el) {
        root = el; el.classList.add("ledger-lane");
        if (reviewing()) keyOwner = self;
        render();
        unsubData = subscribe(() => { render(); root?.dispatchEvent(new CustomEvent("ledgerload", { bubbles: true })); });
        if (inUrl) unsubScope = Filter.subscribe("ledger", render);
        addEventListener("keydown", onKey, true);
        el.addEventListener("pointerdown", () => { keyOwner = self; });
      },
      unmount() { unsubData?.(); unsubScope?.(); unsubData = unsubScope = null; mapHost = map = mapD = null; removeEventListener("keydown", onKey, true); if (keyOwner === self) keyOwner = null; root = null; resultsEl = null; searchEl = null; },
      jumpTargets,
      /** Open one row (D<id>), history shown if it was superseded, and bring it into view. */
      open(id) {
        const r = data()?.rows.find((x) => x.id === Number(id));
        if (inUrl) {
          const u = new URL(location.href);
          u.searchParams.set("d", String(id));
          u.searchParams.delete("review");
          if (r && !r.current) u.searchParams.set("all", "1");
          history.replaceState(history.state, "", u);
        } else { own.set("d", String(id)); own.delete("review"); if (r && !r.current) own.set("all", "1"); }
        render();
        document.getElementById(`ledger${goal ?? ""}-d${id}`)?.scrollIntoView({ block: "center" });
      },
      /** Keep only the rows that cite this grant (the Grants lane's "rows under it"); the same name again clears it. */
      filterGrant(name) { setParam("grant", q().get("grant") === name ? "" : name); document.getElementById("ledger")?.scrollIntoView({ block: "start" }); },
      /** Rows that cite a grant by name (current rows only). */
      rowsUnder(name) { return data() ? data().rows.filter((r) => r.current && r.basis === "grant" && r.basis_ref === name).length : null; },
      counts() { return data() ? { rows: data().rows.filter((r) => r.current && r.kind !== "review").length, pending_owner: data().counts.pending_owner, active: data().active?.length ?? 0 } : null; },
      /** True while this Ledger is in review mode and holds the keys, and is on screen (approvals.js then leaves j/k to it). */
      wantsKeys() {
        if (!root || keyOwner !== self || !reviewing()) return false;
        const b = root.getBoundingClientRect();
        return b.bottom > 0 && b.top < innerHeight;
      },
    });
    return self;
  }
  /** True while a Ledger in review mode holds the keys and is on screen: other pages' j/k handlers leave the key to it. */
  globalThis.Ledger = { create, reload: loadShared, wantsKeys: () => keyOwner?.wantsKeys() ?? false, shown };
  globalThis.LedgerLane = create();
})();
