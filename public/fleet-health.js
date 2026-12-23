// One machine's health for the Machines page's overview (docs/processes.md, "Machines"): its worst state
// (down, low, warning or ok) and each cause as one plain fact. Shared with the tests (loaded by Bun too).
(() => {
  const ORDER = ["ok", "warning", "low", "down"];
  /** x: one host from /api/compute. gb and num format bytes and load the way the page does. */
  function of(x, gb, num) {
    const st = x.storage, sw = st?.swap, l = x.load ?? {}, p = x.mem?.stats?.pressure?.level;
    const causes = [];
    let level = "ok";
    const bump = (lv, why) => { causes.push(why); if (ORDER.indexOf(lv) > ORDER.indexOf(level)) level = lv; };
    if (x.probe && !x.probe.ok) bump("down", `probe failed: ${x.probe.error ?? "no answer"}`);
    if (st?.level === "low") bump("low", `storage ${st.main.free_pct}% free (${gb(st.main.free)} of ${gb(st.main.total)})`);
    else if (st?.level === "warn") bump("warning", `storage ${st.main.free_pct}% free`);
    if (sw && sw.total && sw.used / sw.total > 0.9) bump("warning", `swap ${sw.used >= sw.total ? "full" : "nearly full"} (${gb(sw.used)} of ${gb(sw.total)})`);
    if (l.l1 != null && l.cores && l.l1 > l.cores) bump("warning", `load ${num(l.l1)} of ${l.cores} cores`);
    if (p && p !== "normal") bump("warning", `memory pressure ${p}`);
    if ((x.alerts ?? []).includes("needs-disk")) bump("low", "fleetq NEEDS-DISK");
    return { level, causes };
  }
  /** The fleet line's counts. */
  const counts = (levels) => Object.fromEntries(ORDER.map((lv) => [lv, levels.filter((x) => x === lv).length]));
  globalThis.FleetHealth = { of, counts, ORDER };
})();
