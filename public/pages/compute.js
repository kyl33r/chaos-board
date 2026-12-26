// Compute page: the run record first (/api/runs: what runs on each machine, whatever started it, and heavy
// processes nothing tracks), then one card per fleetq host from /api/compute (its slots are the fleetq
// adapter's own figure). Polls every 5 s while mounted; the server caches remote process probes for 60 s.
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
    "storage-warn": "storage getting low",
    "storage-low": "storage low",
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

  // Memory (memory.ts): the top processes by memory beside the CPU ones (same k, same row shape), the method
  // named in the header, each row's owner (run, item or pane), and a kill line for untracked heavy ones.
  function memTable(m) {
    if (!m) return [h("h3", {}, "Top memory ", h("span", { class: "muted" }, "no process read yet")), h("p", { class: "muted cempty" }, "the process poller hasn't read this machine")];
    const body = !m.top.length ? h("p", { class: "muted cempty" }, "none") : h("table", { class: "ctable" },
      h("thead", {}, h("tr", {}, h("th", {}, "command"), h("th", { class: "n" }, "memory"), h("th", {}, "owner"))),
      h("tbody", {}, m.top.map((r) => h("tr", { class: r.untracked_heavy ? "hot" : "" },
        h("td", { class: "mono", title: `pid ${r.pid} · ${r.method}` }, r.exe),
        h("td", { class: "n" }, gb(r.bytes)),
        h("td", {}, r.owner ?? (r.untracked_heavy ? h("span", { class: "chip hot", title: r.kill ? `to stop it (you run it): ${r.kill}` : "no run, no tag" }, "untracked heavy") : h("span", { class: "muted" }, "—")),
          r.kill ? h("code", { class: "ckill" }, ` ${r.kill}`) : null)))));
    return [h("h3", {}, "Top memory ", h("span", { class: "muted", title: m.method_note }, m.method)), body];
  }
  /** One line per machine: free, active, inactive (file cache), wired, compressed, pressure; available with its definition. */
  function memLine(m) {
    const s = m?.stats;
    if (!s) return null;
    const p = s.pressure;
    const lin = s.platform === "linux";
    return h("p", { class: `cmemline${p.level && p.level !== "normal" ? " hot" : ""}` },
      h("b", { title: s.available_def }, `available ${gb(s.available)}`), h("span", { class: "muted" }, ` (${s.available_def})`), " · ",
      `free ${gb(s.free)} · active ${gb(s.active)} · inactive ${gb(s.inactive)}${s.inactive_file != null ? ` (file cache ${gb(s.inactive_file)})` : ""} · ${lin ? "unevictable" : "wired"} ${gb(s.wired)} · ${lin ? "zswap" : "compressed"} ${gb(s.compressed)}`,
      s.total != null ? ` of ${gb(s.total)}` : "", " · ",
      h("span", { class: "cpressure" }, `pressure ${p.level ?? "?"}${p.detail ? ` (${p.detail})` : ""}`));
  }

  // ---- resources at a glance (docs/processes.md): four small gauges per machine, and pills that pick the detail ----
  const VIEWS = [["all", "All"], ["cpu", "CPU"], ["memory", "Memory"], ["gpu", "GPU"], ["storage", "Storage"], ["identities", "Identities"]];
  const viewNow = () => { const v = new URLSearchParams(location.search).get("res"); return VIEWS.some(([k]) => k === v) ? v : "all"; };
  function setView(v) {
    const u = new URL(location.href);
    v === "all" ? u.searchParams.delete("res") : u.searchParams.set("res", v);
    history.replaceState(history.state, "", u);
    rerender();
  }
  const pills = () => h("div", { class: "cviews", role: "tablist", "aria-label": "Detail tables" }, VIEWS.map(([k, label]) =>
    h("button", { "data-op": "ui:view", class: `chip${viewNow() === k ? " on" : ""}`, role: "tab", "aria-selected": String(viewNow() === k), onclick: () => setView(k) }, label)));
  const gauge = (label, pct, text, hot, title) => h("div", { class: `cgauge${hot ? " hot" : ""}`, title: title ?? text },
    h("span", { class: "glabel" }, label),
    h("span", { class: "gbar" }, pct == null ? null : h("span", { class: "gfill", style: `width:${Math.max(0, Math.min(100, pct)).toFixed(0)}%` })),
    h("span", { class: "gtext muted" }, text));
  function gauges(x) {
    const l = x.load, s = x.mem?.stats, g = x.gpu, st = x.storage?.main;
    const cpu = l.l1 != null && l.cores ? (l.l1 / l.cores) * 100 : null;
    const total = s?.total ?? x.memory.physical_bytes, avail = s?.available ?? x.memory.available_bytes;
    const mem = total && avail != null ? (1 - avail / total) * 100 : null;
    const dev = g?.devices?.[0];
    return h("div", { class: "cgauges" },
      gauge("CPU", cpu, cpu == null ? "–" : `load ${num(l.l1)} / ${l.cores} cores`, cpu != null && cpu > 100),
      gauge("Memory", mem, avail == null ? "–" : `${gb(avail)} available of ${gb(total)}`, !!s?.pressure?.level && s.pressure.level !== "normal"),
      dev ? gauge("GPU", dev.util_pct, dev.util_pct == null ? "not readable" : `${dev.util_pct}% · ${dev.name}`, false, g.note) : null,
      gauge("Storage", st ? 100 - st.free_pct : null, st ? `${gb(st.free)} free of ${gb(st.total)}` : "not read yet", x.storage && x.storage.level !== "ok", st?.label));
  }

  function gpuBlock(g) {
    if (!g) return [h("h3", {}, "GPU"), h("p", { class: "muted cempty" }, "the process poller hasn't read this machine")];
    if (g.source === "none") return [h("h3", {}, "GPU"), h("p", { class: "muted cempty" }, g.note)];
    return [h("h3", {}, "GPU ", h("span", { class: "muted" }, g.note)),
      h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", {}, "device"), h("th", { class: "n" }, "utilization"), h("th", { class: "n" }, "memory used"), h("th", { class: "n" }, "of"))),
        h("tbody", {}, g.devices.map((d) => h("tr", {}, h("td", {}, d.name), h("td", { class: "n" }, d.util_pct == null ? "not readable" : `${d.util_pct}%`), h("td", { class: "n" }, gb(d.mem_used)), h("td", { class: "n" }, gb(d.mem_total)))))),
      g.procs == null ? h("p", { class: "muted small" }, "Per-process GPU use: not readable here.")
        : !g.procs.length ? h("p", { class: "muted small" }, "No process is using the GPU.")
        : h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", { class: "n" }, "pid"), h("th", { class: "n" }, "GPU memory"))),
          h("tbody", {}, g.procs.slice(0, 8).map((p) => h("tr", {}, h("td", { class: "n mono" }, String(p.pid)), h("td", { class: "n" }, gb(p.mem))))))];
  }

  /** The main disk's free space over 24 h as a line (lower = fuller). */
  function sparkline(points) {
    if (points.length < 2) return h("span", { class: "muted small" }, "trend: not enough samples yet");
    const W = 160, H = 28, xs = points.map((p) => p.at), ys = points.map((p) => p.free);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const pts = points.map((p) => `${(((p.at - x0) / (x1 - x0 || 1)) * W).toFixed(1)},${(H - 2 - ((p.free - y0) / (y1 - y0 || 1)) * (H - 4)).toFixed(1)}`).join(" ");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("width", W); svg.setAttribute("height", H); svg.setAttribute("class", "cspark");
    svg.setAttribute("role", "img"); svg.setAttribute("aria-label", `free space over 24 h, from ${gb(ys[0])} to ${gb(ys[ys.length - 1])}`);
    const pl = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    pl.setAttribute("points", pts); pl.setAttribute("fill", "none"); pl.setAttribute("stroke", "currentColor"); pl.setAttribute("stroke-width", "1.5");
    svg.append(pl);
    return svg;
  }
  const scanning = new Set();
  function storageBlock(x) {
    const s = x.storage;
    if (!s) return [h("h3", {}, "Storage"), h("p", { class: "muted cempty" }, "not read yet: the process poller reads disks every storage.probe_s (300 s)")];
    const t = s.trend, m = s.main;
    const rate = t.rate_per_h == null ? "rate: needs an hour of samples" : `${t.rate_per_h < 0 ? "−" : "+"}${gb(Math.abs(t.rate_per_h))}/h free`;
    const scanBtn = h("button", { "data-op": "storage.scan", disabled: scanning.has(x.name) ? "" : null, onclick: async () => {
      scanning.add(x.name); rerender();
      const r = await op("storage.scan", { machine: x.name }, { refresh: false });
      scanning.delete(x.name);
      if (r.ok) toast(`scanned ${x.name} in ${Math.round(r.result.scan.took_ms / 1000)} s`);
      poll();
    } }, scanning.has(x.name) ? "Scanning…" : "Scan folders now");
    const sc = s.scan;
    return [
      h("h3", {}, "Storage ", h("span", { class: "muted" }, m ? m.label : "no main disk")),
      m ? h("p", { class: `cstoreline${s.level !== "ok" ? " hot" : ""}` },
        h("b", {}, `${gb(m.free)} free of ${gb(m.total)} (${m.free_pct}%)`), s.level === "low" ? h("span", { class: "chip hot" }, "low: on Needs You") : s.level === "warn" ? h("span", { class: "chip hot" }, "warning") : null, " ",
        sparkline(t.points), " ", h("span", { class: "muted" }, rate), t.full_in_s != null ? h("span", { class: "hotText" }, ` · full in about ${age(t.full_in_s)}`) : null) : null,
      h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", {}, "volume"), h("th", { class: "n" }, "size"), h("th", { class: "n" }, "used"), h("th", { class: "n" }, "free"), h("th", { class: "n" }, "used %"), h("th", {}, "container"))),
        h("tbody", {}, s.volumes.map((v) => h("tr", {}, h("td", { class: "mono", title: v.fs }, v.mount), h("td", { class: "n" }, gb(v.size)), h("td", { class: "n" }, gb(v.used)), h("td", { class: "n" }, gb(v.free)), h("td", { class: "n" }, `${v.pct}%`), h("td", { class: "muted" }, v.container ?? "–"))))),
      s.containers.length ? h("p", { class: "muted small" }, "APFS containers (the volumes in one share its free space, so a volume's own numbers hide it): ",
        s.containers.map((c) => `${c.id} ${gb(c.free)} free of ${gb(c.total)} (${c.mounts.join(", ")})`).join(" · ")) : null,
      s.swap ? h("p", { class: "muted small" }, `Swap: ${gb(s.swap.used)} used of ${gb(s.swap.total)}`) : null,
      s.fleetq ? (s.fleetq.managed
        ? h("p", { class: "cfleetq" }, h("b", {}, `fleetq workspaces: ${s.fleetq.count}, ${gb(s.fleetq.bytes)}, ${s.fleetq.older.count} older than ${s.fleetq.older.days} d (${gb(s.fleetq.older.bytes)})`),
          h("span", { class: "muted small" }, ` · ${Object.entries(s.fleetq.by_kind).map(([k, v]) => `${v.count} ${k} ${gb(v.bytes)}`).join(", ")} · ${s.fleetq.pinned} pinned, ${s.fleetq.in_use} in use · `),
          h("code", { class: "ckill", title: "fleetq's own call; it refuses anything pinned or in use and a cache holding unpushed work. The board never runs it; ask with board storage clean request --older-than" }, s.fleetq.cmd))
        : h("p", { class: "muted small" }, `fleetq workspaces: ${s.fleetq.note}`)) : null,
      h("div", { class: "cscanhead" }, h("h3", {}, "Biggest folders ", h("span", { class: "muted" }, !sc ? "no scan yet" : sc.ok ? `scan ${age(sc.age_s)} ago, took ${Math.round(sc.took_ms / 1000)} s; du sizes are upper bounds (APFS clones count in full)` : `last scan failed: ${sc.error}`)), scanBtn),
      sc?.ok ? h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", {}, "folder"), h("th", { class: "n" }, "size"))),
        h("tbody", {}, sc.rows.slice(0, 10).map((r) => h("tr", {}, h("td", { class: "mono" }, `~/${r.path}`), h("td", { class: "n" }, gb(r.bytes)))))) : null,
      ...cleanupPanel(x),
      s.suggestions.length ? h("div", {}, h("h3", {}, "To free space ", h("span", { class: "muted" }, "regenerable; you run these, the board never does")),
        h("table", { class: "ctable" }, h("tbody", {}, s.suggestions.map((g) => h("tr", {}, h("td", { class: "n" }, gb(g.bytes)), h("td", {}, g.what), h("td", {}, h("code", { class: "ckill" }, g.cmd))))))) : null,
    ];
  }
  const copyBtn = (line) => h("button", { "data-op": "ui:copy-text", type: "button", title: "copy the line", onclick: () => navigator.clipboard?.writeText(line).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, "Copy");
  /** A pending request on this machine, any kind (resource-kinds.ts): the owner applies it by typing the line at a terminal. */
  const cleanRows = (x) => (x.cleans ?? []).filter((c) => c.verb !== "allocate").map((c) => h("div", { class: "cclean" },
    h("b", {}, c.title), h("span", { class: "muted" }, ` · ${c.by} asks: ${c.reason}${c.expired ? " · expired" : ""}`),
    h("div", { class: "capply" }, h("span", { class: "muted small" }, "the owner applies, at a terminal: "), h("code", { class: "ckill" }, c.apply), " ", copyBtn(c.apply)),
    (c.lines ?? []).length ? h("div", { class: "muted small" }, "caches you clear yourself (the board never does): ", c.lines.map((k) => h("div", {}, h("code", { class: "ckill" }, k)))) : null));
  /** The machine's newest request of one kind and what came of it. */
  const lastLine = (x, kind) => { const l = x.last?.[kind]; return l ? h("p", { class: "muted small" }, `Last ${kind} request #${l.id}: ${l.state} ${age(Math.floor(Date.now() / 1000) - l.at)} ago, by ${l.by}${l.note ? ` · ${l.note}` : ""}`) : null; };

  /**
   * Cleanup on one machine: Find cleanup audits it (storage.candidates, with the known caches measured
   * now); every removable worktree, the idle fleetq workspaces and every known cache start ticked; Request
   * cleanup files one storage.clean.request with what stays ticked. Nothing here removes anything.
   */
  const found = new Map(); // machine → { r, wt: Set, fq, older, caches: Set, reason, busy }
  const finding = new Set();
  function cleanupPanel(x) {
    const f = found.get(x.name);
    const findBtn = h("button", { "data-op": "resources.storage.candidates", disabled: finding.has(x.name) ? "" : null, onclick: async () => {
      finding.add(x.name); rerender();
      const r = await op("resources.storage.candidates", { machine: x.name, caches: true }, { refresh: false });
      finding.delete(x.name);
      if (r.ok) {
        const rm = r.result.candidates.filter((c) => c.action === "remove");
        const fqGo = r.result.fleetq?.managed ? r.result.fleetq.candidates.filter((c) => c.action === "clean") : [];
        found.set(x.name, { r: r.result, wt: new Set(rm.map((c) => c.display)), fq: fqGo.length > 0, older: r.result.fleetq?.older?.days ?? 7,
          caches: new Set(r.result.caches.filter((c) => c.requestable).map((c) => c.path)), reason: `free disk on ${x.name}` });
      }
      rerender();
    } }, finding.has(x.name) ? "Finding…" : f ? "Find again" : "Find cleanup");
    const last = lastLine(x, "storage");
    const head = h("div", { class: "cscanhead" }, h("h3", {}, "Cleanup ", h("span", { class: "muted" }, "buttons only ask; the owner applies at a terminal")), findBtn);
    if (!f) return [head, last];
    const r = f.r, rm = r.candidates.filter((c) => c.action === "remove"), keep = r.candidates.filter((c) => c.action === "keep");
    const tick = (set, key) => h("input", { type: "checkbox", "data-op": "ui:pick", checked: set.has(key), onchange: (e) => { e.target.checked ? set.add(key) : set.delete(key); rerender(); } });
    const fqm = r.fleetq?.managed ? r.fleetq : null, fqGo = fqm ? fqm.candidates.filter((c) => c.action === "clean") : [];
    const pickedWt = rm.filter((c) => f.wt.has(c.display)), pickedC = r.caches.filter((c) => f.caches.has(c.path));
    const total = pickedWt.reduce((a, c) => a + (c.size ?? 0), 0) + (f.fq ? fqm?.reclaim ?? 0 : 0) + pickedC.reduce((a, c) => a + c.bytes, 0);
    const n = pickedWt.length + (f.fq ? 1 : 0) + pickedC.length;
    const request = h("button", { "data-op": "resources.storage.request", class: "primary", disabled: n && !f.busy ? null : "", onclick: async () => {
      f.busy = true; rerender();
      const res = await op("resources.storage.request", { machine: x.name, candidates: pickedWt.map((c) => c.display), caches: pickedC.map((c) => c.path), ...(f.fq ? { older_than: f.older } : {}), reason: f.reason }, { refresh: false });
      f.busy = false;
      if (res.ok) { toast(`request ${res.result.request.id} filed: the owner applies it at a terminal`); found.delete(x.name); }
      poll();
    } }, f.busy ? "Requesting…" : `Request cleanup (${n} picked, up to ${gb(total)})`);
    return [head, last,
      h("h4", {}, `Removable worktrees (${rm.length}) `, h("span", { class: "muted small" }, "clean, pushed, unused, older than " + r.min_age_d + " d; du upper bounds")),
      rm.length ? h("table", { class: "ctable" }, h("tbody", {}, rm.map((c) => h("tr", {}, h("td", {}, tick(f.wt, c.display)), h("td", { class: "mono" }, c.display), h("td", { class: "muted" }, c.branch), h("td", { class: "n" }, gb(c.size)), h("td", { class: "muted" }, `last commit ${c.age_d} d ago`))))) : h("p", { class: "muted small" }, "none"),
      keep.length ? h("details", {}, h("summary", { "data-op": "ui:display" }, `Kept (${keep.length}), with why`),
        h("table", { class: "ctable" }, h("tbody", {}, keep.map((c) => h("tr", {}, h("td", { class: "mono" }, c.display), h("td", { class: "muted" }, c.kind), h("td", { class: "n" }, c.size == null ? "–" : gb(c.size)), h("td", {}, c.why.join("; "))))))) : null,
      fqm ? h("p", { class: "cfqpick" }, h("label", {}, h("input", { type: "checkbox", "data-op": "ui:pick", checked: f.fq, onchange: (e) => { f.fq = e.target.checked; rerender(); } }), ` fleetq workspaces idle at least `),
        h("input", { type: "number", "data-op": "ui:pick", min: "1", value: String(f.older), class: "cnum", onchange: (e) => { f.older = Math.max(1, Number(e.target.value) || 7); } }),
        ` days: ${fqGo.length} now at ${fqm.older.days} d, about ${gb(fqm.reclaim)} (fleetq's measure; it refuses anything pinned, in use or holding unpushed work)`) : null,
      h("h4", {}, `Caches (${r.caches.length}) `, h("span", { class: "muted small" }, `${r.caches_measured ? "measured now" : "from the last scan"}; you clear them with the command, the board never does; rows can overlap`)),
      r.caches.length ? h("table", { class: "ctable" }, h("tbody", {}, r.caches.map((c) => h("tr", {}, h("td", {}, c.requestable ? tick(f.caches, c.path) : null), h("td", { class: "n" }, gb(c.bytes)), h("td", {}, c.what), h("td", {}, h("code", { class: "ckill" }, c.cmd)))))) : h("p", { class: "muted small" }, "none found"),
      h("div", { class: "creq" }, h("input", { type: "text", "data-op": "ui:pick", value: f.reason, class: "creason", "aria-label": "reason", onchange: (e) => { f.reason = e.target.value; } }), request)];
  }
  /**
   * One kind's allocation on one machine (resource-alloc.ts): capacity, the host's reserve, the ceiling, who
   * holds what until when, what is free, and who is waiting with the owner's line to grant it. Agents ask
   * with board resources <kind> allocate; the owner grants at a terminal. Release frees one at once.
   */
  const RELEASE_OP = { storage: "resources.storage.release", memory: "resources.memory.release", cpu: "resources.cpu.release", gpu: "resources.gpu.release" };
  function allocPanel(kind, x) {
    const c = x.alloc?.[kind];
    if (!c) return [];
    const f = (v) => (v == null ? "?" : c.unit === "bytes" ? gb(v) : c.unit === "cores" ? `${Math.round(v * 10) / 10} cores` : `${v} GPU${v === 1 ? "" : "s"}`);
    const until = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const waiting = (x.cleans ?? []).filter((r) => r.verb === "allocate" && r.kind === kind);
    return [
      h("div", { class: "cscanhead" }, h("h3", {}, "Allocation ", h("span", { class: "muted" }, "agents ask; the owner grants at a terminal"))),
      c.capacity == null ? h("p", { class: "muted small" }, c.note) : h("p", { class: "calloc" },
        h("b", {}, `${f(c.headroom)} free`), ` of a ${f(c.ceiling)} ceiling · capacity ${f(c.capacity)}, reserve ${f(c.reserve)} for the host, ${f(c.allocated)} allocated`,
        c.measured ? h("span", { class: "muted small" }, ` · now: ${c.measured}`) : null),
      c.holders.length ? h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", {}, "holder"), h("th", { class: "n" }, "amount"), h("th", {}, "until"), h("th", {}, "granted by"), h("th", {}, ""))),
        h("tbody", {}, c.holders.map((a) => h("tr", {}, h("td", {}, a.holder), h("td", { class: "n" }, f(a.amount)), h("td", { class: "muted" }, until(a.expires_at)), h("td", { class: "muted" }, a.granted_by),
          h("td", {}, h("button", { "data-op": RELEASE_OP[kind], onclick: async () => { const r = await op(RELEASE_OP[kind], { allocation: a.id }, { refresh: false }); if (r.ok) toast(r.result.compact); poll(); } }, "Release")))))) : h("p", { class: "muted small" }, "nothing allocated"),
      ...waiting.map((w) => h("div", { class: "cclean" }, h("b", {}, w.title), h("span", { class: "muted" }, ` · ${w.by} asks: ${w.reason}${w.expired ? " · expired" : ""}`),
        h("div", { class: "capply" }, h("span", { class: "muted small" }, "the owner grants, at a terminal: "), h("code", { class: "ckill" }, w.apply), " ", copyBtn(w.apply)))),
      h("p", { class: "muted small" }, [c.enforced, c.note].filter(Boolean).join("; ")),
    ];
  }
  /**
   * Identities on this machine (identities.ts): each login as a reference (a directory, alias, Keychain item or
   * secret name, never a value), its billing route, health and age, grants and seats. Verify only reads; every
   * change is a line the owner types at a terminal.
   */
  const HEALTH = { ok: "ok", unknown: "", unreachable: "warn", logged_out: "hot", expired: "hot", refresh_failed: "hot", mismatch: "hot" };
  function identityPanel(x) {
    const ids = x.identities ?? [];
    const until = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric" });
    const verify = (id) => h("button", { "data-op": "identity.verify", onclick: async () => { const r = await op("identity.verify", { id }, { refresh: false }); if (r.ok) toast(r.result.compact.trim()); poll(); } }, "Verify");
    const revoke = (g) => h("button", { "data-op": "identity.revoke", onclick: async () => { const r = await op("identity.revoke", { grant: g.id, reason: "revoked on the Resources page" }, { refresh: false }); if (r.ok) toast(r.result.compact); poll(); } }, "Revoke");
    return [
      h("div", { class: "cscanhead" }, h("h3", {}, "Identities ", h("span", { class: "muted" }, "references to logins; the board never holds a credential"))),
      ids.length ? h("div", { class: "cidwrap" }, h("table", { class: "ctable cident" },
        h("thead", {}, h("tr", {}, h("th", {}, "identity"), h("th", {}, "handle"), h("th", {}, "method · location"), h("th", {}, "route"), h("th", {}, "health"), h("th", {}, "grants · seats"), h("th", {}, ""))),
        h("tbody", {}, ids.map((i) => h("tr", {},
          h("td", {}, h("b", {}, i.id), i.pool ? h("div", { class: "muted small" }, `pool ${i.pool}`) : null),
          h("td", {}, i.handle || h("span", { class: "muted" }, "–")),
          h("td", {}, `${i.method} · `, h("code", {}, i.location.ref), i.transport_of ? h("div", { class: "muted small" }, `git transport of ${i.transport_of}`) : null,
            i.shared_default && /github|gitlab/.test(i.provider) ? h("div", { class: "muted small" }, "shared default config") : null),
          h("td", {}, i.route, i.cap_usd ? h("div", { class: "muted small" }, `cap $${i.cap_usd}/${i.cap_period}`) : null),
          h("td", {}, h("span", { class: `chip ${HEALTH[i.state] ?? ""}`, title: i.detail || "" }, `${i.state.replace("_", " ")}${i.age_s != null ? ` · ${age(i.age_s)}` : ""}`)),
          h("td", { class: "small" }, ...i.grants.map((g) => h("div", {}, `${g.holder} · ${g.scope.length ? g.scope.join(", ") : "any command"} · until ${until(g.until)} `, revoke(g))),
            i.seats ? h("div", { class: "muted" }, `seats ${i.seats_used}/${i.seats}`) : null,
            i.repos.length ? h("div", { class: "muted" }, `pushes ${i.repos.join(", ")}`) : null),
          h("td", {}, verify(i.id), i.state !== "ok" && i.state !== "unknown" ? h("div", { class: "capply" }, h("code", { class: "ckill" }, i.login), " ", copyBtn(i.login)) : null)))))) : h("p", { class: "muted small" }, "no identities on this machine: board identity import proposes today's setup"),
      h("p", { class: "muted small" }, "Agents run as an identity under a grant: board identity run <id> -- <command>. Same OS user: audit, isolation and consent, not a security boundary."),
    ];
  }
  /** The detail under each card for the chosen pill: All is the full view; each other pill one resource. */
  function detail(x, coord) {
    const v = viewNow();
    if (v === "cpu") return h("div", { class: "cgrid one" }, h("div", {}, ...allocPanel("cpu", x), ...procTable(x.procs)));
    if (v === "memory") return h("div", { class: "cgrid one" }, h("div", {}, ...allocPanel("memory", x), memLine(x.mem), ...memTable(x.mem)));
    if (v === "gpu") return h("div", { class: "cgrid one" }, h("div", {}, ...allocPanel("gpu", x), ...gpuBlock(x.gpu)));
    if (v === "storage") return h("div", { class: "cgrid one" }, h("div", {}, ...allocPanel("storage", x), ...storageBlock(x)));
    if (v === "identities") return h("div", { class: "cgrid one" }, h("div", {}, ...identityPanel(x)));
    return h("div", { class: "cgrid" },
      coord ? null : h("div", {}, h("h3", {}, `Running now (${x.jobs.length})`), jobTable(x.jobs, false)),
      h("div", {}, h("h3", {}, `${coord ? "Queue, not pinned to a host" : "Queue"} (${x.queue.length})`), jobTable(x.queue, true)),
      h("div", {}, ...procTable(x.procs)),
      h("div", {}, ...memTable(x.mem)));
  }

  function runStat(name) {
    const m = runs?.machines.find((y) => same(y.machine, name));
    return stat("Runs", m ? String(m.running) : "0", m ? [m.stale ? `${m.stale} stale` : null, m.untracked ? `${m.untracked} untracked heavy` : null].filter(Boolean).join(" · ") || "from the run record" : "from the run record", !!m?.untracked);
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
      gauges(x),
      ...cleanRows(x),
      ProbeTimes.block(x.reads, data?.at),
      viewNow() === "all" ? memLine(x.mem) : null,
      h("div", { class: "cstats" },
        runStat(x.name),
        stat(coord ? "fleetq slots, all hosts" : "fleetq slots", `${r.active}/${r.slots}`, coord ? "fleetq adapter" : `fleetq adapter · heavy ${r.heavy_active}/${r.heavy_slots}`),
        stat(coord ? "Queued, any host" : "Queued here", String(r.queued_here), null, hot.has("queued-while-free")),
        stat("Load 1/5/15", `${num(l.l1)} / ${num(l.l5)} / ${num(l.l15)}`, `${l.cores ?? "?"} cores`, hot.has("load")),
        stat(coord ? "Memory free" : "Admission free", gb(m.free_bytes), memSub),
        coord ? null : stat("Memory available", gb(m.available_bytes), [m.physical_bytes != null ? `of ${gb(m.physical_bytes)}` : null, m.pressure && m.pressure !== "normal" ? `${m.pressure} pressure` : null].filter(Boolean).join(" · ")),
        stat("Disk free", gb(d.free_bytes), diskSub, hot.has("needs-disk"))),
      detail(x, coord));
  }

  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  /** A run's items as chips: the primary solid, the others outlined. */
  const itemLinks = (ids) => (!ids.length ? h("span", { class: "muted" }, "no item") : ids.map((id, i) =>
    h("a", { "data-op": "show", class: `runitem ichip${i === 0 ? " primary" : ""}`, href: `/item/${id}`, title: i === 0 ? "its primary item" : "also works for this item", onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id }); } }, `#${id}`)));
  const itemFilter = () => { const v = new URLSearchParams(location.search).get("item"); return v ? Number(v) : null; };

  function runsSection(r) {
    const only = itemFilter();
    const shown = only == null ? r.runs : r.runs.filter((x) => x.items.includes(only));
    const hot = r.untracked.length;
    return h("section", { class: "ccard runs", id: "runs" },
      h("div", { class: "chead" },
        h("h2", {}, "Runs ", h("span", { class: "muted" }, only == null ? "every machine, whatever started them" : `for item #${only}`)),
        hot ? h("span", { class: "chip hot" }, `⚠ ${hot} untracked heavy`) : null,
        r.not_via_fleetq?.length ? h("span", { class: "chip hot", title: "heavy work that skipped fleetq: no queue, load limit, stall or timeout handling, workspace tracking or owner pane" }, `⚠ ${r.not_via_fleetq.length} not via fleetq`) : null),
      h("div", { class: "cstats rmachines" }, r.machines.map((m) =>
        h("div", { class: `cstat rmachine${m.untracked ? " hot" : ""}`, "data-machine": m.machine },
          h("div", { class: "clabel" }, m.machine),
          h("div", { class: "cval" }, `${m.running} running`),
          h("div", { class: "csub muted" }, [m.stale ? `${m.stale} stale` : null, m.longest ? `longest ${age(m.longest.age_s)}${m.longest.item != null ? ` #${m.longest.item}` : ""}` : null, m.untracked ? `${m.untracked} untracked heavy` : m.heavy ? `${m.heavy} heavy` : null].filter(Boolean).join(" · ") || "idle")))),
      shown.length ? h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", {}, "run"), h("th", {}, "machine"), h("th", {}, "what"), h("th", {}, "item"), h("th", { class: "n" }, "age"), h("th", { class: "n" }, "last beat"), h("th", {}, "state"))),
        h("tbody", {}, shown.map((x) => h("tr", { class: `run-${x.state}`, "data-run": String(x.id) },
          h("td", { class: "mono" }, `#${x.id}`, h("span", { class: "ctag" }, x.source)),
          h("td", {}, x.machine, x.pid ? h("span", { class: "muted" }, ` pid ${x.pid}`) : null),
          h("td", { class: "mono", title: x.label }, x.label, x.note ? h("span", { class: "muted" }, ` · ${x.note}`) : null,
            x.disk?.delta != null ? h("span", { class: `rdisk${x.disk.delta < -GiB ? " hotText" : " muted"}`, title: `main disk free: ${gb(x.disk.start)} at the start, ${gb(x.disk.end)} ${x.ended_at ? "at the end" : "now"}` }, ` · disk ${x.disk.delta < 0 ? "−" : "+"}${gb(Math.abs(x.disk.delta))}`) : null),
          h("td", {}, itemLinks(x.items), x.pane ? h("span", { class: "muted" }, ` ${x.pane}`) : null),
          h("td", { class: "n" }, age((x.ended_at ?? r.at) - x.started_at)),
          h("td", { class: "n" }, age(r.at - x.last_beat)),
          h("td", {}, h("span", { class: `chip${x.state === "stale" || x.state === "failed" ? " hot" : ""}` }, x.state)))))) : h("p", { class: "muted cempty" }, "no runs open"),
      hot ? h("div", { class: "untracked" },
        h("h3", {}, `Untracked heavy (${hot}) `, h("span", { class: "muted" }, "busy a long time with no run and no tag")),
        h("table", { class: "ctable" },
          h("thead", {}, h("tr", {}, h("th", {}, "machine"), h("th", { class: "n" }, "pid"), h("th", {}, "command"), h("th", { class: "n" }, "%CPU"), h("th", { class: "n" }, "age"), h("th", {}, "to stop it (you run it)"))),
          h("tbody", {}, r.untracked.map((x) => h("tr", { "data-untracked": `${x.machine}:${x.pid}` },
            h("td", {}, x.machine), h("td", { class: "n mono" }, String(x.pid)), h("td", { class: "mono", title: x.cmd }, x.cmd || x.exe),
            h("td", { class: "n" }, x.cpu.toFixed(0)), h("td", { class: "n" }, age(x.elapsed_s)),
            h("td", {}, x.kill ? h("code", { class: "ckill", title: "the board never runs this; copy it to your terminal if the process should stop" }, x.kill) : null)))))) : null,
      r.not_via_fleetq?.length ? h("div", { class: "untracked" },
        h("h3", {}, `Not via fleetq (${r.not_via_fleetq.length}) `, h("span", { class: "muted" }, "heavy work with no queue, load limit, timeout or workspace tracking; the line resubmits it (you run it)")),
        h("table", { class: "ctable" },
          h("thead", {}, h("tr", {}, h("th", {}, "machine"), h("th", { class: "n" }, "pid"), h("th", {}, "command"), h("th", { class: "n" }, "%CPU"), h("th", { class: "n" }, "age"), h("th", {}, "resubmit through fleetq"))),
          h("tbody", {}, r.not_via_fleetq.map((x) => h("tr", { "data-notfleetq": `${x.machine}:${x.pid}` },
            h("td", {}, x.machine, x.tracked ? null : h("span", { class: "ctag" }, "untracked")), h("td", { class: "n mono" }, String(x.pid)), h("td", { class: "mono", title: x.cmd }, x.exe),
            h("td", { class: "n" }, x.cpu.toFixed(0)), h("td", { class: "n" }, age(x.elapsed_s)),
            h("td", {}, h("code", { class: "ckill" }, x.resubmit))))))) : null);
  }

  let data = null, runs = null;
  // ---- the overview (docs/processes.md, "Machines"): one health block for the fleet, then device pills ----
  const GB2 = (b) => gb(b);
  const pct = (a, b) => (b ? (a / b) * 100 : null);
  const health = (x) => FleetHealth.of(x, gb, num);
  const DOT = { ok: "ok", warning: "warn", low: "bad", down: "bad" };
  const devNow = () => new URLSearchParams(location.search).get("dev");
  function setDev(v) {
    const u = new URL(location.href);
    v ? u.searchParams.set("dev", v) : u.searchParams.delete("dev");
    history.replaceState(history.state, "", u);
    rerender();
  }
  const bar = (label, p, text, hot) => h("div", { class: `cgauge${hot ? " hot" : ""}` }, h("span", { class: "glabel" }, label),
    h("span", { class: "gbar" }, p == null ? null : h("span", { class: "gfill", style: `width:${Math.max(0, Math.min(100, p)).toFixed(0)}%` })), h("span", { class: "gtext muted" }, text));
  function overview(s, r) {
    const hs = s.hosts.map((x) => ({ x, ...health(x) }));
    const n = (lv) => hs.filter((y) => y.level === lv).length;
    const sum = (f) => s.hosts.reduce((a, x) => a + (f(x) ?? 0), 0);
    const load = sum((x) => x.load.l1), cores = sum((x) => x.load.cores);
    const memT = sum((x) => x.mem?.stats?.total ?? x.memory.physical_bytes), memA = sum((x) => x.mem?.stats?.available ?? x.memory.available_bytes);
    const gpus = s.hosts.flatMap((x) => (x.gpu?.devices ?? []).filter((d) => d.util_pct != null).map((d) => ({ host: x.name, ...d })));
    const busiest = gpus.sort((a, b) => b.util_pct - a.util_pct)[0];
    const disks = s.hosts.map((x) => x.storage?.main).filter(Boolean), dT = disks.reduce((a, d) => a + d.total, 0), dF = disks.reduce((a, d) => a + d.free, 0);
    const swaps = s.hosts.map((x) => x.storage?.swap).filter(Boolean), sT = swaps.reduce((a, w) => a + w.total, 0), sU = swaps.reduce((a, w) => a + w.used, 0);
    const running = sum((x) => x.jobs.length), queued = s.queue?.length ?? 0, failed = (r?.runs ?? []).filter((x) => x.state === "failed").length;
    const kinds = {};
    for (const a of s.alerts) (kinds[a.alert] ??= new Set()).add(a.host);
    const alertText = Object.entries(kinds).filter(([k]) => k !== "probe").map(([k, v]) => `${ALERT[k] ?? k} on ${v.size}`).join(" · ") || "none";
    const fact = (label, value) => h("div", { class: "ofact" }, h("span", { class: "olabel" }, label), h("span", {}, value));
    // Top consumers across machines, each naming its machine.
    const cpu = s.hosts.flatMap((x) => (x.procs?.list ?? []).map((p) => ({ host: x.name, what: p.comm, v: p.cpu, note: "" }))).sort((a, b) => b.v - a.v).slice(0, 5);
    const mem = s.hosts.flatMap((x) => (x.mem?.top ?? []).map((m) => ({ host: x.name, what: m.exe, v: m.bytes, note: m.owner ?? (m.untracked_heavy ? "untracked heavy" : "") }))).sort((a, b) => b.v - a.v).slice(0, 5);
    const disk = s.hosts.flatMap((x) => [...(x.storage?.scan?.ok ? x.storage.scan.rows.slice(0, 3).map((f) => ({ host: x.name, what: `~/${f.path}`, v: f.bytes, note: "du upper bound" })) : []),
      ...(x.storage?.fleetq?.managed ? [{ host: x.name, what: "fleetq workspaces", v: x.storage.fleetq.bytes, note: `${x.storage.fleetq.count}` }] : [])]).sort((a, b) => b.v - a.v).slice(0, 5);
    const topRow = (kind, y, val) => h("tr", {}, h("td", { class: "muted" }, kind), h("td", { class: "mono" }, y.what), h("td", {}, y.host), h("td", { class: "n" }, val), h("td", { class: "muted" }, y.note));
    return h("section", { class: "ccard overview", id: "overview" },
      h("div", { class: "chead" }, h("h2", {}, "Fleet ", h("span", { class: "muted" }, `${n("ok")} ok · ${n("warning")} warning · ${n("low")} low · ${n("down")} down`))),
      h("div", { class: "cgauges" },
        bar("CPU", pct(load, cores), cores ? `load ${num(load)} of ${cores} cores` : "–", load > cores),
        bar("Memory", memT ? 100 - pct(memA, memT) : null, memT ? `${gb(memA)} available of ${gb(memT)}` : "–"),
        bar("GPU", busiest?.util_pct ?? null, gpus.length ? `${gpus.length} readable, busiest ${busiest.util_pct}% (${busiest.host})` : "none readable"),
        bar("Storage", dT ? 100 - pct(dF, dT) : null, dT ? `${gb(dF)} free of ${gb(dT)}` : "not read yet", hs.some((y) => y.level === "low")),
        bar("Swap", sT ? pct(sU, sT) : null, sT ? `${gb(sU)} of ${gb(sT)} used` : "–", sT && sU / sT > 0.9)),
      h("div", { class: "ofacts" },
        fact("Jobs", `${running} running · ${queued} queued · ${failed} failed`),
        fact("Alerts", alertText),
        fact("Heavy", `${r?.untracked?.length ?? 0} untracked · ${r?.not_via_fleetq?.length ?? 0} not via fleetq`)),
      h("h3", {}, "Health"),
      h("table", { class: "ctable ohealth" }, h("tbody", {}, hs.map((y) => h("tr", { class: y.level === "ok" ? "" : "hot" },
        h("td", {}, h("a", { "data-op": "ui:view", href: `?dev=${encodeURIComponent(y.x.name)}`, onclick: (e) => { e.preventDefault(); setDev(y.x.name); } }, y.x.name)),
        h("td", {}, h("span", { class: `cprobe ${DOT[y.level]}` }, `● ${y.level}`)),
        h("td", {}, y.causes.join(" · ") || "nothing wrong"))))),
      h("h3", {}, "Top across machines"),
      h("table", { class: "ctable otop" }, h("tbody", {},
        ...cpu.map((y) => topRow("CPU", y, `${y.v.toFixed(0)}%`)), ...mem.map((y) => topRow("Memory", y, gb(y.v))), ...disk.map((y) => topRow("Storage", y, gb(y.v))))));
  }
  function devicePills(s) {
    const cur = devNow();
    return h("div", { class: "cviews cdevs", role: "tablist", "aria-label": "Machines" },
      h("button", { "data-op": "ui:view", class: `chip${!cur ? " on" : ""}`, role: "tab", "aria-selected": String(!cur), onclick: () => setDev(null) }, "All"),
      ...s.hosts.map((x) => { const y = health(x), on = cur && same(cur, x.name), alerts = x.alerts.filter((a) => a !== "probe").length;
        return h("button", { "data-op": "ui:view", class: `chip${on ? " on" : ""}`, role: "tab", "aria-selected": String(!!on), title: y.causes.join(" · ") || "ok", onclick: () => setDev(x.name) },
          h("span", { class: `cprobe ${DOT[y.level]}` }, "● "), x.name, alerts ? h("span", { class: "nbadge" }, String(alerts)) : null); }));
  }
  /** All devices, one row each: state, the four gauges as numbers, runs and heavy. */
  function compactRows(s, r) {
    const rowOf = (x) => {
      const y = health(x), l = x.load, st = x.storage?.main, m = x.mem?.stats, dev = x.gpu?.devices?.[0];
      const mach = r?.machines?.find((z) => same(z.machine, x.name));
      const cell = (label, v) => h("td", { class: "n" }, h("span", { class: "muted" }, `${label} `), v);
      return h("tr", { class: y.level === "ok" ? "" : "hot" },
        h("td", {}, h("a", { "data-op": "ui:view", href: `?dev=${encodeURIComponent(x.name)}`, onclick: (e) => { e.preventDefault(); setDev(x.name); } }, x.name)),
        h("td", {}, h("span", { class: `cprobe ${DOT[y.level]}` }, `● ${y.level}`)),
        cell("CPU", l.l1 != null && l.cores ? `${Math.round((l.l1 / l.cores) * 100)}%` : "–"),
        cell("Mem", m?.total ? `${Math.round(100 - (m.available / m.total) * 100)}%` : "–"),
        cell("GPU", dev?.util_pct != null ? `${dev.util_pct}%` : "–"),
        cell("Disk", st ? `${Math.round(100 - st.free_pct)}%` : "–"),
        h("td", { class: "muted" }, [mach ? `${mach.running} run${mach.running === 1 ? "" : "s"}` : null, mach?.untracked ? `${mach.untracked} heavy` : null, ...y.causes].filter(Boolean).join(" · ")));
    };
    return h("section", { class: "ccard devices" }, h("table", { class: "ctable ocompact" }, h("tbody", {}, s.hosts.map(rowOf))));
  }

  function render(raw) {
    data = raw;
    // The filter module decides which running jobs show (by their pane's tags, name and state, and age).
    const shown = new Set(Filter.view("compute", raw.hosts.flatMap((x) => x.jobs)).visible);
    const s = { ...raw, hosts: raw.hosts.map((x) => ({ ...x, jobs: x.jobs.filter((j) => shown.has(j.id)) })) };
    const key = JSON.stringify({ ...s, at: 0, runs: runs && { ...runs, at: 0 } });
    if (key === lastKey) return;
    lastKey = key;
    const dev = devNow(), chosen = dev ? s.hosts.filter((x) => same(x.name, dev)) : s.hosts;
    root.replaceChildren(...[
      h("div", { class: "sect-head" },
        h("h2", {}, "Resources ", h("span", { class: "muted" }, `updated ${new Date(s.at).toLocaleTimeString()}`)),
        s.alerts.length ? h("span", { class: "chip hot" }, `⚠ ${s.alerts.length} alert${s.alerts.length > 1 ? "s" : ""}`) : h("span", { class: "chip" }, "no alerts")),
      s.ok ? null : h("p", { class: "cbad" }, `fleetq adapter: ${s.error ?? "fleetq did not answer"}`),
      overview(s, runs),
      devicePills(s),
      pills(),
      // All with no resource chosen: one row per device. A device, or a resource, shows the full detail.
      ...(!dev && viewNow() === "all" ? [compactRows(s, runs)] : chosen.map(card)),
      runs ? runsSection(runs) : null].filter(Boolean));
  }

  const rerender = () => { if (root && data) { lastKey = ""; render(data); } };
  let unsubscribe = null;

  async function poll() {
    try {
      const [r, q] = await Promise.all([fetch("/api/compute"), fetch("/api/runs")]);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (q.ok) runs = await q.json();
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
