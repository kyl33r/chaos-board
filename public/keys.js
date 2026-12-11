// Keyboard, selection, detail drawer, search palette and help overlay. Loaded after app.js and
// shares its globals (S, h, op, jump, toast, refresh).

// ---- selection over a flat list: focus tables' items, parked tables, inbox items ----
let nav = []; // [{type: "item", id, group} | {type: "parked", name, group}]
let sel = null; // {type: "item", id} | {type: "parked", name}
let movePending = false;

function buildNav() {
  nav = [];
  const vis = (t) => (FILTERING ? t.items.filter((i) => VISIBLE.has(i.id)) : t.items); // what the filter shows
  S.focus.forEach((t, g) => vis(t).forEach((i) => nav.push({ type: "item", id: i.id, group: g, table: t.name })));
  S.parked.forEach((t) => nav.push({ type: "parked", name: t.name, group: "parked", table: t.name }));
  vis(S.inbox).forEach((i) => nav.push({ type: "item", id: i.id, group: "inbox", table: S.inbox.name }));
}

const same = (a, b) => a && b && a.type === b.type && (a.type === "item" ? a.id === b.id : a.name === b.name);
const selIndex = () => nav.findIndex((n) => same(n, sel));
const selEntry = () => nav[selIndex()] ?? null;
const rowEl = (n) => n && document.querySelector(n.type === "item" ? `.item[data-id="${n.id}"]` : `.ptable[data-parked="${CSS.escape(n.name)}"]`);

function applySel(scroll) {
  document.querySelectorAll(".sel").forEach((e) => e.classList.remove("sel"));
  if (sel && selIndex() < 0) sel = null; // item left the board
  const el = rowEl(sel);
  if (!el) return;
  el.classList.add("sel");
  if (scroll) el.scrollIntoView({ block: "nearest" });
}

function select(n) {
  sel = n ? { type: n.type, id: n.id, name: n.name } : null;
  applySel(true);
  if (drawerOpen() && sel?.type === "item") loadDrawer(sel.id);
}

function step(d) {
  if (!nav.length) return;
  const i = selIndex();
  select(nav[i < 0 ? (d > 0 ? 0 : nav.length - 1) : Math.max(0, Math.min(nav.length - 1, i + d))]);
}

function stepGroup(d) {
  if (!nav.length) return;
  const groups = [...new Set(nav.map((n) => n.group))];
  const cur = selEntry();
  const g = cur ? groups.indexOf(cur.group) + d : d > 0 ? 0 : groups.length - 1;
  const target = groups[Math.max(0, Math.min(groups.length - 1, g))];
  select(nav.find((n) => n.group === target));
}

const selItem = () => {
  const n = selEntry();
  if (n?.type !== "item") return null;
  for (const t of [...S.focus, ...S.parked, S.inbox]) { const i = t.items.find((x) => x.id === n.id); if (i) return i; }
  return null;
};

// ---- detail drawer ----
const drawer = document.getElementById("drawer");
const drawerOpen = () => drawer.classList.contains("open");
let drawerFor = null;
let drawerTimer = null;

function openDrawer() {
  const n = selEntry();
  if (n?.type !== "item") return toast("select an item first (j/k)");
  drawer.classList.add("open");
  loadDrawer(n.id);
}
function closeDrawer() { if (viewKey() === "split" || ITEM_PAGE) return; drawer.classList.remove("open"); drawerFor = null; }

const ago = (t) => {
  if (!t) return "—";
  const s = Math.floor(Date.now() / 1000) - t;
  const rel = s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
  return `${new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} (${rel} ago)`;
};
const kTok = (n) => `${Math.round(n / 1000)}K`;

function loadDrawer(id, q = `item=${id}`) {
  clearTimeout(drawerTimer);
  drawerTimer = setTimeout(async () => {
    drawerFor = id;
    const r = await fetch(`/api/detail?${q}`);
    const d = await r.json();
    if (drawerFor !== id) return;
    renderDrawer(d);
  }, drawerFor === null ? 0 : 120);
}

/** The shared drawer for any row, on any page: an item, a denied call or a waiting pane. */
function openDetails(ref) {
  drawer.classList.add("open");
  if (ref.kind === "item") loadDrawer(ref.id);
  else if (ref.kind === "denial") loadDrawer(`denial:${ref.id}`, `denial=${ref.id}`);
  else loadDrawer(`pane:${ref.pane}`, `pane=${encodeURIComponent(ref.pane)}`);
}
globalThis.openDetails = openDetails;

function kv(rows) {
  return h("dl", { class: "kv" }, rows.filter((r) => r && r[1] !== undefined && r[1] !== null && r[1] !== "").flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}
function sect(title, ...kids) { return h("section", {}, h("h3", {}, title), ...kids); }

/** A denied call: its kind's parts (the redacted call, reason, retries, session, pane) and its history. */
function renderDenialDrawer(d) {
  const x = d.denial;
  const call = x.tool === "Bash" ? x.input.command : x.input.path ? `${x.tool} ${x.input.path}` : `${x.tool} ${x.input.args}`;
  drawer.replaceChildren(h("div", { class: "dbody" },
    h("div", { class: "dhead" }, h("span", { class: "kind" }, "⛔"), h("h2", {}, `${x.tool} denied`),
      h("button", { "data-op": "ui:close", class: "x", title: "Close (Esc)", onclick: closeDrawer }, "✕")),
    h("div", { class: "cta" }, ...Actions.buttons({ kind: "denial", id: x.id }, null, [], {})),
    sect("Call", h("pre", { class: "dcmd" }, call || "(empty)"), x.input.description ? h("p", { class: "muted small" }, x.input.description) : null,
      x.input.diff ? h("pre", { class: "ddiff" }, x.input.diff) : null),
    sect("Denied", kv([
      ["Reason", x.reason], ["Kind", x.kind], ["Risk", x.risk.length ? x.risk.join(", ") : "none"],
      ["Retries", String(x.count)], ["Later", x.succeeded_later ? "an identical or same-shape call succeeded" : "—"],
      ["State", x.state], ["Pane", x.pane ?? "—"], ["Session", x.session], ["Live", x.live ? "yes" : "no (the session ended)"],
      ["First", ago(x.first_at)], ["Last", ago(x.at)],
    ])),
    sect("History", d.history.length ? h("ul", { class: "hist" }, d.history.map((e) => h("li", {}, h("span", { class: "muted" }, ago(e.at)), " ", e.what))) : h("p", { class: "muted small" }, "Nothing done with it yet."))));
}

/** A waiting pane: its state, session and context. */
function renderPaneDrawer(d) {
  const p = d.pane;
  drawer.replaceChildren(h("div", { class: "dbody" },
    h("div", { class: "dhead" }, h("span", { class: "kind" }, "⏳"), h("h2", {}, `${p.name} is waiting`),
      h("button", { "data-op": "ui:close", class: "x", title: "Close (Esc)", onclick: closeDrawer }, "✕")),
    sect(`Pane · ${p.name}`, p.found ? kv([
      ["State", p.state], ["Status changed", p.session ? ago(p.session.statusAt) : "—"], ["Workspace", p.workspace],
      ["Context", p.transcript?.context ? `${kTok(p.transcript.context.tokens)} tokens` : "—"],
      ["", h("button", { "data-op": "open", class: "big open", onclick: () => jump({ pane: p.name }) }, `Open ${p.name}`)],
    ]) : h("p", { class: "muted" }, "not a known pane"))));
}

/** The item as the board state has it (with its actions' availability). */
const boardItem = (id) => (S ? [...S.focus, ...S.parked, S.inbox].flatMap((t) => t.items).find((x) => x.id === id) : null);

function renderDrawer(d) {
  if (d.error) { drawer.replaceChildren(h("div", { class: "dbody" }, d.error)); return; }
  if (d.denial) return renderDenialDrawer(d);
  if (!d.item && d.pane) return renderPaneDrawer(d);
  const i = d.item;
  const flags = [i.needs_you ? "needs you" : "", i.pinned ? "pinned" : ""].filter(Boolean).join(", ") || "—";
  const p = d.pane;
  const body = h("div", { class: "dbody" },
    h("div", { class: "dhead" },
      h("span", { class: "kind" }, i.pinned ? "📌" : i.needs_you ? "⚠" : KIND[i.kind] ?? "○"),
      h("h2", {}, i.title),
      h("button", { "data-op": "view.url", class: "x popout", title: "Open this item in its own window", "aria-label": "Pop out this item", onclick: () => popOut(`${location.origin}/item/${i.id}`) }, "↗"),
      h("button", { "data-op": "ui:close", class: "x", title: "Close (Esc)", onclick: closeDrawer }, "✕")),
    h("div", { class: "cta" },
      // The item's pane actions, from the action registry (rows.js / actions.ts), as on its row.
      ...Actions.buttons({ kind: "item", id: i.id }, d.actions ?? boardItem(i.id)?.actions, ["approve", "trash", "submit", "open", "paste", "copy", "ask-master", "done", "dismiss", "archive"], { compact: true, pane: i.owner_pane || p?.name, kind: i.kind, labels: { open: d.jump?.short ?? "Open" } }),
      h("button", { "data-op": "item.move", class: "big", title: "Move to the top of its table (Home)", onclick: () => moveItem(i.id, "top") }, "⤒ Top"),
      h("button", { "data-op": "item.move", class: "big", title: "Move to the bottom of its table (End)", onclick: () => moveItem(i.id, "bottom") }, "⤓ Bottom")),
    sect("Item", kv([
      ["Table", `${d.table} · ${d.place}`],
      ["Status", i.status], ["Flags", flags], ["Kind", i.kind],
      ["Owner pane", i.owner_pane || (p ? `${p.name} (inferred)` : "—")],
      ["Where", i.where], ["Note", i.note],
      ["Link", i.link ? h("a", { "data-op": "open", href: i.link, target: "_blank", rel: "noreferrer" }, i.link) : ""],
      ["Source", i.source], ["First seen", ago(i.created_at)], ["Last changed", ago(i.updated_at)],
    ])),
    // What the item's agents reported (chaos item report), newest first.
    sect(`Reports${d.reports?.length ? ` (${d.reports.length})` : ""}`, d.reports?.length
      ? h("ul", { class: "reports" }, d.reports.map((r) => h("li", {},
          h("span", { class: "muted small" }, `${ago(r.at)} · ${r.pane || r.actor}`), " ", r.text,
          r.link ? [" ", /^https?:/.test(r.link) ? h("a", { "data-op": "open", href: r.link, target: "_blank", rel: "noreferrer" }, "link") : h("code", {}, r.link)] : null)))
      : h("p", { class: "muted small" }, "No reports yet. Agents add them with: chaos item report <id> \"what I did, or what blocks me\"")),
    d.pr ? sect("MR / PR", kv([
      ["Ref", `${d.pr.repo} ${d.pr.ref}`], ["State", d.pr.state], ["Pipeline", h("span", { class: `pl-${d.pr.pipeline}` }, d.pr.pipeline)],
      ["Mergeable", h("span", { class: "muted" }, "not in the PR cache")], ["Cache updated", ago(d.pr.cachedAt)],
    ])) : null,
    // The brief, a linked doc, and the pane's handoff note, rendered inline (collapsed after 20 lines).
    ...(d.docs ?? []).map((doc) => sect(`${doc.kind === "handoff" ? "Handoff note" : doc.kind === "brief" ? "Brief" : "Linked doc"} · ${doc.path.split("/").slice(-2).join("/")}`,
      Markdown.collapsible(doc.text), doc.truncated ? h("p", { class: "muted small" }, "(cut at 200 KB)") : null)),
    d.tracker ? sect(`Tracker row · ${d.tracker.section}`, h("pre", {}, d.tracker.raw)) : null,
    d.needs ? sect(`needs.d row · ${d.needs.file}`, h("pre", {}, d.needs.raw.replaceAll("\t", "  ⇥ "))) : null,
    p ? sect(`Pane · ${p.name}`, p.found ? kv([
      ["State", h("span", {}, h("span", { class: `dot ${p.state}` }), " ", p.state)],
      ["Status changed", p.session ? ago(p.session.statusAt) : "—"],
      ["Surface", `${p.surface} · ${p.workspace}`],
      ["Context", p.transcript?.context ? `${kTok(p.transcript.context.tokens)} tokens (${p.transcript.context.kind}, ${ago(p.transcript.context.at)})` : "—"],
      ["Last compaction", p.transcript?.compact ? ago(p.transcript.compact) : "none in the last 4 MB"],
      ["Autocompact", p.autocompact ? `${p.autocompact.at} · ${p.autocompact.line}` : "never by pane-autocompact"],
      ["Last msg to master", p.transcript?.toMaster ? ago(p.transcript.toMaster) : "none in the last 4 MB"],
      p.state !== "gone" ? ["", h("button", { "data-op": "open", class: "big open", onclick: () => jump({ pane: p.name }) }, `Open ${p.name}`)] : null,
    ]) : h("p", { class: "muted" }, "not a known pane")) : null,
    sect("History", d.history.length
      ? h("ul", { class: "hist" }, d.history.map((e) => h("li", {}, h("span", { class: "muted" }, ago(e.at)), " ", e.what)))
      : h("p", { class: "muted small" }, "No changes recorded. History started 10 Dec 2026; older moves weren't logged.")),
  );
  drawer.replaceChildren(body);
}

// ---- search palette ----
const pal = document.getElementById("palette");
const palInput = pal.querySelector("input");
const palList = pal.querySelector(".results");
const palFoot = pal.querySelector(".foot");
let index = null, indexAt = 0, results = [], palSel = 0;

async function openPalette(q = "") {
  pal.classList.add("open");
  palInput.value = q;
  palInput.focus();
  if (!index || Date.now() - indexAt > 60_000) {
    index = await (await fetch("/api/index")).json();
    // Secrets page rows (metadata only) join the palette; the server index leaves them out.
    index.secrets = await fetch("/api/secrets").then((r) => (r.ok ? r.json() : null)).then((j) => j?.secrets ?? []).catch(() => []);
    indexAt = Date.now();
  }
  search();
}
function closePalette() { pal.classList.remove("open"); palInput.blur(); }

/** The tag token being typed at the end of the query ("tag:de" or "-tag:" or "tag:a,b"), if any. */
function tagToken(q) {
  const m = /(^|\s)(-?tag:)([^\s]*)$/i.exec(q);
  if (!m) return null;
  const parts = m[3].split(",");
  return { prefix: m[2], done: parts.slice(0, -1), partial: parts.at(-1).replace(/^#/, "").toLowerCase(), at: m.index + m[1].length };
}

function search() {
  const t0 = performance.now();
  const tok = tagToken(palInput.value);
  const sugg = tok
    ? (S.tags ?? []).filter((t) => !tok.done.includes(t.name) && (!tok.partial || BoardSearch.fuzzy(tok.partial, t.name) > 0))
        .sort((a, b) => (tok.partial ? BoardSearch.fuzzy(tok.partial, b.name) - BoardSearch.fuzzy(tok.partial, a.name) : 0) || b.items - a.items)
        .slice(0, 12).map((t) => ({ kind: "tagsugg", tag: t, tok }))
    : [];
  results = [...sugg, ...BoardSearch.run(S, index, tok && !tok.done.length && !tok.partial ? palInput.value.slice(0, tok.at) : palInput.value)];
  palSel = 0;
  const ms = performance.now() - t0;
  renderResults();
  palFoot.textContent = `${results.length} results · ${ms.toFixed(1)} ms · ↑↓ or Ctrl-J/K move · Enter details · ⌘/Ctrl-Enter open · Esc close`;
}

const PICON = { tagsugg: "#", item: "", table: "▦", pane: "●", doc: "📄", tracker: "☰", secret: "🔑", closed: "✓" };
const PNAME = { tagsugg: "Tags · Enter adds to the query", item: "Items", table: "Tables", pane: "Panes", doc: "Review docs and drafts", tracker: "Asks tracker", secret: "Secrets", closed: "Merged or closed MRs/PRs" };

function renderResults() {
  const kids = [];
  let lastKind = null;
  results.forEach((r, n) => {
    if (r.kind !== lastKind) { kids.push(h("div", { class: "grp" }, PNAME[r.kind])); lastKind = r.kind; }
    const [icon, main, sub] =
      r.kind === "tagsugg" ? ["", `${r.tok.prefix.startsWith("-") ? "not " : ""}#${r.tag.name}`, `${r.tag.items} open item${r.tag.items === 1 ? "" : "s"}`] :
      r.kind === "item" ? [r.i.pinned ? "📌" : r.i.needs_you ? "⚠" : KIND[r.i.kind] ?? "○", r.i.title, `${r.t.name}${r.i.meta ? " · " + r.i.meta : ""}`] :
      r.kind === "table" ? [PICON.table, r.t.name, `${r.t.items.length} items`] :
      r.kind === "pane" ? [PICON.pane, r.p.name, `${r.p.state} · ${r.p.workspace}`] :
      r.kind === "doc" ? [PICON.doc, r.d.heading || r.d.path, r.d.path] :
      r.kind === "tracker" ? [PICON.tracker, `#${r.r.n} ${r.r.text}`, r.r.section] :
      r.kind === "secret" ? [PICON.secret, r.x.name, `${r.x.status} · ${r.x.kind} · ${r.x.machine || "?"}`] :
      [PICON.closed, r.c.title, "left the open list (merged or closed)"];
    kids.push(h("div", { "data-op": r.kind === "tagsugg" ? "tag.list" : r.kind === "pane" || r.kind === "doc" ? "open" : r.kind === "secret" ? "secret.show" : "search", class: `hit${n === palSel ? " on" : ""}`, onmousemove: () => { if (palSel !== n) { palSel = n; markRes(); } }, onclick: (e) => choose(e.metaKey || e.ctrlKey) },
      r.kind === "tagsugg" ? h("span", { class: "ricon" }, h("span", { class: "tagdot", style: `--tag:${tagColor(r.tag.name)}` })) :
      h("span", { class: `ricon${r.kind === "pane" ? ` dot ${r.p.state}` : ""}` }, r.kind === "pane" ? "" : icon),
      h("span", { class: "rmain" }, main), h("span", { class: "rsub" }, sub)));
  });
  palList.replaceChildren(...(kids.length ? kids : [h("div", { class: "grp" }, "no matches")]));
}
function markRes() {
  palList.querySelectorAll(".hit").forEach((e, n) => e.classList.toggle("on", n === palSel));
  palList.querySelectorAll(".hit")[palSel]?.scrollIntoView({ block: "nearest" });
}

function choose(run) {
  const r = results[palSel];
  if (!r) return;
  if (r.kind === "tagsugg") { // complete the token and keep typing
    const q = palInput.value;
    palInput.value = `${q.slice(0, r.tok.at)}${r.tok.prefix}${[...r.tok.done, r.tag.name].join(",")} `;
    palInput.focus();
    return search();
  }
  closePalette();
  if (r.kind === "item") { select({ type: "item", id: r.i.id }); run ? jump({ item: r.i.id }) : openDrawer(); }
  else if (r.kind === "closed") { if (run) jump({ item: r.c.id }); else { drawer.classList.add("open"); loadDrawer(r.c.id); } }
  else if (r.kind === "table") { const n = nav.find((x) => x.table === r.t.name); n ? select(n) : toast(`${r.t.name} has no items`); }
  else if (r.kind === "pane") jump({ pane: r.p.name });
  else if (r.kind === "doc") jump({ doc: r.d.path });
  else if (r.kind === "tracker") index?.trackerFile && jump({ doc: index.trackerFile });
  else if (r.kind === "secret") {
    const t = r.x.pane ? { pane: r.x.pane } : r.x.doc ? { doc: r.x.doc } : null;
    if (run && t) jump(t);
    else { showPage("secrets", true); Pages.secrets?.reveal?.(r.x.name); }
  }
}

palInput.addEventListener("input", search);
palInput.addEventListener("keydown", (e) => {
  const down = e.key === "ArrowDown" || (e.ctrlKey && (e.key === "j" || e.key === "n"));
  const up = e.key === "ArrowUp" || (e.ctrlKey && (e.key === "k" || e.key === "p"));
  if (down || up) { e.preventDefault(); palSel = Math.max(0, Math.min(results.length - 1, palSel + (down ? 1 : -1))); markRes(); }
  else if (e.key === "Enter") { e.preventDefault(); choose(e.metaKey || e.ctrlKey); }
  else if (e.key === "Escape") { e.preventDefault(); closePalette(); }
  e.stopPropagation();
});
pal.addEventListener("mousedown", (e) => { if (e.target === pal) closePalette(); });

// ---- help ----
const help = document.getElementById("help");
// Key rows come from the keymap (public/keymap.js + the ui.keymap setting); the Search rows are syntax.
const SEARCH_HELP = ["Search syntax", [[["↑↓", "Ctrl-J/K"], "move in results"], [["Enter"], "details (or open pane / doc)"], [["Ctrl-Enter", "⌘Enter"], "Open directly"], [["is:needs", "is:pinned"], "filter items"], [["is:running", "is:blocked", "is:queued"], "by status (legend above)"], [["sort:priority", "sort:updated-desc"], "sort results"], [["tag:a tag:b", "tag:a,b", "-tag:x"], "tags: all, any, not"], [["pane:<name>", 'table:"Roadmap"'], "by pane or table"], [["state:draft", "state:ready", "state:merged"], "MRs/PRs by state"], [["!123", "#4567"], "that MR/PR"]]];
function helpSections() {
  const groups = new Map();
  for (const a of Keymap.ACTIONS) {
    const k = Keymap.keyFor(a.id);
    if (!k) continue;
    const rows = groups.get(a.group) ?? groups.set(a.group, []).get(a.group);
    const same = rows.find((r) => r[1] === a.label.replace(/ \(second key\)$/, ""));
    if (same) same[0].push(Keymap.display(k)); else rows.push([[Keymap.display(k)], a.label.replace(/ \(second key\)$/, "")]);
  }
  if (groups.has("Pages")) groups.get("Pages").push([["◐"], "theme picker"]);
  // Needs You (page 5) reuses the [ and ] keys (table.rank_up/down) and j/k, so rebinding follows.
  const kd = (id) => Keymap.display(Keymap.keyFor(id) ?? "") || "—";
  groups.set("Needs You", [
    [[kd("table.rank_up")], "focus the left table: Permission denied"],
    [[kd("table.rank_down")], "focus the right table: Your choice"],
    [["Tab"], "switch tables"],
    [[kd("row.next"), kd("row.prev")], "move inside the focused table"],
    [[kd("item.details")], "open the selected choice's pane"],
    [["✓", "✗", "reply"], "✓ approve (its pane, else the master, hears \"Approved: …\"); ✗ delete (nothing sent; Undo, or Restore under Deleted); reply: your words, naming what they answer"],
  ]);
  groups.set("Filter bar", [
    [["under the nav"], "one filter for every page: text, tags, status, pane state, pane, time and risk; greyed where it doesn't apply"],
    [["+ tag", "✕"], "tags; all of / any of with two or more"],
    [["▶ ⏸ ⛔ ⚠ ○ ✓"], "status chips (is:), with counts for this page's rows"],
    [["clear all"], "clear every filter; Esc clears it on the Board too"],
    [["?f=…"], "it lives in the URL (the same grammar as the CLI's --filter), so a link keeps it"],
  ]);
  return [...groups, SEARCH_HELP];
}
function renderHelp() {
  help.querySelector(".hbody").replaceChildren(
    h("div", { class: "hplay" }, h("button", { "data-op": "onboarding.reset", class: "big open", onclick: () => globalThis.startTour?.() }, "▶ Play start guide")),
    h("section", { class: "hlegend" }, legendBody()),
    ...helpSections().map(([title, rows]) => h("section", {}, h("h3", {}, title),
      h("dl", { class: "keys" }, rows.flatMap(([ks, v]) => [h("dt", {}, ks.map((k) => h("kbd", {}, k))), h("dd", {}, v)])))));
}
renderHelp();
document.addEventListener("settingschange", renderHelp);
help.addEventListener("mousedown", (e) => { if (e.target === help) help.classList.remove("open"); });
help.querySelector(".hbox h2").append(" ", h("button", { "data-op": "tag.list", class: "big", onclick: () => openTagManager() }, "# Tags…"));

document.getElementById("search-btn").addEventListener("click", () => openPalette());
document.getElementById("help-btn").addEventListener("click", () => help.classList.toggle("open"));

// ---- keys ----
function itemTable() {
  const n = selEntry();
  if (!n) { toast("select a row first (j/k)"); return null; }
  return n.table;
}

// Every binding comes from the keymap: Keymap.action(e) names the action, this table runs it.
document.addEventListener("keydown", (e) => {
  const action = Keymap.action(e);
  if (action === "search.ctrl" || action === "search.meta") { e.preventDefault(); return pal.classList.contains("open") ? closePalette() : openPalette(); }
  if (pal.classList.contains("open") || picker.classList.contains("open") || tagman.classList.contains("open") || globalThis.tourActive?.()) return;
  if (typeof currentPage === "function" && currentPage() !== "board" && !["help", "search", "close"].includes(action)) return;
  const typing = e.target.closest?.("input, textarea, select, [contenteditable]");
  if (typing) { if (e.key === "Escape") { e.target.value = ""; e.target.blur(); } return; }

  if (movePending) {
    movePending = false;
    const n = Number(e.key);
    const it = selItem();
    if (n >= 1 && n <= 9 && it) {
      const t = S.focus[n - 1];
      e.preventDefault();
      return t ? op("item.move", { id: it.id, table: t.name }).then(() => toast(`moved to ${n}. ${t.name}`)) : toast(`no table ${n}`);
    }
    toast("move cancelled");
  }
  if (help.classList.contains("open") && action !== "help") { if (action === "close" || e.key === "Escape") help.classList.remove("open"); return; }
  if (!action) return;

  const it = selItem();
  const need = () => { if (!it) toast("select an item first (j/k)"); return !!it; };
  const run = {
    "row.next": () => step(1), "row.next.alt": () => step(1), "row.prev": () => step(-1), "row.prev.alt": () => step(-1),
    "table.next": () => stepGroup(1), "table.prev": () => stepGroup(-1),
    "item.details": () => openDrawer(),
    close: () => { if (drawerOpen()) closeDrawer(); else if (Filter.query()) Filter.setFilter(""); },
    "item.open": () => need() && Actions.run("open", { kind: "item", id: it.id }),
    "item.copy": () => need() && Actions.run("copy", { kind: "item", id: it.id }),
    "item.ask": () => need() && Actions.run("ask-master", { kind: "item", id: it.id }),
    "item.pin": () => need() && op("item.pin", { id: it.id, on: !it.pinned }),
    "item.done": () => {
      if (!need()) return;
      const i = selIndex(); const next = nav[i + 1] ?? nav[i - 1];
      Actions.run("done", { kind: "item", id: it.id }).then((x) => x && select(next)); // confirms per board.confirm
    },
    "item.move": () => { if (!need()) return; movePending = true; toast(`move to: ${S.focus.slice(0, 9).map((t, n) => `${n + 1} ${t.name}`).join(" · ")}`); },
    "table.park": () => {
      const n = selEntry();
      if (!n) return toast("select a row first (j/k)");
      if (n.type === "parked") return op("table.unpark", { name: n.name });
      if (n.table === S.inbox.name) return toast("Inbox can't be parked");
      if (!confirmed("park", `Park ${n.table}?`)) return;
      op("table.park", { name: n.table }).then(() => toast(`parked ${n.table}: unpark with ${Keymap.display(Keymap.keyFor("table.park"))} on it under Parked`));
    },
    "item.up": () => need() && moveItem(it.id, "up"),
    "item.down": () => need() && moveItem(it.id, "down"),
    "item.top": () => need() && moveItem(it.id, "top"),
    "item.bottom": () => need() && moveItem(it.id, "bottom"),
    "view.cycle": () => { const vs = ["list", "columns", "split"]; const v = vs[(vs.indexOf(viewKey()) + 1) % vs.length]; setView(v); toast(`view: ${v}`); },
    "drawer.pin": () => setView(viewKey() === "split" ? "list" : "split"),
    "sort.cycle": () => { const ks = BoardSearch.SORT_KEYS; const k = ks[(ks.indexOf(sortKey()) + 1) % ks.length]; setSort(k); toast(`sort: ${SORT_LABEL[k] ?? k}`); },
    "table.rank_up": () => { const t = itemTable(); if (t && t !== S.inbox.name) op("table.rank", { name: t, to: "up" }); },
    "table.rank_down": () => { const t = itemTable(); if (t && t !== S.inbox.name) op("table.rank", { name: t, to: "down" }); },
    "table.new": () => document.querySelector("#new-table input").focus(),
    "item.new": () => {
      const t = selEntry()?.table ?? S.focus[0]?.name ?? S.inbox.name;
      const f = document.querySelector(`form.add[data-table="${CSS.escape(t)}"] input`);
      if (f) { f.focus(); f.scrollIntoView({ block: "nearest" }); } else toast(`can't add to ${t} here`);
    },
    search: () => openPalette(),
    "item.tags": () => need() && openTagPicker(it),
    "tags.manage": () => openTagManager(),
    "board.filter": () => { const el = document.getElementById("filter-input"); el.focus(); el.select(); },
    help: () => help.classList.toggle("open"),
  }[action];
  if (run) { e.preventDefault(); run(); }
});

// ---- tag menu: one list of every tag (colour, open-item count), used by the # picker on an item
// and the filter bar's "+ tag". Type-ahead filters; ↑↓ and Enter pick; a new name offers "create".
const picker = document.getElementById("tagpick");
const pickInput = picker.querySelector("input");
const pickList = picker.querySelector(".results");
let menu = null, pickSel = 0, pickRows = [];

/** opts: { title, selected: () => Set, onPick(name, wasOn), onBackspace?, create: bool, anchor?: Element } */
function openTagMenu(opts) {
  menu = opts;
  picker.classList.add("open");
  picker.querySelector(".ptitle").textContent = opts.title;
  const box = picker.querySelector(".pbox");
  if (opts.anchor) {
    const r = opts.anchor.getBoundingClientRect();
    box.style.cssText = `position:absolute;margin:0;left:${Math.min(r.left, innerWidth - 436)}px;top:${r.bottom + 4}px`;
  } else box.style.cssText = "";
  pickInput.value = "";
  pickInput.placeholder = opts.create ? "type to filter or create · ↑↓ · Enter toggles · Esc" : "type to filter · ↑↓ · Enter adds · Backspace drops the last · Esc";
  pickSel = 0;
  renderPick();
  pickInput.focus();
}
function closeTagMenu() { picker.classList.remove("open"); pickInput.blur(); menu = null; }

function renderPick() {
  if (!menu) return;
  const q = pickInput.value.trim().replace(/^#/, "").toLowerCase();
  const have = menu.selected();
  const all = S.tags ?? [];
  const rows = all.filter((t) => !q || BoardSearch.fuzzy(q, t.name) > 0)
    .sort((a, b) => (q ? BoardSearch.fuzzy(q, b.name) - BoardSearch.fuzzy(q, a.name) : 0) || Number(have.has(b.name)) - Number(have.has(a.name)) || b.items - a.items || a.name.localeCompare(b.name))
    .map((t) => ({ name: t.name, color: t.color, items: t.items, on: have.has(t.name) }));
  pickRows = rows;
  if (menu.create && q && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(q) && !all.some((t) => t.name === q)) pickRows.unshift({ name: q, create: true });
  pickSel = Math.min(pickSel, Math.max(0, pickRows.length - 1));
  pickList.replaceChildren(...(pickRows.length ? pickRows.map((r, n) => h("div", { "data-op": menu.op ?? "item.tag", class: `hit${n === pickSel ? " on" : ""}`, onmousemove: () => { if (pickSel !== n) { pickSel = n; markPick(); } }, onclick: () => { pickSel = n; togglePick(); } },
    h("span", { class: "ricon" }, r.create ? "+" : h("span", { class: `check${r.on ? " on" : ""}` }, r.on ? "✓" : "")),
    r.create ? h("span", { class: "rmain" }, `create tag ‹${r.name}›`) : h("span", { class: "rmain" }, h("span", { class: "tagdot", style: `--tag:${r.color || tagColor(r.name)}` }), ` ${r.name}`),
    h("span", { class: "rsub" }, r.create ? "" : `· ${r.items}`)))
    : [h("div", { class: "grp" }, (S.tags ?? []).length ? "no matching tag" + (menu.create ? " · type a valid name to create" : "") : "no tags yet · type to create")]));
}
function markPick() { pickList.querySelectorAll(".hit").forEach((e, n) => e.classList.toggle("on", n === pickSel)); pickList.querySelectorAll(".hit")[pickSel]?.scrollIntoView({ block: "nearest" }); }
async function togglePick() {
  const r = pickRows[pickSel];
  if (!r || !menu) return;
  await menu.onPick(r.name, !!r.on);
  pickInput.value = "";
  renderPick();
}
pickInput.addEventListener("input", () => { pickSel = 0; renderPick(); });
pickInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); pickSel = Math.max(0, Math.min(pickRows.length - 1, pickSel + (e.key === "ArrowDown" ? 1 : -1))); markPick(); }
  else if (e.key === "Enter") { e.preventDefault(); togglePick(); }
  else if (e.key === "Escape") { e.preventDefault(); closeTagMenu(); }
  else if (e.key === "Backspace" && !pickInput.value && menu?.onBackspace) { e.preventDefault(); menu.onBackspace(); renderPick(); }
  e.stopPropagation();
});
picker.addEventListener("mousedown", (e) => { if (e.target === picker) closeTagMenu(); });

/** # on an item: checkboxes for its tags; Enter toggles; new names are created. */
function openTagPicker(it) {
  const id = it.id;
  const cur = () => { for (const t of [...S.focus, ...S.parked, S.inbox]) { const i = t.items.find((x) => x.id === id); if (i) return i; } return it; };
  openTagMenu({
    title: `Tags on: ${it.title}`, create: true,
    selected: () => new Set(cur().tags ?? []),
    onPick: (name, on) => op("item.tag", { id, tags: `${on ? "-" : "+"}${name}` }),
    onBackspace: () => { const t = cur().tags ?? []; if (t.length) op("item.tag", { id, tags: `-${t.at(-1)}` }).then(renderPick); },
  });
}

// ---- tags manager: rename, merge, colour ----
const tagman = document.getElementById("tagman");
function openTagManager() {
  help.classList.remove("open");
  tagman.classList.add("open");
  renderTagManager();
}
function renderTagManager() {
  const body = tagman.querySelector(".tmbody");
  const tags = [...(S.tags ?? [])].sort((a, b) => b.items - a.items || a.name.localeCompare(b.name));
  const names = tags.map((t) => t.name);
  body.replaceChildren(tags.length ? h("table", { class: "tmtable" },
    h("tr", {}, h("th", {}, "Tag"), h("th", {}, "Open items"), h("th", {}, "Colour"), h("th", {}, "Rename"), h("th", {}, "Merge into")),
    ...tags.map((t) => h("tr", {},
      h("td", {}, tagChip(t.name, () => { tagman.classList.remove("open"); showPage?.("board", true); Filter.setFilter({ tags: [...Filter.state().tags, t.name] }); })),
      h("td", { class: "num" }, String(t.items)),
      h("td", {}, h("input", { "data-op": "tag.color", type: "color", value: t.color || getComputedStyle(document.documentElement).getPropertyValue(`--tag-${tagSlot(t.name)}`).trim(), title: "colour", onchange: (e) => op("tag.color", { name: t.name, color: e.target.value }).then(renderTagManager) }),
        t.color ? h("button", { "data-op": "tag.color", title: "clear colour", onclick: () => op("tag.color", { name: t.name, color: "" }).then(renderTagManager) }, "✕") : null),
      h("td", {}, h("input", { "data-op": "tag.rename", value: t.name, size: 14, "aria-label": `rename ${t.name}`, onkeydown: (e) => { if (e.key === "Enter" && e.target.value.trim() && e.target.value.trim() !== t.name) op("tag.rename", { name: t.name, to: e.target.value.trim() }).then(renderTagManager); } })),
      h("td", {}, h("select", { "data-op": "tag.merge", "aria-label": `merge ${t.name} into`, onchange: (e) => { if (e.target.value) op("tag.merge", { name: t.name, into: e.target.value }).then(renderTagManager); } },
        h("option", { value: "" }, "—"), ...names.filter((n) => n !== t.name).map((n) => h("option", { value: n }, n)))))))
    : h("p", { class: "muted" }, "no tags yet · press # on an item to create one"));
}
tagman.addEventListener("mousedown", (e) => { if (e.target === tagman) tagman.classList.remove("open"); });
tagman.addEventListener("keydown", (e) => { if (e.key === "Escape") tagman.classList.remove("open"); e.stopPropagation(); });
