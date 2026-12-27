// Schedules (page 6): every scheduled task the board can see, read-only (schedules.ts). Polls every 30 s
// while mounted; the server discovers each source at most once per compute.probe_ttl_s. The shared filter
// (text, owner as pane, time) applies through its "schedules" adapter; the result chips are this page's.
(() => {
  const POLL_MS = 30_000;
  const RESULTS = [["failed", "failed"], ["never", "never ran"], ["inactive", "inactive"], ["unknown", "unknown"], ["ok", "ok"]];
  let root = null, timer = null, unsubscribe = null, data = { schedules: [], sources: [], requests: [] }, loading = false;
  const shownResults = new Set(); // empty: all

  const rel = (t) => {
    if (t == null) return "–";
    const s = t - Math.floor(Date.now() / 1000), a = Math.abs(s);
    const v = a < 90 ? `${a}s` : a < 5400 ? `${Math.round(a / 60)}m` : a < 129600 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`;
    return s >= 0 ? `in ${v}` : `${v} ago`;
  };
  const when = (t) => (t == null ? "" : new Date(t * 1000).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }));
  const resultOf = (s) => (s.enabled === false ? "inactive" : s.last);
  const LABEL = { ok: "ok", failed: "failed", never: "never ran", unknown: "unknown", inactive: "inactive" };

  async function load(fresh = false) {
    if (loading) return;
    loading = true;
    try { data = await (await fetch(`/api/schedules${fresh ? "?fresh=1" : ""}`)).json(); } catch { toast("couldn't load schedules"); }
    loading = false;
    render();
  }

  function render() {
    if (!root) return;
    const ids = new Set(Filter.view("schedules", data.schedules).visible);
    const rows = data.schedules.filter((s) => ids.has(s.key) && (!shownResults.size || shownResults.has(resultOf(s))));
    const count = (k) => data.schedules.filter((s) => ids.has(s.key) && resultOf(s) === k).length;
    const head = h("div", { class: "sect-head" },
      h("h2", {}, "Schedules ", h("span", { class: "muted" }, "every scheduled task the board can see (read-only)")),
      h("span", { class: "spacer" }),
      h("button", { "data-op": "schedules", class: "big", title: "Discover again now (skips the cache)", onclick: () => load(true) }, loading ? "…" : "↻ Refresh"));
    const chips = h("div", { class: "schips", role: "group", "aria-label": "Show by last result" },
      ...RESULTS.map(([k, label]) => h("button", { "data-op": "schedules", class: `schip r-${k}${shownResults.has(k) ? " on" : ""}`, "aria-pressed": String(shownResults.has(k)),
        onclick: () => { shownResults.has(k) ? shownResults.delete(k) : shownResults.add(k); render(); } }, `${label} ${count(k)}`)));
    const srcs = h("div", { class: "ssources muted small" }, "Sources: ",
      ...data.sources.map((s, n) => h("span", { class: `ssrc${s.enabled ? "" : " off"}${s.enabled && !s.ok ? " bad" : ""}`, title: s.error ?? (s.enabled ? `${s.count} found` : "off (chaos schedule source add to turn it on)") },
        `${n ? " · " : ""}${s.kind === "host" ? (s.target === "local" ? "this Mac" : s.target) : s.target}${s.enabled ? (s.ok ? ` ${s.count}` : " ⚠") : " (off)"}`)));
    const reqs = (data.requests ?? []).length ? h("div", { class: "sreqs" }, h("strong", {}, "Asked by agents, waiting for you: "),
      ...data.requests.map((q) => h("span", { class: "sreq" }, `${q.name} (${q.cron}${q.tz ? ` ${q.tz}` : ""}) by ${q.by} · `,
        h("button", { "data-op": "schedules", class: "small", title: "Copy the line that applies it", onclick: () => { navigator.clipboard?.writeText(`chaos schedule apply ${q.id}`); toast("copied"); } }, `chaos schedule apply ${q.id}`)))) : null;
    const table = rows.length ? h("table", { class: "stable" },
      h("thead", {}, h("tr", {}, ...["Name", "Where", "Schedule", "Next run", "Last run", "Owner", "Note"].map((t) => h("th", {}, t)))),
      h("tbody", {}, rows.map((s) => {
        const r = resultOf(s);
        return h("tr", { class: `r-${r}`, "data-key": s.key },
          h("td", {}, h("span", { class: `ssrc-kind k-${s.source}`, title: s.source }, s.source), s.type === "service" ? h("span", { class: "ssrc-kind k-service", title: "always on" }, "service") : null,
            h("span", { class: `sorigin o-${s.origin}`, title: s.creator ? `made by ${s.creator}` : s.origin === "other" ? "neither the system's nor ours (chaos schedule label <key> ours|system)" : s.origin }, s.origin), " ", s.link ? h("a", { "data-op": "schedules", href: s.link, target: "_blank", rel: "noopener" }, s.name) : s.name,
            ...(s.flags ?? []).map((f) => h("span", { class: `sflag f-${f.replace(/\s/g, "-")}` }, f))),
          h("td", {}, s.where),
          h("td", { title: s.spec }, s.words),
          h("td", { title: when(s.next_at) }, s.enabled === false ? h("span", { class: "muted" }, "paused") : rel(s.next_at)),
          h("td", { title: when(s.last_at) }, h("span", { class: `sres r-${s.last}` }, LABEL[s.last]), s.last_at ? ` ${rel(s.last_at)}` : ""),
          h("td", {}, s.owner || (s.creator ? h("span", { class: "muted", title: "made by" }, s.creator) : h("span", { class: "muted" }, "–"))),
          h("td", { class: "snote" }, s.note, s.log ? h("span", { class: "muted small slog", title: `log: ${s.log}` }, ` log ${s.log.split("/").pop()}`) : null));
      })))
      : h("p", { class: "muted pad" }, data.schedules.length ? "Nothing matches the filters." : loading ? "Looking…" : "No schedules found.");
    root.replaceChildren(h("section", { class: "schedules" }, head, chips, srcs, reqs, h("div", { class: "swrap" }, table)));
  }

  (globalThis.Pages ??= {}).schedules = {
    mount(el) {
      root = el;
      render();
      load();
      timer = setInterval(() => load(), POLL_MS);
      unsubscribe = Filter.subscribe("schedules", () => render());
    },
    unmount() { clearInterval(timer); unsubscribe?.(); root = null; },
    reload: () => load(true),
  };
})();
