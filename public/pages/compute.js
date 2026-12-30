// Resources page (/fleet/resources): one card per MACHINE (public/machines.js folds every source's spelling of a
// machine into one), each with its facts (each naming its source), its services as chips (fleetq, the probe that
// reads it, this board, the configured ones; a chip opens its detail in place) and its heavy work as one count row.
// One top bar picks the machines and the resource and holds the actions; every section below shows only the
// selection. Polls every 5 s while mounted; the server caches remote probes for 60 s.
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
        h("td", {}, [j.label, j.pane && `pane ${j.pane}`].filter(Boolean).join(" · ") || h("span", { class: "muted" }, "–"), " ", globalThis.Projects?.badgeFor({ item: j.item, items: j.items, pane: j.pane }) ?? null),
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
  const VIEWS = [["all", "All"], ["storage", "Storage"], ["memory", "Memory"], ["cpu", "CPU"], ["gpu", "GPU"], ["identities", "Identities"]];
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
  function storageBlock(x) {
    const s = x.storage;
    if (!s) return [h("h3", {}, "Storage"), h("p", { class: "muted cempty" }, "not read yet: the process poller reads disks every storage.probe_s (300 s)")];
    const t = s.trend, m = s.main;
    const rate = t.rate_per_h == null ? "rate: needs an hour of samples" : `${t.rate_per_h < 0 ? "−" : "+"}${gb(Math.abs(t.rate_per_h))}/h free`;
    const sc = s.scan;
    return [
      h("h3", {}, "Storage ", h("span", { class: "muted" }, m ? m.label : "no main disk")),
      m ? h("p", { class: `cstoreline${s.level !== "ok" ? " hot" : ""}` },
        h("b", {}, `${gb(m.free)} free of ${gb(m.total)} (${m.free_pct}%)`), s.level === "low" ? h("span", { class: "chip hot" }, "low: on Approvals") : s.level === "warn" ? h("span", { class: "chip hot" }, "warning") : null, " ",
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
      h("div", { class: "cscanhead" }, h("h3", {}, "Biggest folders ", h("span", { class: "muted" }, !sc ? "no scan yet: Measure folders, above" : sc.ok ? `scan ${age(sc.age_s)} ago, took ${Math.round(sc.took_ms / 1000)} s; du sizes are upper bounds (APFS clones count in full)` : `last scan failed: ${sc.error}`))),
      sc?.ok ? h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", {}, "folder"), h("th", { class: "n" }, "size"))),
        h("tbody", {}, sc.rows.slice(0, 10).map((r) => h("tr", {}, h("td", { class: "mono" }, `~/${r.path}`), h("td", { class: "n" }, gb(r.bytes)))))) : null,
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
   * Cleanup on the selected machines: Find cleanup (top bar) audits each one (storage.candidates, with the known
   * caches measured now); every removable worktree, the idle fleetq workspaces and every known cache start
   * ticked; Request cleanup (top bar) files one storage.clean.request per machine with what stays ticked.
   * Nothing here removes anything: the owner applies each request at a terminal.
   */
  const found = new Map(); // machine key → { name, r, wt: Set, fq, older, caches: Set }
  const finding = new Set();
  let reason = "";
  let requesting = false;
  /** What one machine's ticks would ask for: the request's arguments, how many picks, and the most it frees. */
  function picked(f) {
    const r = f.r, rm = r.candidates.filter((c) => c.action === "remove"), fqm = r.fleetq?.managed ? r.fleetq : null;
    const wt = rm.filter((c) => f.wt.has(c.display)), caches = r.caches.filter((c) => f.caches.has(c.path));
    const n = wt.length + (f.fq && fqm ? 1 : 0) + caches.length;
    const bytes = wt.reduce((a, c) => a + (c.size ?? 0), 0) + (f.fq ? fqm?.reclaim ?? 0 : 0) + caches.reduce((a, c) => a + c.bytes, 0);
    return { n, bytes, args: { machine: f.name, candidates: wt.map((c) => c.display), caches: caches.map((c) => c.path), ...(f.fq && fqm ? { older_than: f.older } : {}), reason: reason.trim() || `free disk on ${f.name}` } };
  }
  /**
   * Find cleanup runs on the server in the background (storage.find), one run per machine at once; the page polls
   * GET /api/storage/find and never holds a request open for the minutes a big disk takes. A changed `boot` means
   * the board restarted and the runs are gone: the page says that, and only then.
   */
  let findTick = null, findBoot = null, findAt = 0;
  async function findCleanup(ms) {
    const r = await op("storage.find", { machines: ms.map((m) => m.opName) }, { refresh: false });
    if (!r.ok) return;
    findBoot = r.result.boot; findAt = Date.now();
    for (const m of ms) { finding.add(m.key); found.delete(m.key); }
    watchFind();
  }
  const machineOf = (host) => machines.find((x) => String(x.opName ?? x.key).toLowerCase() === String(host).toLowerCase());
  function takeRuns(v) {
    const errs = [];
    for (const run of v.runs) {
      const m = machineOf(run.host);
      if (!m || !finding.has(m.key) || run.state === "running") continue;
      finding.delete(m.key);
      if (run.state === "failed") { errs.push(`${m.name}: ${run.error}`); continue; }
      const res = run.result, rm = res.candidates.filter((c) => c.action === "remove");
      const fqGo = res.fleetq?.managed ? res.fleetq.candidates.filter((c) => c.action === "clean") : [];
      found.set(m.key, { name: m.opName, r: res, wt: new Set(rm.map((c) => c.display)), fq: fqGo.length > 0, older: res.fleetq?.older?.days ?? 7,
        caches: new Set(res.caches.filter((c) => c.requestable).map((c) => c.path)) });
    }
    if (errs.length) toast(`Find cleanup: ${errs.join(" · ")}`, "err");
  }
  function watchFind() {
    if (findTick) return;
    rerender();
    findTick = setInterval(async () => {
      let v = null;
      try { v = await (await fetch("/api/storage/find")).json(); } catch { rerender(); return; } // away for a moment: the next tick asks again
      if (findBoot && v.boot !== findBoot) { finding.clear(); toast("the board restarted while finding cleanup, so that run is gone: Find cleanup again", "err"); }
      else takeRuns(v);
      if (!finding.size) { clearInterval(findTick); findTick = null; }
      rerender();
    }, 1500);
  }
  /** A run started before this page opened (another tab, a reload): show its progress and take its result. */
  async function resumeFind() {
    try {
      const v = await (await fetch("/api/storage/find")).json();
      const going = v.runs.filter((x) => x.state === "running").map((x) => [x, machineOf(x.host)]).filter(([, m]) => m);
      if (!going.length) return;
      findBoot = v.boot; findAt = Math.min(...going.map(([x]) => x.started));
      for (const [, m] of going) finding.add(m.key);
      watchFind();
    } catch {}
  }
  async function requestCleanup(ms) {
    requesting = true; rerender();
    for (const m of ms) {
      const f = found.get(m.key);
      if (!f || !picked(f).n) continue;
      const res = await op("resources.storage.request", picked(f).args, { refresh: false });
      if (res.ok) { toast(`request ${res.result.request.id} filed for ${m.name}: the owner applies it at a terminal`); found.delete(m.key); }
    }
    requesting = false;
    poll();
  }
  /**
   * Clean all pending: every open, unexpired clean request on every machine (storage clean --all), the most they
   * free, and the one line that applies them all. Applying stays the owner's, at a terminal; each path gets its
   * recovery card first.
   */
  let cleanAllOpen = false;
  function cleanAllPanel(p) {
    return h("div", { class: "cclean ccleanall", id: "cleanup-all-panel" },
      h("b", {}, `${p.ids.length} open clean request${p.ids.length === 1 ? "" : "s"}, up to ${Machines.GB(p.bytes)}`), h("span", { class: "muted small" }, " (du upper bounds; df measures each batch)"),
      h("table", { class: "ctable" }, h("tbody", {}, p.requests.map((r) => h("tr", {}, h("td", { class: "n" }, `#${r.id}`), h("td", {}, r.host), h("td", {}, r.title))))),
      h("div", { class: "capply" }, h("span", { class: "muted small" }, "you apply them all, at a terminal: "), h("code", { class: "ckill" }, p.line), " ", copyBtn(p.line)),
      h("p", { class: "muted small" }, "Each request is checked again; a recovery card is written for every path before it goes (Cleanup history, below)."));
  }
  /** One machine's Find cleanup result: what is ticked for the request. The buttons are in the top bar. */
  function cleanupPanel(x) {
    const f = found.get(x.key);
    const last = lastLine(x, "storage");
    if (finding.has(x.key)) return [h("h3", {}, "Cleanup ", h("span", { class: "muted" }, "finding…")), last];
    if (!f) return last ? [last] : [];
    const r = f.r, rm = r.candidates.filter((c) => c.action === "remove"), keep = r.candidates.filter((c) => c.action === "keep");
    const tick = (set, key) => h("input", { type: "checkbox", "data-op": "ui:pick", checked: set.has(key), onchange: (e) => { e.target.checked ? set.add(key) : set.delete(key); rerender(); } });
    const fqm = r.fleetq?.managed ? r.fleetq : null, fqGo = fqm ? fqm.candidates.filter((c) => c.action === "clean") : [];
    const { n, bytes } = picked(f);
    return [h("h3", {}, "Cleanup ", h("span", { class: "muted" }, `${n} picked, up to ${gb(bytes)}; Request cleanup, above, only asks: the owner applies at a terminal`)), last,
      h("h4", {}, `Removable worktrees (${rm.length}) `, h("span", { class: "muted small" }, "clean, pushed, unused, older than " + r.min_age_d + " d; du upper bounds")),
      rm.length ? h("table", { class: "ctable" }, h("tbody", {}, rm.map((c) => h("tr", {}, h("td", {}, tick(f.wt, c.display)), h("td", { class: "mono" }, c.display), h("td", { class: "muted" }, c.branch), h("td", { class: "n" }, gb(c.size)), h("td", { class: "muted" }, `last commit ${c.age_d} d ago`))))) : h("p", { class: "muted small" }, "none"),
      keep.length ? h("details", {}, h("summary", { "data-op": "ui:display" }, `Kept (${keep.length}), with why`),
        h("table", { class: "ctable" }, h("tbody", {}, keep.map((c) => h("tr", {}, h("td", { class: "mono" }, c.display), h("td", { class: "muted" }, c.kind), h("td", { class: "n" }, c.size == null ? "–" : gb(c.size)), h("td", {}, c.why.join("; "))))))) : null,
      fqm ? h("p", { class: "cfqpick" }, h("label", {}, h("input", { type: "checkbox", "data-op": "ui:pick", checked: f.fq, onchange: (e) => { f.fq = e.target.checked; rerender(); } }), ` fleetq workspaces idle at least `),
        h("input", { type: "number", "data-op": "ui:pick", min: "1", value: String(f.older), class: "cnum", onchange: (e) => { f.older = Math.max(1, Number(e.target.value) || 7); } }),
        ` days: ${fqGo.length} now at ${fqm.older.days} d, about ${gb(fqm.reclaim)} (fleetq's measure; it refuses anything pinned, in use or holding unpushed work)`) : null,
      h("h4", {}, `Caches (${r.caches.length}) `, h("span", { class: "muted small" }, `${r.caches_measured ? "measured now" : "from the last scan"}; you clear them with the command, the board never does; rows can overlap`)),
      r.caches.length ? h("table", { class: "ctable" }, h("tbody", {}, r.caches.map((c) => h("tr", {}, h("td", {}, c.requestable ? tick(f.caches, c.path) : null), h("td", { class: "n" }, gb(c.bytes)), h("td", {}, c.what), h("td", {}, h("code", { class: "ckill" }, c.cmd)))))) : h("p", { class: "muted small" }, "none found")];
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
  /** A resource view's detail for one machine: allocation, then that resource. Process tables fold away. */
  const fold = (label, kids) => h("details", { class: "cfold" }, h("summary", { "data-op": "ui:display" }, label), ...kids);
  function detail(m) {
    const v = viewNow();
    const top = (title, kids) => fold(title, kids);
    if (v === "cpu") return h("div", { class: "cdetail" }, ...allocPanel("cpu", m), m.procs ? top("Top processes by CPU", procTable(m.procs)) : null);
    if (v === "memory") return h("div", { class: "cdetail" }, ...allocPanel("memory", m), memLine(m.mem), top("Top processes by memory", memTable(m.mem)));
    if (v === "gpu") return h("div", { class: "cdetail" }, ...allocPanel("gpu", m), ...gpuBlock(m.gpu));
    if (v === "storage") return h("div", { class: "cdetail" }, ...allocPanel("storage", m), ...storageBlock(m));
    if (v === "identities") return h("div", { class: "cdetail" }, ...identityPanel(m));
    return null;
  }

  // ---- one machine: facts with where each came from, its services as chips, heavy work as one count row ----
  const SVC = { up: "ok", degraded: "warn", down: "bad", off: "off" };
  let openSvc = null; // "machine|kind|name": the one service whose detail is open
  const heavyOpen = new Set(); // machines whose heavy row is unfolded
  const svcId = (m, s) => `${m.key}|${s.kind}|${s.name}`;
  function gauges(m) {
    const l = m.facts.load.value, mem = m.facts.memory.value, d = m.facts.disk.value, dev = m.gpu?.devices?.[0];
    const cpu = l && l.cores ? (l.l1 / l.cores) * 100 : null;
    return h("div", { class: "cgauges" },
      gauge("CPU", cpu, cpu == null ? "–" : `load ${num(l.l1)} / ${l.cores} cores`, cpu != null && cpu > 100),
      gauge("Memory", mem?.total ? (1 - mem.available / mem.total) * 100 : null, mem ? `${gb(mem.available)} available of ${gb(mem.total)}` : "–", !!mem?.pressure && mem.pressure !== "normal"),
      dev ? gauge("GPU", dev.util_pct, dev.util_pct == null ? "not readable" : `${dev.util_pct}% · ${dev.name}`, false, m.gpu.note) : null,
      gauge("Storage", d?.total ? (1 - d.free / d.total) * 100 : null, d ? `${gb(d.free)} free${d.total ? ` of ${gb(d.total)}` : ""}` : "not read yet", !!m.storage && m.storage.level !== "ok", m.storage?.main?.label));
  }
  /** Each fact once, with its source as a small note; a fact no source has is left out. */
  function facts(m) {
    const f = m.facts, out = [];
    const add = (label, x, text, extra, hot) => { if (x.value != null) out.push(stat(label, text, [extra, x.src].filter(Boolean).join(" · "), hot)); };
    add("Load 1/5/15", f.load, f.load.value && `${num(f.load.value.l1)} / ${num(f.load.value.l5)} / ${num(f.load.value.l15)}`, f.load.value?.cores ? `${f.load.value.cores} cores` : null, m.alerts.includes("load"));
    add("Memory available", f.memory, f.memory.value && gb(f.memory.value.available), f.memory.value?.total ? `of ${gb(f.memory.value.total)}` : null);
    add("Disk free", f.disk, f.disk.value && gb(f.disk.value.free), null, m.alerts.includes("needs-disk") || m.alerts.includes("storage-low"));
    add("Jobs", f.jobs, f.jobs.value && `${f.jobs.value.running} running`, f.jobs.value && `${f.jobs.value.queued} queued`, m.alerts.includes("queued-while-free"));
    add("Slots", f.slots, f.slots.value && `${f.slots.value.active}/${f.slots.value.slots}`);
    add("Workspaces", f.workspaces, f.workspaces.value && String(f.workspaces.value.count), f.workspaces.value && gb(f.workspaces.value.bytes));
    add("Processes", f.processes, String(f.processes.value));
    add("Runs", f.runs, String(f.runs.value));
    return h("div", { class: "cstats" }, ...out);
  }
  function serviceDetail(m, s) {
    const fq = s.kind === "fleetq" && m.fleetq;
    return h("div", { class: `csvcdetail ${SVC[s.state]}`, "data-kind": s.kind },
      h("h3", {}, s.name, " ", h("span", { class: "muted" }, `${s.state} · from ${s.src}`)),
      h("table", { class: "ctable cfacts" }, h("tbody", {}, s.detail.map(([k, v]) => h("tr", {}, h("td", { class: "muted" }, k), h("td", {}, v))))),
      s.reads ? ProbeTimes.block(s.reads, data?.at) : null,
      fq && fq.role === "runner" ? h("div", {}, h("h3", {}, `Running (${fq.jobs.length})`), jobTable(fq.jobs, false)) : null,
      fq ? h("div", {}, h("h3", {}, `${fq.role === "coordinator" ? "Queue, not pinned to a host" : "Queue"} (${fq.queue.length})`), jobTable(fq.queue, true)) : null);
  }
  function services(m) {
    const open = m.services.find((s) => svcId(m, s) === openSvc);
    return [
      h("div", { class: "csvcs", role: "group", "aria-label": `services on ${m.name}` }, m.services.length ? m.services.map((s) => {
        const on = svcId(m, s) === openSvc;
        return h("button", { "data-op": "ui:display", class: `svc-chip ${SVC[s.state]}${on ? " on" : ""}`, "data-kind": s.kind, "aria-expanded": String(on), title: `${s.name}: ${s.state} (from ${s.src})`,
          onclick: () => { openSvc = on ? null : svcId(m, s); rerender(); } }, h("span", { class: "sdot" }, "●"), ` ${s.name} `, h("span", { class: "smetric" }, s.metric));
      }) : h("span", { class: "muted small" }, "no services known here")),
      open ? serviceDetail(m, open) : null];
  }
  function heavyRow(m) {
    if (!m.heavy.length) return null;
    const open = heavyOpen.has(m.key);
    return h("details", { class: "heavy-row", open: open ? "" : null, ontoggle: (e) => { if (e.target.open === heavyOpen.has(m.key)) return; e.target.open ? heavyOpen.add(m.key) : heavyOpen.delete(m.key); rerender(); } },
      h("summary", { "data-op": "ui:display", class: "hotText" }, `⚠ ${Machines.heavyLine(m.heavy)}`),
      open ? h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", { class: "n" }, "pid"), h("th", {}, "command"), h("th", { class: "n" }, "%CPU"), h("th", { class: "n" }, "age"), h("th", {}, "you run it, the board never does"))),
        h("tbody", {}, m.heavy.map((x) => h("tr", { "data-heavy": `${x.machine}:${x.pid}` },
          h("td", { class: "n mono" }, String(x.pid)), h("td", { class: "mono", title: x.cmd }, x.cmd, x.untracked ? h("span", { class: "ctag" }, "no run") : null, x.outside ? h("span", { class: "ctag" }, "outside fleetq") : null),
          h("td", { class: "n" }, x.cpu.toFixed(0)), h("td", { class: "n" }, age(x.elapsed_s)),
          h("td", {}, ...[x.resubmit, x.kill].filter(Boolean).map((line) => h("div", { class: "capply" }, h("code", { class: "ckill" }, line), " ", copyBtn(line)))))))) : null);
  }
  const ROLE = { coordinator: "coordinator", runner: "fleetq runner", probe: null };
  function card(m) {
    const y = FleetHealth.of({ probe: m.probe, storage: m.storage, mem: m.mem, load: m.facts.load.value ?? {}, alerts: m.alerts }, gb, num);
    const badges = [...m.roles.map((r) => ROLE[r]).filter(Boolean), m.fleetq ? null : "not in fleetq", m.here ? "this machine" : null].filter(Boolean);
    return h("section", { class: `ccard machine${y.level !== "ok" ? " hot" : ""}`, id: `host-${m.key}`, "data-machine": m.key },
      h("div", { class: "chead" },
        h("h2", {}, m.name), ...badges.map((b) => h("span", { class: "ctag crole" }, b)),
        m.names.length ? h("span", { class: "muted small", title: "every name the sources use for this machine" }, `also ${m.names.join(", ")}`) : null,
        h("span", { class: `cprobe ${DOT[y.level]}`, title: y.causes.join(" · ") || "nothing wrong" }, `● ${y.level}`),
        h("span", { class: "calerts" }, y.causes.map((c) => h("span", { class: "chip hot" }, "⚠ ", c)))),
      gauges(m),
      facts(m),
      ...services(m),
      heavyRow(m),
      ...cleanRows(m),
      ...cleanupPanel(m),
      detail(m));
  }

  /** Runs on the selected machines (the run record: whatever started them). */
  function runsSection(shown) {
    const only = itemFilter();
    const rows = shown.flatMap((m) => m.runs.map((r) => ({ ...r, key: m.key }))).filter((x) => only == null || x.items.includes(only)).sort((a, b) => a.id - b.id);
    return h("section", { class: "ccard runs", id: "runs" },
      h("div", { class: "chead" }, h("h2", {}, "Runs ", h("span", { class: "muted" }, only == null ? "whatever started them" : `for item #${only}`))),
      rows.length ? h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", {}, "run"), h("th", {}, "machine"), h("th", {}, "what"), h("th", {}, "item"), h("th", { class: "n" }, "age"), h("th", { class: "n" }, "last beat"), h("th", {}, "state"))),
        h("tbody", {}, rows.map((x) => h("tr", { class: `run-${x.state}`, "data-run": String(x.id), "data-machine": x.key },
          h("td", { class: "mono" }, `#${x.id}`, h("span", { class: "ctag" }, x.source)),
          h("td", {}, x.key, x.pid ? h("span", { class: "muted" }, ` pid ${x.pid}`) : null),
          h("td", { class: "mono", title: x.label }, x.label, x.note ? h("span", { class: "muted" }, ` · ${x.note}`) : null,
            x.disk?.delta != null ? h("span", { class: `rdisk${x.disk.delta < -GiB ? " hotText" : " muted"}`, title: `main disk free: ${gb(x.disk.start)} at the start, ${gb(x.disk.end)} ${x.ended_at ? "at the end" : "now"}` }, ` · disk ${x.disk.delta < 0 ? "−" : "+"}${gb(Math.abs(x.disk.delta))}`) : null),
          h("td", {}, itemLinks(x.items), x.pane ? h("span", { class: "muted" }, ` ${x.pane}`) : null, " ", globalThis.Projects?.badgeFor({ items: x.items, pane: x.pane }) ?? null),
          h("td", { class: "n" }, age((x.ended_at ?? runs.at) - x.started_at)),
          h("td", { class: "n" }, age(runs.at - x.last_beat)),
          h("td", {}, h("span", { class: `chip${x.state === "stale" || x.state === "failed" ? " hot" : ""}` }, x.state)))))) : h("p", { class: "muted cempty" }, "no runs open"));
  }
  const itemLinks = (ids) => (!ids.length ? h("span", { class: "muted" }, "no item") : ids.map((id, i) =>
    h("a", { "data-op": "show", class: `runitem ichip${i === 0 ? " primary" : ""}`, href: `/item/${id}`, title: i === 0 ? "its primary item" : "also works for this item", onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id }); } }, `#${id}`)));
  const itemFilter = () => { const v = new URLSearchParams(location.search).get("item"); return v ? Number(v) : null; };

  // ---- the selection: one state for every section, in the URL (?m=) and remembered per viewer ----
  const SEL_KEY = "chaos.resources.machine";
  function selNow() {
    const q = new URLSearchParams(location.search);
    const v = q.get("m") ?? q.get("dev"); // ?dev= was the old device pill
    if (v != null) return v || null;
    try { return localStorage.getItem(SEL_KEY) || null; } catch { return null; }
  }
  function setSel(key) {
    const u = new URL(location.href);
    u.searchParams.delete("dev");
    key ? u.searchParams.set("m", key) : u.searchParams.delete("m");
    history.replaceState(history.state, "", u);
    try { key ? localStorage.setItem(SEL_KEY, key) : localStorage.removeItem(SEL_KEY); } catch {}
    openSvc = null;
    rerender();
  }
  const DOT = { ok: "ok", warning: "warn", low: "bad", down: "bad" };
  const scanning = new Set();
  let measure = null; // the running Measure folders: { name, i, n, at }, for the progress line
  async function scanFolders(ms) {
    const tick = setInterval(rerender, 1000);
    try {
      for (const [i, m] of ms.entries()) {
        scanning.add(m.key); measure = { name: m.name, i: i + 1, n: ms.length, at: Date.now() }; rerender();
        const r = await op("storage.scan", { machine: m.opName }, { refresh: false });
        scanning.delete(m.key);
        if (r.ok) toast(`measured folders on ${m.name} in ${Math.round(r.result.scan.took_ms / 1000)} s`);
      }
    } finally { clearInterval(tick); measure = null; }
    poll();
  }
  /** The three bar actions in words: what each does, how long it takes. Pinned by the tests. */
  const ACTIONS = {
    find: { label: "Find cleanup", tip: () => "finds what is safe to remove and lets you request it" },
    measure: { label: "Measure folders", tip: (where) => `walks the disk to find the biggest folders on ${where}; can take minutes; shows where space goes, does NOT decide what is removable` },
    refresh: { label: "Refresh status", tip: () => "re-reads fleetq and probes the machines now; seconds; the page also refreshes on its own" },
  };
  /** One machine's cleanup state for the bar (Machines.cleanupState), from this page's Find and Request. */
  const stateOf = (m) => { const f = found.get(m.key); return Machines.cleanupState(m, { finding: finding.has(m.key), filing: requesting && !!f, picked: f ? picked(f) : null }, Math.floor((data?.at ?? Date.now()) / 1000)); };
  const DISKCLS = { ok: "ok", low: "warn", critical: "bad" };
  /** The disk state in words with its colour, and the last audit's reclaimable space with its age. */
  const atStake = (m, st) => [
    Machines.diskState(m) ? h("span", { class: `cdisk ${DISKCLS[Machines.diskState(m)]}`, title: m.storage?.main ? `${gb(m.storage.main.free)} free of ${gb(m.storage.main.total)}` : "" }, `disk ${Machines.diskState(m)}`) : null,
    st.audit ? h("span", { class: "creclaim", title: `the last Find cleanup found this much it could remove, ${age(st.audit.age_s)} ago (upper bound)` }, `reclaimable ${Machines.GB(st.audit.bytes)}`) : null];
  /** The cleanup state rows for the selection: every machine with something to say, and the selected one always. */
  function stateRows(shown, all) {
    const rows = shown.map((m) => [m, stateOf(m)]).filter(([, st]) => !all || st.state !== "idle");
    return h("div", { class: "cstates" }, rows.map(([m, st]) => h("div", { class: `cstaterow s-${st.state}`, "data-machine": m.key, "data-state": st.state },
      h("b", {}, m.name), " ", h("span", { class: "cstate" }, st.label),
      st.state === "idle" ? h("span", { class: "muted small" }, st.audit ? ` · last audit ${age(st.audit.age_s)} ago` : " · not audited yet: Find cleanup") : null,
      st.line ? h("span", { class: "capply" }, " ", h("code", { class: "ckill" }, st.line), " ", copyBtn(st.line)) : null,
      st.who ? h("span", { class: "muted small cwho" }, ` · ${st.who}`) : null)));
  }
  /** The top bar: which machines, which resource, the cleanup flow first, and the cleanup state. Nothing below repeats them. */
  function controlBar(ms, shown, sel) {
    const all = !sel || shown.length !== 1;
    const storageOn = shown.filter((m) => m.storage || m.here);
    const busy = finding.size > 0 || scanning.size > 0 || requesting;
    const asks = shown.map((m) => found.get(m.key)).filter(Boolean).map(picked);
    const n = asks.reduce((a, x) => a + x.n, 0), bytes = asks.reduce((a, x) => a + x.bytes, 0);
    const where = all ? `${storageOn.length} machine${storageOn.length === 1 ? "" : "s"}` : shown[0].name;
    const audits = storageOn.map((m) => stateOf(m).audit).filter(Boolean);
    const stake = audits.length ? `reclaimable ${Machines.GB(audits.reduce((a, x) => a + x.bytes, 0))} · ${age(Math.max(...audits.map((x) => x.age_s)))} ago` : null;
    const picks = n > 0;
    const scans = storageOn.map((m) => m.storage?.scan).filter((x) => x?.ok);
    const lastScan = scans.length ? `last ${age(Math.max(...scans.map((x) => x.age_s)))} ago` : storageOn.length ? "never measured" : null;
    return h("div", { class: "cbar", role: "toolbar", "aria-label": "Machines and actions" },
      h("div", { class: "cviews cdevs", role: "tablist", "aria-label": "Machines" },
        h("button", { "data-op": "ui:view", "data-fk": "m:", class: `chip${all ? " on" : ""}`, role: "tab", "aria-selected": String(all), onclick: () => setSel(null) }, "All"),
        ...ms.map((m) => {
          const y = FleetHealth.of({ probe: m.probe, storage: m.storage, mem: m.mem, load: m.facts.load.value ?? {}, alerts: m.alerts }, gb, num), on = !all && shown[0].key === m.key;
          return h("button", { "data-op": "ui:view", "data-machine": m.key, "data-fk": `m:${m.key}`, class: `chip${on ? " on" : ""}`, role: "tab", "aria-selected": String(on), title: y.causes.join(" · ") || "ok", onclick: () => setSel(m.key) },
            h("span", { class: `cprobe ${DOT[y.level]}` }, "● "), m.name, y.causes.length ? h("span", { class: "nbadge" }, String(y.causes.length)) : null, ...atStake(m, stateOf(m)));
        })),
      h("div", { class: "cbarrow" },
        h("span", { class: "cactions ccleanup", role: "group", "aria-label": "Cleanup" },
          h("button", { id: "cleanup-find", "data-fk": "find", "data-op": "resources.storage.candidates", class: picks ? "secondary" : "primary", disabled: busy || !storageOn.length ? "" : null,
            title: ACTIONS.find.tip(where), onclick: () => findCleanup(storageOn) },
            finding.size ? "Finding…" : asks.length ? "Find again" : ACTIONS.find.label, stake && !finding.size ? h("span", { class: "bbadge" }, stake) : null),
          asks.length ? h("input", { type: "text", "data-fk": "reason", "data-op": "ui:pick", class: "creason", value: reason, placeholder: "reason (default: free disk on <machine>)", "aria-label": "reason", onchange: (e) => { reason = e.target.value; } }) : null,
          asks.length ? h("button", { "data-fk": "request", "data-op": "resources.storage.request", class: picks ? "primary" : "secondary", disabled: picks && !busy ? null : "", title: "files a request; the owner applies it at a terminal", onclick: () => requestCleanup(shown) },
            requesting ? "Requesting…" : `Request cleanup (${n} picked, up to ${Machines.GB(bytes)})`) : null,
          h("span", { class: "muted small" }, `for ${where}`),
          data?.clean_all?.ids?.length ? h("button", { id: "cleanup-all", "data-fk": "clean-all", "data-op": "ui:display", class: "secondary", "aria-expanded": String(cleanAllOpen),
            title: "every open clean request on every machine: the line that applies them all, for you at a terminal", onclick: () => { cleanAllOpen = !cleanAllOpen; rerender(); } },
            `Clean all pending (${data.clean_all.ids.length}, up to ${Machines.GB(data.clean_all.bytes)})`) : null),
        h("span", { class: "cactions" },
          h("button", { id: "measure-folders", "data-fk": "scan", "data-op": "storage.scan", class: "secondary", disabled: busy || !storageOn.length ? "" : null, title: ACTIONS.measure.tip(where), onclick: () => scanFolders(storageOn) }, scanning.size ? "Measuring…" : ACTIONS.measure.label),
          lastScan && !measure ? h("span", { class: "muted small cscanage" }, lastScan) : null,
          h("button", { id: "refresh-status", "data-fk": "refresh", "data-op": "compute", class: "secondary", title: ACTIONS.refresh.tip(), onclick: () => { lastKey = ""; poll(); } }, ACTIONS.refresh.label))),
      finding.size ? h("div", { class: "cprogress", role: "status", id: "cleanup-progress" }, `Finding cleanup on ${machines.filter((m) => finding.has(m.key)).map((m) => m.name).join(", ")}: ${age(Math.round((Date.now() - findAt) / 1000))} so far; each machine's audit reads its disk (git and du), a big home folder takes a couple of minutes`) : null,
      cleanAllOpen && data?.clean_all?.ids?.length ? cleanAllPanel(data.clean_all) : null,
      measure ? h("div", { class: "cprogress", role: "status" }, `Measuring folders on ${measure.name}${measure.n > 1 ? ` (${measure.i} of ${measure.n})` : ""}: ${age(Math.round((Date.now() - measure.at) / 1000))} so far; a disk walk can take minutes`) : null,
      stateRows(shown, all),
      h("div", { class: "cbarrow" }, pills()));
  }

  /** The fleet in numbers over the selected machines. */
  function overview(shown) {
    const sum = (f) => shown.reduce((a, m) => a + (f(m) ?? 0), 0);
    const load = sum((m) => m.facts.load.value?.l1), cores = sum((m) => m.facts.load.value?.cores);
    const memT = sum((m) => m.facts.memory.value?.total), memA = sum((m) => m.facts.memory.value?.available);
    const dT = sum((m) => m.facts.disk.value?.total), dF = sum((m) => (m.facts.disk.value?.total ? m.facts.disk.value.free : 0));
    const running = sum((m) => m.facts.jobs.value?.running), queued = data.queue?.length ?? 0;
    const heavy = sum((m) => m.heavy.length), svcDown = shown.flatMap((m) => m.services.filter((s) => s.state === "down" || s.state === "degraded").map((s) => `${s.name} on ${m.name}`));
    const fact = (label, value) => h("div", { class: "ofact" }, h("span", { class: "olabel" }, label), h("span", {}, value));
    return h("section", { class: "ccard overview", id: "overview" },
      h("div", { class: "cgauges" },
        bar("CPU", pct(load, cores), cores ? `load ${num(load)} of ${cores} cores` : "–", load > cores),
        bar("Memory", memT ? 100 - pct(memA, memT) : null, memT ? `${gb(memA)} available of ${gb(memT)}` : "–"),
        bar("Storage", dT ? 100 - pct(dF, dT) : null, dT ? `${gb(dF)} free of ${gb(dT)}` : "not read yet")),
      h("div", { class: "ofacts" },
        fact("Jobs", `${running} running · ${queued} queued`),
        fact("Services", svcDown.length ? `${svcDown.length} need a look: ${svcDown.join(", ")}` : "all up"),
        fact("Heavy", heavy ? `${heavy} outside fleetq or with no run` : "none")));
  }
  const pct = (a, b) => (b ? (a / b) * 100 : null);
  const bar = (label, p, text, hot) => h("div", { class: `cgauge${hot ? " hot" : ""}` }, h("span", { class: "glabel" }, label),
    h("span", { class: "gbar" }, p == null ? null : h("span", { class: "gfill", style: `width:${Math.max(0, Math.min(100, p)).toFixed(0)}%` })), h("span", { class: "gtext muted" }, text));

  let data = null, runs = null, machines = [], recovery = null, resumed = false;
  /**
   * Cleanup history (storage-recovery.ts): each applied cleanup with the recovery card of every path it removed:
   * what it was, how it comes back, and the restore line. The backups folder against its caps.
   */
  const RECOVER = { recipe: "regenerate", bundle: "bundle + patch", copy: "gzip copy", manifest: "manifest only" };
  const small = (b) => (b >= GiB ? `${(b / GiB).toFixed(1)} GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)} MB` : `${Math.max(1, Math.round((b ?? 0) / 1024))} KB`);
  function historySection(shown) {
    if (!recovery) return null;
    const keys = new Set(shown.flatMap((m) => [m.key, ...m.names].map((n) => String(n).toLowerCase())));
    const rs = recovery.requests.filter((r) => shown.length === machines.length || keys.has(r.host));
    return h("section", { class: "ccard chistory", id: "cleanup-history" },
      h("h2", {}, "Cleanup history ", h("span", { class: "muted", title: `backups folder: ${recovery.dir}` }, `${rs.length} cleanup${rs.length === 1 ? "" : "s"} · backups ${small(recovery.used)} of ${small(recovery.cap)}, kept ${recovery.keep_d} d`)),
      rs.length ? rs.map((r, i) => h("details", { class: "cfold", ...(i === 0 ? { open: "" } : {}) },
        h("summary", { "data-op": "ui:display" }, `${r.request != null ? `request #${r.request}` : "cleanup"} · ${r.host} · ${new Date(r.at * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · ${r.cards.length} path${r.cards.length === 1 ? "" : "s"}, ${gb(r.bytes)}`),
        h("div", { class: "capply" }, h("span", { class: "muted small" }, "show or restore: "), h("code", { class: "ckill" }, r.restore), " ", copyBtn(r.restore), " ", h("code", { class: "ckill" }, `${r.restore} --apply`), " ", copyBtn(`${r.restore} --apply`)),
        h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", {}, "path"), h("th", {}, "kind"), h("th", { class: "n" }, "size"), h("th", {}, "comes back by"), h("th", {}, "outcome"))),
          h("tbody", {}, r.cards.map((c) => h("tr", { title: [c.made_by && `made by ${c.made_by}`, `why: ${c.why}`, c.dropped].filter(Boolean).join("\n") },
            h("td", { class: "mono" }, c.label), h("td", { class: "muted" }, c.kind), h("td", { class: "n" }, gb(c.bytes)),
            h("td", {}, RECOVER[c.recover] ?? c.recover, c.recipe ? h("div", { class: "muted small mono crecipe" }, c.recipe) : null),
            h("td", { class: "muted" }, c.outcome))))))) : h("p", { class: "muted small" }, "nothing cleaned yet: an apply writes a recovery card for each path before it removes it"));
  }
  function render(raw) {
    data = raw;
    // The filter module decides which running jobs show (by their pane's tags, name and state, and age).
    const shownJobs = new Set(Filter.view("compute", raw.hosts.flatMap((x) => x.jobs)).visible);
    const s = { ...raw, hosts: raw.hosts.map((x) => ({ ...x, jobs: x.jobs.filter((j) => shownJobs.has(j.id)) })) };
    const sel = selNow();
    const key = JSON.stringify({ ...s, at: 0, runs: runs && { ...runs, at: 0 }, recovery, sel, v: viewNow() });
    if (key === lastKey) return;
    lastKey = key;
    machines = Machines.merge(s, runs);
    const shown = Machines.select(machines, sel);
    Procs.only(shown.length === machines.length ? null : shown.flatMap((m) => [m.key, ...m.names]));
    const fk = document.activeElement?.closest?.("[data-fk]")?.getAttribute("data-fk");
    root.replaceChildren(...[
      h("div", { class: "sect-head" },
        h("h2", {}, "Resources ", h("span", { class: "muted" }, `updated ${new Date(s.at).toLocaleTimeString()}`)),
        s.alerts.length ? h("span", { class: "chip hot" }, `⚠ ${s.alerts.length} alert${s.alerts.length > 1 ? "s" : ""}`) : h("span", { class: "chip" }, "no alerts")),
      s.ok ? null : h("p", { class: "cbad" }, `fleetq adapter: ${s.error ?? "fleetq did not answer"}`),
      controlBar(machines, shown, sel),
      shown.length > 1 ? overview(shown) : null,
      ...shown.map(card),
      runs ? runsSection(shown) : null,
      historySection(shown)].filter(Boolean));
    if (fk) root.querySelector(`[data-fk="${CSS.escape(fk)}"]`)?.focus();
    announce(shown.map((m) => [m, stateOf(m)]).filter(([, st]) => st.state !== "idle").map(([m, st]) => `${m.name}: ${st.label}`).join(". "));
  }
  // State changes are spoken once: one live region outside the redrawn cards, its text set only when it changes.
  let live = null, said = "";
  function announce(text) { if (live && text !== said) { said = text; live.textContent = text; } }

  const rerender = () => { if (root && data) { lastKey = ""; render(data); } };
  let unsubscribe = null;

  async function poll() {
    try {
      const [r, q, k] = await Promise.all([fetch("/api/compute"), fetch("/api/runs"), fetch("/api/storage/recovery").catch(() => null)]);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (q.ok) runs = await q.json();
      if (k?.ok) recovery = await k.json();
      const s = await r.json();
      if (root) render(s);
      if (root && !resumed) { resumed = true; resumeFind(); }
    } catch (e) {
      if (root) readFailed("compute", e);
    }
  }

  // Ctrl+J: every machine (it selects it), then the sections.
  globalThis.Jump?.register("compute", () => [
    ...machines.map((m) => ({ label: m.name, group: "Machine", badge: m.names.join(", ") || undefined, anchor: () => { setSel(m.key); document.getElementById(`host-${m.key}`)?.scrollIntoView({ block: "start" }); } })),
    { label: "Cleanup: Find cleanup", anchor: () => document.getElementById("cleanup-find")?.focus(), group: "Section" },
    { label: "Runs", anchor: "runs", group: "Section" },
    { label: "Cleanup history", anchor: "cleanup-history", group: "Section" },
    { label: "Processes by item", anchor: () => Procs.open(), group: "Section" },
  ]);

  // Jump to the cleanup flow: open this page and focus Find cleanup (the go-mode key "g c" calls this).
  globalThis.ResourcesCleanup = { go() { if (typeof showPage === "function") showPage("compute", true); setTimeout(() => document.getElementById("cleanup-find")?.focus(), 400); } };

  const page = ((globalThis.Pages ??= {}).compute = {
    mount(el) {
      root = h("div", { class: "ccards" }, h("section", {}, h("h2", {}, "Resources"), h("p", { class: "muted" }, "Loading…")));
      lastKey = "";
      live = h("div", { class: "sr-only", role: "status", "aria-live": "polite", id: "cleanup-live" });
      said = "";
      el.replaceChildren(live, root);
      if (location.hash === "#cleanup") setTimeout(() => document.getElementById("cleanup-find")?.focus(), 600);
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
