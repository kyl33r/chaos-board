// Fleet (docs/fleet.md): every agent on one page, grouped by table, from /api/fleet. Per agent: its state,
// its item, its open executor jobs and the oldest wait, and when it last reported. The counts row, the queue
// strip and the plugin line sit on top. Under the agents, the tailnet's devices (docs/network.md): online or not,
// OS, last seen, and whether each may open the board. Read-only; polls every 10 s while open. The panes audit sits
// under it.
(() => {
  const POLL_MS = 10_000;
  let root = null, timer = null, data = null;
  const age = (s) => (s == null ? "–" : s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
  const MARK = { running: "▶", waiting: "◆", limited: "⏸", stale: "⏳", idle: "□", paused: "□" };
  const COUNT = [["running", "running"], ["waiting", "waiting on you"], ["limited", "limited"], ["stale", "stale"], ["idle", "idle"], ["paused", "paused"]];

  /** The plugin's one line (Jobs shows it too): null when the plugin isn't installed. */
  const pluginLine = (p) => (p?.text ? h("p", { class: `pstrip${p.granted.length ? "" : " warn"}` }, p.text) : null);
  (globalThis.FleetUI ??= {}).pluginLine = pluginLine;

  function what(a) {
    if (a.state === "waiting") return h("span", { class: "fwarn" }, "waiting on you");
    if (a.state === "stale") return h("span", { class: "fwarn" }, `stale: no beat ${age(a.stale_s)}`);
    if (a.state === "limited") return h("span", { class: "fwarn" }, "usage limit");
    if (a.jobs) return `${a.jobs} job${a.jobs > 1 ? "s" : ""}${a.oldest_wait_s != null ? ` · wait ${age(a.oldest_wait_s)}` : ""}`;
    return h("span", { class: "muted" }, a.state === "running" ? "no jobs" : a.state);
  }

  const row = (a) => h("tr", { class: `f-${a.state}`, "data-pane": a.pane },
    h("td", { class: "fmark", title: a.state }, MARK[a.state]),
    h("td", { class: "mono" }, a.pane),
    h("td", {}, a.item ? h("a", { "data-op": "show", class: "ichip", href: `/item/${a.item.id}`, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id: a.item.id }); } }, `#${a.item.id}`) : null, a.item ? ` ${a.item.title}` : h("span", { class: "muted" }, "–")),
    h("td", {}, what(a)),
    h("td", { class: "n muted" }, a.reported_s == null ? "never reported" : `reported ${age(a.reported_s)}`),
    h("td", {}, a.jobs ? h("a", { "data-op": "jobs", href: `/fleet/jobs?pane=${encodeURIComponent(a.pane)}`, class: "small" }, "jobs →") : null));

  function strip(s) {
    if (!s) return null;
    return h("p", { class: "fqueues small" }, h("b", {}, "queues "), s.queues.length
      ? s.queues.map((x) => `${x.queue} ${x.running} running${x.queued ? ` · ${x.queued} waiting${x.oldest_wait_s != null ? ` (oldest ${age(x.oldest_wait_s)})` : ""}` : ""}`).join("   ")
      : "no queue facts");
  }

  const seen = (iso) => (iso ? `seen ${age(Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)))} ago` : "");
  const ROLE = { owner: "owner", viewer: "viewer" };
  const device = (d) => h("tr", { class: d.online ? "d-on" : "d-off" },
    h("td", { class: "fmark", title: d.online ? "online" : "offline" }, d.online ? "●" : "○"),
    h("td", { class: "mono" }, d.name),
    h("td", { class: "muted" }, d.os),
    h("td", { class: d.role === "owner" ? "drole" : d.role ? "" : "muted" }, d.self ? "this machine" : ROLE[d.role] ?? "–"),
    h("td", { class: "muted" }, d.online ? "" : seen(d.last_seen)),
    h("td", { class: "muted small" }, d.tags.join(", ")),
    h("td", { class: "muted small mono" }, d.id));

  /** The Devices section: absent when tailscale isn't installed; the plugin line until it is granted. */
  function devices(n) {
    if (!n?.plugin?.found) return null;
    const s = n.serve;
    const served = s?.ours ? h("p", { class: "small" }, "served at ", h("a", { "data-op": "open", href: s.url }, s.url), ` · ${n.allowed} device${n.allowed === 1 ? "" : "s"} allowed`)
      : h("p", { class: "small muted" }, `not served on the tailnet · ${n.allowed} device${n.allowed === 1 ? "" : "s"} allowed · the owner, at a terminal: chaos network serve on`);
    const on = (n.devices ?? []).filter((d) => d.online).length;
    return h("div", { class: "fdevices" }, h("h3", {}, "Devices ", h("span", { class: "muted" }, n.devices?.length ? `${on} of ${n.devices.length} online` : "")),
      pluginLine(n.plugin),
      n.error ? h("p", { class: "cbad" }, n.error) : null,
      s?.funnel ? h("p", { class: "cbad" }, "tailscale funnel is on for this machine: the board never serves through it") : null,
      n.devices?.length ? served : null,
      n.devices?.length ? h("table", { class: "ctable" }, h("tbody", {}, n.devices.map(device))) : null);
  }

  function render() {
    if (!root) return;
    if (!data) { root.replaceChildren(h("section", {}, h("h2", {}, "Fleet"), h("p", { class: "muted" }, "Loading…"))); return; }
    const c = data.counts;
    const counts = [`${c.agents} agents`, ...COUNT.filter(([k]) => c[k]).map(([k, label]) => `${c[k]} ${label}`)].join(" · ");
    root.replaceChildren(h("section", { class: "fleet" },
      h("div", { class: "sect-head" }, h("h2", {}, "Fleet ", h("span", { class: "muted" }, `every agent · updated ${new Date(data.at).toLocaleTimeString()}`)),
        h("a", { "data-op": "open", href: "/fleet/jobs", class: "small" }, "Jobs →")),
      pluginLine(data.plugin),
      data.fleetq.granted && !data.fleetq.ok ? h("p", { class: "cbad" }, `fleetq: ${data.fleetq.error}${data.fleetq.age_s != null ? ` · last good read ${age(data.fleetq.age_s)} old` : ""}`) : null,
      h("p", { class: "fcounts" }, counts),
      strip(data.strip),
      c.agents ? data.tables.map((t) => h("div", { class: "ftable" }, h("h3", {}, t.name, h("span", { class: "muted" }, ` ${t.agents.length}`)),
        h("table", { class: "ctable" }, h("tbody", {}, t.agents.map(row))))) : h("p", { class: "muted" }, "no agents running"),
      devices(data.network)));
  }

  async function poll() {
    try { const r = await fetch("/api/fleet"); if (r.ok) { data = await r.json(); render(); } } catch (e) { if (root) readFailed("fleet", e); }
  }
  (globalThis.Pages ??= {}).fleet = {
    // Two sections: the agents (this file) and the panes audit under them (panes-audit.js).
    mount(el) { root = h("div"); const audit = h("div"); el.replaceChildren(root, audit); render(); poll(); timer = setInterval(poll, POLL_MS); globalThis.PanesAudit?.mount(audit); },
    unmount() { clearInterval(timer); timer = null; root = null; globalThis.PanesAudit?.unmount(); },
  };
})();
