// Stats page: token usage from Claude Code transcripts (one /api/stats payload), plus board activity.
// Uses h() and toast() from app.js. Everything sits in this block so no globals leak.
(() => {
  let el = null, timer = null, by = "pane", data = null;
  try { by = localStorage.getItem("stats.by") || by; } catch {}

  const fmt = (n) => (n == null ? "–" : n >= 1e9 ? (n / 1e9).toFixed(1) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "K" : String(Math.round(n)));
  const dur = (s) => (s == null ? "–" : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${(s / 3600).toFixed(1)}h` : `${(s / 86400).toFixed(1)}d`);
  const when = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const usd = (v) => (v == null ? "–" : `$${v.toFixed(2)}`);

  function svg(tag, attrs, ...kids) {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...kids);
    return e;
  }

  /** 24 hourly points → a small area sparkline; the last point is the current, partial hour. */
  function sparkline(points, label) {
    const W = 168, H = 26, max = Math.max(1, ...points), step = W / (points.length - 1);
    const xy = points.map((v, i) => [i * step, H - 1 - (v / max) * (H - 3)]);
    const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
    return svg("svg", { class: "spark", viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", "aria-label": label },
      svg("path", { d: `${line}L${W},${H}L0,${H}Z`, class: "area" }),
      svg("path", { d: line, class: "line" }),
      svg("title", {}, `${label}: busiest hour ${fmt(max)} weighted`));
  }

  function seg(name, options, value, set) {
    return h("div", { class: "seg", role: "group", "aria-label": name },
      options.map(([v, label]) => h("button", { "data-op": "stats", class: v === value ? "on" : "", "aria-pressed": String(v === value), onclick: () => set(v) }, label)));
  }

  const ATTR = {
    pane: "Per pane: exact. Each Claude session maps to its pane through the session file's name or the live pane's surface; sessions with no known pane are under “other”.",
    table: "Per table: the sum of the panes tagged to it now.",
    item: "Per item: the owner pane's usage from the item's creation to its done time (or now). Where the owner had several items open in the same hours, that usage is split evenly and marked “~”. No owner: “–”.",
  };

  function usageTable(u) {
    const items = u.by === "item";
    const head = ["#", items ? "item" : u.by, "weighted", "calls", "subagent", "output", "cache write", "cache read", "reloads", "peak ctx", ...(items ? ["$"] : [])];
    const num = (v, unknown) => h("td", { class: "n" }, unknown ? "–" : fmt(v));
    const body = u.rows.map((r, k) => {
      const unknown = items && r.owner === null;
      return h("tr", {},
        h("td", { class: "n muted" }, String(k + 1)),
        h("td", { class: "name" }, items
          ? [h("span", { class: "t", title: r.name }, r.name), h("span", { class: "muted small" }, ` #${r.id} · ${r.owner ?? "no owner"} · ${r.table}`)]
          : r.name),
        h("td", { class: "n w", title: r.approx ? "split evenly with the owner's other items over the same hours" : "" }, unknown ? "–" : (r.approx ? "~" : "") + fmt(r.weighted)),
        num(r.calls, unknown), num(r.sub_calls, unknown), num(r.output, unknown), num(r.cache_write, unknown), num(r.cache_read, unknown),
        num(r.reloads, unknown), num(r.peak_ctx, unknown),
        items ? h("td", { class: "n" }, usd(r.spend_usd)) : null);
    });
    const t = u.total;
    const foot = items ? null : h("tr", { class: "total" }, h("td", {}), h("td", {}, "all sessions"), h("td", { class: "n w" }, fmt(t.weighted)),
      ...[t.calls, t.sub_calls, t.output, t.cache_write, t.cache_read, t.reloads, t.peak_ctx].map((v) => h("td", { class: "n" }, fmt(v))));
    return h("div", { class: "scroll" }, h("table", { class: "grid usage" },
      h("thead", {}, h("tr", {}, head.map((c, i) => h("th", { class: i > 1 ? "n" : "" }, c)))),
      h("tbody", {}, body.length ? body : h("tr", {}, h("td", { colspan: head.length, class: "muted" }, "No usage in this window."))),
      foot ? h("tfoot", {}, foot) : null));
  }

  function panesCard(lines) {
    return h("div", { class: "card" }, h("h3", {}, "Per pane, last 24 h ", h("span", { class: "muted" }, "weighted per hour")),
      lines.length ? h("div", { class: "sparks" }, lines.map((s) =>
        h("div", { class: "srow" }, h("span", { class: "sname", title: s.pane }, s.pane), sparkline(s.points, s.pane), h("span", { class: "n" }, fmt(s.total)))))
        : h("p", { class: "muted" }, "No usage in the last 24 h."));
  }

  function reloadsCard(rs, label) {
    return h("div", { class: "card" }, h("h3", {}, "Biggest reloads ", h("span", { class: "muted" }, `${label}, one call writing ≥ 200K cache tokens`)),
      rs.length ? h("table", { class: "grid" }, h("tbody", {}, rs.map((r) =>
        h("tr", {}, h("td", { class: "muted" }, when(r.at)), h("td", { class: "name" }, r.pane, r.subagent ? h("span", { class: "muted small" }, " subagent") : null), h("td", { class: "n" }, fmt(r.size))))))
        : h("p", { class: "muted" }, "None in this window."));
  }

  const bar = (v, max, cls) => h("span", { class: `bar ${cls}`, style: `width:${v ? Math.max(2, Math.round((v / max) * 100)) : 0}%` });

  function perDayCard(days) {
    const max = Math.max(1, ...days.flatMap((d) => [d.opened, d.closed, d.prs_left]));
    return h("div", { class: "card" }, h("h3", {}, "Items per day ", h("span", { class: "muted" }, "last 14 days")),
      h("table", { class: "grid days" },
        h("thead", {}, h("tr", {}, h("th", {}, "day"), h("th", { class: "n" }, "opened"), h("th", { class: "n" }, "closed"),
          h("th", { class: "n", title: "PR items that left the open list" }, "PRs merged or closed"), h("th", {}))),
        h("tbody", {}, days.slice().reverse().map((d) => h("tr", {},
          h("td", { class: "muted" }, new Date(d.day + "T12:00").toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })),
          h("td", { class: "n" }, String(d.opened)), h("td", { class: "n" }, String(d.closed)), h("td", { class: "n" }, String(d.prs_left)),
          h("td", { class: "bars" }, bar(d.opened, max, "opened"), bar(d.closed, max, "closed"), bar(d.prs_left, max, "prs")))))),
      h("p", { class: "legend muted small" }, h("i", { class: "key opened" }), "opened ", h("i", { class: "key closed" }), "closed ", h("i", { class: "key prs" }), "PRs merged or closed"));
  }

  function needsCard(n, label) {
    const kv = (k, v) => [h("dt", {}, k), h("dd", {}, v)];
    return h("div", { class: "card" }, h("h3", {}, "Time in needs-you ", h("span", { class: "muted" }, `created → done, closed ${label}`)),
      h("dl", { class: "kv" }, kv("closed", String(n.closed)), kv("median", dur(n.median_s)), kv("p90", dur(n.p90_s)), kv("longest", dur(n.max_s)),
        kv("still waiting", String(n.waiting)), kv("oldest waiting", dur(n.oldest_waiting_s))));
  }

  function tablesCard(ts, label) {
    return h("div", { class: "card" }, h("h3", {}, "Per-table throughput ", h("span", { class: "muted" }, label)),
      ts.length ? h("table", { class: "grid" },
        h("thead", {}, h("tr", {}, h("th", {}, "table"), h("th", { class: "n" }, "opened"), h("th", { class: "n" }, "closed"), h("th", { class: "n" }, "open now"))),
        h("tbody", {}, ts.map((t) => h("tr", {}, h("td", { class: "name" }, t.table, t.parked ? h("span", { class: "muted small" }, " parked") : null),
          h("td", { class: "n" }, String(t.opened)), h("td", { class: "n" }, String(t.closed)), h("td", { class: "n" }, String(t.open_now))))))
        : h("p", { class: "muted" }, "No items."));
  }

  function render() {
    if (!el) return;
    const set = (k, v) => { by = v; try { localStorage.setItem(`stats.${k}`, v); } catch {} load(); };
    const label = data?.usage?.since === "7d" ? "last 7 days" : "last 24 h"; // the window follows the filter's time
    const head = h("div", { class: "sect-head stats-head" },
      h("h2", {}, "Token usage ", h("span", { class: "muted" }, `top 25, ${label}`)),
      h("div", { class: "ctl" }, seg("Group by", [["item", "item"], ["table", "table"], ["pane", "pane"]], by, (v) => set("by", v))));
    if (!data) return el.replaceChildren(h("section", { class: "stats" }, head, h("p", { class: "muted" }, "Loading…")));
    // The filter module decides which rows show (by tags, pane, pane state, status); top 25 of those.
    const keepRows = (rows) => { const ids = new Set(Filter.view("stats", rows).visible); return rows.filter((x) => ids.has(x.kind === "table" ? `t:${x.name}` : x.kind === "item" ? `i:${x.id}` : `p:${x.pane ?? x.name}:${x.at ?? ""}`)); };
    const sparks = keepRows(data.sparklines), reloads = keepRows(data.reloads);
    const u = { ...data.usage, rows: keepRows(data.usage.rows).slice(0, 25) }; // usage rows go last: the bar counts them
    el.replaceChildren(h("section", { class: "stats" },
      head,
      h("p", { class: "muted small attr" }, ATTR[u.by], " Weighted = output ×5 + input ×1 + cache write ×1.25 + cache read ×0.1. ",
        "Calls include subagent calls (counted toward their parent session); a reload is one call writing ≥ 200K cache tokens; peak ctx is the largest input + cache read + cache write of one call.",
        u.by === "item" ? " $ is eval spend from a spend.log already on this machine for the run the item links to." : ""),
      u.by === "table" ? h("p", { class: "muted small" }, "Grouped by table, tags and panes don't narrow the rows: tables carry neither.") : null,
      usageTable(u),
      h("div", { class: "cols" }, panesCard(sparks), reloadsCard(reloads, label)),
      h("h2", {}, "Board ", h("span", { class: "muted" }, "from board history")),
      h("div", { class: "cols" }, perDayCard(data.activity.per_day), h("div", { class: "stack" }, needsCard(data.activity.needs_you, label), tablesCard(data.activity.tables, label))),
      data.scan ? h("p", { class: "muted small" }, `Transcripts: ${data.scan.files} files, last scan ${data.scan.ms} ms${data.scan.bytes ? `, read ${fmt(data.scan.bytes)}B` : ""}.`) : null));
  }

  let seq = 0, unsubscribe = null;
  async function load() {
    const mine = ++seq;
    render();
    try {
      const r = await fetch(`/api/stats?by=${by}&f=${encodeURIComponent(Filter.query())}`); // the server picks the window from the filter's time
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "stats failed");
      if (mine === seq) data = j;
    } catch (e) {
      toast(String(e.message || e));
    }
    if (mine === seq) render();
  }

  (globalThis.Pages ??= {}).stats = {
    mount(node) { el = node; load(); timer = setInterval(load, 30_000); unsubscribe = Filter.subscribe("stats", load); },
    unmount() { clearInterval(timer); timer = null; el = null; unsubscribe?.(); },
  };
})();
