// What the last cleanup scan listed under Ready to clean (storage-autoclean.ts), as one table with a checkbox per row,
// every row ticked until unticked. One Apply cleans what is ticked (storage apply). The Resources page and each machine's
// cleanup page (public/cleanup-page.js) draw the same table and keep the same ticks.
(() => {
  const GiB = 2 ** 30;
  const size = (b) => (b == null ? "–" : b >= GiB ? `${(b / GiB).toFixed(1)}G` : `${Math.max(1, Math.round(b / 2 ** 20))}M`);
  const off = new Map(); // machine → the ids unticked on this page
  const unticked = (m) => off.get(m) ?? off.set(m, new Set()).get(m);
  const ticked = (m, rows) => rows.filter((r) => r.id && !unticked(m).has(r.id));
  /** The table: a tick per row (and one for all), what, class, size, age, why. Rows past `limit` stay ticked and are counted. */
  function table(m, rows, redraw, limit = 200) {
    const u = unticked(m), all = rows.length > 0 && rows.every((r) => !u.has(r.id));
    const tick = (r) => h("input", { type: "checkbox", "data-op": "ui:pick", checked: !u.has(r.id), "aria-label": `clean ${r.label}`, onchange: (e) => { e.target.checked ? u.delete(r.id) : u.add(r.id); redraw(); } });
    return h("table", { class: "ctable cvcleanup cready" },
      h("thead", {}, h("tr", {}, h("th", {}, h("input", { type: "checkbox", "data-op": "ui:pick", checked: all, "aria-label": "tick every row", onchange: (e) => { if (e.target.checked) u.clear(); else for (const r of rows) u.add(r.id); redraw(); } })),
        ...["what", "class", "size", "age", "why"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...rows.slice(0, limit).map((r) => h("tr", { title: r.why }, h("td", {}, tick(r)), h("td", { class: "mono" }, r.label), h("td", { class: "muted" }, r.cls),
        h("td", { class: "n" }, size(r.bytes)), h("td", { class: "n muted" }, r.age_d == null ? "–" : `${r.age_d} d`), h("td", { class: "muted small" }, r.why)))),
      rows.length > limit ? h("tfoot", {}, h("tr", {}, h("td", { colspan: "6", class: "muted small" }, `… ${rows.length - limit} more, ticked too; the machine's cleanup page lists them all`))) : null);
  }
  /** What Apply would send: how many, how much, and the ids (null when every row is ticked: Apply then takes them all). */
  function summary(m, rows) {
    const t = ticked(m, rows);
    return { n: t.length, bytes: t.reduce((s, r) => s + (r.bytes ?? 0), 0), ids: t.length === rows.length ? null : t.map((r) => r.id) };
  }
  globalThis.CleanupList = { table, summary, size };
})();
