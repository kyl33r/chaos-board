// The overview cards' own views (docs/board-glance.md, "Card views"): each card on the Board opens a view made for its
// job, at /work/board/<card> (public/route.js). One frame for all of them (a head with the card's name and its headline
// numbers, its actions, then its content); each view fills the content its own way. They read what the glance reads
// (public/glance.js hands them ctx); everything inside stays clickable to its own page. The deep subpages stay as they were.
(() => {
  const GiB = 2 ** 30;
  const gb = (b) => (b == null ? "–" : b >= 100 * GiB ? `${Math.round(b / GiB)}G` : `${(b / GiB).toFixed(1)}G`);
  const pct = (a, b) => (a == null || !b ? null : Math.max(0, Math.min(100, Math.round((100 * a) / b))));
  const midnight = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return Math.floor(d / 1000); };
  const when = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  // ---- the frame ----
  /** { title, stats: [{ label, value, state }], actions: [Nodes], body: [Nodes], cls } */
  function frame(o) {
    return h("section", { class: `cv${o.cls ? ` ${o.cls}` : ""}`, "aria-label": o.title },
      h("header", { class: "cvhead" },
        h("h2", { class: "cvtitle" }, o.title),
        h("div", { class: "cvstats" }, ...(o.stats ?? []).filter(Boolean).map((s) => h("span", { class: `cvstat${s.state ? ` s-${s.state}` : ""}` }, h("b", {}, s.value), " ", h("span", { class: "muted" }, s.label)))),
        h("span", { class: "spacer" }),
        h("div", { class: "cvacts" }, ...(o.actions ?? []).filter(Boolean))),
      h("div", { class: "cvbody" }, ...[].concat(o.body ?? []).filter(Boolean)));
  }
  const link = (href, label, op = "focus", cls = "chip") => h("a", { "data-op": op, class: cls, href }, label);
  /** A labelled bar: what fills it, of what, in words beside it. */
  function gauge(label, p, text, state) {
    return h("div", { class: `cvgauge${state ? ` s-${state}` : ""}`, title: `${label}: ${text}` },
      h("span", { class: "cvglabel muted" }, label),
      h("span", { class: "cvgbar" }, p == null ? null : h("span", { style: `width:${p}%` })),
      h("span", { class: "cvgtext" }, text));
  }
  const empty = (text) => h("p", { class: "muted cvempty" }, text);
  const section = (title, ...kids) => h("section", { class: "cvsect" }, h("h3", {}, title), ...kids);

  // ---- compute: what needs attention, then one panel per machine ----
  function compute(x) {
    if (!x.ms) return frame({ title: "Compute", body: empty("reading machines…") });
    const cards = x.C.strip(x.ms), alerts = x.C.attention(cards), byKey = new Map(x.ms.map((m) => [m.key, m]));
    const ok = cards.filter((c) => c.state === "green").length;
    const queue = x.D.compute?.queue ?? [];
    const panel = (c) => {
      const m = byKey.get(c.key);
      const top = (m.procs?.list ?? []).slice(0, 5);
      const trend = m.storage?.trend?.points?.map((p) => p.free) ?? null;
      return h("article", { class: `cvpanel s-${c.state}`, id: `m-${c.key}` },
        h("div", { class: "cvphead" }, h("span", { class: `gdot s-${c.state}` }), h("b", {}, c.name), c.here ? h("span", { class: "muted small" }, "this machine") : null,
          h("span", { class: "spacer" }), link(Route.href("cleanup", { machine: m.opName ?? c.key }), "Cleanup ›", "focus"), " ", link(`/fleet/resources?m=${encodeURIComponent(c.key)}`, "Resources ›", "compute")),
        c.alerts.length ? h("ul", { class: "cvalerts" }, ...c.alerts.map((a) => h("li", { class: `s-${a.state}` }, h("span", { class: `gdot s-${a.state}` }), " ", a.why))) : h("p", { class: "muted small" }, "ok"),
        gauge("CPU", c.cpu, c.cpu != null ? `${c.cpu}%${c.cpu_src === "top processes" ? " (top processes)" : ""}` : c.load ? `load ${c.load.l1?.toFixed(1)} / ${c.load.cores}` : "–", c.cpu >= 90 ? "amber" : null),
        c.mem ? gauge("memory", pct(c.mem.used, c.mem.total), `${gb(c.mem.used)} of ${gb(c.mem.total)}${c.mem.pressure ? ` · ${c.mem.pressure}` : ""}`, c.mem.pressure === "critical" ? "red" : c.mem.pressure === "warn" ? "amber" : null) : null,
        c.swap ? gauge("swap", pct(c.swap.used, c.swap.total), `${gb(c.swap.used)} of ${gb(c.swap.total)}`, c.swap.used / c.swap.total >= 0.9 ? "amber" : null) : null,
        c.disk ? gauge("disk", c.disk.total ? pct(c.disk.total - c.disk.free, c.disk.total) : null, `${gb(c.disk.free)} free${c.disk.total ? ` of ${gb(c.disk.total)}` : ""}${c.disk.floor != null ? ` · floor ${gb(c.disk.floor)}` : ""}`, c.alerts.some((a) => a.short.startsWith("disk")) ? c.state : null) : null,
        trend ? h("div", { class: "cvtrend muted small" }, "free disk, last day ", x.sparkline(trend, { w: 140, h: 22, label: "free disk over the last day" })) : null,
        c.jobs ? h("p", { class: "cvfq" }, h("b", {}, `${c.jobs.running}`), " running · ", h("b", {}, `${c.jobs.queued}`), " queued", c.jobs.reserved ? ` · ${gb(c.jobs.reserved)} reserved` : "") : null,
        top.length ? h("table", { class: "cvtable" }, h("tbody", {}, ...top.map((p) => h("tr", {}, h("td", { class: "mono" }, p.comm), h("td", { class: "n" }, `${p.cpu.toFixed(0)}%`), h("td", { class: "n muted" }, x.age(p.age_s)))))) : null);
    };
    return frame({ title: "Compute", cls: "cv-compute",
      stats: [{ label: "machines", value: cards.length }, { label: "need a look", value: new Set(alerts.map((a) => a.key)).size, state: alerts.some((a) => a.state === "red") ? "red" : alerts.length ? "amber" : "green" }, { label: "ok", value: ok, state: "green" }, { label: "queued in fleetq", value: queue.length }],
      actions: [link("/fleet/resources", "Resources", "compute"), link("/fleet/jobs", "Jobs", "jobs"), link("/fleet", "Fleet", "fleet")],
      body: [
        section("Needs attention", alerts.length ? h("ol", { class: "cvlist" }, ...alerts.map((a) => h("li", { class: `s-${a.state}` }, h("span", { class: `gdot s-${a.state}` }), " ",
          h("a", { "data-op": "compute", href: `#m-${a.key}` }, h("b", {}, a.name)), " ", a.why))) : empty(`all ${cards.length} machines ok`)),
        h("div", { class: "cvpanels" }, ...cards.map(panel)),
        section(`fleetq queue (${queue.length})`, queue.length ? h("table", { class: "cvtable" }, h("tbody", {}, ...queue.slice(0, 10).map((j, k) => h("tr", {},
          h("td", { class: "n muted" }, String(k + 1)), h("td", { class: "mono" }, j.id), h("td", {}, [j.repo, j.check].filter(Boolean).join(" / ") || j.label || "command"), h("td", { class: "muted" }, j.pane ?? ""), h("td", { class: "n" }, x.age(j.age_s)), h("td", { class: "n" }, gb(j.memory_bytes)))))) : empty("nothing queued")),
      ] });
  }

  // ---- your moves: work through the queue, one move at a time ----
  function moves(x) {
    const viaMoves = !!globalThis.Moves?.data;
    const list = viaMoves ? (Moves.data.moves ?? []).map((m) => ({ n: m.n, id: m.ids?.[0] ?? m.id, title: m.title, text: m.text, facts: [["costs", m.cost_word], ["where", m.where_word], ["unblocks", m.unblocks || (m.unblocks_n ? `${m.unblocks_n}` : "")], ["goal", m.goal_title ? `${m.step_n != null ? `step ${m.step_n} of ` : ""}${m.goal_title}` : ""]], href: Route.href("move", { id: m.ids?.[0] ?? m.id }), move: m }))
      : (() => { const d = x.movesData(); return [...d.moves, ...d.older].map((m) => ({ n: m.n, id: m.id, title: m.title, text: m.ask, facts: [["table", m.table], ["what to say or type", m.ask]], href: Route.href("item", { id: m.id }), item: m, older: d.older.includes(m) })); })();
    if (!list.length) return frame({ title: "Your moves", stats: [{ label: "moves", value: 0, state: "green" }], body: empty("nothing waits on you") });
    const q = new URLSearchParams(location.search), at = Math.max(1, Math.min(list.length, Number(q.get("n")) || 1)), cur = list[at - 1];
    const go = (n) => { const u = new URL(location.href); u.searchParams.set("n", String(n)); history.replaceState(history.state, "", u); x.render(); };
    const done = async () => { const r = viaMoves ? await op("ask.done", { id: cur.id }, { refresh: false }) : await Actions.run("done", { kind: "item", id: cur.id }); if (r && r.ok !== false) { toast(`#${cur.n} done`); x.tick(true); } };
    keys.moves = (e) => {
      if (e.key === "j" || e.key === "ArrowRight") return go(Math.min(list.length, at + 1)), true;
      if (e.key === "k" || e.key === "ArrowLeft") return go(Math.max(1, at - 1)), true;
      if (e.key === "c" && cur.text) return x.copy(cur.text), true;
      if (e.key === "o") return done(), true;
      if (e.key === "Enter") return (location.href = cur.href), true;
      return false;
    };
    return frame({ title: "Your moves", cls: "cv-moves",
      stats: [{ label: "moves", value: list.filter((m) => !m.older).length, state: "red" }, list.some((m) => m.older) ? { label: "older", value: list.filter((m) => m.older).length, state: "amber" } : null, { label: "now on", value: `#${at}` }],
      actions: [link("/approvals#decide", "Approvals", "needs"), link("/work/goals#moves", "Focus", "goals")],
      body: [
        h("article", { class: "cvcurrent" },
          h("div", { class: "cvcurn" }, `#${cur.n}`),
          h("div", { class: "cvcurbody" },
            h("h3", {}, h("a", { "data-op": viaMoves ? "goals" : "show", href: cur.href }, cur.title)),
            cur.text ? h("code", { class: "cvcurtext" }, cur.text) : null,
            h("dl", { class: "gpopfacts" }, ...cur.facts.filter(([, v]) => v).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
            h("div", { class: "cvcuracts" },
              h("button", { type: "button", "data-op": "ui:view", disabled: at <= 1, onclick: () => go(at - 1) }, "‹ previous (k)"),
              h("button", { type: "button", "data-op": "ui:view", disabled: at >= list.length, onclick: () => go(at + 1) }, "next (j) ›"),
              cur.text ? h("button", { type: "button", "data-op": "ui:copy-text", onclick: () => x.copy(cur.text) }, "Copy (c)") : null,
              h("button", { type: "button", class: "primary", "data-op": viaMoves ? "ask.done" : "ui:act", onclick: done }, "Done (o)"),
              h("a", { "data-op": viaMoves ? "goals" : "show", class: "chip", href: cur.href }, "open its page (Enter) ›")))),
        section("The queue", h("ol", { class: "cvlist cvqueue" }, ...list.map((m, k) => h("li", { class: `${k + 1 === at ? "on" : ""}${m.older ? " older" : ""}` },
          h("button", { type: "button", class: "gwn", "data-op": "ui:view", title: "work on this one", onclick: () => go(k + 1) }, String(m.n)), " ",
          h("a", { "data-op": viaMoves ? "goals" : "show", href: m.href }, m.title), m.older ? h("span", { class: "muted small" }, " · older") : null)))),
      ] });
  }

  // ---- running now: runs and agents by machine ----
  function running(x) {
    const all = x.runningData(), live = all.filter((r) => !r.stale), stale = all.filter((r) => r.stale);
    const by = new Map();
    for (const r of live) (by.get(r.machine) ?? by.set(r.machine, []).get(r.machine)).push(r);
    const rowOf = (r) => h("li", { class: `cvrun${r.stale ? " stale" : ""}` },
      h("span", { class: "gwn" }, String(r.n)),
      h("span", { class: "cvrunwhat" }, h("a", { "data-op": r.item ? "show" : "run.list", href: x.runHref(r), title: r.what }, r.what), h("span", { class: "muted small" }, ` ${r.kind === "agent" ? `agent D${r.id}` : r.kind === "job" ? "fleetq job" : `run #${r.id}`}`)),
      h("span", { class: "cvrunage", title: "elapsed" }, x.age(r.elapsed_s)),
      r.cap ? gauge("cost", pct(r.cost ?? 0, r.cap), `$${r.cost ?? 0} of $${r.cap}`, r.cost != null && r.cost >= r.cap ? "red" : null) : h("span", { class: "muted small cvnocap" }, r.cost != null ? `$${r.cost}` : "no cap said"),
      r.step ? gauge("step", pct(r.step.n, r.step.of), `${r.step.n} of ${r.step.of}`) : h("span", { class: "muted small" }, ""),
      r.stop ? h("button", { type: "button", class: "gwact", "data-op": "ui:copy-text", title: `copy the line that stops it: ${r.stop.line} (${r.stop.how})`, onclick: () => x.copy(r.stop.line, r.stop.how) }, "stop") : h("span", {}));
    const spent = live.reduce((a, r) => a + (r.cost ?? 0), 0), caps = live.reduce((a, r) => a + (r.cap ?? 0), 0);
    return frame({ title: "Running now", cls: "cv-running",
      stats: [{ label: "running", value: live.length, state: live.length ? "green" : null }, { label: "machines", value: by.size }, caps ? { label: "spent of caps", value: `$${spent.toFixed(spent < 10 ? 2 : 0)}/$${caps}` } : null, stale.length ? { label: "stale", value: stale.length, state: "amber" } : null],
      actions: [link("/fleet/jobs", "Jobs", "jobs"), link("/fleet/resources#runs", "Run record", "run.list")],
      body: [
        live.length ? null : empty("nothing running"),
        ...[...by].map(([m, rs]) => section(`${m} · ${rs.length}`, h("ol", { class: "cvruns" }, ...rs.map(rowOf)))),
        stale.length ? section(`Stale · ${stale.length} (no heartbeat or report for a while)`, h("ol", { class: "cvruns" }, ...stale.map(rowOf))) : null,
      ] });
  }

  // ---- goals: each goal as a numbered step ladder ----
  function goalsView(x) {
    const gs = (x.D.goals?.goals ?? []).filter((g) => g.status === "open" && x.inScope({ item: g.id }));
    const lines = new Map(x.C.goalLines(gs).map((l) => [l.id, l]));
    const ladder = (g) => {
      const l = lines.get(g.id), cur = g.order?.current?.id ?? g.next?.[0];
      return h("article", { class: "cvgoal", id: `goal-${g.id}` },
        h("div", { class: "cvphead" }, h("span", { class: "rank" }, `${l.rank}.`), h("b", {}, h("a", { "data-op": "goals", href: `/work/goals#g-${g.id}` }, g.title)),
          h("span", { class: "ggbar" }, h("span", { style: `width:${l.pct}%` })), h("span", { class: "muted" }, `${l.done} of ${l.total} done`), l.needs ? h("span", { class: "gbadge2 s-red" }, `${l.needs} need you`) : null),
        h("ol", { class: "cvladder" }, ...(g.steps ?? []).map((s, k) => {
          const blocked = s.state === "blocked" || s.state === "needs";
          return h("li", { class: `s-${s.state}${s.id === cur ? " current" : ""}`, value: String(s.n ?? k + 1) },
            h("span", { class: "gwn" }, String(s.n ?? k + 1)), h("span", { class: `st st-${s.run_state ?? s.state}` }, s.state === "done" ? "✓" : s.id === cur ? "▶" : blocked ? "⛔" : "○"),
            h("a", { "data-op": "show", href: Route.href("item", { id: s.id }) }, s.title),
            s.id === cur ? h("span", { class: "gbadge2" }, "now") : null,
            blocked ? h("span", { class: "cvwhy muted small", title: s.last_report?.text ?? s.note ?? "" }, s.state === "needs" ? "needs you" : "blocked", (s.last_report?.text ?? s.note) ? `: ${(s.last_report?.text ?? s.note).slice(0, 120)}` : "") : null);
        })));
    };
    return frame({ title: "Goals", cls: "cv-goals",
      stats: [{ label: "open goals", value: gs.length }, { label: "steps need you", value: [...lines.values()].reduce((a, l) => a + l.needs, 0), state: "red" }],
      actions: [link("/work/goals", "Focus", "goals")],
      body: gs.length ? gs.map(ladder) : empty("no open goals") });
  }

  // ---- spend: dollars against caps, the burn, who spends ----
  function spend(x) {
    const day = x.D.spend?.usage, week = x.D.spend7?.usage, proj = x.D.spendProj?.usage;
    if (!day) return frame({ title: "Spend", body: empty("reading usage…") });
    const d1 = x.C.dollars(day, x.identities()), d7 = x.C.dollars(week, x.identities());
    const burn = x.burnOf() ?? [];
    const max = Math.max(1, ...burn);
    const bars = h("div", { class: "cvburn", role: "img", "aria-label": "use per hour over the last 24 hours" }, ...burn.map((v, k) => h("span", { title: `${24 - k} h ago: ${x.tok(v)} tokens`, style: `height:${Math.round((100 * v) / max)}%` })));
    const tableOf = (rows, link_) => h("table", { class: "cvtable" }, h("thead", {}, h("tr", {}, h("th", {}, "#"), h("th", {}, "what"), h("th", { class: "n" }, "$"), h("th", { class: "n" }, "tokens"))),
      h("tbody", {}, ...rows.map((r, k) => h("tr", {}, h("td", { class: "n muted" }, String(k + 1)), h("td", {}, link_(r)), h("td", { class: "n" }, r.spend_usd != null ? `$${r.spend_usd}` : "–"), h("td", { class: "n" }, x.tok(r.weighted))))));
    const items = (day.rows ?? []).filter((r) => r.weighted != null).sort((a, b) => b.weighted - a.weighted).slice(0, 10);
    return frame({ title: "Spend", cls: "cv-spend",
      stats: [{ label: "today (24 h)", value: x.usd(d1.usd) }, { label: "7 days", value: x.usd(d7.usd) }, { label: "this month", value: "$–" }, d1.cap ? { label: "monthly caps", value: `$${d1.cap}` } : null, { label: "tokens 24 h", value: x.tok(day.total?.weighted) }, { label: "tokens 7 d", value: x.tok(week?.total?.weighted) }],
      actions: [link("/fleet/spend", "Spend page", "stats")],
      body: [
        d1.usd == null ? h("p", { class: "muted small" }, "Dollars come from the runs' spend logs (none in this window); a month total needs a window the stats don't keep yet.") : null,
        section("Burn, last 24 h (tokens per hour)", bars),
        section("Top spenders, 24 h", items.length ? tableOf(items, (r) => (r.id ? h("a", { "data-op": "show", href: Route.href("item", { id: r.id }) }, r.name) : r.name)) : empty("no usage")),
        section("By project, 7 days", proj?.rows?.length ? tableOf(proj.rows.slice(0, 10), (r) => r.name) : empty(proj ? "no projects" : "reading…")),
      ] });
  }

  // ---- schedules: what failed or never ran, then the next day on a timeline ----
  function schedules(x) {
    if (!x.D.schedules) return frame({ title: "Schedules", body: empty("reading schedules…") });
    const all = x.schedulesAll(), rows = (x.D.schedules.schedules ?? []).filter((s) => s.enabled !== false && (all || s.origin === "ours"));
    const s = x.C.schedules(x.D.schedules.schedules, undefined, all), now = Math.floor(Date.now() / 1000);
    const day = rows.filter((r) => r.next_at != null && r.next_at >= now && r.next_at < now + 86_400).sort((a, b) => a.next_at - b.next_at);
    const one = (r, state, word) => h("li", { class: `s-${state}` }, h("span", { class: `gdot s-${state}` }), " ", h("b", {}, r.name), " ", h("span", { class: "muted" }, `${word} · ${r.where} · ${r.words}`), r.note ? h("div", { class: "muted small" }, r.note) : null);
    return frame({ title: "Schedules", cls: "cv-schedules",
      stats: [{ label: all ? "in all" : "ours", value: s.shown }, { label: "failed", value: s.failed.length, state: s.failed.length ? "red" : null }, { label: "never ran", value: s.never.length, state: s.never.length ? "amber" : null }, { label: "in the next 24 h", value: day.length }],
      actions: [x.schedulesToggle(s, all), link("/work/schedules", "Schedules page", "schedules")],
      body: [
        section("Failed and never ran", s.failed.length || s.never.length ? h("ul", { class: "cvlist" }, ...s.failed.map((r) => one(r, "red", "failed")), ...s.never.map((r) => one(r, "amber", "never ran"))) : empty("none")),
        section("The next 24 hours", day.length ? h("ol", { class: "cvtimeline" }, ...day.map((r) => h("li", {},
          h("span", { class: "cvtime" }, when(r.next_at)), h("span", { class: "cvtrack" }, h("span", { class: "cvdot", style: `left:${((r.next_at - now) / 864).toFixed(1)}%` })),
          h("span", {}, h("b", {}, r.name), h("span", { class: "muted small" }, ` · ${r.where} · in ${x.age(r.next_at - now)}`))))) : empty(all ? "nothing in the next day" : `none of ours in the next day; ${s.others} system and other behind the toggle`)),
      ] });
  }

  // ---- review: the Ledger's review queue (the same component the Approvals page shows) ----
  let reviewEl = null;
  function review(x) {
    if (!reviewEl && globalThis.Ledger?.create) { reviewEl = h("div", { class: "cvledger" }); Ledger.create({ review: true }).mount(reviewEl); }
    const r = x.D.review, g = x.D.selfgrants;
    return frame({ title: "Review", cls: "cv-review",
      stats: [{ label: "to review", value: r?.count ?? 0, state: r?.count ? "amber" : "green" }, { label: "new self-grants", value: g?.since_review ?? 0, state: g?.since_review ? "amber" : null }],
      actions: [link("/approvals#review", "Approvals", "needs"), link("/approvals#ledger", "Ledger", "decisions")],
      body: reviewEl ?? empty("the Ledger isn't loaded on this page") });
  }

  // ---- health: a checklist by kind, each problem with the line that fixes it ----
  function health(x) {
    const now = Math.floor(Date.now() / 1000), soon = 3 * 86_400;
    const fix = (line) => (line ? h("span", { class: "cvfix" }, h("code", {}, line), h("button", { type: "button", class: "gwact", "data-op": "ui:copy-text", onclick: () => x.copy(line) }, "Copy")) : null);
    const ids = x.identities();
    const groups = [
      ["Logins", ids.map((i) => { const bad = i.state && !["ok", "unknown"].includes(i.state), ending = i.expires_at && i.expires_at - now < soon; return { state: bad ? "red" : ending ? "amber" : "green", text: `${i.id}${i.handle ? ` (${i.handle})` : ""}: ${i.state}${i.expires_at ? ` · ends ${new Date(i.expires_at * 1000).toLocaleDateString()}` : ""}`, fix: bad || ending ? i.login : null }; })],
      ["Secrets", (x.D.secrets?.secrets ?? []).map((s) => ({ state: s.status === "expired" ? "red" : s.status === "expiring" ? "amber" : s.status === "ok" ? "green" : null, text: `${s.name}: ${s.status}${s.why ? ` · ${s.why}` : ""}`, fix: s.status === "expired" || s.status === "expiring" ? s.fix_command : null }))],
      ["Grants", (x.D.grants?.grants ?? []).map((g) => ({ state: g.until && g.until - now < soon ? "amber" : "green", text: `${g.title}: ${g.until_text ?? "until revoked"} · ${g.holder}`, fix: g.until && g.until - now < soon ? g.revoke : null }))],
      ["Agents", (x.D.active?.rows ?? []).map((a) => ({ state: a.stale ? "amber" : "green", text: `${a.by}: ${a.title} · ${x.age(a.age_s)}`, fix: a.stale ? `chaos decide finish ${a.id} --status held --why "<what it waits on>"` : null }))],
      ["Runs failed today", (x.D.failed?.runs ?? []).filter((r) => r.ended_at && r.ended_at >= midnight()).map((r) => ({ state: "red", text: `#${r.id} ${r.label} · ${r.machine}`, fix: `chaos run list --state failed` }))],
      ["Board service", [{ state: x.D.health?.service === "service" ? "green" : "amber", text: x.D.health?.service === "service" ? "runs as a service" : "runs by hand", fix: x.D.health?.service === "service" ? null : "chaos service install" }]],
    ];
    const worst = (rs) => (rs.some((r) => r.state === "red") ? "red" : rs.some((r) => r.state === "amber") ? "amber" : "green");
    const problems = groups.flatMap(([, rs]) => rs).filter((r) => r.state === "red" || r.state === "amber");
    return frame({ title: "Health", cls: "cv-health",
      stats: [{ label: "to look at", value: problems.length, state: worst(problems) }, { label: "act now", value: problems.filter((r) => r.state === "red").length, state: "red" }],
      actions: [link("/system/secrets", "Secrets", "secret.list"), link("/fleet/resources?res=identities", "Logins", "compute"), link("/approvals#grants", "Grants", "needs")],
      body: groups.map(([name, rs]) => {
        const bad = rs.filter((r) => r.state === "red" || r.state === "amber");
        return h("section", { class: `cvsect cvcheck s-${worst(rs)}` }, h("h3", {}, h("span", { class: `gdot s-${worst(rs)}` }), ` ${name} `, h("span", { class: "muted" }, bad.length ? `${bad.length} of ${rs.length}` : `${rs.length} ok`)),
          bad.length ? h("ul", { class: "cvlist" }, ...bad.map((r) => h("li", { class: `s-${r.state}` }, h("span", { class: `gdot s-${r.state}` }), " ", r.text, fix(r.fix)))) : null);
      }) });
  }

  // ---- keys a view owns (Your moves: j/k, c, o, Enter); Esc and Backspace stay the Board's (up a level) ----
  const keys = {};
  addEventListener("keydown", (e) => {
    const r = Route.parse(location.pathname, location.search);
    if (!Route.isCard(r) || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    if (keys[r.view]?.(e)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  // ---- one machine's cleanup page: free disk against its floor, then what is left by criticality, then what went ----
  // Auto-clean (storage-autoclean.ts) deletes the safe classes by itself; this page is what it left: Needs you (never
  // auto-deleted), Ready to clean (ticked; one Apply cleans them), Recently cleaned (each with its recovery card's restore line).
  const cleanupData = new Map(); // machine → { at, v }
  let cleanupDry = false, ownerHint = false, dropIgnored = false; // dry run; the "run chaos owner login once" line; "drop ignored files"
  /**
   * What only the owner may do (remove a worktree with unique work, clear caches no grant covers): sent with this browser's
   * owner session (owner-session.ts: its cookie and CSRF token). With none, the page says to run `chaos owner login` once.
   */
  async function ownerClean(x, body, machine) {
    let s = null;
    try { s = await (await fetch("/api/owner/session", { cache: "no-store" })).json(); } catch {}
    if (!s?.owner) { ownerHint = true; x.render?.(); return; }
    const r = await fetch("/api/storage/owner", { method: "POST", headers: { "content-type": "application/json", "x-chaos-csrf": s.csrf }, body: JSON.stringify({ ...body, machine, apply: !cleanupDry, ...(dropIgnored ? { drop_ignored: true } : {}) }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { if (j.code === "owner_login") { ownerHint = true; x.render?.(); } else toast(j.error ?? "failed", "err"); return; }
    toast(String(j.result?.compact ?? "done").split("\n")[0]);
    cleanupData.delete(machine); x.render?.();
  }
  /** A board op from the page (op() in app.js), then the page reads again. */
  async function cleanOp(x, machine, name, args) {
    const r = await op(name, args, { refresh: false });
    if (r.ok) { toast(String(r.result?.compact ?? "done").split("\n")[0]); cleanupData.delete(machine); x.render?.(); }
    return r;
  }
  const copyLine = (line, label) => h("button", { type: "button", "data-op": "ui:copy-text", title: line, onclick: () => navigator.clipboard?.writeText(line).then(() => toast(`copied: ${line}`), () => toast("couldn't copy", "err")) }, label);
  function cleanup(x) {
    const machine = x.params?.machine ?? "";
    const got = cleanupData.get(machine);
    const node = h("div", { class: "cvcleanupwrap" });
    const draw = (v) => node.replaceChildren(cleanupFrame(x, machine, v));
    if (got) draw(got.v); else node.append(frame({ title: `Cleanup · ${machine}`, body: empty("reading the last scan…") }));
    if (!got || Date.now() - got.at > 15_000) fetch(`/api/storage/cleanup?machine=${encodeURIComponent(machine)}`).then((r) => r.json()).then((v) => { cleanupData.set(machine, { at: Date.now(), v }); if (node.isConnected) draw(v); else x.render?.(); }).catch(() => {}); // a newer draw replaced this node: draw again with the answer
    return node;
  }
  /** Apply and Scan now run in the background on the server (storage.apply, storage.find): read the run until it ends, then say what it did. */
  function watchCleanup(x, machine) {
    toast(`${machine}: working… (a recovery card before each delete)`);
    const t = setInterval(async () => {
      let v = null;
      try { v = await (await fetch("/api/storage/find")).json(); } catch { return; }
      const run = v.runs.find((r) => r.host.toLowerCase() === machine.toLowerCase());
      if (!run || run.state === "running") return;
      clearInterval(t);
      toast(run.state === "failed" ? `${machine}: ${run.error}` : run.note?.cleaned?.line ?? `nothing to clean on ${machine}`, run.state === "failed" ? "err" : "");
      cleanupData.delete(machine); x.render?.();
    }, 2000);
  }
  function cleanupFrame(x, machine, v) {
    const ago = (s) => (s == null ? "–" : x.age ? x.age(s) : `${Math.round(s / 60)}m`);
    const d = v.disk;
    const row = (r, acts) => h("tr", { class: `cvcrow s-${r.section}`, title: r.why },
      h("td", { class: "mono" }, r.label), h("td", { class: "muted" }, r.cls), h("td", { class: "n" }, gb(r.bytes)), h("td", { class: "n muted" }, r.age_d == null ? "–" : `${r.age_d} d`), h("td", {}, r.why), h("td", { class: "cvcacts" }, ...acts(r)));
    const table = (rows, acts) => h("table", { class: "cvtable cvcleanup" }, h("thead", {}, h("tr", {}, ...["what", "class", "size", "age", "why", ""].map((t) => h("th", {}, t)))), h("tbody", {}, ...rows.map((r) => row(r, acts))));
    const keep = (r, off = false) => h("button", { type: "button", "data-op": "storage.keep", onclick: async () => { const res = await op("storage.keep", { machine, path: r.path, ...(off ? { off: true } : {}) }, { refresh: false }); if (res.ok) { toast(res.result.compact); cleanupData.delete(machine); x.render?.(); } } }, off ? "Unkeep" : "Keep");
    const btn = (label, title, onclick, op = "ui:owner-clean") => h("button", { type: "button", "data-op": op, title, onclick }, cleanupDry ? `${label} (dry run)` : label);
    const needsActs = (r) => [keep(r),
      r.clean?.startsWith("chaos storage clean-path") ? btn("Clean with recovery bundle", "the owner's call: its recovery card (a bundle of its unpushed commits, a patch of its changes) first, then git worktree remove --force; the branch stays", () => ownerClean(x, { action: "clean-path", path: r.path }, machine))
        : r.clean ? copyLine(r.clean, r.clean.startsWith("fleetq") ? "Clean (fleetq archives it)" : "Clean") : null,
      copyLine(r.terminal, "Open in terminal")].filter(Boolean);
    const stats = [
      d ? { label: `free · floor ${d.floor_pct}%`, value: `${gb(d.free)} (${d.free_pct}%)`, state: d.level === "ok" ? "green" : d.level === "low" ? "red" : "amber" } : { label: "disk", value: "not read yet" },
      d?.full_in_s ? { label: "until full at this pace", value: ago(d.full_in_s), state: d.full_in_s < 3 * 86_400 ? "red" : null } : null,
      { label: "need you", value: v.needs.length, state: v.needs.length ? "amber" : "green" },
      v.scan ? { label: v.scan.ok ? `since the last scan (${v.scan.trigger})` : `since the scan failed: ${v.scan.error}`, value: ago(v.scan.age_s), state: v.scan.ok ? null : "red" } : { label: "scan", value: "not yet" },
    ];
    return frame({ title: `Cleanup · ${machine}`, cls: "cv-cleanup", stats,
      actions: [(() => {
          // One Apply cleans what is ticked under Ready to clean: each checked again, a recovery card first. No new scan.
          const sum = CleanupList.summary(machine, v.ready);
          return h("button", { type: "button", "data-op": "storage.apply", class: "primary", disabled: sum.n && !v.scanning ? null : "", title: "cleans every ticked row below: each checked again (in use, pinned, changed, unique work), a recovery card before each delete; no new scan",
            onclick: async () => { const r = await op("storage.apply", { machine, ...(sum.ids ? { items: sum.ids } : {}), ...(cleanupDry ? { dry_run: true } : {}) }, { refresh: false }); if (r.ok) watchCleanup(x, machine); } },
            v.scanning ? "Working…" : `Apply (${sum.n}, ${CleanupList.size(sum.bytes)})${cleanupDry ? " dry run" : ""}`);
        })(),
        h("button", { type: "button", "data-op": "storage.find", class: "secondary", title: "scans this machine again now (it also scans by itself every few hours); it lists, it cleans nothing unless auto-clean is on",
          onclick: async () => { const r = await op("storage.find", { machines: [machine] }, { refresh: false }); if (r.ok) watchCleanup(x, machine); } }, "Scan now"),
        h("label", { class: "muted small", title: "every button on this page says what it would do and deletes nothing" }, h("input", { type: "checkbox", "data-op": "ui:display", checked: cleanupDry, onchange: (e) => { cleanupDry = e.target.checked; x.render?.(); } }), " dry run"),
        link(`/fleet/resources?m=${encodeURIComponent(machine)}`, "Resources", "compute")],
      body: [
        h("p", { class: "muted small" }, v.auto?.on ? `Auto-clean is on: each scan also cleans the ready rows by itself. ` : "The scan lists what is safe to clean; Apply cleans what you leave ticked. ",
          "A recovery card is written before every delete; no cache is cleared while a fleetq job runs here.",
          v.scan?.cleaned ? h("span", {}, ` Last run: ${v.scan.cleaned.line}.`) : null),
        ownerHint ? h("div", { class: "cvhint", role: "status" }, "That one is yours to do: run ", h("code", {}, "chaos owner login"), " once in a terminal of your own; its link opens the board as you, then press it again. ", copyLine("chaos owner login", "Copy"),
          " ", h("button", { type: "button", "data-op": "ui:display", onclick: () => { ownerHint = false; x.render?.(); } }, "Dismiss")) : null,
        section(`Needs you (${v.needs.length})`, ...(v.needs.length ? [h("label", { class: "muted small", title: "Clean with recovery bundle also removes a worktree's ignored files (build output, .env files): the card names them but never copies them" },
          h("input", { type: "checkbox", "data-op": "ui:display", checked: dropIgnored, onchange: (e) => { dropIgnored = e.target.checked; } }), " drop ignored files"), table(v.needs, needsActs)] : [empty("nothing needs you")])),
        section(`Ready to clean (${v.ready.length})`, v.ready.length ? CleanupList.table(machine, v.ready, () => x.render?.(), 1000) : empty(v.scan ? "nothing: the last scan found nothing safe to clean" : "not scanned yet: Scan now")),
        section(`Recently cleaned (${v.recent.length})`, v.recent.length ? h("table", { class: "cvtable cvcleanup" }, h("tbody", {}, ...v.recent.map((c) => h("tr", { title: c.recipe },
          h("td", { class: "mono" }, c.label), h("td", { class: "muted" }, c.kind), h("td", { class: "n" }, gb(c.bytes)), h("td", { class: "muted" }, x.age ? `${x.age(Math.floor(Date.now() / 1000) - c.at)} ago` : ""), h("td", {}, c.outcome), h("td", {}, btn("Restore", "brings it back into a fresh folder (never over anything), or says how it regenerates", () => cleanOp(x, machine, "storage.restore", { ref: c.restore.replace(/^chaos storage restore /, "").replace(/ --apply$/, ""), ...(cleanupDry ? {} : { apply: true }) }), "storage.restore")))))) : empty("nothing in the last 30 days")),
        v.kept.length ? h("details", { class: "cvsect" }, h("summary", { "data-op": "ui:display" }, `Kept by you (${v.kept.length})`), table(v.kept, (r) => [keep(r, true), copyLine(r.terminal, "Open in terminal")])) : null,
      ] });
  }

  const VIEWS = { compute, moves, running, goals: goalsView, spend, schedules, review, health, cleanup };
  globalThis.CardViews = { frame, gauge, render: (view, x) => (VIEWS[view] ?? (() => frame({ title: view, body: empty("no such view") })))(x) };
  // glance.js draws before this file loads, so a card's own URL would show the overview until some data changed: draw now.
  if (globalThis.Route?.isCard(Route.parse(location.pathname, location.search))) globalThis.Glance?.render();
})();
