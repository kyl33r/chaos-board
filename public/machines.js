// Machines (docs/processes.md, "Machines"): the Resources page's one entity. Every source spells machines its own
// way (fleetq's host names, the process poller's ssh names, the run record's names, the loopback name); this folds them
// into one machine each and gives every machine its facts (each with where it came from) and its services: the
// first-class processes that run there (fleetq, the probe that reads it, this board, the configured ones), all
// behind one shape so a new kind plugs in with Machines.registerKind and no new section. Pure; Bun loads it too.
(() => {
  const lower = (n) => String(n ?? "").trim().toLowerCase();
  const tokens = (n) => n.split(/[-_\s]+/).filter(Boolean);
  const subset = (a, b) => a.length < b.length && a.every((t) => b.includes(t)); // every token of a is in b, and b has more

  /**
   * One spelling → its machine key. `names` maps each spelling to the sources that use it ("fleetq", "poller",
   * "runs"). In order: a name in localNames (the server's defaults.ts list) is this machine; a domain is dropped; compute.machine_aliases
   * maps a name; then a name whose words hold all the words of exactly one other name folds into it ("ci-build-1"
   * into "build-1"), never two names one source lists apart (fleetq's hosts are distinct machines, and so are the
   * poller's). The key is the fleetq spelling when the machine has one, else the shortest.
   */
  function resolver(names, { here = "", aliases = {}, localNames = [] } = {}) {
    const LOCAL = new Set(localNames.map(lower));
    const al = Object.fromEntries(Object.entries(aliases).map(([k, v]) => [lower(k), lower(v)]));
    const norm = (n) => { let x = lower(n); if (LOCAL.has(x)) x = lower(here); else if (!/^[\d.]+$/.test(x)) x = x.split(".")[0]; return al[x] ?? x; };
    const src = new Map(); // normalized → Set of sources
    for (const [n, ss] of names) { const k = norm(n); const s = src.get(k) ?? src.set(k, new Set()).get(k); for (const x of ss) s.add(x); }
    if (here) src.get(lower(here)) ?? src.set(lower(here), new Set(["fleetq"]));
    const parent = new Map([...src.keys()].map((k) => [k, k]));
    const find = (k) => { while (parent.get(k) !== k) k = parent.get(k); return k; };
    const members = (r) => [...src.keys()].filter((k) => find(k) === r);
    const clash = (a, b) => ["fleetq", "poller"].some((s) => members(a).some((k) => src.get(k).has(s)) && members(b).some((k) => src.get(k).has(s)));
    const all = [...src.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
    for (const k of all) {
      const into = all.filter((o) => o !== k && subset(tokens(o), tokens(k)));
      if (into.length !== 1) continue;
      const a = find(k), b = find(into[0]);
      if (a !== b && !clash(a, b)) parent.set(a, b);
    }
    const keyOf = new Map();
    for (const r of new Set(all.map(find))) {
      const ms = members(r), fq = ms.filter((k) => src.get(k).has("fleetq"));
      const key = (fq.length ? fq : ms).sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
      for (const k of ms) keyOf.set(k, key);
    }
    return (n) => keyOf.get(norm(n)) ?? norm(n);
  }

  // ---- services: one shape for every kind ----
  // { kind, name, state: "up" | "degraded" | "down" | "off", metric, src, detail: [[label, value]], reads? }
  const kinds = [];
  /** A service kind: `of(m, ctx)` returns the services of that kind on machine m (none is fine). Returns its unregister. */
  const registerKind = (kind, of) => { kinds.push({ kind, of }); return () => { const i = kinds.findIndex((k) => k.of === of); if (i >= 0) kinds.splice(i, 1); }; };
  const age = (s) => (s == null ? "–" : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 86400)} d`);

  registerKind("fleetq", (m, ctx) => m.hosts.filter((h) => h.role === "coordinator" || h.role === "runner").map((h) => {
    const r = h.runners;
    if (h.role === "coordinator") return { kind: "fleetq", name: "fleetq daemon", state: ctx.ok ? "up" : "down", metric: `${r.queued_here} queued`, src: "fleetq --json",
      detail: [["slots, all hosts", `${r.active}/${r.slots}`], ["queued, not pinned", String(r.queued_here)], ["memory mode", h.memory.mode ?? "–"]].concat(ctx.ok ? [] : [["error", ctx.error ?? "fleetq did not answer"]]) };
    const hot = (h.alerts ?? []).some((a) => a === "queued-while-free" || a === "needs-disk");
    return { kind: "fleetq", name: "fleetq runner", state: !h.probe.ok ? "down" : hot ? "degraded" : "up", metric: `${r.active}/${r.slots} slots`, src: "fleetq adapter",
      detail: [["heavy slots", `${r.heavy_active}/${r.heavy_slots}`], ["queued here", String(r.queued_here)], ["running", String(h.jobs.length)]].concat(h.probe.ok ? [] : [["error", h.probe.error]]) };
  }));
  // The probe that reads the machine: ssh for a remote one, ps for this one. Its reads carry the times.
  registerKind("probe", (m, ctx) => {
    const reads = m.hosts.flatMap((h) => h.reads ?? []).filter((p) => p.kind === "process" || (p.kind === "health" && !m.here));
    const remote = !m.here;
    const name = remote ? "ssh probe" : "local probe";
    if (!reads.length) return remote ? [{ kind: "probe", name, state: "off", metric: "not set up", src: "compute.host_ssh", detail: [["how", "set compute.host_probe and a compute.host_ssh entry"]] }] : [];
    const last = reads.reduce((a, p) => (p.at > a.at ? p : a));
    const bad = reads.filter((p) => !p.ok);
    const state = bad.length === reads.length ? "down" : bad.length ? "degraded" : "up";
    return [{ kind: "probe", name, state, metric: `${age((ctx.now - last.at) / 1000)} ago`, src: remote ? "ssh" : "ps", reads,
      detail: [["last read", `${age((ctx.now - last.at) / 1000)} ago`]].concat(bad.map((p) => [`${p.kind} error`, p.error ?? "no answer"])) }];
  });
  registerKind("board", (m, ctx) => (m.here && ctx.board ? [{ kind: "board", name: "board server", state: "up", metric: `up ${age(ctx.board.up_s)}`, src: "this server", detail: [["pid", String(ctx.board.pid)]] }] : []));
  // Configured services (compute.services), found in the poller's process trees.
  registerKind("process", (m) => m.hosts.flatMap((h) => h.machine?.services ?? []).map((s) => ({
    kind: "process", name: s.name, state: s.count ? "up" : "down", metric: s.count ? `${Math.round(s.cpu)}% CPU` : "not running", src: "process poller",
    detail: s.count ? [["processes", String(s.count)], ["up", age(s.elapsed_s)], ["memory", `${(s.mem_bytes / 2 ** 30).toFixed(1)}G`], ["pids", s.pids.join(" ")]] : [["expected", "here, by compute.services"]],
  })));

  /** First non-null of f over the machine's hosts. */
  const pick = (hs, f) => { for (const h of hs) { const v = f(h); if (v != null) return v; } return null; };

  /**
   * The page's machines from /api/compute and /api/runs: one per machine, in fleetq's order then the rest.
   * Each: key, name, names (every spelling), roles, here, hosts (the compute rows folded in), facts (each
   * {value, src}), services, heavy (processes outside fleetq or with no run), runs, and what the ops need.
   */
  function merge(compute, runs) {
    const hosts = compute?.hosts ?? [];
    const names = new Map();
    const add = (n, s) => { if (!n) return; (names.get(n) ?? names.set(n, new Set()).get(n)).add(s); };
    for (const h of hosts) add(h.name, h.role === "probe" ? "poller" : "fleetq");
    for (const h of hosts) if (h.machine) add(h.machine.host, "poller");
    for (const x of [...(runs?.machines ?? []), ...(runs?.runs ?? []), ...(runs?.untracked ?? []), ...(runs?.not_via_fleetq ?? [])]) add(x.machine, "runs");
    const keyOf = resolver(names, { here: compute?.here, aliases: compute?.aliases, localNames: compute?.local_names ?? [] });
    const here = compute?.here ? keyOf(compute.here) : null;
    const by = new Map();
    const get = (k) => by.get(k) ?? by.set(k, { key: k, hosts: [], spell: new Set(), runs: [], heavy: new Map() }).get(k);
    for (const h of hosts) { const m = get(keyOf(h.name)); m.hosts.push(h); m.spell.add(h.name); }
    for (const [n] of names) get(keyOf(n)).spell.add(n);
    for (const r of runs?.runs ?? []) get(keyOf(r.machine)).runs.push(r);
    const heavy = (x, as) => { const m = get(keyOf(x.machine)); const cur = m.heavy.get(x.pid) ?? { pid: x.pid, exe: x.exe, cmd: x.cmd || x.exe, cpu: x.cpu, elapsed_s: x.elapsed_s, untracked: false, outside: false, kill: null, resubmit: null, machine: x.machine }; Object.assign(cur, as(x)); m.heavy.set(x.pid, cur); };
    for (const x of runs?.untracked ?? []) heavy(x, (y) => ({ untracked: true, kill: y.kill ?? null }));
    for (const x of runs?.not_via_fleetq ?? []) heavy(x, (y) => ({ outside: true, resubmit: y.resubmit, ...(y.tracked ? {} : { untracked: true }) }));
    const ctx = { ok: !!compute?.ok, error: compute?.error ?? null, now: compute?.at ?? Date.now(), board: compute?.board ?? null };
    const ROLE = { coordinator: 0, runner: 1, probe: 2 };
    const out = [...by.values()].map((m) => {
      const hs = [...m.hosts].sort((a, b) => ROLE[a.role] - ROLE[b.role]);
      const fq = hs.find((h) => h.role !== "probe") ?? null;
      const stor = hs.find((h) => h.storage) ?? null;
      const memH = hs.find((h) => h.mem?.stats) ?? null;
      const mach = hs.find((h) => h.machine)?.machine ?? null;
      const l = fq?.load;
      const fact = (value, src) => ({ value, src });
      const runsM = (runs?.machines ?? []).filter((x) => keyOf(x.machine) === m.key);
      const y = {
        key: m.key, name: m.key, names: [...m.spell].filter((n) => lower(n) !== m.key).sort(), here: m.key === here,
        roles: [...new Set(hs.map((h) => h.role))], hosts: hs, fleetq: fq,
        opName: (stor ?? hs[0])?.name ?? m.key, // the spelling the storage ops know this machine by
        facts: {
          load: fact(l && l.l1 != null ? { l1: l.l1, l5: l.l5, l15: l.l15, cores: l.cores } : null, fq ? (fq.role === "coordinator" ? "local ps" : fq.procs?.source === "ssh" ? "ssh probe" : "fleetq facts") : null),
          memory: fact(memH ? { available: memH.mem.stats.available, total: memH.mem.stats.total, pressure: memH.mem.stats.pressure?.level ?? null } : fq?.memory.available_bytes != null ? { available: fq.memory.available_bytes, total: fq.memory.physical_bytes, pressure: fq.memory.pressure } : null, memH ? (memH.machine?.local ? "local ps" : "process poller") : fq ? "fleetq facts" : null),
          disk: fact(stor?.storage?.main ? { free: stor.storage.main.free, total: stor.storage.main.total } : fq?.disk.free_bytes != null ? { free: fq.disk.free_bytes, total: null } : null, stor ? "storage poller" : fq ? "fleetq facts" : null),
          jobs: fact(fq ? { running: fq.jobs.length, queued: fq.queue.length } : null, fq ? "fleetq" : null),
          slots: fact(fq && fq.role === "runner" ? { active: fq.runners.active, slots: fq.runners.slots } : null, fq ? "fleetq adapter" : null),
          workspaces: fact(stor?.storage?.fleetq?.managed ? { count: stor.storage.fleetq.count, bytes: stor.storage.fleetq.bytes } : null, stor?.storage?.fleetq?.managed ? "fleetq" : null),
          processes: fact(mach ? mach.processes : null, mach ? (mach.local ? "local ps" : "ssh probe") : null),
          runs: fact(runsM.reduce((a, x) => a + x.running, 0), "run record"),
        },
        cleanup: hs.map((h) => h.cleanup).find((c) => c && (c.id != null || c.audit)) ?? hs.find((h) => h.cleanup)?.cleanup ?? null,
        storage: stor?.storage ?? null, mem: memH?.mem ?? hs.find((h) => h.mem)?.mem ?? null, gpu: pick(hs, (h) => h.gpu), procs: fq?.procs ?? null,
        cleans: hs.flatMap((h) => h.cleans ?? []), last: Object.assign({}, ...hs.map((h) => h.last ?? {})),
        alloc: pick(hs, (h) => (h.alloc && Object.values(h.alloc).some(Boolean) ? h.alloc : null)) ?? hs[0]?.alloc ?? {},
        identities: hs.flatMap((h) => h.identities ?? []),
        alerts: [...new Set(hs.flatMap((h) => h.alerts ?? []))],
        probe: hs.every((h) => h.probe?.ok !== false) ? { ok: true, error: null } : { ok: false, error: hs.find((h) => h.probe?.ok === false).probe.error },
        runs: m.runs, heavy: [...m.heavy.values()].sort((a, b) => b.cpu - a.cpu),
      };
      y.services = kinds.flatMap((k) => k.of(y, ctx) ?? []);
      return y;
    });
    const order = new Map();
    hosts.forEach((h, i) => { if (!order.has(keyOf(h.name))) order.set(keyOf(h.name), i); });
    return out.sort((a, b) => (order.get(a.key) ?? 1e9) - (order.get(b.key) ?? 1e9) || a.key.localeCompare(b.key));
  }

  // ---- cleanup: one state per machine, each with its own words (never colour alone) ----
  const GB = (b) => (b == null ? "?" : `${(b / 2 ** 30).toFixed(b >= 100 * 2 ** 30 ? 0 : 1)} GB`);
  /** The free-disk state in words: the storage poller's ok / warn / low read as ok / low / critical. */
  const DISK = { ok: "ok", warn: "low", low: "critical" };
  const diskState = (m) => (m.storage ? DISK[m.storage.level] ?? "ok" : null);
  /**
   * The cleanup state of one machine for the top bar. `ui`: { finding, filing, picked: {n, bytes} } from the page.
   * Returns { state, label, line, who, audit }: the label says the state in words; line is the owner's apply line
   * (Copy); who says who applies it. `now` is in seconds.
   */
  function cleanupState(m, ui = {}, now = Math.floor(Date.now() / 1000)) {
    const c = m.cleanup ?? {};
    const audit = c.audit ? { bytes: c.audit.bytes, age_s: Math.max(0, now - c.audit.at) } : null;
    const out = (state, label, extra = {}) => ({ state, label, line: null, who: null, audit, ...extra });
    if (ui.finding) return out("finding", "finding…");
    if (ui.filing) return out("filing", "filing the request…");
    if (ui.picked?.n) return out("picked", `${ui.picked.n} picked, ${GB(ui.picked.bytes)}`);
    switch (c.state) {
      case "waiting": return out("waiting", `request #${c.id} filed, waiting for you`, { line: c.apply,
        who: c.covered && c.grant ? `covered by grant ${c.grant.name}, I can apply it (an agent under the grant ${c.grant.by} set, or you at a terminal)` : "you apply it, at a terminal" });
      case "applying": return out("applying", `applying request #${c.id}…`);
      case "applied": return out("applied", c.freed == null ? `request #${c.id} applied, freed space not measured` : `applied, freed ${GB(Math.max(0, c.freed))} (df)`);
      case "refused": return out("refused", `refused (${c.why ?? "no reason given"})`);
      case "expired": return out("expired", `request #${c.id} expired (the next scan files a new one)`);
      default: return out("idle", "idle");
    }
  }

  /** The machines a selection shows: all of them, or the one whose key (or any spelling) it names. */
  function select(ms, sel) {
    if (!sel) return ms;
    const s = lower(sel);
    const hit = ms.filter((m) => m.key === s || m.names.some((n) => lower(n) === s));
    return hit.length ? hit : ms;
  }
  /** The "N heavy processes …" line for a machine's heavy list. */
  function heavyLine(hv) {
    const n = hv.length, out = hv.filter((x) => x.outside).length, un = hv.filter((x) => x.untracked && !x.outside).length;
    const what = `${n} heavy process${n === 1 ? "" : "es"}`;
    return out === n ? `${what} outside fleetq` : un === n ? `${what} with no run` : `${what}: ${out} outside fleetq, ${un} with no run`;
  }

  globalThis.Machines = { resolver, merge, select, heavyLine, registerKind, kinds: () => kinds.map((k) => k.kind), cleanupState, diskState, GB };
})();
