// What the last cleanup scan listed on a machine (storage-autoclean.ts), grouped by danger tier from the one table
// (storage-tiers.ts): Trivial (regenerable, ticked on load), Careful (restorable, unticked), Dangerous (unique work,
// unticked; only the owner's session removes one, after its recovery card is shown). Every row a checkbox; Select all
// per tier and per machine. Each machine's cleanup page (public/cleanup-page.js) and the Resources page draw the same
// lists and keep the same ticks. One Apply cleans exactly what is ticked. Rows under one parent folder fold into one
// group row per tier (groups(), below): its tick ticks every child, and it opens to show them with their own ticks.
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
  // ---- groups: rows under one parent folder fold into one row ----
  // A tier's rows group by the deepest folder that holds rows in at least 3 of its own subfolders (or rows that are
  // its subfolders), deepest first, so 54 worktrees of one repository and their node_modules fold into one row per
  // tier. Each tier groups on its own, so a folder with rows in two tiers has a part in each, and a row with unique
  // work never sits inside a Trivial or Careful group. A folder fewer than 3 levels deep (a home folder) never groups.
  const MIN_KIDS = 3, MIN_DEPTH = 3;
  const opened = new Map(); // machine → Set(group key), the groups opened on this page
  const openOf = (m) => opened.get(m) ?? opened.set(m, new Set()).get(m);
  /** The home folder, from a row whose label is its path with ~ for the home folder (null when no row says). */
  function homeOf(rows) {
    for (const r of rows) {
      const l = r.label ?? "", p = r.path ?? "";
      if (l.startsWith("~/") && p.startsWith("/") && p.endsWith(l.slice(1)) && p.length > l.length - 1) return p.slice(0, p.length - l.length + 1);
    }
    return null;
  }
  const absPath = (p, home) => (home && (p === "~" || p.startsWith("~/")) ? home + p.slice(1) : p);
  const tilde = (p, home) => (home && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p);
  const bytesOf = (rows) => rows.reduce((s, r) => s + (r.bytes ?? 0), 0);
  /**
   * One tier's rows as entries, largest first: { row } for a row on its own, { group: { key, parent, label, rows, bytes } }
   * for rows that fold under one folder. `home` turns ~ paths into full ones so both spellings group together.
   */
  function groups(rows, tier = "", home = homeOf(rows)) {
    const at = rows.map((r) => { const segs = absPath(r.path ?? "", home).split("/").filter(Boolean); return { r, segs, depth: segs.length + (segs[0] === "~" ? 1 : 0) }; });
    const folderOf = (segs, k) => `${segs[0] === "~" ? "" : "/"}${segs.slice(0, k).join("/")}`;
    const cands = new Map(); // folder → { depth, items }
    for (const it of at) {
      if (!it.r.path) continue;
      for (let k = 1; k < it.segs.length; k++) {
        const depth = k + (it.segs[0] === "~" ? 1 : 0);
        if (depth < MIN_DEPTH) continue;
        const f = folderOf(it.segs, k);
        const c = cands.get(f) ?? cands.set(f, { depth, k, items: [] }).get(f);
        c.items.push(it);
      }
    }
    const claimed = new Set(), out = [];
    for (const [folder, c] of [...cands].sort((a, b) => b[1].depth - a[1].depth || (a[0] < b[0] ? -1 : 1))) {
      const free = c.items.filter((it) => !claimed.has(it));
      if (new Set(free.map((it) => it.segs[c.k])).size < MIN_KIDS) continue;
      for (const it of free) claimed.add(it);
      const kids = free.map((it) => it.r).sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
      out.push({ group: { key: `g:${tier}:${folder}`, parent: folder, label: tilde(folder, home), rows: kids, bytes: bytesOf(kids) } });
    }
    for (const it of at) if (!claimed.has(it)) out.push({ row: it.r });
    const sizeOf = (e) => (e.group ? e.group.bytes : e.row.bytes ?? 0);
    return out.sort((a, b) => sizeOf(b) - sizeOf(a));
  }
  /** What a group's rows share, in words: "3 git worktree, clean and pushed", or each kind's count. */
  const kindsOf = (rows) => {
    const n = new Map();
    for (const r of rows) n.set(r.cls ?? r.kind ?? "item", (n.get(r.cls ?? r.kind ?? "item") ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${c} ${k}`).join(", ");
  };
  /** One field every row of a group has the same value for, else null. */
  const common = (rows, f) => (rows.every((r) => r[f] === rows[0][f]) ? rows[0][f] : null);

  /** One tier's table: a tick per row, what, size, why it is (or isn't) safe, what Restore brings back. With o.tier, its rows group (groups()). */
  function table(m, rows, redraw, limit, acts = null, o = {}) {
    const tick = (r) => h("input", { type: "checkbox", "data-op": "ui:pick", checked: ticked(m, r), disabled: pickable(r) ? null : "", "aria-label": `clean ${r.label}`,
      title: pickable(r) ? (r.how === "owner" ? "your owner session removes it, its recovery card shown first" : "Apply cleans it, checked again first") : `the board never deletes this: ${r.clean ?? "do it yourself in a terminal"}`,
      onchange: (e) => { of(m).set(r.id, e.target.checked); redraw(); } });
    // A group's child names itself under the group's folder ("p2-ci", not the folder's path again); its title is the full label.
    const under = (r, g) => { const l = r.label ?? "", pre = `${g.label}/`; return l.startsWith(pre) ? l.slice(pre.length) : l; };
    const row = (r, g = null) => h("tr", { class: `s-${r.section}${g ? " cgchild" : ""}`, "data-key": `r:${r.id ?? r.path ?? r.label}`, "data-id": r.id ?? "" },
      h("td", {}, tick(r)),
      h("td", { class: "mono", title: g ? r.label : null }, g ? under(r, g) : r.label, h("div", { class: "muted small" }, r.cls)),
      h("td", { class: "n" }, size(r.bytes), r.age_d == null ? null : h("div", { class: "muted small" }, `${r.age_d} d`)),
      h("td", { class: "small" }, r.safe, h("div", { class: "muted" }, r.why)),
      h("td", { class: "muted small" }, r.restore),
      acts ? h("td", { class: "cvcacts" }, ...acts(r)) : null);
    // A group's tick: ticked when every child it can tick is, mixed when some are; ticking it ticks them all.
    function groupTick(g) {
      const can = g.rows.filter(pickable), on = can.filter((r) => ticked(m, r)).length;
      const box = h("input", { type: "checkbox", "data-op": "ui:pick", checked: can.length > 0 && on === can.length, disabled: can.length ? null : "", "aria-label": `clean all under ${g.label}`,
        title: can.length ? `ticks or unticks the ${can.length} item${can.length === 1 ? "" : "s"} under it that the board can clean` : "the board never deletes these: do it yourself in a terminal",
        onchange: (e) => { setAll(m, g.rows, e.target.checked); redraw(); } });
      box.indeterminate = on > 0 && on < can.length;
      return box;
    }
    function group(g) {
      const open = openOf(m).has(g.key), n = g.rows.length;
      const toggle = h("button", { type: "button", class: "cgtoggle", "data-op": "ui:display", "aria-expanded": open ? "true" : "false", "aria-label": `${open ? "hide" : "show"} the ${n} items under ${g.label}`,
        onclick: () => { if (open) openOf(m).delete(g.key); else openOf(m).add(g.key); redraw(); } }, open ? "▾" : "▸");
      const safe = common(g.rows, "safe"), restore = common(g.rows, "restore");
      return [
        h("tr", { class: `cgroup s-${g.rows[0].section}`, "data-key": g.key, "data-group": g.parent },
          h("td", {}, groupTick(g)),
          h("td", { class: "mono" }, toggle, " ", `${g.label}/`, h("div", { class: "muted small" }, `${n} items: ${kindsOf(g.rows)}`)),
          h("td", { class: "n" }, size(g.bytes)),
          h("td", { class: "small" }, safe ?? "mixed: open it for each one's reason"),
          h("td", { class: "muted small" }, restore ?? "per item"),
          acts ? h("td", { class: "cvcacts" }) : null),
        ...(open ? g.rows.map((r) => row(r, g)) : []),
      ];
    }
    const entries = o.tier ? groups(rows, o.tier, homeOf(o.all ?? rows)) : rows.map((r) => ({ row: r }));
    const rest = entries.slice(limit).reduce((s, e) => s + (e.group ? e.group.rows.length : 1), 0);
    return h("table", { class: "ctable cvcleanup ctier" },
      h("thead", {}, h("tr", {}, h("th", {}, ""), ...["what", "size", "why", "restore", ...(acts ? [""] : [])].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...entries.slice(0, limit).flatMap((e) => (e.group ? group(e.group) : [row(e.row)]))),
      rest ? h("tfoot", {}, h("tr", {}, h("td", { colspan: acts ? "6" : "5", class: "muted small" }, `… ${rest} more (Select all covers them); the machine's cleanup page lists them all`))) : null);
  }
  /** Every tier of one machine, Trivial first: a heading with its count, size and Select all, then its table. */
  function tiers(m, v, redraw, o = {}) {
    const limit = o.limit ?? 1000;
    return TIERS.map((t) => {
      const rows = rowsOf(v, t.tier);
      if (!rows.length && o.hideEmpty) return null;
      return h("section", { class: `cvsect ctiersect t-${t.tier}`, "data-tier": t.tier },
        h("h3", {}, `${t.title} (${rows.length}, ${size(rows.reduce((s, r) => s + (r.bytes ?? 0), 0))})`, " ", h("span", { class: "muted small" }, t.lead), " ", rows.length ? selectAll(m, rows, redraw, `Select all ${t.title.toLowerCase()}`) : null),
        rows.length ? table(m, rows, redraw, limit, o.acts, { tier: t.tier, all: rowsOf(v) }) : h("p", { class: "muted cvempty" }, "nothing"));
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
  globalThis.CleanupList = { TIERS, tiers, table, groups, summary, selectAll, setAll, rowsOf, apply, ownerPanel, size, ticked };
})();
