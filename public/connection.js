// Connection health on Resources (docs/connection-health.md): for each selected machine, the graph the server draws
// from the connection probe (public/conn-core.js svg: the reachability strip, ssh and tailscale ping times, relayed
// stretches shaded, this board's sleep gaps hatched so a gap never reads as an outage) and its drops, newest first,
// each with start, end, length and likely cause. The Health card's row for a machine opens here (?m=<machine>#connection).
(() => {
  const WINDOWS = ["6h", "24h", "7d", "14d"];
  let data = null, at = 0, loading = false, version = 0, scrolled = false;
  let notify = null;
  const win = () => { const v = new URLSearchParams(location.search).get("conn"); return WINDOWS.includes(v) ? v : "24h"; };

  /** Read the graphs at most every 30 s (the probe's own pace), or now when the window changes. */
  async function load(force = false) {
    if (loading || (!force && Date.now() - at < 30_000 && data?.window === win())) return;
    loading = true;
    try {
      const w = win(), r = await fetch(`/api/connection?graph=1&since=${w}`);
      if (r.ok) { data = { ...(await r.json()), window: w }; at = Date.now(); version++; notify?.(); }
    } catch { /* keep the last */ } finally { loading = false; }
  }
  function setWindow(w) {
    const u = new URL(location.href);
    w === "24h" ? u.searchParams.delete("conn") : u.searchParams.set("conn", w);
    history.replaceState(history.state, "", u);
    load(true);
  }

  const C = () => globalThis.ConnCore;
  const ms = (v) => (v == null ? "–" : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
  const when = (t) => (t == null ? "now" : C().md(t));
  const CAUSE_TIP = {
    "laptop offline": "this board had no network (no default route, or neither the gateway nor the internet answered)",
    relayed: "the path went through a relay (tailscale DERP): UDP blocked or a hard NAT on one side",
    "host unreachable": "this board was online and the machine did not answer ssh",
  };

  /** The machine's line now: up or down, ssh and tailscale times, direct or relayed, and the window's drops. */
  function nowLine(m) {
    const l = m.last, s = m.summary;
    if (!l) return "no probe yet";
    const ts = l.ts_n ? ` · tailscale ${ms(l.ts_ms)} ${l.relay_n ? `relayed${l.relay ? ` (${l.relay})` : ""}` : l.ts_ms != null ? "direct" : "no answer"}` : "";
    return `${l.ok_n ? `up · ssh ${ms(l.ssh_ms)}` : `down: ${l.error}`}${ts} · ${s.drops} drop${s.drops === 1 ? "" : "s"}${s.drops ? `, longest ${C().dur(s.longest_ms)}` : ""}`;
  }

  function graph(svg) { const d = h("div", { class: "conn-graph" }); d.innerHTML = svg ?? ""; return d; }

  function periodsTable(m) {
    const ps = m.periods.filter((p) => p.kind !== "asleep" || p.cause === "dark wake" || (p.end ?? data.now) - p.start > 5 * 60_000).slice().reverse();
    if (!ps.length) return h("p", { class: "muted small" }, "no drops in this window");
    const shown = ps.slice(0, 20);
    return h("div", {},
      h("table", { class: "ctable conn-periods" },
        h("thead", {}, h("tr", {}, h("th", {}, "start"), h("th", {}, "end"), h("th", { class: "n" }, "length"), h("th", {}, "likely cause"), h("th", {}, "detail"))),
        h("tbody", {}, shown.map((p) => h("tr", { class: `conn-${p.kind}`, "data-kind": p.kind, "data-cause": p.cause },
          h("td", { class: "mono" }, C().md(p.start)), h("td", { class: "mono" }, when(p.end)),
          h("td", { class: "n" }, p.end == null && p.kind === "outage" ? `${C().dur(data.now - p.start)}+` : C().dur(p.length_ms ?? ((p.end ?? data.now) - p.start)), p.approx ? h("span", { class: "muted", title: "counted from 5-minute rows" }, " ~") : null),
          h("td", { title: CAUSE_TIP[p.cause] ?? (p.kind === "asleep" ? "this board was not probing: not an outage" : "") },
            h("span", { class: `chip${p.kind === "outage" ? " hot" : ""}` }, p.kind === "asleep" ? `${p.cause} (not a drop)` : p.kind === "relayed" ? "relayed (up)" : p.cause)),
          h("td", { class: "muted" }, p.detail ?? ""))))),
      ps.length > shown.length ? h("p", { class: "muted small" }, `+${ps.length - shown.length} older (chaos health connection ${m.machine} --since ${data.window})`) : null);
  }

  /** The Connection section for the machines Resources shows (all of them, or the selected one; this board's own machine shows them all). */
  function section(shown, all) {
    if (!data) { load(); return null; }
    const keys = new Set(shown.flatMap((m) => [m.key, m.name, ...(m.names ?? [])].filter(Boolean).map((n) => String(n).toLowerCase())));
    const mine = keys.has(String(data.here).toLowerCase()); // this board's own machine shown: its links to every other
    const ms_ = data.machines.filter((m) => all || mine || keys.has(m.machine.toLowerCase()));
    if (!ms_.length && !all) return null;
    const self = data.self?.last;
    const el = h("section", { class: "ccard conn", id: "connection" },
      h("div", { class: "chead" },
        h("h2", {}, "Connection ", h("span", { class: "muted" }, `probed every ${data.probe_s} s from ${data.here}`)),
        h("span", { class: "cviews", role: "group", "aria-label": "Window" }, WINDOWS.map((w) => h("button", { "data-op": "ui:view", class: `chip${w === data.window ? " on" : ""}`, onclick: () => setWindow(w) }, w)))),
      h("p", { class: "muted small conn-self" }, `${data.here} (this board): ${!self ? "no probe yet" : self.ok_n ? `network up · gateway ${ms(self.gateway_ms)} · internet ${ms(self.internet_ms)}` : `offline: ${self.error}`}`,
        data.self?.asleep?.length ? ` · not probing ${data.self.asleep.length} time${data.self.asleep.length === 1 ? "" : "s"} in this window (hatched: asleep or board off, never an outage)` : ""),
      ms_.length ? ms_.map((m) => h("div", { class: "conn-machine", id: `conn-${m.machine}`, "data-machine": m.machine },
        h("h3", {}, m.machine, " ", h("span", { class: `muted${m.summary.down_since != null ? " cbad" : ""}` }, nowLine(m))),
        graph(m.svg),
        h("div", { class: "conn-legend muted small" },
          h("span", { class: "lg up" }, "up"), h("span", { class: "lg down" }, "down"), h("span", { class: "lg partial" }, "some probes failed"),
          h("span", { class: "lg asleep" }, "asleep / board off"), h("span", { class: "lg relay" }, "relayed"), h("span", {}, "— ssh connect"), h("span", {}, "- - tailscale ping")),
        periodsTable(m))) : h("p", { class: "muted cempty" }, "no machines probed: set compute.host_ssh and compute.host_probe (health.conn_probe_s > 0)"));
    if (location.hash === "#connection" && !scrolled) { scrolled = true; setTimeout(() => document.getElementById("connection")?.scrollIntoView({ block: "start" }), 50); }
    return el;
  }

  globalThis.ConnHealth = { load, section, version: () => version, onChange(f) { notify = f; } };
})();
