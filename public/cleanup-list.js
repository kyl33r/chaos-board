// What the last cleanup scan listed on a machine (storage-autoclean.ts), grouped by danger tier from the one table
// (storage-tiers.ts): Trivial (regenerable, ticked on load), Careful (restorable, unticked), Dangerous (unique work,
// unticked; only the owner's session removes one, after its recovery card is shown). Every row a checkbox; Select all
// per tier and per machine. Each machine's cleanup page (public/cleanup-page.js) and the Resources page draw the same
// lists and keep the same ticks. One Apply cleans exactly what is ticked.
(() => {
  const GiB = 2 ** 30;
  const size = (b) => (b == null ? "–" : b === 0 ? "0" : b >= GiB ? `${(b / GiB).toFixed(1)}G` : `${Math.max(1, Math.round(b / 2 ** 20))}M`);
  const TIERS = [
    { tier: "trivial", title: "Trivial", lead: "regenerable; ticked when the page opens" },
    { tier: "careful", title: "Careful", lead: "restorable or held elsewhere; tick what should go" },
    { tier: "dangerous", title: "Dangerous", lead: "holds work nothing else has; only your owner session removes one, its recovery card shown first" },
  ];
  const picks = new Map(); // machine → Map(id → ticked), only what was changed on this page
  const of = (m) => picks.get(m) ?? picks.set(m, new Map()).get(m);
  /** Can this row be ticked? Apply's rows and the owner's; a terminal-only row never. */
  const pickable = (r) => !!r.id && r.how !== "terminal" && r.section !== "kept";
  const ticked = (m, r) => pickable(r) && (of(m).get(r.id) ?? r.section === "trivial");
  const rowsOf = (v, tier) => (tier ? v[tier] ?? [] : TIERS.flatMap((t) => v[t.tier] ?? []));
  function setAll(m, rows, on) { for (const r of rows) if (pickable(r)) of(m).set(r.id, on); }
  const allOn = (m, rows) => rows.some(pickable) && rows.filter(pickable).every((r) => ticked(m, r));
  /** A Select all checkbox over these rows. */
  function selectAll(m, rows, redraw, label) {
    return h("label", { class: "cselall muted small" }, h("input", { type: "checkbox", "data-op": "ui:pick", checked: allOn(m, rows), disabled: rows.some(pickable) ? null : "", "aria-label": label, onchange: (e) => { setAll(m, rows, e.target.checked); redraw(); } }), ` ${label}`);
  }
  /** One tier's table: a tick per row, what, size, why it is (or isn't) safe, what Restore brings back. */
  function table(m, rows, redraw, limit, acts = null) {
    const tick = (r) => h("input", { type: "checkbox", "data-op": "ui:pick", checked: ticked(m, r), disabled: pickable(r) ? null : "", "aria-label": `clean ${r.label}`,
      title: pickable(r) ? (r.how === "owner" ? "your owner session removes it, its recovery card shown first" : "Apply cleans it, checked again first") : `the board never deletes this: ${r.clean ?? "do it yourself in a terminal"}`,
      onchange: (e) => { of(m).set(r.id, e.target.checked); redraw(); } });
    return h("table", { class: "ctable cvcleanup ctier" },
      h("thead", {}, h("tr", {}, h("th", {}, ""), ...["what", "size", "why", "restore", ...(acts ? [""] : [])].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...rows.slice(0, limit).map((r) => h("tr", { class: `s-${r.section}`, "data-id": r.id ?? "" },
        h("td", {}, tick(r)),
        h("td", { class: "mono" }, r.label, h("div", { class: "muted small" }, r.cls)),
        h("td", { class: "n" }, size(r.bytes), r.age_d == null ? null : h("div", { class: "muted small" }, `${r.age_d} d`)),
        h("td", { class: "small" }, r.safe, h("div", { class: "muted" }, r.why)),
        h("td", { class: "muted small" }, r.restore),
        acts ? h("td", { class: "cvcacts" }, ...acts(r)) : null))),
      rows.length > limit ? h("tfoot", {}, h("tr", {}, h("td", { colspan: acts ? "6" : "5", class: "muted small" }, `… ${rows.length - limit} more (Select all covers them); the machine's cleanup page lists them all`))) : null);
  }
  /** Every tier of one machine, Trivial first: a heading with its count, size and Select all, then its table. */
  function tiers(m, v, redraw, o = {}) {
    const limit = o.limit ?? 1000;
    return TIERS.map((t) => {
      const rows = rowsOf(v, t.tier);
      if (!rows.length && o.hideEmpty) return null;
      return h("section", { class: `cvsect ctiersect t-${t.tier}`, "data-tier": t.tier },
        h("h3", {}, `${t.title} (${rows.length}, ${size(rows.reduce((s, r) => s + (r.bytes ?? 0), 0))})`, " ", h("span", { class: "muted small" }, t.lead), " ", rows.length ? selectAll(m, rows, redraw, `Select all ${t.title.toLowerCase()}`) : null),
        rows.length ? table(m, rows, redraw, limit, o.acts) : h("p", { class: "muted cvempty" }, "nothing"));
    });
  }
  /** What one Apply sends for a machine: Apply's ids (trivial and careful) and the owner's rows (dangerous). */
  function summary(m, v) {
    const t = rowsOf(v).filter((r) => ticked(m, r));
    const apply = t.filter((r) => r.how === "apply"), owner = t.filter((r) => r.how === "owner");
    const bytes = (xs) => xs.reduce((s, r) => s + (r.bytes ?? 0), 0);
    return { n: t.length, bytes: bytes(t), apply: { n: apply.length, bytes: bytes(apply), ids: apply.map((r) => r.id) }, owner: { n: owner.length, bytes: bytes(owner), rows: owner } };
  }

  // ---- the owner's part of an Apply: each dangerous row's recovery card first, then remove on a yes ----
  let confirm = null; // { machine, items: [{ path, label, card, error }], dropIgnored, dry, done }
  let ownerHint = false;
  async function session() { try { const s = await (await fetch("/api/owner/session", { cache: "no-store" })).json(); return s?.owner ? s : null; } catch { return null; } }
  async function ownerCall(s, body) {
    const r = await fetch("/api/storage/owner", { method: "POST", headers: { "content-type": "application/json", "x-chaos-csrf": s.csrf }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { if (j.code === "owner_login") ownerHint = true; throw new Error(j.error ?? "failed"); }
    return j.result;
  }
  /** Read each ticked dangerous row's recovery card (nothing removed), and show them for a yes. */
  async function askOwner(m, rows, redraw, o = {}) {
    const s = await session();
    if (!s) { ownerHint = true; redraw(); return; }
    const items = [];
    for (const r of rows) {
      try { const res = await ownerCall(s, { action: "clean-path", machine: m, path: r.path, apply: false, ...(o.dropIgnored ? { drop_ignored: true } : {}) }); items.push({ path: r.path, label: r.label, card: res?.card ?? res?.compact ?? "" }); }
      catch (e) { items.push({ path: r.path, label: r.label, card: null, error: e.message }); }
    }
    confirm = { machine: m, items, dropIgnored: !!o.dropIgnored, dry: !!o.dry, done: o.done };
    redraw();
  }
  async function removeConfirmed(redraw) {
    const c = confirm; confirm = null;
    const s = await session();
    if (!s) { ownerHint = true; redraw(); return; }
    for (const it of c.items.filter((x) => x.card != null)) {
      try { const res = await ownerCall(s, { action: "clean-path", machine: c.machine, path: it.path, apply: !c.dry, ...(c.dropIgnored ? { drop_ignored: true } : {}) }); toast(String(res?.compact ?? "done").split("\n")[0]); if (!c.dry) of(c.machine).delete(`own:${it.path}`); }
      catch (e) { toast(`${it.label}: ${e.message}`, "err"); }
    }
    c.done?.(); redraw();
  }
  /** The panel the owner says yes on, and the "run chaos owner login once" line: each page draws it above its lists. */
  function ownerPanel(redraw) {
    const copy = (line) => h("button", { type: "button", "data-op": "ui:copy-text", onclick: () => navigator.clipboard?.writeText(line).then(() => toast(`copied: ${line}`), () => toast("couldn't copy", "err")) }, "Copy");
    const ok = confirm ? confirm.items.filter((x) => x.card != null).length : 0;
    return [
      ownerHint ? h("div", { class: "cvhint", role: "status" }, "Dangerous rows are yours to remove: run ", h("code", {}, "chaos owner login"), " once in a terminal of your own; its link opens the board as you, then press Apply again. ", copy("chaos owner login"),
        " ", h("button", { type: "button", "data-op": "ui:display", onclick: () => { ownerHint = false; redraw(); } }, "Dismiss")) : null,
      confirm ? h("div", { class: "cvhint cconfirm", role: "dialog", "aria-label": "recovery cards" },
        h("b", {}, `Remove ${ok} dangerous item${ok === 1 ? "" : "s"} on ${confirm.machine}${confirm.dry ? " (dry run)" : ""}? Each one's recovery card is written first:`),
        h("ul", {}, ...confirm.items.map((it) => h("li", {}, h("span", { class: "mono" }, it.label), ": ", it.card ?? h("span", { class: "risky" }, `stays: ${it.error}`)))),
        h("button", { type: "button", class: "primary", "data-op": "ui:owner-clean", disabled: ok ? null : "", onclick: () => removeConfirmed(redraw) }, "Remove with recovery cards"), " ",
        h("button", { type: "button", "data-op": "ui:display", onclick: () => { confirm = null; redraw(); } }, "Cancel")) : null,
    ];
  }
  /**
   * One machine's Apply: Apply's ticked rows through storage.apply (each checked again, a card before each delete),
   * then the ticked dangerous rows' recovery cards for the owner's yes. Says whether storage.apply started.
   */
  async function apply(m, v, redraw, o = {}) {
    const sum = summary(m, v);
    let started = false;
    if (sum.apply.n) { const r = await op("storage.apply", { machine: m, items: sum.apply.ids, ...(o.dry ? { dry_run: true } : {}) }, { refresh: false }); started = !!r.ok; }
    if (sum.owner.n) await askOwner(m, sum.owner.rows, redraw, o);
    return started;
  }
  globalThis.CleanupList = { TIERS, tiers, table, summary, selectAll, setAll, rowsOf, apply, ownerPanel, size, ticked };
})();
