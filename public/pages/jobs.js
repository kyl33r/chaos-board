// Jobs (Fleet; docs/runs.md "The Jobs page"): every unit of work across machines in one table, from
// /api/jobs (fleetq's jobs read through its CLI, and the board's own runs). Filters by state, class, machine
// and pane live in the URL (?state=failed&host=emu). When fleetq is down, the last good read shows with its
// age. Nothing here changes fleetq: the log and result are commands to copy. Polls every 10 s while open.
(() => {
  const POLL_MS = 10_000;
  let root = null, timer = null, data = null, unsubscribe = null;
  const q = () => new URLSearchParams(location.search);
  function setParam(k, v) {
    const u = new URL(location.href);
    v ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
    render();
  }
  const GiB = 2 ** 30;
  const gb = (b) => (b == null ? "–" : b >= GiB ? `${(b / GiB).toFixed(1)}G` : `${Math.round(b / 2 ** 20)}M`);
  const age = (s) => (s == null ? "–" : s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
  const when = (ms) => (ms ? new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "–");
  const STATES = [["", "All"], ["running", "Running"], ["queued", "Queued"], ["failed", "Failed"], ["done", "Done"]];
  const CLASSES = [["", "All"], ["job", "Jobs"], ["probe", "Probes"]];

  const pills = (key, opts, counts) => h("div", { class: "cviews", role: "tablist" }, opts.map(([v, label]) =>
    h("button", { "data-op": "ui:view", class: `chip${(q().get(key) ?? "") === v ? " on" : ""}`, role: "tab", onclick: () => setParam(key, v) }, label, counts?.[v] != null ? h("b", {}, ` ${counts[v]}`) : null)));
  const select = (key, label, values) => h("select", { "data-op": "jobs", "aria-label": label, onchange: (e) => setParam(key, e.target.value) },
    h("option", { value: "" }, `${label}: any`), ...values.map((v) => h("option", { value: v, ...(q().get(key) === v ? { selected: true } : {}) }, v)));

  function strip(s) {
    if (!s.queues.length) return h("p", { class: "muted" }, "no queue facts from fleetq");
    return h("div", { class: "jstrip" },
      s.queues.map((x) => h("div", { class: `cstat${x.queued && x.running === 0 ? " hot" : ""}` }, h("div", { class: "clabel" }, `queue ${x.queue}`),
        h("div", { class: "cval" }, `${x.queued} queued · ${x.running} running`),
        h("div", { class: "csub muted" }, [x.oldest_wait_s != null ? `oldest waits ${age(x.oldest_wait_s)}` : "nothing waiting", x.accepting ? null : "not accepting"].filter(Boolean).join(" · ")))),
      s.admission_open === false || s.dispatch_open === false ? h("p", { class: "cbad" }, `fleetq maintenance: admission ${s.admission_open ? "open" : "closed"}, dispatch ${s.dispatch_open ? "open" : "closed"}`) : null);
  }

  function table(rows) {
    if (!rows.length) return h("p", { class: "muted cempty" }, "nothing matches");
    return h("table", { class: "ctable jtable" },
      h("thead", {}, h("tr", {}, ...["state", "what", "machine", "pane", "item", "queue", "started", "took", "CPU", "peak mem", "exit", "disk", "log / result"].map((t) => h("th", {}, t)))),
      h("tbody", {}, rows.map((r) => h("tr", { class: `j-${r.group}`, "data-job": r.id },
        h("td", {}, h("span", { class: `chip${r.group === "failed" ? " hot" : ""}` }, r.state.replace(/_/g, " ")), r.class === "probe" ? h("span", { class: "ctag" }, "probe") : null, r.source === "board" ? h("span", { class: "ctag" }, "board run") : null),
        h("td", { class: "mono", title: r.label }, r.label, r.reason ? h("div", { class: "jwhy" }, r.reason) : null),
        h("td", {}, r.host ?? "–"),
        h("td", {}, r.pane ?? h("span", { class: "muted" }, "–"), " ", Projects.badgeFor({ items: r.items, pane: r.pane })),
        h("td", {}, r.items.length ? r.items.map((id) => h("a", { "data-op": "show", class: "ichip", href: `/item/${id}`, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id }); } }, `#${id}`)) : h("span", { class: "muted" }, "–")),
        h("td", { class: "muted" }, r.queue ?? "–", r.group === "queued" && r.wait_s != null ? ` · waiting ${age(r.wait_s)}` : ""),
        h("td", {}, when(r.started_at)),
        h("td", { class: "n" }, age(r.duration_s)),
        h("td", { class: "n" }, r.cpu_cores == null ? "–" : `${r.cpu_cores} cores`),
        h("td", { class: "n" }, gb(r.peak_mem)),
        h("td", { class: "n" }, r.exit == null ? "–" : String(r.exit)),
        h("td", { class: "n" }, r.disk_delta == null ? "–" : `${r.disk_delta < 0 ? "−" : "+"}${gb(Math.abs(r.disk_delta))}`),
        h("td", {}, r.logs ? h("code", { class: "ckill", title: "copy to a terminal; the board never runs it" }, r.logs) : null, r.result ? h("code", { class: "ckill" }, ` ${r.result}`) : null)))));
  }

  function render() {
    if (!root) return;
    if (!data) { root.replaceChildren(h("section", {}, h("h2", {}, "Jobs"), h("p", { class: "muted" }, "Loading…"))); return; }
    const st = q().get("state") ?? "", cl = q().get("class") ?? "", host = q().get("host") ?? "", pane = q().get("pane") ?? "", kind = q().get("kind") ?? "";
    const scoped = new Set(Filter.view("jobs", data.rows).visible); // the project scope (scope.js)
    const pick = (r, skip) => scoped.has(r.id) && (skip === "state" || !st || r.group === st) && (skip === "class" || !cl || r.class === cl) && (!host || r.host === host) && (!pane || (pane === "no pane" ? !r.pane : r.pane === pane)) && (!kind || r.kind === kind);
    const rows = data.rows.filter((r) => pick(r));
    const counts = Object.fromEntries(STATES.map(([v]) => [v, data.rows.filter((r) => pick(r, "state") && (!v || r.group === v)).length]));
    const hosts = [...new Set(data.rows.map((r) => r.host).filter(Boolean))].sort(), panes = [...new Set(data.rows.map((r) => r.pane).filter(Boolean))].sort();
    const f = data.fleetq;
    root.replaceChildren(h("section", { class: "jobs" },
      h("div", { class: "sect-head" }, h("h2", {}, "Jobs ", h("span", { class: "muted" }, `fleetq jobs and board runs, every machine · updated ${new Date(data.at).toLocaleTimeString()}`)),
        h("a", { "data-op": "open", href: "/fleet/spend#jobs", class: "small", title: "CPU and wall time per pane and per class, and the 7-day trend" }, "Cost per pane and class →")),
      globalThis.FleetUI?.pluginLine(data.plugin),
      kind ? h("p", { class: "small" }, `class ${kind} `, h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => setParam("kind", "") }, "× show every class")) : null,
      f.ok ? null : h("p", { class: "cbad" }, `fleetq: ${f.error}${f.age_s != null ? ` · showing the last good read, ${age(f.age_s)} old` : " · no earlier read to show"}`),
      h("h3", {}, "Queues"), strip(data.strip),
      h("div", { class: "jfilters" }, pills("state", STATES, counts), pills("class", CLASSES), select("host", "machine", hosts), select("pane", "pane", panes)),
      h("p", { class: "muted small" }, `${rows.length} of ${data.total} (running, queued, and the last 24 h)`),
      table(rows),
      data.not_via_fleetq.length ? h("div", { class: "untracked" },
        h("h3", {}, `Not via fleetq (${data.not_via_fleetq.length}) `, h("span", { class: "muted" }, "heavy work with no queue, load limit, timeout or workspace tracking; the line resubmits it (you run it)")),
        h("table", { class: "ctable" }, h("tbody", {}, data.not_via_fleetq.map((x) => h("tr", {}, h("td", {}, x.machine), h("td", { class: "n mono" }, String(x.pid)), h("td", { class: "mono" }, x.exe), h("td", { class: "n" }, `${x.cpu.toFixed(0)}%`), h("td", {}, h("code", { class: "ckill" }, x.resubmit))))))) : null));
  }

  async function poll() {
    try { const r = await fetch("/api/jobs"); if (r.ok) { data = await r.json(); render(); } } catch (e) { if (root) toast(`jobs: ${e.message}`); }
  }
  (globalThis.Pages ??= {}).jobs = {
    mount(el) { root = el; render(); poll(); timer = setInterval(poll, POLL_MS); unsubscribe = Filter.subscribe("jobs", render); },
    unmount() { clearInterval(timer); timer = null; root = null; unsubscribe?.(); unsubscribe = null; },
  };
})();
