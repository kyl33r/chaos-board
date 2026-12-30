// Chaos Board client: polls /api/state every 2 s, sends every change as one op to /api/op.
let last = "", lastTag = null; // the last /api/state answer and its ETag
let S = null; // last rendered state
// Filtering is the filter module's (public/filterbar.js, filter/core.js): render() hands it the items and
// keeps the ids it says are visible. FILTERING: is any filter set (tables then say "N of M match").
let VISIBLE = null, FILTERING = false;
let GROUP = new URLSearchParams(location.search).get("group") === "tag" ? "tag" : "none"; // ?group=tag
// Item sort inside each table: ?sort=<key>&desc=1; the default comes from settings (board.default_sort).
let SORT = new URLSearchParams(location.search).get("sort"), DESC = new URLSearchParams(location.search).get("desc") === "1";
const SORT_LABEL = { manual: "Manual", created: "Created", updated: "Updated", title: "Title", priority: "Priority", needs: "Needs-you first", tokens: "Tokens used" };
let TOKENS = null, tokensAt = 0;
// Board view (?view=list|columns|split|needs, default board.view; needs is the Next 3 Full list), one-table scope (?table=), item page (/item/N).
const QS = new URLSearchParams(location.search);
let VIEW = QS.get("view");
// The level this page shows (public/route.js): the overview, one table (/work/board/t/<table>, or the old ?table=) or one item.
const ROUTE = Route.parse(location.pathname, location.search) ?? { view: "board", params: {} };
const SCOPE = ROUTE.view === "board.table" ? ROUTE.params.table : null;
const ITEM_PAGE = ROUTE.view === "item" ? ROUTE.params.id : null;
/** Go to a level: a page load, so back, forward and a deep link work at every level. */
const goRoute = (r) => { if (r) location.href = Route.href(r.view, r.params) + (r.view === "board" ? location.search.replace(/([?&])table=[^&]*&?/, "$1").replace(/[?&]$/, "") : ""); };
const viewKey = () => VIEW ?? SETTINGS?.["board.view"] ?? "list";
function setView(v) {
  VIEW = v;
  const u = new URL(location.href);
  if (v && v !== (SETTINGS?.["board.view"] ?? "list")) u.searchParams.set("view", v); else u.searchParams.delete("view");
  history.replaceState(history.state, "", u);
  applyView();
  if (S) render(S);
}
function applyView() {
  const v = viewKey();
  document.documentElement.dataset.view = v;
  if (v === "split" && typeof openDrawer === "function") { if (!selEntry()) select(nav[0] ?? null); if (selEntry()) openDrawer(); }
}
/** The current view's URL with overrides, for pop-out windows (same shape as chaos view url). */
function viewUrl(over = {}) {
  const u = new URL("/board", location.origin);
  const p = { table: SCOPE, f: Filter.query(), sort: SORT, desc: DESC ? "1" : "", group: GROUP === "tag" ? "tag" : "", view: VIEW, ...over };
  for (const [k, v] of Object.entries(p)) if (v) u.searchParams.set(k, v);
  return u.href;
}
function popOut(url) { window.open(url, "_blank", "popup,width=1000,height=900"); }
const sortKey = () => SORT ?? S?.prefs?.default_sort ?? "manual";
function setSort(key, desc = DESC) {
  SORT = key; DESC = desc;
  const u = new URL(location.href);
  if (key && key !== (S?.prefs?.default_sort ?? "manual")) u.searchParams.set("sort", key); else u.searchParams.delete("sort");
  if (desc) u.searchParams.set("desc", "1"); else u.searchParams.delete("desc");
  history.replaceState(history.state, "", u);
  if (key === "tokens" && (!TOKENS || Date.now() - tokensAt > 60_000)) loadTokens();
  if (S) render(S);
}
async function loadTokens() {
  try {
    const r = await (await fetch("/api/stats?by=item&since=7d&limit=1000")).json();
    TOKENS = Object.fromEntries((r.rows ?? []).filter((x) => x.id != null && x.weighted != null).map((x) => [x.id, x.weighted]));
    tokensAt = Date.now();
    if (S) render(S);
  } catch {}
}
const sorted = (items) => BoardSearch.sortItems(items, sortKey(), DESC, TOKENS ?? undefined);
/** Manual reordering only makes sense in Manual sort. */
function manualOnly() {
  if (sortKey() === "manual") return true;
  toast("switch to Manual sort to reorder");
  return false;
}
function moveItem(id, position) { if (manualOnly()) op("item.move", { id, position }); }
function setGroup(g) {
  GROUP = g;
  const u = new URL(location.href);
  if (g === "tag") u.searchParams.set("group", "tag"); else u.searchParams.delete("group");
  history.replaceState(history.state, "", u);
  if (S) render(S);
}
/** Items grouped by tag, in priority order of each group's first item. An item with several tags
 *  appears under each; repeats carry dup: true. Untagged items come last. */
function tagGroups(items) {
  const groups = new Map();
  const seen = new Set();
  for (const i of items) {
    const tags = i.tags?.length ? i.tags : [""];
    for (const t of tags) {
      if (!groups.has(t)) groups.set(t, []);
      groups.get(t).push({ i, dup: seen.has(i.id), others: tags.filter((x) => x && x !== t) });
      seen.add(i.id);
    }
  }
  const out = [...groups].filter(([t]) => t).map(([tag, rows]) => ({ tag, rows }));
  if (groups.has("")) out.push({ tag: "", rows: groups.get("") });
  return out;
}
/** A tag's own colour, else a stable pick from the theme's 8-colour tag palette. */
/** Legacy tag names with invisible or odd characters show them as ⟦U+XXXX⟧ (text is always set via textContent). */
function visibleName(s) {
  return [...s].map((ch) => (/[ -~]/.test(ch) ? ch : `⟦U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`)).join("");
}
function tagColor(name) { return S?.tags?.find((t) => t.name === name)?.color || `var(--tag-${tagSlot(name)})`; }
function tagSlot(name) { let h = 0; for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0; return (h % 8) + 1; }
/** A tag pill that filters by its tag (a link the filter module sets in place). */
function tagLink(name, extra) {
  const c = tagColor(name);
  const shown = visibleName(name);
  return h("a", { "data-op": "focus", "data-filter-link": "", href: Filter.link({ tag: name }), class: `tag${extra ? " " + extra : ""}`, title: `#${shown} · click to filter`, "aria-label": `tag ${shown}`, style: c ? `--tag:${c}` : undefined }, `#${shown}`);
}
function tagChip(name, onclick, extra) {
  const c = tagColor(name);
  const shown = visibleName(name);
  return h("button", { "data-op": "focus", class: `tag${extra ? " " + extra : ""}`, title: `#${shown} · click to filter`, "aria-label": `tag ${shown}`, style: c ? `--tag:${c}` : undefined, onclick }, `#${shown}`);
}
let dragging = null; // {type: "item", id} | {type: "pane", name}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue; // null: no attribute (setAttribute would write "null")
    if (k.startsWith("on")) Morph.on(el, k.slice(2), v); // a kept node runs its latest build's handler (public/morph.js)
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
  return el;
}

/**
 * Feedback with no row to show it on (bulk results, board errors, offline): a small stack at the top
 * center, just under the sticky nav and filter bar; clicks pass through it. A row's own actions confirm
 * on the row instead (Actions.flash in rows.js).
 */
/** A note in the top-center stack; `undo` ({ label, run }) adds the one button in it (kept longer). */
function toast(msg, kind = "", undo = null) {
  const box = document.getElementById("toast");
  box.style.top = `${Math.round((document.getElementById("top")?.getBoundingClientRect().bottom ?? 0) + 8)}px`;
  const t = document.createElement("div");
  t.className = `t${kind ? ` ${kind}` : ""}`;
  t.textContent = msg;
  if (undo) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "undo"; b.dataset.op = "ui:undo"; b.textContent = undo.label;
    b.onclick = () => { t.remove(); undo.run(); };
    t.append(" ", b);
  }
  box.append(t);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 250); }, undo ? 9000 : kind === "err" ? 6000 : 3500);
}

/**
 * Is the board's server really unreachable? One failed fetch is not proof: a restart (chaos update) or a dropped
 * connection fails a request while the board is back a second later. Ask /api/health (2 s each) over about 6 s and
 * resolve false only when none answered; concurrent callers share one check. When it answers after a failure and the
 * server's boot (its start time) changed, every view reloads, so the page resyncs instead of showing old rows.
 */
let reachCheck = null, bootSeen = null;
function boardReachable() {
  return (reachCheck ??= (async () => {
    for (const wait of [0, 1000, 2000, 3000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        const r = await fetch("/api/health", { cache: "no-store", signal: AbortSignal.timeout(2000) });
        if (!r.ok) continue;
        const boot = (await r.json()).started_at ?? null;
        if (bootSeen != null && boot !== bootSeen) setTimeout(() => reloadViews(true), 0);
        bootSeen = boot;
        return true;
      } catch {}
    }
    const c = document.getElementById("clock");
    c.textContent = "○ offline"; c.title = "The board can't reach its server; it retries on its own.";
    return false;
  })().finally(() => { reachCheck = null; }));
}
/** A fetch that failed on the network (no answer at all), not an answer that was an error. */
const netError = (e) => e instanceof TypeError || e?.name === "AbortError" || e?.name === "TimeoutError";
/**
 * A page's background read failed: an error answer is said once (what: why); a network failure says nothing unless the
 * board is really unreachable, which the clock then shows (the next poll retries either way).
 */
function readFailed(what, e) {
  if (netError(e)) boardReachable();
  else toast(`${what}: ${e?.message ?? e}`);
}

/** This page's token (gate.ts): marks requests from the board page in a browser. Refreshed on demand. */
let UI_TOKEN = document.querySelector('meta[name="ui-token"]')?.content ?? "";

// One boot for the page: the server's start time as the page loaded. boardReachable compares against it (a restart
// reloads the views); the page's requests ask it too, so a refused request says "restarted" only after a real restart.
fetch("/api/health", { cache: "no-store" }).then((r) => r.json()).then((j) => { bootSeen ??= j.started_at ?? null; }).catch(() => {});
/** Did the board restart since the page loaded? One answer, from boardReachable's health check. */
async function bootChanged() {
  const was = bootSeen;
  return (await boardReachable()) && was != null && bootSeen !== was;
}
/** The page's requests: its token, and a refusal told apart from a restart (public/uifetch.js). */
/** This browser's owner session (owner-session.ts): its CSRF token, or null. Owner-only calls need it (http-gate.ts). */
let ownerCsrf = null;
const OWNER_CSRF = (fresh) => (fresh || !ownerCsrf ? (ownerCsrf = fetch("/api/owner/session", { cache: "no-store" }).then((r) => r.json()).then((j) => (j.owner ? j.csrf : null)).catch(() => null)) : ownerCsrf);
const PAGE_FETCH = UiFetch.create((...a) => fetch(...a), UI_TOKEN, { bootChanged, csrf: OWNER_CSRF });
const uiFetch = (url, init = {}) => PAGE_FETCH.uiFetch(url, init);
const RELOAD = "the board restarted: reload the page (⌘R)";

/** Run a registry op. Returns { ok, result } or { ok: false, error }. quiet: no toast on error; refresh: false skips the board reload. */
async function op(name, args, o = {}) {
  let j = {};
  let ok = false;
  try {
    const r = await uiFetch("/api/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: name, args }) });
    j = await r.json().catch(() => ({}));
    ok = r.ok;
    if (r.gone) j = { error: RELOAD };
  } catch { j = { error: (await boardReachable()) ? "the connection dropped (the board restarted?): check, then try again" : "offline: the board isn't answering" }; }
  if (!ok && !o.quiet) toast(j.error ?? "failed");
  if (o.refresh !== false) await refresh(true);
  return ok ? { ok, result: j.result } : { ok, error: j.error ?? "failed", code: j.code };
}

// ---- settings: PageState (public/uistate.js) holds them, seeded into the page by the server; SETTINGS is its live
// values, read anywhere, changed only through PageState.set ----
const SETTINGS = PageState.values; // key → value
Keymap.use(SETTINGS["ui.keymap"]);
/** Read every setting again (after a restore, an import or a reset-all; listeners hear only what changed) and the item kinds. */
async function loadSettings() {
  const r = await op("settings.list", {}, { quiet: true, refresh: false });
  if (r.ok) PageState.refresh(r.result.settings);
  const k = await op("kinds", {}, { quiet: true, refresh: false });
  if (k.ok) Actions.useKinds(k.result.kinds);
}
/** board.confirm: ask first for these actions (done, park, delete). */
function confirmed(action, question) {
  return !(SETTINGS["board.confirm"] ?? []).includes(action) || confirm(question);
}
// Live sync: server-sent events push a tick on every write (any window, the CLI, agents) and refresh
// at once. Polling (board.poll_ms) runs only while the stream is down.
let pollTimer = null, live = null, liveTimer = null, liveHeard = 0;
function setPoll(ms) {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (Date.now() - liveHeard > 10_000 && (!live || live.readyState !== 1)) refresh(); }, Math.max(1000, Number(ms) || 2000));
}
// One live stream for all windows: HTTP/1.1 allows ~6 connections per host, so N board windows each
// holding an EventSource would starve ordinary requests. The tab holding the "chaos-live" Web Lock owns
// the single stream and relays each change to the other tabs over a BroadcastChannel; when it closes,
// another tab takes the lock. Pages release the stream on pagehide (back-forward cache).
const liveBus = "BroadcastChannel" in self ? new BroadcastChannel("chaos-live") : null;
function onLiveChange() {
  liveHeard = Date.now();
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { reloadViews(); if (typeof refreshPanes === "function") refreshPanes(); }, 100);
}
function openStream() {
  live = new EventSource("/api/events");
  live.addEventListener("change", (e) => { onLiveChange(); liveBus?.postMessage(e.data); });
  live.addEventListener("view", (e) => { const p = JSON.parse(e.data); globalThis.View?.receive(p); liveBus?.postMessage({ view: p }); });
  live.addEventListener("hello", () => { document.documentElement.dataset.live = "on"; stampUpdated(); });
  live.addEventListener("beat", () => { liveHeard = Date.now(); liveBus?.postMessage("beat"); });
  live.addEventListener("overview", () => { document.dispatchEvent(new Event("live:overview")); liveBus?.postMessage({ overview: 1 }); });
  live.onerror = () => { document.documentElement.dataset.live = "off"; stampUpdated(); };
}
function startLive() {
  try {
    liveBus?.addEventListener("message", (e) => {
      document.documentElement.dataset.live = "on"; liveHeard = Date.now();
      if (e.data?.view) globalThis.View?.receive(e.data.view); // a view pushed from the CLI (view.js)
      else if (e.data?.overview) document.dispatchEvent(new Event("live:overview")); // a glance source changed (glance.js)
      else if (e.data !== "beat") onLiveChange();
    });
    if (navigator.locks && liveBus) {
      // Held until this page goes away; only the holder opens the stream.
      navigator.locks.request("chaos-live", () => new Promise((release) => {
        openStream();
        addEventListener("pagehide", () => { live?.close(); live = null; release(); }, { once: true });
      }));
      document.documentElement.dataset.live = "on";
    } else {
      openStream();
      addEventListener("pagehide", () => { live?.close(); live = null; });
    }
  } catch {}
}

// Jump to where an item lives (cmux pane, doc viewer, master pane). A drag never fires click,
// so click jumps and drag moves.
async function jump(target) {
  // Items and panes open through the action registry (actions.ts); docs and handoff notes here.
  if (target.item != null) return Actions.run("open", { kind: "item", id: target.item });
  if (target.pane) return Actions.run("open", { kind: "pane", pane: target.pane });
  const r = await fetch("/api/focus", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(target) });
  const j = await r.json();
  if (!r.ok) toast(j.error ?? "no pane for this item");
  else if (j.did.length) toast(j.did.join("; "));
}


/** Item status (derived on the server): shape + colour, readable without colour too. */
const STATUS = {
  running: { icon: "▶", label: "Running: its pane is busy on it" },
  needs: { icon: "⚠", label: "Waiting on you (needs you)" },
  blocked: { icon: "⛔", label: "Blocked: its pane is waiting on something" },
  queued: { icon: "⏸", label: "Queued: its pane is live but not on it" },
  unowned: { icon: "○", label: "Unowned: no live pane on it" },
  parked: { icon: "⏏", label: "Parked table" },
  done: { icon: "✓", label: "Done" },
};
const KIND_LABEL = { "needs-you": "needs-you item", pr: "MR / PR", run: "run", task: "task", idea: "idea" };
const KIND = { "needs-you": "⚠", pr: "⎇", run: "⚙", task: "○", idea: "✦" };

/** Tag order on rows: priority (Tags manager) first, then how many open items use the tag, then name. */
function orderTags(tags) {
  const info = new Map((S?.tags ?? []).map((t) => [t.name, t]));
  return [...tags].sort((a, b) => (info.get(b)?.priority ?? 0) - (info.get(a)?.priority ?? 0) || (info.get(b)?.items ?? 0) - (info.get(a)?.items ?? 0) || a.localeCompare(b));
}
/** "owner closed": the item's pane exited or closed, so the item is unowned now; links its handoff note. */
function ownerClosed(pane, handoff) {
  const chip = h("span", { class: "spill closed", title: `pane ${pane} closed; the item is unowned now${handoff ? "" : " (no handoff note found)"}` }, `owner closed: ${pane}`);
  return handoff ? h("span", { class: "closedwrap" }, chip, h("button", { "data-op": "open", class: "spill handoff", title: `open ${pane}'s handoff note`, onclick: (e) => { e.stopPropagation(); jump({ handoff: pane }); } }, "handoff ↗")) : chip;
}
/** PR state and pipeline as pills; needs-you as a pill. */
function statePills(i) {
  const out = [];
  if (i.priority != null) out.push(h("span", { class: `spill prio p${i.priority}`, title: "agent priority (urgency); manual order is the owner's" }, `P${i.priority}`));
  if (i.closed_owner) out.push(ownerClosed(i.closed_owner, i.handoff));
  if (i.runs > 0) out.push(h("a", { "data-op": "run.list", class: "spill runs", href: `/fleet/resources?item=${i.id}#runs`, title: "runs open for this item (Compute page)", onclick: (e) => e.stopPropagation() }, `▶ ${i.runs} run${i.runs > 1 ? "s" : ""}`));
  if (i.procs > 0) out.push(h("a", { "data-op": "procs", class: "spill procs", href: `/fleet/resources?item=${i.id}#procs`, title: "processes running for this item (Compute page)", onclick: (e) => e.stopPropagation() }, `⚙ ${i.procs} running`));
  if (i.kind === "pr" && i.meta) {
    const [state, pipe] = i.meta.split(" · ");
    if (state) out.push(h("span", { class: `spill pr-${state}` }, state));
    if (pipe) out.push(h("span", { class: `spill pl-${pipe}` }, pipe));
  }
  return out;
}

/** The row's machine chip (machine-chip.ts: its field, its run's host, its pane's machine, else unassigned) and its status badges. */
function glancePills(i) {
  const c = i.machine_chip;
  const chip = c ? h("a", { "data-op": "compute", class: `spill mchip src-${c.src}${c.here ? " here" : ""}`, href: c.machine ? `/fleet/resources?m=${encodeURIComponent(c.machine)}` : "/fleet/resources",
    title: `${c.machine ?? "unassigned"}: ${c.why}${c.here ? " (this machine)" : ""}`, onclick: (e) => e.stopPropagation() }, c.machine ?? "unassigned") : null;
  return [chip, ...GlanceCore.badges(i).map((b) => h("span", { class: `spill sbadge${b.state ? ` s-${b.state}` : ""}${b.word === "needs me" ? " needs" : ""}`, title: b.why }, b.word))].filter(Boolean);
}

/** The Board's item row: the one Row, with the Board's drag, select and pin parts. */
function itemRow(i, tableName, hideTag) {
  const ref = { kind: "item", id: i.id, rev: i.rev };
  const row = Row({
    ref, report: i.last_report, projects: { item: i.id, pane: i.claimed_by || i.owner_pane },
    // The Board opens through its selection (and board.click = jump goes to the pane instead).
    open: () => { select({ type: "item", id: i.id }); if (SETTINGS["board.click"] === "jump" && i.jump) jump({ item: i.id }); else openItem(i.id); },
    cls: `${i.needs_you ? "needs" : ""}${i.jump ? " jumps" : ""}`,
    attrs: {
      "data-op": "show", "data-drag-op": "item.move", draggable: "true", "data-id": i.id,
      title: [i.title, i.meta, i.owner_pane && `pane: ${i.owner_pane}`, "click or Enter: details", `o: ${i.jump ?? "no pane for this item"}`].filter(Boolean).join("\n"),
      ondragstart: (e) => { dragging = { type: "item", id: i.id, table: tableName }; e.dataTransfer.effectAllowed = "move"; },
      ondragend: () => { dragging = null; },
      ondragover: (e) => { if (dragging?.type === "item" && dragging.id !== i.id) { e.preventDefault(); row.classList.add("drop-before"); } },
      ondragleave: () => row.classList.remove("drop-before"),
      ondrop: (e) => {
        e.preventDefault(); e.stopPropagation(); row.classList.remove("drop-before");
        if (dragging?.type === "item" && (dragging.table !== tableName || manualOnly())) op("item.move", { id: dragging.id, table: tableName, before: i.id });
        dragging = null;
      },
    },
    lead: [
      i.n != null ? h("span", { class: "inum", title: `#${i.n} in ${tableName}'s order (its place, whatever the sort)` }, String(i.n)) : null,
      i.moved && i.moved.to === i.n ? h("span", { class: "imoved", title: `moved ${i.moved.from} → ${i.moved.to} by ${i.moved.actor}${i.moved.reason ? `: ${i.moved.reason}` : ""} (${ago2(i.moved.at)} ago, in its history)` }, i.moved.to < i.moved.from ? `↑${i.moved.from - i.moved.to}` : `↓${i.moved.to - i.moved.from}`) : null,
      Actions.statusMark(i.run_state),
      i.pinned ? h("span", { class: "kd", title: "pinned", "aria-label": "pinned", role: "img" }, "📌") : i.kind !== "task" && i.kind !== "needs-you" ? h("span", { class: "kd", title: KIND_LABEL[i.kind] ?? i.kind, "aria-label": KIND_LABEL[i.kind] ?? i.kind, role: "img" }, KIND[i.kind] ?? "") : null,
    ].filter(Boolean),
    title: i.title,
    acts: [
      h("button", { "data-op": "item.pin", class: i.pinned ? "on" : "", title: i.pinned ? "Unpin" : "Pin", onclick: () => op("item.pin", { id: i.id, on: !i.pinned }) }, "pin"),
      h("button", { "data-op": "ui:act", "data-act": "done", title: "Done", "aria-label": "Done", onclick: () => Actions.run("done", ref) }, Actions.icon("done")),
      h("button", { "data-op": "ui:menu", class: "more-btn", title: "More", "aria-label": "More actions", "aria-haspopup": "menu", onclick: (e) => { e.stopPropagation(); rowMenu(e.currentTarget, i); } }, "⋯"),
    ],
    brief: i.kind === "pr" ? "" : i.meta,
    pills: [h("span", { class: "tagpills" }, orderTags(i.tags ?? []).filter((t) => t !== hideTag).map((t) => tagLink(t))), ...glancePills(i), ...statePills(i)],
    cta: Actions.buttons(ref, i.actions, i.owner_runs ? ["copy", "terminal", "open", "trash"] : ["approve", "trash", "submit", "open", "paste", "copy", "ask-master"], { compact: true, reason: false, queued: i.queued, pane: i.owner_pane || undefined, kind: i.kind, labels: { open: i.open ?? "Open", ...(i.owner_runs ? { copy: "📋 Copy command" } : {}) } }), // Board rows: reasons on hover and click (inline on Approvals)
  });
  return row;
}

function paneChip(p) {
  return h(
    "div",
    {
      class: `pane${p.state === "gone" ? " gone" : ""}`,
      "data-op": "pane.tag",
      draggable: "true",
      title: `${p.name} · ${p.state}${p.workspace ? ` · ${p.workspace}` : ""}\nclick: jump to this pane`,
      ondragstart: (e) => { dragging = { type: "pane", name: p.name }; e.dataTransfer.effectAllowed = "move"; },
      ondragend: () => { dragging = null; },
    },
    h("span", { class: `dot ${p.state}`, title: p.state === "busy" ? "busy: working now" : p.state, "aria-label": `pane ${p.state}` }),
    h("span", { class: "pname" }, p.name),
    p.state === "busy" ? h("span", { class: "st st-running", title: "working now", "aria-label": "working now" }, "▶") : null,
    h("button", { "data-op": "open", class: "big open", title: `Click: focus pane ${p.name}`, onclick: (e) => { e.stopPropagation(); jump({ pane: p.name }); } }, "Open"),
  );
}

function dropZone(el, onItem, onPane) {
  el.addEventListener("dragover", (e) => {
    if ((dragging?.type === "item" && onItem) || (dragging?.type === "pane" && onPane)) { e.preventDefault(); el.classList.add("drop"); }
  });
  el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("drop"); });
  el.addEventListener("drop", (e) => {
    e.preventDefault(); el.classList.remove("drop");
    if (dragging?.type === "item" && onItem) onItem(dragging.id);
    if (dragging?.type === "pane" && onPane) onPane(dragging.name);
    dragging = null;
  });
  return el;
}

function addForm(tableName) {
  return h("form", {
    class: "add",
    "data-table": tableName,
    onsubmit: (e) => {
      e.preventDefault();
      const input = e.target.elements.title;
      let title = input.value.trim();
      if (!title) return;
      const needs = title.startsWith("!");
      if (needs) title = title.slice(1).trim();
      op("item.add", { table: tableName, title, needs_you: needs });
      input.value = "";
    },
  }, h("input", { "data-op": "item.add", name: "title", placeholder: "+ item (start with ! if it needs you)", "aria-label": `Add item to ${tableName}` }));
}

function tableCard(t, rank, isInbox) {
  // The filter decides (VISIBLE); is:done brings this table's recently finished items back into view.
  const pool = FILTERING ? [...t.items, ...(S?.done ?? []).filter((d) => d.table_id === t.id && VISIBLE.has(d.id)).map(asDone)] : t.items;
  const shown = sorted(FILTERING ? pool.filter((i) => VISIBLE.has(i.id)) : pool);
  const collapsed = FILTERING && !shown.length;
  const needs = t.items.filter((i) => i.needs_you).length;
  const running = t.items.filter((i) => i.run_state === "running").length;
  const name = h("span", {
    class: "tname",
    title: isInbox ? "" : "Double-click to rename",
    ondblclick: () => {
      if (isInbox) return;
      const input = h("input", { "data-op": "table.rename", value: t.name, "aria-label": "Rename table" });
      const done = (save) => { if (save && input.value.trim() && input.value.trim() !== t.name) op("table.rename", { name: t.name, to: input.value.trim() }); else refresh(true); };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); });
      input.addEventListener("blur", () => done(true));
      name.replaceWith(input);
      input.focus();
      input.select();
    },
  }, t.name);
  const head = h("div", { class: "thead" },
    rank ? h("span", { class: "rank" }, String(rank)) : null,
    name,
    h("button", { "data-op": "view.url", class: "popout", title: `Open ${t.name} in a new window`, "aria-label": `Pop out ${t.name}`, onclick: () => popOut(viewUrl({ table: t.name })) }, "↗"),
    FILTERING ? h("span", { class: "count" }, `${shown.length} of ${t.items.length} match`) : null,
    h("span", { class: "tglance", title: "this table at a glance: its items, what needs you, what runs and where" }, GlanceCore.tableLine(t)),
    needs ? h("a", { "data-op": "focus", "data-filter-link": "", href: Filter.link({ status: "needs" }), class: "badge", title: "show only what needs you" }, "⚠") : null,
    running ? h("a", { "data-op": "focus", "data-filter-link": "", href: Filter.link({ status: "running" }), class: "badge run", title: "show only running items" }, "▶") : null,
    h("span", { class: "spacer" }),
    isInbox ? null : [
      h("button", { "data-op": "table.rank", title: "Rank up", onclick: () => op("table.rank", { name: t.name, to: "up" }) }, "▲"),
      h("button", { "data-op": "table.rank", title: "Rank down", onclick: () => op("table.rank", { name: t.name, to: "down" }) }, "▼"),
      h("button", { "data-op": "table.park", onclick: () => confirmed("park", `Park ${t.name}?`) && op("table.park", { name: t.name }) }, "park"),
    ],
  );
  const paneByTag = (tag) => [...(S.tagPanes ?? [])].filter((p) => p.tags.includes(tag));
  const rows = GROUP === "tag" && !isInbox
    ? tagGroups(shown).flatMap(({ tag, rows }) => [
        h("div", { class: "tgroup" },
          tag ? tagLink(tag) : h("span", { class: "muted" }, "untagged"),
          tag ? h("button", { "data-op": "view.url", class: "popout", title: `Open #${tag} in a new window`, "aria-label": `Pop out tag ${tag}`, onclick: () => popOut(viewUrl({ f: filterWithTag(tag), table: "" })) }, "↗") : null,
          h("span", { class: "count" }, `${rows.length}`),
          ...paneByTag(tag).map((p) => h("span", { class: `pane mini${p.state === "gone" ? " gone" : ""}`, title: `${p.name} · ${p.state}` },
            h("span", { class: `dot ${p.state}` }), h("span", { class: "pname" }, p.name),
            p.state !== "gone" ? h("button", { "data-op": "open", class: "big open", onclick: (e) => { e.stopPropagation(); jump({ pane: p.name }); } }, "Open") : null))),
        ...rows.map(({ i, dup, others }) => {
          const el = itemRow(i, t.name, tag);
          if (dup) { el.classList.add("dup"); el.dataset.dupOf = el.dataset.id; el.removeAttribute("data-id"); el.title = `also listed above · ${el.title}`; }
          else if (others.length) el.dataset.also = others.join(" ");
          return el;
        }),
      ])
    : shown.map((i) => itemRow(i, t.name));
  const items = h("div", { class: "items" }, rows, collapsed ? null : addForm(t.name));
  const body = h("div", { class: "tbody" }, items,
    isInbox ? null : dropZone(h("div", { class: "pane-col" }, t.panes.length ? t.panes.filter((p) => globalThis.Projects?.inScope({ pane: p.name }) ?? true).map(paneChip) : h("span", { class: "muted" }, "no panes")), null, (pane) => op("pane.tag", { pane, table: t.name })),
  );
  return dropZone(h("div", { class: `table${collapsed ? " collapsed" : ""}` }, head, collapsed ? null : body), (id) => op("item.move", { id, table: t.name }), null);
}

/** An item's level down: its page on a table's page (one level deeper), the drawer elsewhere (split and columns views). */
function openItem(id) {
  if (SCOPE && viewKey() === "list") return goRoute({ view: "item", params: { id } });
  openDrawer();
}

/**
 * The overview's card for one table: its rank, name and glance line, its top two items as one-liners (each a link to
 * the item's page), and a link to the table's own page for the rest. No rows open in place on the overview.
 */
function tableOverviewCard(t, rank, isInbox) {
  const pool = FILTERING ? t.items.filter((i) => VISIBLE.has(i.id)) : t.items;
  const href = Route.href("board.table", { table: t.name });
  const top = pool.slice(0, 2), rest = pool.length - top.length;
  const line = (i) => h("li", { class: `tcline${i.needs_you ? " needs" : ""}`, value: String(i.n) },
    h("span", { class: "inum" }, String(i.n)), Actions.statusMark(i.run_state),
    h("a", { "data-op": "show", class: "tctitle", href: Route.href("item", { id: i.id }), title: i.title }, i.title),
    ...glancePills(i));
  // The whole card opens the table's page (a click that isn't on a link, a key: Enter when it has focus).
  return dropZone(h("section", { class: `tcard${isInbox ? " inbox" : ""}`, "data-table": t.name, "data-card": href, tabindex: "0", "aria-label": `${t.name}: ${GlanceCore.tableLine(t)}`,
    onclick: (e) => { if (!e.target.closest("a, button")) location.href = href; } },
    h("div", { class: "tchead" },
      rank ? h("span", { class: "rank" }, String(rank)) : null,
      h("a", { "data-op": "focus", class: "tcname", href, title: `open ${t.name}` }, t.name),
      h("span", { class: "tglance" }, FILTERING ? `${pool.length} of ${t.items.length} match · ${GlanceCore.tableLine({ items: pool })}` : GlanceCore.tableLine(t))),
    top.length ? h("ol", { class: "tclines" }, ...top.map(line)) : h("p", { class: "muted small" }, FILTERING ? "nothing matches the filter" : "no open items"),
    rest > 0 ? h("a", { "data-op": "focus", class: "gwmore", href }, `+${rest} more`) : null), (id) => op("item.move", { id, table: t.name }), null);
}

/** A table's overview card by table id, for the Board's grid (public/layout.js); null before the board is read. */
globalThis.BoardTables = {
  card(id) {
    if (!S) return null;
    const t = [...S.focus, S.inbox].find((x) => x.id === id);
    return t ? tableOverviewCard(t, t === S.inbox ? 0 : S.focus.indexOf(t) + 1, t === S.inbox) : null;
  },
};

/** The breadcrumb over a table's page and an item's page: Board › Launch › 3. Title. */
function renderCrumbs(names = {}) {
  const el = document.getElementById("crumbs");
  if (!el) return;
  const r = ITEM_PAGE ? { view: "item", params: { id: ITEM_PAGE, ...(names.table ? { table: names.table } : {}) } } : ROUTE;
  el.hidden = !Route.nested(r);
  if (el.hidden) return;
  const trail = Route.crumbs(r, names);
  el.replaceChildren(...trail.flatMap((c, k) => [
    k ? h("span", { class: "crsep", "aria-hidden": "true" }, "›") : null,
    k === trail.length - 1 ? h("span", { class: "crhere", "aria-current": "page" }, c.label) : h("a", { "data-op": "focus", href: Route.href(c.view, c.params) }, c.label),
  ].filter(Boolean)), h("span", { class: "crhint muted small" }, "Esc or Backspace: up a level"));
}

// One compact compute chip: the host that most needs a look (an alert, else the busiest), details in
// the tooltip, click opens the Compute page.

/** Audit mode's count of agent commands the owner hasn't reviewed (docs/permissions.md). */
function renderPermsReview(n) {
  const el = document.getElementById("perms-review");
  el.hidden = !n;
  if (n) el.replaceChildren(`${n} agent command${n === 1 ? "" : "s"} to review: `, h("code", {}, "board perms review --needs"));
}
function render(s) {
  renderPermsReview(s.perms_review ?? 0);
  Actions.deleted(document.getElementById("deleted-board"), { after: () => refresh(true) });
  if (!S && s.prefs) {
    const q = new URLSearchParams(location.search);
    if (!q.has("group") && s.prefs.group_by === "tag") GROUP = "tag";
  }
  const first = !S;
  S = s;
  // Hand every item (and recently done ones) to the filter module; it says which are visible.
  const all = [...s.focus, ...s.parked, s.inbox].flatMap((t) => t.items).concat((s.done ?? []).map(asDone));
  const fr = Filter.view("board", all);
  VISIBLE = new Set(fr.visible);
  FILTERING = Filter.query() !== "";
  if (ITEM_PAGE && drawerFor !== ITEM_PAGE && typeof renderDrawer === "function") loadItemPage();
  if (sortKey() === "tokens" && !TOKENS) loadTokens();
  renderFilterBar();
  document.documentElement.dataset.scope = SCOPE ? "table" : Route.isGlancePage(ROUTE) ? "card" : "";
  const focusTables = SCOPE ? [...s.focus, ...s.parked, s.inbox].filter((t) => t.name === SCOPE) : s.focus;
  // ?view=needs: the Full list of Next 3 (public/next.js), its filters in the URL; the tables stay hidden.
  if (viewKey() === "needs") NextView.table(document.getElementById("focus"));
  else if (viewKey() === "columns" && GROUP === "tag") document.getElementById("focus").replaceChildren(...tagColumns(focusTables));
  // The overview's table cards are cards on the Board's grid when it draws (public/layout.js); else they are drawn here.
  else if (!SCOPE && viewKey() === "list") document.getElementById("focus").replaceChildren(globalThis.BoardLayout?.active() ? "" : h("div", { class: "tcards" }, ...focusTables.map((t) => tableOverviewCard(t, s.focus.indexOf(t) + 1, false)), tableOverviewCard(s.inbox, 0, true)));
  else document.getElementById("focus").replaceChildren(...focusTables.map((t) => tableCard(t, s.focus.indexOf(t) + 1, t === s.inbox)));
  if (!ITEM_PAGE && ROUTE.view !== "move") renderCrumbs(); // a move page (public/pages/move.js) draws its own trail
  document.getElementById("parked").replaceChildren(...s.parked.map((t) =>
    dropZone(h("div", { class: "ptable", "data-parked": t.name, title: t.items.map((i) => i.title).join("\n") },
      h("a", { "data-op": "focus", class: "tname", href: Route.href("board.table", { table: t.name }), title: `open ${t.name}` }, t.name),
      h("span", { class: "count" }, `${t.items.length} items${t.panes.length ? ` · ${t.panes.map((p) => p.name).join(", ")}` : ""}`),
      h("button", { "data-op": "table.unpark", onclick: () => op("table.unpark", { name: t.name }) }, "unpark")),
    (id) => op("item.move", { id, table: t.name }), (pane) => op("pane.tag", { pane, table: t.name }))));
  document.getElementById("parked-sect").classList.toggle("empty", !s.parked.length);
  document.getElementById("inbox").replaceChildren(!SCOPE && viewKey() === "list" ? "" : tableCard(s.inbox, 0, true)); // the overview's Inbox is a card with the others
  document.getElementById("inbox").closest("section")?.toggleAttribute("hidden", !SCOPE && viewKey() === "list");
  document.getElementById("untagged").replaceChildren(...(s.untagged.length ? s.untagged.map(paneChip) : [h("span", { class: "muted" }, "all panes tagged")]));
  stampUpdated();
  S = s;
  buildNav();
  applySel(false);
  if (drawerOpen() && drawerFor != null) loadDrawer(drawerFor);
  clampPills();
  if (first) { applyView(); restorePlace(); }
  globalThis.Glance?.render(); // the glance's Your moves, table counts and the grid's table cards read this state
}

/** Is the person typing? Only a text box that holds text holds back a live refresh (not an empty reply box, not a checkbox). */
function typing() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.isContentEditable || a.tagName === "TEXTAREA") return true;
  return a.tagName === "INPUT" && ["text", "search", ""].includes(a.type) && a.value.trim() !== "";
}
/**
 * Bring what the person sees up to date: the Board's state and, on any other page, that page's rows
 * (Pages[name].reload). Live sync and every row action call it, so a change shows at once on every page.
 */
function reloadViews(force) {
  refresh(force);
  const p = typeof currentPage === "function" ? currentPage() : "board";
  if (p !== "board" && (force || !typing())) Pages[p]?.reload?.();
}
// The one full reload: the server restarted with newer code (its build changed; a build lives as long as its server).
// The route is the URL; the scroll is kept for the reloaded page, which puts it back once it has drawn, until the
// person scrolls themselves. Every other update patches the page in place (public/morph.js).
const RELOAD_PLACE = "chaos.reload.place";
function reloadForNewCode() {
  try { sessionStorage.setItem(RELOAD_PLACE, JSON.stringify({ at: location.pathname + location.search + location.hash, y: scrollY })); } catch {}
  location.reload();
}
function restorePlace() {
  let place = null;
  try { place = JSON.parse(sessionStorage.getItem(RELOAD_PLACE) ?? "null"); sessionStorage.removeItem(RELOAD_PLACE); } catch {}
  if (!place || place.at !== location.pathname + location.search + location.hash || !place.y) return;
  let moved = false;
  const mine = () => { moved = true; };
  for (const t of ["wheel", "keydown", "touchstart", "mousedown"]) addEventListener(t, mine, { once: true, passive: true });
  for (const ms of [0, 400, 1200, 2500]) setTimeout(() => { if (!moved) scrollTo(0, place.y); }, ms); // the cards fill in as their data arrives
}
async function refresh(force, again = false) {
  if (!force && (dragging || typing())) return;
  try {
    const r = await fetch("/api/state"); // a snapshot with an ETag: the same answer again is a 304 (server.ts)
    if (!r.ok) throw new Error(`the board answered ${r.status}`);
    const tag = r.headers.get("etag");
    if (tag && tag === lastTag && !force) return;
    const s = await r.json();
    lastTag = tag;
    const mine = document.querySelector('meta[name="build"]')?.content;
    if (s.build && mine && s.build !== mine) return reloadForNewCode(); // the server restarted with newer code
    const key = JSON.stringify(s);
    if (key !== last || force) { last = key; render(s); }
  } catch (e) {
    // Offline only when the board is really unreachable (boardReachable says so on the clock); after a dropped
    // connection, read once more. An error answer is not offline: the clock says what it was.
    if (netError(e)) { if ((await boardReachable()) && !again) refresh(true, true); return; }
    const c = document.getElementById("clock");
    c.textContent = "⚠ board error"; c.title = `The board answered, with an error: ${e?.message ?? e}. It retries on the next change.`;
  }
}

dropZone(document.getElementById("untagged"), null, (pane) => op("pane.tag", { pane, table: null }));
document.getElementById("new-table").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = e.target.elements.name.value.trim();
  if (name) op("table.new", { name });
  e.target.elements.name.value = "";
});
// Settings first (group, filter and poll defaults); the URL's ?f= and ?group= still win.
loadSettings().finally(() => {
  const q = new URLSearchParams(location.search);
  if (!q.has("group") && SETTINGS["board.group_by"]) GROUP = SETTINGS["board.group_by"] === "tag" ? "tag" : "none";
  refresh(true);
  setPoll(SETTINGS["board.poll_ms"]);
  startLive();
});
document.addEventListener("settingschange", () => { if (pollTimer) setPoll(SETTINGS["board.poll_ms"]); });

// ---- board controls: views, not filters (the filter bar is the one under the nav) ----
function renderFilterBar() {
  Morph.children(document.getElementById("filterbar"), [h("div", { class: "frow" },
    h("button", { "data-op": "tag.list", class: "big", title: "all tags: rename, merge, colour (g)", onclick: () => openTagManager() }, "# Tags"),
    h("span", { class: "mode", title: "group items inside each table" },
      h("span", { class: "mlabel muted" }, "group"),
      h("button", { "data-op": "focus", class: GROUP === "tag" ? "on" : "", onclick: () => setGroup("tag") }, "tag"),
      h("button", { "data-op": "focus", class: GROUP === "tag" ? "" : "on", onclick: () => setGroup("none") }, "none")),
    h("span", { class: "mode", title: "board view (v cycles)" },
      h("span", { class: "mlabel muted" }, "view"),
      ...["list", "columns", "split"].map((v) => h("button", { "data-op": "view.url", class: viewKey() === v ? "on" : "", "aria-pressed": String(viewKey() === v), onclick: () => setView(v) }, v))),
    h("span", { class: "mode", title: "sort items inside each table (s cycles)" },
      h("span", { class: "mlabel muted" }, "sort"),
      h("select", { "data-op": "focus", "aria-label": "Sort items", onchange: (e) => setSort(e.target.value) },
        ...BoardSearch.SORT_KEYS.map((k) => h("option", { value: k, ...(k === sortKey() ? { selected: true } : {}) }, SORT_LABEL[k] ?? k))),
      h("button", { "data-op": "focus", class: DESC ? "on" : "", title: "reverse", "aria-label": "Reverse sort", onclick: () => setSort(sortKey(), !DESC) }, DESC ? "↑" : "↓")))]);
}
/** The current filter plus one tag, as a filter string (for a tag group's pop-out window). */
const filterWithTag = (tag) => new URL(Filter.link({ tag }), location.origin).searchParams.get("f") ?? "";
/** A recently done item, in the shape the board renders. */
const asDone = (d) => ({ ...d, run_state: "done", tags: d.tags ?? [] });
// The filter module (filterbar.js) loads after this file: subscribe once every script has run.
addEventListener("DOMContentLoaded", () => Filter.subscribe("board", () => { if (S) { panesLast = ""; render(S); refreshPanes?.(); } }));

// ---- Panes section: every live pane with state, since, table, tags, context and Open ----
const fmtK = (n) => (n == null ? "–" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}K`);
const ago2 = (t) => {
  if (!t) return "–";
  const s = Math.floor(Date.now() / 1000) - t;
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};
// ---- pane states: icons, chips that filter the Panes list (?pf=), live counts in the header ----
const PSTATE = {
  moving: { icon: "▶", label: "moving: working now" },
  waiting: { icon: "⚠", label: "waiting on you" },
  denied: { icon: "⛔", label: "denied: tool calls refused recently (see Approvals)" },
  idle: { icon: "●", label: "idle: finished its turn" },
  paused: { icon: "⏸", label: "paused: idle, and its table is parked" },
  exited: { icon: "⏏", label: "exited: no Claude session" },
  limited: { icon: "⌛", label: "limited: hit a usage limit" },
};
function pstateIcons(states, denied) {
  return h("span", { class: "pstates" }, (states ?? []).map((st) => h("span", { class: `ps ps-${st}`, title: PSTATE[st]?.label ?? st, "aria-label": PSTATE[st]?.label ?? st, role: "img" }, `${PSTATE[st]?.icon ?? "·"}${st === "denied" && denied ? denied : ""}`)));
}
/** "Moving N · Waiting N · …": the Panes section's summary (filter by pane state in the bar under the nav). */
function paneStateBar(counts) {
  return h("div", { class: "psbar", role: "note", "aria-label": "Panes by state" },
    ...Object.keys(PSTATE).filter((k) => counts?.[k]).map((k) => h("span", { class: `pschip ps-${k}`, title: PSTATE[k].label }, `${PSTATE[k].icon} ${k[0].toUpperCase() + k.slice(1)} ${counts[k]}`)));
}

/** Top-right stamp: when the board last refreshed its data, and whether live sync is connected. */
function stampUpdated() {
  const c = document.getElementById("clock");
  const t = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const isLive = document.documentElement.dataset.live === "on";
  c.textContent = `${isLive ? "●" : "○"} updated ${t}${isLive ? "" : " · polling"}`;
  c.classList.toggle("live", isLive);
  c.title = `The board last refreshed its data at ${new Date().toLocaleTimeString()}. ${isLive ? "● live: changes from any window, the CLI or agents appear at once." : "○ polling: live sync isn't connected, so the board checks every few seconds."}`;
}

let panesLast = "";
async function refreshPanes() {
  if (typeof currentPage === "function" && currentPage() !== "board") return;
  let j;
  try { j = await (await fetch("/api/panes")).json(); } catch { return; }
  const key = JSON.stringify(j.panes) + Filter.query();
  if (key === panesLast) return;
  panesLast = key;
  const counts = {};
  for (const p of j.panes) for (const st of p.states ?? []) counts[st] = (counts[st] ?? 0) + 1;
  const shownPanes = new Set(Filter.view("panes", j.panes).visible);
  const states = document.getElementById("panes-states");
  if (states) Morph.children(states, [paneStateBar(counts)]);
  const order = { waiting: 0, busy: 1, shell: 2, idle: 3 };
  const rows = [...j.panes].filter((p) => shownPanes.has(p.name)).sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || (b.context ?? 0) - (a.context ?? 0));
  Morph.children(document.getElementById("panes"), [h("table", { class: "ptbl" },
    h("tr", {}, ...["", "Pane", "States", "Since", "Table", "Tags", "Context", ""].map((t) => h("th", {}, t))),
    ...rows.map((p) => h("tr", {},
      h("td", {}, h("span", { class: `dot ${p.state}` })),
      h("td", { class: "pn", title: `${p.name} · ${p.workspace}` }, p.name, movedBadge(p.moved)),
      h("td", {}, pstateIcons(p.states, p.denied)),
      h("td", { class: "muted num" }, ago2(p.since)),
      h("td", { class: "muted" }, p.table ?? "–"),
      h("td", {}, h("span", { class: "tags" }, p.tags.map((t) => tagLink(t)))),
      h("td", { class: `num${p.context > 400000 ? " hot" : ""}`, title: p.context_at ? `as of ${new Date(p.context_at * 1000).toLocaleTimeString()}` : "" }, fmtK(p.context)),
      h("td", {}, h("button", { "data-op": "open", class: "big open", onclick: () => jump({ pane: p.name }) }, "Open"),
        p.moved || !(j.machines ?? []).length ? null : h("button", { "data-op": "move", class: "small", title: "Move this pane's session to another machine: a dry run first, then you confirm", onclick: () => movePane(p.name, j.machines) }, "Move to…")))))]);
}

/** "on <machine>" for a moved pane (Remote Control link when it has one), or the step of a move under way. */
function movedBadge(m) {
  if (!m) return null;
  if (m.status !== "moved") return h("span", { class: "muted small", title: `chaos move status` }, ` → ${m.machine} (${m.step})`);
  return h("span", { class: "small" }, ` on ${m.machine} `,
    m.rc_url ? h("a", { "data-op": "move.status", href: m.rc_url, target: "_blank", rel: "noopener", title: `Remote Control: open this session on claude.ai (needs ${m.machine} awake and your account logged in there). From a terminal: ${m.attach}` }, "Remote") : h("span", { class: "muted", title: m.attach }, m.attach));
}

/** Move to…: pick a machine, see the dry run, confirm; the board then sends the pane its move brief and finishes the move once it says ready. */
async function movePane(pane, machines) {
  const to = machines.length === 1 ? machines[0] : prompt(`Move ${pane} to which machine?\n\n${machines.join(", ")}`, machines[0]);
  if (!to) return;
  const pre = await op("move", { pane, to: to.trim(), dry_run: true }, { refresh: false });
  if (!pre.ok) return;
  if (!pre.result.ok_to_move) return alert(pre.result.compact);
  if (!confirm(`${pre.result.compact}\n\nMove ${pane} to ${to}?`)) return;
  const out = await op("move", { pane, to: to.trim() }, { refresh: false });
  if (out.ok) toast(out.result.compact.split("\n")[0]);
  panesLast = "";
  refreshPanes();
}
refreshPanes();
setInterval(refreshPanes, 15_000);

// ---- pill rows: at most 2 lines of tag pills, then a "+N" pill that expands inline ----
const expandedPills = new Set(); // item ids whose tag row is expanded
function clampPills() {
  for (const row of document.querySelectorAll(".item")) {
    const box = row.querySelector(".tagpills");
    if (!box) continue;
    box.querySelector(".more")?.remove();
    const pills = [...box.querySelectorAll(".tag")];
    pills.forEach((p) => (p.hidden = false));
    const id = Number(row.dataset.id ?? row.dataset.dupOf);
    if (pills.length < 2 || expandedPills.has(id)) {
      if (expandedPills.has(id) && pills.length) box.append(h("button", { "data-op": "ui:display", class: "tag more", title: "show fewer", onclick: (e) => { e.stopPropagation(); expandedPills.delete(id); clampPills(); } }, "−"));
      continue;
    }
    const tops = [...new Set(pills.map((p) => p.offsetTop))].sort((a, b) => a - b);
    if (tops.length <= 2) continue;
    const limit = tops[1];
    let hidden = pills.filter((p) => p.offsetTop > limit);
    hidden.forEach((p) => (p.hidden = true));
    const more = h("button", { "data-op": "ui:display", class: "tag more", "aria-expanded": "false", onclick: (e) => { e.stopPropagation(); expandedPills.add(id); clampPills(); } }, `+${hidden.length}`);
    box.append(more);
    // make room for "+N" on line 2
    const visible = pills.filter((p) => !p.hidden);
    while (more.offsetTop > limit && visible.length) {
      const p = visible.pop();
      p.hidden = true;
      hidden = [p, ...hidden];
      more.textContent = `+${hidden.length}`;
    }
    more.title = hidden.map((p) => p.textContent).join(" ");
    more.setAttribute("aria-label", `${hidden.length} more tags: ${more.title}`);
  }
}
let clampTimer;
// Re-clamp when the board's width changes: window resize, zoom, or a side column moving.
let lastW = 0;
new ResizeObserver((entries) => {
  const w = Math.round(entries[0].contentRect.width);
  if (w === lastW) return;
  lastW = w;
  clearTimeout(clampTimer);
  clampTimer = setTimeout(clampPills, 80);
}).observe(document.getElementById("page-board"));
addEventListener("resize", () => { clearTimeout(clampTimer); clampTimer = setTimeout(clampPills, 80); });

// ---- row ⋯ menu: move to top / bottom (manual sort), plus the drawer ----
function rowMenu(anchor, i) {
  document.getElementById("rowmenu")?.remove();
  const close = () => { m.remove(); removeEventListener("mousedown", away, true); };
  const away = (e) => { if (!m.contains(e.target)) close(); };
  const item = (label, opName, fn) => h("button", { "data-op": opName, role: "menuitem", onclick: () => { close(); fn(); } }, label);
  const m = h("div", { id: "rowmenu", role: "menu" },
    item("Move to top", "item.move", () => moveItem(i.id, "top")),
    item("Move to bottom", "item.move", () => moveItem(i.id, "bottom")),
    item("Details", "show", () => { select({ type: "item", id: i.id }); openDrawer(); }),
    item(i.pinned ? "Unpin" : "Pin", "item.pin", () => op("item.pin", { id: i.id, on: !i.pinned })),
    item("Mark done", "ui:act", () => Actions.run("done", { kind: "item", id: i.id })),
  );
  const b = anchor.getBoundingClientRect();
  m.style.cssText = `top:${b.bottom + scrollY + 4}px;left:${Math.max(8, Math.min(b.right - 160, innerWidth - 168)) + scrollX}px`;
  document.body.append(m);
  m.querySelector("button").focus();
  m.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
  setTimeout(() => addEventListener("mousedown", away, true));
}

// ---- legend: every status and kind icon with its meaning (shown at the top of ? help) ----
function legendBody() {
  return h("div", { class: "lgrid" },
    h("h3", {}, "Status (left icon)"),
    ...Object.entries(STATUS).map(([k, v]) => h("div", { class: "lrow" }, h("span", { class: `st st-${k}`, "aria-hidden": "true" }, v.icon), h("span", {}, v.label), h("code", {}, `is:${k}`))),
    h("h3", {}, "Pane states (Panes list, header counts; filter pstate:a,b or ostate:a for items)"),
    ...Object.entries(PSTATE).map(([k, v]) => h("div", { class: "lrow" }, h("span", { class: `ps ps-${k}`, "aria-hidden": "true" }, v.icon), h("span", {}, v.label), h("code", {}, `pstate:${k}`))),
    h("h3", {}, "Kind (second icon)"),
    ...[["📌", "pinned"], ...Object.entries(KIND).filter(([k]) => k !== "task" && k !== "needs-you").map(([k, v]) => [v, KIND_LABEL[k] ?? k])].map(([ic, label]) => h("div", { class: "lrow" }, h("span", { "aria-hidden": "true" }, ic), h("span", {}, label), h("span", {}))),
    h("h3", {}, "Pills"),
    h("div", { class: "lrow" }, h("span", { class: "spill prio p1" }, "P1"), h("span", {}, "agent priority P0-P3 (urgency; the owner's order is the manual sort)"), h("span", {})),
    h("div", { class: "lrow" }, h("span", { class: "tag" }, "#tag"), h("span", {}, "tag: click to filter; +N shows the rest"), h("span", {})));
}

// ---- columns view grouped by tag: one column per tag across the shown tables; dragging between
// columns swaps the source tag for the target tag (item.tag). ----
function tagColumns(tables) {
  const items = tables.flatMap((t) => sorted(FILTERING ? t.items.filter((i) => VISIBLE.has(i.id)) : t.items).map((i) => ({ i, t })));
  const groups = tagGroups(items.map((x) => x.i));
  const tableOf = new Map(items.map((x) => [x.i.id, x.t.name]));
  return groups.map(({ tag, rows }) => {
    const col = h("div", { class: "table tagcol", "data-tag": tag },
      h("div", { class: "thead" },
        tag ? tagLink(tag) : h("span", { class: "muted" }, "untagged"),
        h("span", { class: "count" }, String(rows.length)),
        tag ? h("button", { "data-op": "view.url", class: "popout", title: `Open #${tag} in a new window`, "aria-label": `Pop out tag ${tag}`, onclick: () => popOut(viewUrl({ f: filterWithTag(tag), table: "" })) }, "↗") : null),
      h("div", { class: "items" }, rows.map(({ i, dup }) => {
        const el = itemRow(i, tableOf.get(i.id), tag);
        if (dup) { el.classList.add("dup"); el.dataset.dupOf = el.dataset.id; el.removeAttribute("data-id"); }
        el.addEventListener("dragstart", () => { if (dragging) dragging.tag = tag; });
        return el;
      })));
    return dropZone(col, (id) => {
      const from = dragging?.tag;
      if (from === tag) return;
      op("item.tag", { id, tags: [tag ? `+${tag}` : "", from ? `-${from}` : ""].filter(Boolean).join(" ") });
    }, null);
  });
}

// Item page (/item/N): the drawer as a full page, loaded from the first render (when state exists).
if (ITEM_PAGE) document.documentElement.dataset.solo = "item";
function loadItemPage() {
  document.getElementById("drawer").classList.add("open");
  drawerFor = ITEM_PAGE;
  fetch(`/api/detail?item=${ITEM_PAGE}`).then((r) => r.json()).then((d) => { renderDrawer(d); itemPageExtras(d); }).catch(() => setTimeout(loadItemPage, 1000));
}


/** The item page's breadcrumb, and what the drawer leaves out: its open runs and the ledger rows that name it. */
async function itemPageExtras(d) {
  const i = d.item;
  if (!i) return;
  const n = boardItem(i.id)?.n ?? i.position;
  renderCrumbs({ table: d.table ?? i.table, item: `${n ? `${n}. ` : ""}${i.title}` });
  const [runs, ledger] = await Promise.all([
    fetch(`/api/runs?item=${i.id}`).then((r) => r.json()).catch(() => null),
    op("decisions", { link: i.id }, { quiet: true, refresh: false }).then((r) => (r.ok ? r.result : null)),
  ]);
  const body = document.querySelector("#drawer .dbody");
  if (!body || drawerFor !== i.id) return;
  body.querySelector(".ipextra")?.remove();
  const age = (t) => ago2(t);
  const rs = runs?.runs ?? [], ds = ledger?.decisions ?? [];
  body.insertBefore(h("div", { class: "ipextra" },
    h("section", { class: "dsect" }, h("h3", {}, `Runs${rs.length ? ` (${rs.length} open)` : ""}`), rs.length
      ? h("ul", { class: "hist" }, rs.map((r) => h("li", {}, h("span", { class: "muted" }, `#${r.id} · ${r.state} · ${r.machine} · ${age(r.started_at)}`), " ", r.label)))
      : h("p", { class: "muted small" }, "No open runs.")),
    h("section", { class: "dsect" }, h("h3", {}, `Ledger${ds.length ? ` (${ds.length})` : ""}`), ds.length
      ? h("ul", { class: "hist" }, ds.slice(0, 20).map((x) => h("li", {}, h("a", { "data-op": "decisions", href: `/approvals?d=${x.id}#ledger` }, `D${x.id}`), " ", h("span", { class: "muted" }, `${x.kind} · ${x.shown_status} · ${x.by}`), " ", x.title)))
      : h("p", { class: "muted small" }, "No ledger rows name it."))), body.lastElementChild); // above History
}
// Up a level with Backspace (Esc does it too, after closing what is open: keys.js).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Backspace" || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (typeof currentPage === "function" && currentPage() !== "board") return;
  const up = boardUp();
  if (up) { e.preventDefault(); goRoute(up); }
});
/** The level above this page: an item's table (from the board's state), a table's overview, or nothing at the top. */
function boardUp() {
  if (ITEM_PAGE) { const t = S ? [...S.focus, ...S.parked, S.inbox].find((x) => x.items.some((i) => i.id === ITEM_PAGE)) : null; return t ? { view: "board.table", params: { table: t.name } } : { view: "board", params: {} }; }
  return Route.up(ROUTE);
}

// The footer on every page: the release, the store schema and the code hash (docs/releasing.md), from /api/health.
(async () => {
  try {
    const j = await (await fetch("/api/health")).json();
    const el = document.getElementById("appfoot");
    if (el && j.release) el.textContent = `Chaos Board v${j.label ?? j.release} · schema ${j.schema} · code ${j.version}`;
  } catch { /* the footer stays empty offline */ }
})();
