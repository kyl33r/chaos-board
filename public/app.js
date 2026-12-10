// Chaos Board client: polls /api/state every 2 s, sends every change as one op to /api/op.
let last = "";
let S = null; // last rendered state
// Board filter (same grammar as search): kept in the URL as ?f=… so it can be bookmarked.
let FILTER = new URLSearchParams(location.search).get("f") ?? "";
let keep = null; // (item, table) => bool, or null when no filter
let GROUP = new URLSearchParams(location.search).get("group") === "tag" ? "tag" : "none"; // ?group=tag
// Item sort inside each table: ?sort=<key>&desc=1; the default comes from settings (board.default_sort).
let SORT = new URLSearchParams(location.search).get("sort"), DESC = new URLSearchParams(location.search).get("desc") === "1";
const SORT_LABEL = { manual: "Manual", created: "Created", updated: "Updated", title: "Title", priority: "Priority", needs: "Needs-you first", tokens: "Tokens used" };
let TOKENS = null, tokensAt = 0;
// Board view (?view=list|columns|split, default board.view), one-table scope (?table=), item page (/item/N).
const QS = new URLSearchParams(location.search);
let VIEW = QS.get("view");
const SCOPE = QS.get("table");
const ITEM_PAGE = Number(/^\/item\/(\d+)$/.exec(location.pathname)?.[1]) || null;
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
  const p = { table: SCOPE, f: FILTER, sort: SORT, desc: DESC ? "1" : "", group: GROUP === "tag" ? "tag" : "", view: VIEW, ...over };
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
function setFilter(q, rerender = true) {
  FILTER = q.replace(/\s+/g, " ").trim();
  keep = FILTER ? BoardSearch.itemFilter(FILTER) : null;
  const u = new URL(location.href);
  if (FILTER) u.searchParams.set("f", FILTER); else u.searchParams.delete("f");
  history.replaceState(history.state, "", u);
  globalThis.TagFilter?.fromBoard(FILTER); // the Board's tag tokens are the filter every page shares
  if (rerender && S) render(S);
}
/** A tag's own colour, else a stable pick from the theme's 8-colour tag palette. */
/** Legacy tag names with invisible or odd characters show them as ⟦U+XXXX⟧ (text is always set via textContent). */
function visibleName(s) {
  return [...s].map((ch) => (/[ -~]/.test(ch) ? ch : `⟦U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`)).join("");
}
function tagColor(name) { return S?.tags?.find((t) => t.name === name)?.color || `var(--tag-${tagSlot(name)})`; }
function tagSlot(name) { let h = 0; for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0; return (h % 8) + 1; }
function tagChip(name, onclick, extra) {
  const c = tagColor(name);
  const shown = visibleName(name);
  return h("button", { "data-op": "focus", class: `tag${extra ? " " + extra : ""}`, title: `#${shown} · click to filter`, "aria-label": `tag ${shown}`, style: c ? `--tag:${c}` : undefined, onclick }, `#${shown}`);
}
/** Remove one tag from the filter's tag: tokens. */
function dropTagFilter(name) {
  setFilter(FILTER.split(/\s+/).map((tok) => {
    const m = /^tag:(.+)$/i.exec(tok);
    if (!m) return tok;
    const names = m[1].split(",").filter((n) => n !== name);
    return names.length ? `tag:${names.join(",")}` : "";
  }).join(" "));
}
function addFilterToken(tok) { if (!FILTER.split(/\s+/).includes(tok)) setFilter(`${FILTER} ${tok}`); }
/** Click a chip: add tag:name to the filter (AND). */
function addTagFilter(name) {
  const { f } = BoardSearch.parseQuery(FILTER);
  if (f.tags?.some((g) => g.length === 1 && g[0] === name)) return;
  setFilter(`${FILTER} tag:${name}`);
}
let dragging = null; // {type: "item", id} | {type: "pane", name}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
  return el;
}

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2500);
}

/** This page's token (gate.ts): marks requests from the board page in a browser, for human-only actions and UI-only settings. */
const UI_TOKEN = document.querySelector('meta[name="ui-token"]')?.content ?? "";

/** Run a registry op. Returns { ok, result } or { ok: false, error }. quiet: no toast on error; refresh: false skips the board reload. */
async function op(name, args, o = {}) {
  let j = {};
  let ok = false;
  try {
    const r = await fetch("/api/op", { method: "POST", headers: { "content-type": "application/json", "x-chaos-ui": UI_TOKEN }, body: JSON.stringify({ op: name, args }) });
    j = await r.json().catch(() => ({}));
    ok = r.ok;
  } catch { j = { error: "offline" }; }
  if (!ok && !o.quiet) toast(j.error ?? "failed");
  if (o.refresh !== false) await refresh(true);
  return ok ? { ok, result: j.result } : { ok, error: j.error ?? "failed", code: j.code };
}

// ---- settings: loaded once from the settings table; the Settings page and the theme picker write them ----
let SETTINGS = {}; // key → value
const SETTING_KIND = {}; // key → kind
/** Apply what the browser shows from settings (appearance, keymap) and tell listeners. */
function settingsChanged() {
  Appearance.apply(SETTINGS);
  Keymap.use(SETTINGS["ui.keymap"]);
  document.dispatchEvent(new CustomEvent("settingschange", { detail: SETTINGS }));
}
async function loadSettings() {
  const r = await op("settings.list", {}, { quiet: true, refresh: false });
  if (!r.ok) return;
  for (const s of r.result.settings) { SETTINGS[s.key] = s.value; SETTING_KIND[s.key] = s.kind; }
  settingsChanged();
}
/** Write one setting through settings.set (actor + event). Returns the op result; the error stays with the caller when quiet. */
async function saveSetting(key, value, o = { quiet: true }) {
  const kind = SETTING_KIND[key];
  const r = value === "" && kind !== "string?"
    ? await op("settings.reset", { key }, { ...o, refresh: false })
    : await op("settings.set", { key, value: value === "" ? "null" : typeof value === "string" && kind !== "keymap" ? value : JSON.stringify(value) }, { ...o, refresh: false });
  if (r.ok) {
    SETTINGS[key] = r.result.value !== undefined ? r.result.value : (await op("settings.get", { key }, { quiet: true, refresh: false })).result?.value;
    settingsChanged();
  }
  return r;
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
  liveTimer = setTimeout(() => { refresh(); if (typeof refreshPanes === "function") refreshPanes(); }, 100);
}
function openStream() {
  live = new EventSource("/api/events");
  live.addEventListener("change", (e) => { onLiveChange(); liveBus?.postMessage(e.data); });
  live.addEventListener("hello", () => { document.documentElement.dataset.live = "on"; stampUpdated(); });
  live.addEventListener("beat", () => { liveHeard = Date.now(); liveBus?.postMessage("beat"); });
  live.onerror = () => { document.documentElement.dataset.live = "off"; stampUpdated(); };
}
function startLive() {
  try {
    liveBus?.addEventListener("message", (e) => { document.documentElement.dataset.live = "on"; liveHeard = Date.now(); if (e.data !== "beat") onLiveChange(); });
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
  const r = await fetch("/api/focus", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(target) });
  const j = await r.json();
  if (!r.ok) toast(j.error ?? "no pane for this item");
  else if (j.did.length) toast(j.did.join("; "));
}

// Copy a self-contained prompt about the item. The clipboard write starts inside the click (the
// ClipboardItem takes a promise), so WebKit allows it; if it still fails, the server runs pbcopy.
async function copyPrompt(id) {
  const text = fetch(`/api/prompt?item=${id}`).then((r) => r.text());
  try {
    if (!window.ClipboardItem) throw new Error("no ClipboardItem");
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
  } catch {
    const r = await fetch("/api/copy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ item: id }) });
    if (!r.ok) return toast((await r.json()).error ?? "copy failed");
  }
  toast("copied");
}

// Paste the prompt into the master pane's composer (not submitted). If the composer is busy, the
// server copies it to the clipboard instead.
async function askMaster(id) {
  const r = await fetch("/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ item: id }) });
  const j = await r.json();
  toast(j.ok ? (j.focused ? "prompt in the master composer (focused): review, then Enter" : `prompt in the master composer, but couldn't focus the master pane: ${j.why ?? "unknown"}`) : j.error ?? "ask failed");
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
  if (i.needs_you) out.push(h("span", { class: "spill needs" }, "needs you"));
  if (i.closed_owner) out.push(ownerClosed(i.closed_owner, i.handoff));
  if (i.kind === "pr" && i.meta) {
    const [state, pipe] = i.meta.split(" · ");
    if (state) out.push(h("span", { class: `spill pr-${state}` }, state));
    if (pipe) out.push(h("span", { class: `spill pl-${pipe}` }, pipe));
  }
  return out;
}

function itemRow(i, tableName, hideTag) {
  const brief = i.kind === "pr" ? "" : i.meta;
  const row = h(
    "div",
    {
      class: `item${i.needs_you ? " needs" : ""}${i.jump ? " jumps" : ""}`,
      "data-op": "show", "data-drag-op": "item.move",
      draggable: "true",
      title: [i.title, i.meta, i.owner_pane && `pane: ${i.owner_pane}`, "click or Enter: details", `o: ${i.jump ?? "no pane for this item"}`].filter(Boolean).join("\n"),
      "data-id": i.id,
      onclick: (e) => {
        if (e.target.closest("button, input, form")) return;
        select({ type: "item", id: i.id });
        if (SETTINGS["board.click"] === "jump" && i.jump) jump({ item: i.id }); else openDrawer();
      },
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
    h("span", { class: "kind" },
      h("span", { class: `st st-${i.run_state ?? "unowned"}`, title: STATUS[i.run_state]?.label ?? i.run_state, "aria-label": STATUS[i.run_state]?.label ?? i.run_state, role: "img" }, STATUS[i.run_state]?.icon ?? "○"),
      i.pinned ? h("span", { class: "kd", title: "pinned", "aria-label": "pinned", role: "img" }, "📌") : i.kind !== "task" && i.kind !== "needs-you" ? h("span", { class: "kd", title: KIND_LABEL[i.kind] ?? i.kind, "aria-label": KIND_LABEL[i.kind] ?? i.kind, role: "img" }, KIND[i.kind] ?? "") : null),
    h("div", { class: "title" }, i.title),
    h("span", { class: "acts" },
      h("button", { "data-op": "item.pin", class: i.pinned ? "on" : "", title: i.pinned ? "Unpin" : "Pin", onclick: () => op("item.pin", { id: i.id, on: !i.pinned }) }, "pin"),
      h("button", { "data-op": "item.done", title: "Mark done", onclick: () => confirmed("done", `Mark done: ${i.title}?`) && op("item.done", { id: i.id, on: true }) }, "done"),
      h("button", { "data-op": "ui:menu", class: "more-btn", title: "More", "aria-label": "More actions", "aria-haspopup": "menu", onclick: (e) => { e.stopPropagation(); rowMenu(e.currentTarget, i); } }, "⋯"),
    ),
    brief ? h("div", { class: "brief", title: brief }, brief) : null,
    h("div", { class: "foot" },
    h("div", { class: "pills" },
      h("span", { class: "tagpills" }, orderTags(i.tags ?? []).filter((t) => t !== hideTag).map((t) => tagChip(t, (e) => { e.stopPropagation(); addTagFilter(t); }))),
      ...statePills(i)),
    h("span", { class: "cta" },
      i.open ? h("button", { "data-op": "open", class: "big open", title: `Click: ${i.jump}`, "aria-label": i.open, onclick: () => jump({ item: i.id }) }, h("span", { class: "ic" }, "↗"), h("span", { class: "lbl" }, i.open)) : h("span", { class: "slot", title: "no pane for this item" }),
      h("button", { "data-op": "prompt", class: "big", title: "Copy a self-contained prompt about this item", "aria-label": "Copy prompt", onclick: () => copyPrompt(i.id) }, h("span", { class: "ic" }, "📋"), h("span", { class: "lbl" }, " Copy prompt")),
      h("button", { "data-op": "ask-master", class: "big", title: "Paste this prompt into the master pane's composer (you press Enter)", "aria-label": "Ask master", onclick: () => askMaster(i.id) }, h("span", { class: "ic" }, "✉"), h("span", { class: "lbl" }, " Ask master")),
    ),
    ),
  );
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
  // is:done brings this table's recently finished items back into view.
  const wantDone = /(^|\s)is:[\w,]*\bdone\b/.test(FILTER);
  const pool = wantDone ? [...t.items, ...(S?.done ?? []).filter((d) => d.table_id === t.id).map((d) => ({ ...d, run_state: "done", tags: d.tags ?? [] }))] : t.items;
  const shown = sorted(keep ? pool.filter((i) => keep(i, t)) : pool);
  const collapsed = keep && !shown.length;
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
    h("span", { class: "count" }, keep ? `${shown.length} of ${t.items.length} match` : `${t.items.length} item${t.items.length === 1 ? "" : "s"}`),
    needs ? h("span", { class: "badge" }, `${needs} need${needs === 1 ? "s" : ""} you`) : null,
    running ? h("button", { "data-op": "focus", class: "badge run", title: "show only running items", onclick: () => addFilterToken("is:running") }, `▶ ${running} running`) : null,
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
          tag ? tagChip(tag, () => addTagFilter(tag)) : h("span", { class: "muted" }, "untagged"),
          tag ? h("button", { "data-op": "view.url", class: "popout", title: `Open #${tag} in a new window`, "aria-label": `Pop out tag ${tag}`, onclick: () => popOut(viewUrl({ f: `${FILTER} tag:${tag}`.trim(), table: "" })) }, "↗") : null,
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
    isInbox ? null : dropZone(h("div", { class: "pane-col" }, t.panes.length ? t.panes.map(paneChip) : h("span", { class: "muted" }, "no panes")), null, (pane) => op("pane.tag", { pane, table: t.name })),
  );
  return dropZone(h("div", { class: `table${collapsed ? " collapsed" : ""}` }, head, collapsed ? null : body), (id) => op("item.move", { id, table: t.name }), null);
}

// One compact compute chip: the host that most needs a look (an alert, else the busiest), details in
// the tooltip, click opens the Compute page.

function render(s) {
  if (!S && s.prefs) {
    const q = new URLSearchParams(location.search);
    if (!q.has("group") && s.prefs.group_by === "tag") GROUP = "tag";
    if (!q.has("f") && s.prefs.default_filter) { FILTER = s.prefs.default_filter; keep = BoardSearch.itemFilter(FILTER); }
    globalThis.TagFilter?.applyDefault(s.prefs);
    globalThis.TagFilter?.renderBar(); // the first state brings the known tags
  }
  const first = !S;
  S = s;
  if (ITEM_PAGE && drawerFor !== ITEM_PAGE && typeof renderDrawer === "function") loadItemPage();
  if (sortKey() === "tokens" && !TOKENS) loadTokens();
  renderFilterBar();
  document.documentElement.dataset.scope = SCOPE ? "table" : "";
  const focusTables = SCOPE ? [...s.focus, ...s.parked, s.inbox].filter((t) => t.name === SCOPE) : s.focus;
  if (viewKey() === "columns" && GROUP === "tag") document.getElementById("focus").replaceChildren(...tagColumns(focusTables));
  else document.getElementById("focus").replaceChildren(...focusTables.map((t) => tableCard(t, s.focus.indexOf(t) + 1, t === s.inbox)));
  document.getElementById("parked").replaceChildren(...s.parked.map((t) =>
    dropZone(h("div", { class: "ptable", "data-parked": t.name, title: t.items.map((i) => i.title).join("\n") },
      h("span", { class: "tname" }, t.name),
      h("span", { class: "count" }, `${t.items.length} items${t.panes.length ? ` · ${t.panes.map((p) => p.name).join(", ")}` : ""}`),
      h("button", { "data-op": "table.unpark", onclick: () => op("table.unpark", { name: t.name }) }, "unpark")),
    (id) => op("item.move", { id, table: t.name }), (pane) => op("pane.tag", { pane, table: t.name }))));
  document.getElementById("parked-sect").classList.toggle("empty", !s.parked.length);
  document.getElementById("inbox").replaceChildren(tableCard(s.inbox, 0, true));
  document.getElementById("untagged").replaceChildren(...(s.untagged.length ? s.untagged.map(paneChip) : [h("span", { class: "muted" }, "all panes tagged")]));
  stampUpdated();
  S = s;
  buildNav();
  applySel(false);
  if (drawerOpen() && drawerFor != null) loadDrawer(drawerFor);
  clampPills();
  if (first) applyView();
}

async function refresh(force) {
  if (!force && (dragging || document.activeElement?.tagName === "INPUT")) return;
  try {
    const s = await (await fetch("/api/state")).json();
    const mine = document.querySelector('meta[name="build"]')?.content;
    if (s.build && mine && s.build !== mine) return location.reload(); // the server has newer code
    const key = JSON.stringify(s);
    if (key !== last || force) { last = key; render(s); }
  } catch { const c = document.getElementById("clock"); c.textContent = "○ offline"; c.title = "The board can't reach its server; it retries on its own."; }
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
  if (!q.has("f") && SETTINGS["board.default_filter"]) FILTER = SETTINGS["board.default_filter"];
  if (!q.has("group") && SETTINGS["board.group_by"]) GROUP = SETTINGS["board.group_by"] === "tag" ? "tag" : "none";
  setFilter(FILTER, false);
  refresh(true);
  setPoll(SETTINGS["board.poll_ms"]);
  startLive();
});
document.addEventListener("settingschange", () => { if (pollTimer) setPoll(SETTINGS["board.poll_ms"]); });

// ---- filter bar ----
function renderFilterBar() {
  const bar = document.getElementById("filterbar");
  const { f } = BoardSearch.parseQuery(FILTER);
  const groups = f.tags ?? [];
  const single = groups.every((g) => g.length === 1);
  const anyMode = groups.length === 1 && groups[0].length > 1;
  const active = groups.flat();
  const drop = dropTagFilter;
  const setMode = (any) => {
    const other = FILTER.split(/\s+/).filter((tok) => !/^tag:/i.test(tok));
    setFilter([...other, ...(any ? [`tag:${active.join(",")}`] : active.map((t) => `tag:${t}`))].join(" "));
  };
  const input = h("input", { "data-op": "focus", id: "filter-input", value: FILTER, placeholder: "filter: tag:a tag:b · tag:a,b · -tag:x · is:needs · pane:<name> · words", "aria-label": "Filter the board",
    onkeydown: (e) => { if (e.key === "Enter") { setFilter(e.target.value); e.target.blur(); } } });
  bar.replaceChildren(...[
    h("div", { class: "frow" },
      input,
      h("button", { "data-op": "tag.list", class: "big", title: "pick a tag to filter by (every tag, with counts)", onclick: (e) => openFilterTagMenu(e.currentTarget) }, "+ tag"),
      h("button", { "data-op": "tag.list", class: "big", title: "all tags: rename, merge, colour (g)", onclick: () => openTagManager() }, "# Tags"),
      active.length > 1 && (single || anyMode) ? h("span", { class: "mode" },
        h("button", { "data-op": "focus", class: anyMode ? "" : "on", title: "items with all of these tags", onclick: () => setMode(false) }, "all"),
        h("button", { "data-op": "focus", class: anyMode ? "on" : "", title: "items with any of these tags", onclick: () => setMode(true) }, "any")) : null,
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
        h("button", { "data-op": "focus", class: DESC ? "on" : "", title: "reverse", "aria-label": "Reverse sort", onclick: () => setSort(sortKey(), !DESC) }, DESC ? "↑" : "↓")),
      FILTER ? h("button", { "data-op": "focus", class: "big", onclick: () => setFilter("") }, "✕ clear") : null),
    statusRow(f),
    // Positive tags show once, in the tag row under the nav (TagFilter); only exclusions show here.
    f.notTags?.length ? h("div", { class: "frow chips" },
      ...(f.notTags ?? []).map((t) => h("span", { class: "tag not" }, `-#${t}`))) : null,
  ].filter(Boolean));
}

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
  denied: { icon: "⛔", label: "denied: tool calls refused recently (see Needs You)" },
  idle: { icon: "●", label: "idle: finished its turn" },
  paused: { icon: "⏸", label: "paused: idle, and its table is parked" },
  exited: { icon: "⏏", label: "exited: no Claude session" },
  limited: { icon: "⌛", label: "limited: hit a usage limit" },
};
let PF = new URLSearchParams(location.search).get("pf") ?? ""; // pane-state filter, pstate grammar values: "waiting,denied"
function setPaneFilter(v) {
  PF = PF === v ? "" : v;
  const u = new URL(location.href);
  if (PF) u.searchParams.set("pf", PF); else u.searchParams.delete("pf");
  history.replaceState(history.state, "", u);
  panesLast = "";
  refreshPanes();
}
function pstateIcons(states, denied) {
  return h("span", { class: "pstates" }, (states ?? []).map((st) => h("span", { class: `ps ps-${st}`, title: PSTATE[st]?.label ?? st, "aria-label": PSTATE[st]?.label ?? st, role: "img" }, `${PSTATE[st]?.icon ?? "·"}${st === "denied" && denied ? denied : ""}`)));
}
/** Chips "Moving N · Waiting N · …" that toggle the Panes filter; used on the board and the Compute page. */
function paneStateBar(counts, onPick = setPaneFilter) {
  return h("div", { class: "psbar", role: "group", "aria-label": "Filter panes by state" },
    ...Object.keys(PSTATE).filter((k) => counts?.[k]).map((k) => h("button", { "data-op": "panes", class: `pschip ps-${k}${PF.split(",").includes(k) ? " on" : ""}`, "aria-pressed": String(PF.split(",").includes(k)), title: PSTATE[k].label, onclick: () => onPick(k) },
      `${PSTATE[k].icon} ${k[0].toUpperCase() + k.slice(1)} ${counts[k]}`)));
}
globalThis.paneStateBar = paneStateBar;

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
  const key = JSON.stringify(j.panes) + PF;
  if (key === panesLast) return;
  panesLast = key;
  const counts = {};
  for (const p of j.panes) for (const st of p.states ?? []) counts[st] = (counts[st] ?? 0) + 1;
  const keep = PF ? (p) => PF.split(",").some((st) => (p.states ?? []).includes(st)) : () => true;
  document.getElementById("panes-states")?.replaceChildren(paneStateBar(counts));
  const order = { waiting: 0, busy: 1, shell: 2, idle: 3 };
  const rows = [...j.panes].filter(keep).sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || (b.context ?? 0) - (a.context ?? 0));
  document.getElementById("panes").replaceChildren(h("table", { class: "ptbl" },
    h("tr", {}, ...["", "Pane", "States", "Since", "Table", "Tags", "Context", ""].map((t) => h("th", {}, t))),
    ...rows.map((p) => h("tr", {},
      h("td", {}, h("span", { class: `dot ${p.state}` })),
      h("td", { class: "pn", title: `${p.name} · ${p.workspace}` }, p.name),
      h("td", {}, pstateIcons(p.states, p.denied)),
      h("td", { class: "muted num" }, ago2(p.since)),
      h("td", { class: "muted" }, p.table ?? "–"),
      h("td", {}, h("span", { class: "tags" }, p.tags.map((t) => tagChip(t, () => addTagFilter(t))))),
      h("td", { class: `num${p.context > 400000 ? " hot" : ""}`, title: p.context_at ? `as of ${new Date(p.context_at * 1000).toLocaleTimeString()}` : "" }, fmtK(p.context)),
      h("td", {}, h("button", { "data-op": "open", class: "big open", onclick: () => jump({ pane: p.name }) }, "Open"))))));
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
    item("Mark done", "item.done", () => confirmed("done", `Mark done: ${i.title}?`) && op("item.done", { id: i.id, on: true })),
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
  const items = tables.flatMap((t) => sorted(keep ? t.items.filter((i) => keep(i, t)) : t.items).map((i) => ({ i, t })));
  const groups = tagGroups(items.map((x) => x.i));
  const tableOf = new Map(items.map((x) => [x.i.id, x.t.name]));
  return groups.map(({ tag, rows }) => {
    const col = h("div", { class: "table tagcol", "data-tag": tag },
      h("div", { class: "thead" },
        tag ? tagChip(tag, () => addTagFilter(tag)) : h("span", { class: "muted" }, "untagged"),
        h("span", { class: "count" }, String(rows.length)),
        tag ? h("button", { "data-op": "view.url", class: "popout", title: `Open #${tag} in a new window`, "aria-label": `Pop out tag ${tag}`, onclick: () => popOut(viewUrl({ f: `${FILTER} tag:${tag}`.trim(), table: "" })) }, "↗") : null),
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
  fetch(`/api/detail?item=${ITEM_PAGE}`).then((r) => r.json()).then(renderDrawer).catch(() => setTimeout(loadItemPage, 1000));
}

// ---- status chips: filter the visible tables by item status (is:a,b = any), with live counts; the
// owner pane's state (ostate:) is a small select in the same row. ----
const STATUS_CHIPS = ["running", "queued", "blocked", "needs", "unowned", "done"];
function statusRow(f) {
  const tables = SCOPE ? [...(S?.focus ?? []), ...(S?.parked ?? []), S?.inbox].filter((t) => t?.name === SCOPE) : [...(S?.focus ?? []), S?.inbox].filter(Boolean);
  // Counts honour every other filter (tags, words, ostate), so each chip says how many it would show.
  const others = FILTER.split(/\s+/).filter((tok) => tok && !/^is:/i.test(tok)).join(" ");
  const keepOthers = others ? BoardSearch.itemFilter(others) : () => true;
  const counts = Object.fromEntries(STATUS_CHIPS.map((k) => [k, 0]));
  for (const t of tables) {
    for (const i of t.items) if (keepOthers(i, t)) { counts[i.run_state] = (counts[i.run_state] ?? 0) + 1; if (i.needs_you && i.run_state !== "needs") counts.needs++; }
    counts.done += (S?.done ?? []).filter((d) => d.table_id === t.id && keepOthers({ ...d, tags: d.tags ?? [] }, t)).length;
  }
  const isTok = FILTER.split(/\s+/).find((tok) => /^is:/i.test(tok) && tok.slice(3).split(",").some((v) => STATUS_CHIPS.includes(v)));
  const on = new Set(isTok ? isTok.slice(3).split(",") : []);
  const toggle = (k) => {
    on.has(k) ? on.delete(k) : on.add(k);
    const rest = FILTER.split(/\s+/).filter((tok) => tok && tok !== isTok);
    setFilter([...rest, on.size ? `is:${[...on].join(",")}` : ""].join(" "));
  };
  const ostate = /(^|\s)ostate:([\w,]+)/.exec(FILTER)?.[2] ?? "";
  const setOstate = (v) => {
    const rest = FILTER.split(/\s+/).filter((tok) => tok && !/^ostate:/.test(tok));
    setFilter([...rest, v ? `ostate:${v}` : ""].join(" "));
  };
  return h("div", { class: "frow statusrow", role: "group", "aria-label": "Filter items by status" },
    h("span", { class: "mlabel muted" }, "status"),
    ...STATUS_CHIPS.map((k) => h("button", { "data-op": "focus", class: `schip st-${k}${on.has(k) ? " on" : ""}`, "aria-pressed": String(on.has(k)), title: `${STATUS[k]?.label ?? k} · is:${k}`, onclick: () => toggle(k) },
      h("span", { "aria-hidden": "true" }, STATUS[k]?.icon ?? ""), ` ${k === "needs" ? "needs you" : k} `, h("b", {}, String(counts[k] ?? 0)))),
    h("label", { class: "ostate", title: "only items whose owner pane is in this state (ostate:)" },
      h("span", { class: "mlabel muted" }, "pane state"),
      h("select", { "data-op": "focus", "aria-label": "Owner pane state", onchange: (e) => setOstate(e.target.value) },
        h("option", { value: "" }, "any"),
        ...Object.keys(PSTATE).map((k) => h("option", { value: k, ...(ostate === k ? { selected: true } : {}) }, `${PSTATE[k].icon} ${k}`)))));
}
