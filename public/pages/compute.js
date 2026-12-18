// Compute page: one card per host (the fleetq coordinator, then each fleetq host) from /api/compute.
// Polls every 5 s while mounted; the server caches remote process probes for 60 s per host.
(() => {
  const POLL_MS = 5000;
  let timer = null;
  let root = null; // the host cards; the Processes section (procs.js) sits below them and renders itself
  let lastKey = "";

  const GiB = 2 ** 30;
  const gb = (b) => (b == null ? "–" : b >= 100 * GiB ? `${Math.round(b / GiB)}G` : `${(b / GiB).toFixed(1)}G`);
  const num = (n) => (n == null ? "–" : n.toFixed(1));
  function age(s) {
    if (s == null) return "–";
    if (s < 90) return `${s}s`;
    if (s < 5400) return `${Math.round(s / 60)}m`;
    if (s < 172800) return `${(s / 3600).toFixed(1)}h`;
    return `${Math.round(s / 86400)}d`;
  }
  const ALERT = {
    load: "load above cores",
    "queued-while-free": "queued while slots are free",
    "needs-disk": "NEEDS-DISK",
    probe: "probe error",
  };

  const stat = (label, value, sub, hot) =>
    h("div", { class: `cstat${hot ? " hot" : ""}` }, h("div", { class: "clabel" }, label), h("div", { class: "cval" }, value), sub ? h("div", { class: "csub muted", title: sub }, sub) : null);

  function jobTable(rows, queued) {
    if (!rows.length) return h("p", { class: "muted cempty" }, queued ? "queue empty" : "no jobs running");
    return h("table", { class: "ctable" },
      h("thead", {}, h("tr", {}, queued ? h("th", { class: "n" }, "#") : null, h("th", {}, "id"), h("th", {}, "repo / check"), h("th", {}, "label / pane"), h("th", { class: "n" }, queued ? "waiting" : "age"), h("th", { class: "n" }, queued ? "reserve" : "memory"))),
      h("tbody", {}, rows.map((j, n) => h("tr", {},
        queued ? h("td", { class: "n muted" }, String(n + 1)) : null,
        h("td", { class: "mono" }, j.id, j.heavy ? h("span", { class: "ctag" }, "heavy") : null, j.priority !== "normal" ? h("span", { class: "ctag" }, j.priority) : null),
        h("td", {}, [j.repo, j.check].filter(Boolean).join(" / ") || h("span", { class: "muted" }, "command")),
        h("td", {}, [j.label, j.pane && `pane ${j.pane}`].filter(Boolean).join(" · ") || h("span", { class: "muted" }, "–")),
        h("td", { class: "n" }, age(j.age_s)),
        h("td", { class: "n" }, gb(j.memory_bytes))))));
  }

  function procTable(p) {
    const src = p.source === "ssh" && p.at ? `ssh probe, ${age(Math.round((Date.now() - p.at) / 1000))} ago` : p.source === "ps" ? "local ps" : "";
    let body;
    if (p.source === "off") body = h("p", { class: "muted cempty" }, "remote probe off (set hostProbe and hostSsh in config)");
    else if (p.error) body = h("p", { class: "cbad cempty" }, p.error);
    else if (!p.list.length) body = h("p", { class: "muted cempty" }, "none");
    else body = h("table", { class: "ctable" },
      h("thead", {}, h("tr", {}, h("th", {}, "command"), h("th", { class: "n" }, "%CPU"), h("th", { class: "n" }, "age"))),
      h("tbody", {}, p.list.map((r) => h("tr", {}, h("td", { class: "mono", title: r.comm }, r.comm), h("td", { class: "n" }, r.cpu.toFixed(1)), h("td", { class: "n" }, age(r.age_s))))));
    return [h("h3", {}, "Top processes ", h("span", { class: "muted" }, src)), body];
  }

  function card(x) {
    const r = x.runners, l = x.load, m = x.memory, d = x.disk;
    const hot = new Set(x.alerts);
    const coord = x.role === "coordinator";
    const gc = [d.high_water_bytes != null ? `GC high-water ${gb(d.high_water_bytes)}` : coord ? null : "GC high-water unset", d.min_free_bytes != null ? `min ${gb(d.min_free_bytes)}` : null];
    const diskSub = [d.needs_disk ? "NEEDS-DISK" : null, ...gc].filter(Boolean).join(" · ");
    const memSub = [m.reserved_bytes != null ? `reserved ${gb(m.reserved_bytes)}` : null, m.cap_bytes != null ? `cap ${gb(m.cap_bytes)}` : null, m.mode ? `${m.mode} mode` : null].filter(Boolean).join(" · ");
    return h("section", { class: `ccard${x.alerts.length ? " hot" : ""}`, id: `host-${x.name}` },
      h("div", { class: "chead" },
        h("h2", {}, x.name, " ", h("span", { class: "muted" }, coord ? "coordinator" : "fleetq host")),
        h("span", { class: `cprobe ${x.probe.ok ? "ok" : "bad"}`, title: x.probe.error ?? "host probe ok" }, x.probe.ok ? "● probe ok" : `● probe err: ${x.probe.error}`),
        h("span", { class: "calerts" }, x.alerts.filter((a) => a !== "probe").map((a) => h("span", { class: "chip hot" }, "⚠ ", ALERT[a] ?? a)))),
      h("div", { class: "cstats" },
        stat(coord ? "Runners, all hosts" : "Runners", `${r.active}/${r.slots}`, coord ? null : `heavy ${r.heavy_active}/${r.heavy_slots}`),
        stat(coord ? "Queued, any host" : "Queued here", String(r.queued_here), null, hot.has("queued-while-free")),
        stat("Load 1/5/15", `${num(l.l1)} / ${num(l.l5)} / ${num(l.l15)}`, `${l.cores ?? "?"} cores`, hot.has("load")),
        stat(coord ? "Memory free" : "Admission free", gb(m.free_bytes), memSub),
        coord ? null : stat("Memory available", gb(m.available_bytes), [m.physical_bytes != null ? `of ${gb(m.physical_bytes)}` : null, m.pressure && m.pressure !== "normal" ? `${m.pressure} pressure` : null].filter(Boolean).join(" · ")),
        stat("Disk free", gb(d.free_bytes), diskSub, hot.has("needs-disk"))),
      h("div", { class: "cgrid" },
        coord ? null : h("div", {}, h("h3", {}, `Running now (${x.jobs.length})`), jobTable(x.jobs, false)),
        h("div", {}, h("h3", {}, `${coord ? "Queue, not pinned to a host" : "Queue"} (${x.queue.length})`), jobTable(x.queue, true)),
        h("div", {}, ...procTable(x.procs))));
  }

  let data = null;
  function render(raw) {
    data = raw;
    // The filter module decides which running jobs show (by their pane's tags, name and state, and age).
    const shown = new Set(Filter.view("compute", raw.hosts.flatMap((x) => x.jobs)).visible);
    const s = { ...raw, hosts: raw.hosts.map((x) => ({ ...x, jobs: x.jobs.filter((j) => shown.has(j.id)) })) };
    const key = JSON.stringify({ ...s, at: 0 });
    if (key === lastKey) return;
    lastKey = key;
    root.replaceChildren(...[
      h("div", { class: "sect-head" },
        h("h2", {}, "Compute ", h("span", { class: "muted" }, `updated ${new Date(s.at).toLocaleTimeString()}`)),
        s.alerts.length ? h("span", { class: "chip hot" }, `⚠ ${s.alerts.length} alert${s.alerts.length > 1 ? "s" : ""}`) : h("span", { class: "chip" }, "no alerts")),
      s.ok ? null : h("p", { class: "cbad" }, s.error ?? "fleetq did not answer"),
      ...s.hosts.map(card)].filter(Boolean));
  }

  const rerender = () => { if (root && data) { lastKey = ""; render(data); } };
  let unsubscribe = null;

  async function poll() {
    try {
      const r = await fetch("/api/compute");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const s = await r.json();
      if (root) render(s);
    } catch (e) {
      if (root) toast(`compute: ${e.message}`);
    }
  }

  const page = ((globalThis.Pages ??= {}).compute = {
    mount(el) {
      root = h("div", { class: "ccards" }, h("section", {}, h("h2", {}, "Compute"), h("p", { class: "muted" }, "Loading…")));
      lastKey = "";
      el.replaceChildren(root);
      Procs.mount(el);
      poll();
      timer = setInterval(poll, POLL_MS);
      unsubscribe = Filter.subscribe("compute", rerender);
    },
    unmount() {
      unsubscribe?.();
      Procs.unmount();
      clearInterval(timer);
      timer = null;
      root = null;
    },
  });
})();
