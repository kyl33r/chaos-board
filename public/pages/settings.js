// Settings page (gear, or ","): every setting in the settings table, grouped in sections with a
// left sub-nav. Every write goes through /api/op → settings.set (actor + event); the server's
// validation message shows inline under the field. Uses h(), op(), toast(), SETTINGS and
// PageState (public/uistate.js), Keymap (keymap.js) and Themes (themes.js).
(() => {
const Q = { quiet: true, refresh: false };
const SECTIONS = [
  ["keys", "Keyboard shortcuts"], ["appearance", "Appearance"], ["window", "Window"], ["help", "Help"], ["board", "Board behaviour"], ["integrations", "Integrations"],
  ["agents", "Agents"], ["cleanup", "Cleanup"], ["data", "Data"], ["misc", "Misc"], ["about", "About"],
];
let root = null, meta = [], about = null, actors = [], backups = { dir: "", backups: [] }, cleanup = null;
let recording = null; // action id while waiting for a keypress
let unlistenGame = null;
let importText = null, importDiff = null;

const bytes = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const when = (t) => (t ? new Date(t * 1000).toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const show = (v) => (v === null || v === undefined ? "none" : typeof v === "string" ? (v === "" ? "empty" : v) : JSON.stringify(v));

async function load() {
  const [l, a, ac, b, c] = await Promise.all([op("settings.list", {}, Q), op("about", {}, Q), op("actors.list", {}, Q), op("backup.list", {}, Q), op("cleanup", {}, Q)]);
  meta = l.ok ? l.result.settings : [];
  about = a.ok ? a.result : null;
  actors = ac.ok ? ac.result.actors : [];
  if (b.ok) backups = b.result;
  if (c.ok) cleanup = c.result;
  if (root) render();
}

// ---- one field, rendered from the schema (settings.list) ----
function field(key, o = {}) {
  const s = meta.find((x) => x.key === key);
  if (!s) return null;
  const id = `set-${key.replace(/\W/g, "-")}`;
  const err = h("div", { class: "serr", role: "alert", id: `${id}-err` });
  const note = h("span", { class: "sok" });
  const resetBtn = h("button", { "data-op": "settings.reset", class: "big", type: "button", title: `Reset to default (${show(s.default)})` }, "Reset");
  let input;
  const fail = (msg) => { err.textContent = msg; input.setAttribute("aria-invalid", "true"); note.textContent = ""; };
  const mark = () => {
    resetBtn.hidden = !!s.is_default;
    const age = s.updated_at ? Math.floor((Date.now() / 1000 - s.updated_at) / 86400) : null;
    note.textContent = s.is_default ? "default" : `${s.updated_by ? `set by ${s.updated_by}` : "set"}${age != null ? ` ${age ? `${age} d ago` : "today"}` : ""}`;
    if (s.warn) { err.textContent = s.warn; input?.setAttribute("aria-invalid", "true"); }
  };
  const save = async (value) => {
    err.textContent = "";
    const r = await PageState.set(key, value, Q);
    if (!r.ok) return fail(r.error);
    input.removeAttribute("aria-invalid");
    s.value = SETTINGS[key];
    s.is_default = JSON.stringify(s.value) === JSON.stringify(s.default);
    s.updated_by = "ui";
    mark();
    if (!s.is_default) note.textContent = "saved";
    sync();
    o.after?.();
  };
  const sync = () => {
    const v = s.value;
    if (s.kind === "bool") input.checked = !!v;
    else if (["record", "lines", "command?"].includes(s.kind)) input.value = v === null ? "null" : JSON.stringify(v, null, 2);
    else if (s.kind === "string[]") input.value = (v ?? []).join(", ");
    else input.value = v ?? "";
  };
  if (s.kind === "bool") input = h("input", { "data-op": "settings.set", type: "checkbox", id, onchange: (e) => save(e.target.checked) });
  else if (s.kind === "enum") input = h("select", { "data-op": "settings.set", id, onchange: (e) => save(e.target.value) }, s.values.map((v) => h("option", { value: v }, v)));
  else if (s.kind === "int") input = h("input", { "data-op": "settings.set", type: "number", id, min: s.min, max: s.max, step: 1, inputmode: "numeric", onchange: (e) => save(e.target.value) });
  else if (s.kind === "string[]") input = h("input", { "data-op": "settings.set", id, placeholder: "comma-separated", onchange: (e) => save(e.target.value.split(",").map((x) => x.trim()).filter(Boolean)) });
  else if (["record", "lines", "command?"].includes(s.kind)) {
    input = h("textarea", { "data-op": "settings.set", id, rows: 3, spellcheck: "false", onchange: (e) => {
      let v;
      try { v = JSON.parse(e.target.value || "null"); } catch (x) { return fail(`${key}: not valid JSON (${x.message})`); }
      save(v);
    } });
  } else input = h("input", { "data-op": "settings.set", id, placeholder: s.kind === "string?" ? "none" : "", onchange: (e) => save(e.target.value.trim()) });
  input.setAttribute("aria-describedby", `${id}-help ${id}-err`);
  resetBtn.addEventListener("click", async () => {
    err.textContent = "";
    const r = await PageState.reset(key, Q);
    if (!r.ok) return fail(r.error);
    s.value = s.default; s.is_default = true;
    sync(); mark(); input.removeAttribute("aria-invalid");
    o.after?.();
  });
  sync(); mark();
  const bounds = s.min !== undefined ? ` · ${s.min}–${s.max}` : "";
  return h("div", { class: `sfield${s.kind === "bool" ? " sbool" : ""}`, "data-key": key },
    h("label", { for: id, class: "slabel" }, o.label ?? key, s.display ? h("span", { class: "spref", title: "Display-only: agents leave it alone unless asked" }, "owner's preference") : null),
    h("div", { class: "sctl" }, input, resetBtn, note),
    h("div", { class: "shelp muted", id: `${id}-help` }, h("code", {}, key), ` · ${s.help}${bounds} · default ${show(s.default)}`),
    err);
}

/** board.confirm as three checkboxes (done, park, delete). */
function confirmField() {
  const key = "board.confirm";
  const s = meta.find((x) => x.key === key);
  if (!s) return null;
  const err = h("div", { class: "serr", role: "alert" });
  const boxes = ["done", "park", "delete"].map((a) => h("label", { class: "sinline" },
    h("input", { "data-op": "settings.set", type: "checkbox", value: a, checked: (s.value ?? []).includes(a), onchange: async () => {
      const v = boxes.map((b) => b.querySelector("input")).filter((x) => x.checked).map((x) => x.value);
      err.textContent = "";
      const r = await PageState.set(key, v, Q);
      if (!r.ok) err.textContent = r.error; else s.value = v;
    } }), ` ${a}`));
  return h("div", { class: "sfield", "data-key": key },
    h("span", { class: "slabel" }, "Ask before"),
    h("div", { class: "sctl" }, ...boxes),
    h("div", { class: "shelp muted" }, h("code", {}, key), ` · ${s.help}`),
    err);
}

// ---- keyboard shortcuts ----
const overrides = () => SETTINGS["ui.keymap"] ?? {};
let keysErr = null;

async function saveKeymap(next) {
  keysErr.textContent = "";
  const r = await PageState.set("ui.keymap", next, Q);
  if (!r.ok) keysErr.textContent = r.error;
  renderKeys();
}

function onRecord(e) {
  if (!recording) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const k = Keymap.keyOf(e);
  if (!k) return; // a lone modifier: keep waiting
  const action = recording;
  recording = null;
  if (k === "Escape") return renderKeys();
  const r = Keymap.rebind(overrides(), action, k);
  if (!r.ok) { renderKeys(); keysErr.textContent = r.error; return; }
  saveKeymap(r.overrides);
}
addEventListener("keydown", onRecord, true);

function keysSection() {
  keysErr = h("div", { class: "serr", role: "alert" });
  const box = h("div", { class: "skeys" });
  const sec = h("div", {},
    h("p", { class: "muted" }, "One keymap drives every shortcut and the ? overlay. Click a key, then press the new one (Esc cancels). ",
      h("span", { class: "spref" }, "owner's preference")),
    h("div", { class: "srow" }, h("span", { class: "muted" }, "Presets"),
      ...Object.entries(Keymap.PRESETS).map(([id, p]) => h("button", { "data-op": "settings.set", class: "big", type: "button", "data-preset": id, onclick: () => saveKeymap(Keymap.normalize(p.overrides)) }, p.name)),
      h("button", { "data-op": "settings.reset", class: "big", type: "button", onclick: async () => { keysErr.textContent = ""; const r = await PageState.reset("ui.keymap", Q); if (!r.ok) keysErr.textContent = r.error; renderKeys(); } }, "Reset all"),
      h("button", { "data-op": "settings.reset", class: "big", type: "button", title: "both layouts back to the built-in order; the number keys follow", onclick: async () => { const r = await PageState.reset("ui.nav_order", Q); if (!r.ok) { keysErr.textContent = r.error; return; } renderKeys(); } }, "Reset page order")),
    h("p", { class: "muted small", id: "nav-order-rule" }, "Drag the tabs to reorder them. The top bar and the sidebar each keep their own order: in the top bar any tab goes anywhere in the one row; in the sidebar a page moves within its section, and a section moves by its heading. Until you drag a tab in the top bar, it follows the sidebar's order. Reset page order puts both back."),
    keysErr, box);
  return sec;
}

function renderKeys() {
  const box = root?.querySelector(".skeys");
  if (!box) return;
  const ov = overrides();
  const map = Keymap.resolve(ov);
  for (const b of root.querySelectorAll("[data-preset]")) b.classList.toggle("on", JSON.stringify(Keymap.normalize(Keymap.PRESETS[b.dataset.preset].overrides)) === JSON.stringify(Keymap.normalize(ov)));
  const groups = [...new Set(Keymap.ACTIONS.map((a) => a.group))];
  box.replaceChildren(...groups.map((g) => h("table", { class: "ktbl" },
    h("caption", {}, g === "Go to" ? `Go to (after ${Keymap.display(map["go.mode"] ?? "") || "the go key"})` : g),
    ...Keymap.ACTIONS.filter((a) => a.group === g).map((a) => {
      const custom = Object.prototype.hasOwnProperty.call(ov, a.id);
      const rec = recording === a.id;
      return h("tr", { class: custom ? "custom" : "" },
        h("td", { class: "klabel" }, a.label),
        h("td", {}, h("button", { "data-op": "settings.set", class: `kbind${rec ? " rec" : ""}`, type: "button", "aria-label": `${a.label}: ${map[a.id] ? Keymap.display(map[a.id]) : "unbound"}. Click to rebind`,
          onclick: () => { recording = rec ? null : a.id; keysErr.textContent = ""; renderKeys(); } },
          rec ? "press a key… (Esc cancels)" : map[a.id] ? h("kbd", {}, Keymap.display(map[a.id])) : h("span", { class: "muted" }, "unbound"))),
        h("td", { class: "kacts" },
          custom ? h("button", { "data-op": "settings.set", type: "button", title: `default: ${Keymap.display(Keymap.DEFAULTS[a.id])}`, onclick: () => {
            const r = Keymap.reset(ov, a.id);
            if (!r.ok) { keysErr.textContent = r.error; return; }
            saveKeymap(r.overrides);
          } }, "reset") : null,
          map[a.id] ? h("button", { "data-op": "settings.set", type: "button", title: "remove this key", onclick: () => saveKeymap(Keymap.rebind(ov, a.id, Keymap.NONE).overrides) }, "unbind") : null));
    }))));
}

// ---- appearance ----
function themeChoices() {
  const box = h("div", { class: "sthemes", role: "radiogroup", "aria-label": "Theme" });
  const paint = () => box.replaceChildren(...Themes.CHOICES.map((t) => {
    const on = Themes.current() === t.id;
    return h("button", { "data-op": "settings.set", type: "button", class: `topt${on ? " on" : ""}`, role: "radio", "aria-checked": String(on), onclick: async () => {
      const r = await PageState.set("ui.theme", t.id, Q);
      if (!r.ok) toast(r.error);
    } }, typeof ThemeSwatch === "function" ? ThemeSwatch(t) : null, t.name);
  }));
  paint();
  document.addEventListener("themechange", () => { if (box.isConnected) paint(); });
  return h("div", { class: "sfield" }, h("span", { class: "slabel" }, "Theme", h("span", { class: "spref" }, "owner's preference")),
    box, h("div", { class: "shelp muted" }, h("code", {}, "ui.theme"), " · same list as the ◐ picker in the header; ", h("code", {}, Keymap.display(Keymap.keyFor("theme.cycle")) ?? ""), " cycles"));
}

// ---- data ----
function backupsBlock() {
  const err = h("div", { class: "serr", role: "alert" });
  const list = backups.backups.length
    ? h("table", { class: "stbl" }, h("tr", {}, h("th", {}, "Backup"), h("th", {}, "Size"), h("th", {}, "Taken"), h("th", {}, "")),
        ...backups.backups.map((b) => h("tr", {}, h("td", {}, h("code", {}, b.name)), h("td", { class: "num" }, bytes(b.size)), h("td", {}, when(b.at)),
          h("td", {}, h("button", { "data-op": "backup.restore", class: "big", type: "button", onclick: async () => {
            if (!confirm(`Replace the whole board with ${b.name}? A safety backup is taken first.`)) return;
            const r = await op("backup.restore", { name: b.name, confirm: true }, Q);
            if (!r.ok) { err.textContent = r.error; return; }
            toast(`restored ${b.name} · safety backup ${r.result.safety_backup}`);
            await loadSettings();
            await refresh(true);
            load();
          } }, "Restore")))))
    : h("p", { class: "muted" }, "No backups yet.");
  return h("div", { class: "sblock" },
    h("h3", {}, "Backups"),
    h("p", { class: "muted" }, "Folder: ", h("code", {}, backups.dir || "—"), " (setting data.backup_dir below)"),
    h("div", { class: "srow" }, h("button", { "data-op": "backup.create", class: "big", type: "button", onclick: async () => {
      const r = await op("backup.create", {}, Q);
      if (!r.ok) { err.textContent = r.error; return; }
      toast(`backup ${r.result.backup.name}`);
      load();
    } }, "Back up now")),
    err, list);
}

function exportImportBlock() {
  const err = h("div", { class: "serr", role: "alert" });
  const out = h("div", { class: "sdiff" });
  const showDiff = (d, applied) => {
    const rows = [
      ...d.tables.map((x) => [`table ${x.name}`, x.action, x.changes?.join(", ")]),
      ...d.tags.map((x) => [`tag ${x.name}`, x.action, x.changes?.join(", ")]),
      ...d.items.map((x) => [`item ${x.ref}`, x.action, x.changes?.join(", ")]),
      ...d.settings.map((x) => [`setting ${x.key}`, x.action, `${show(x.from)} → ${show(x.to)}`]),
    ];
    out.replaceChildren(
      h("p", {}, applied ? "Imported: " : "Dry run: ", `${rows.length} change${rows.length === 1 ? "" : "s"}, ${d.unchanged} unchanged${d.errors.length ? `, ${d.errors.length} problem${d.errors.length === 1 ? "" : "s"}` : ""}.`),
      d.errors.length ? h("ul", { class: "serr" }, d.errors.map((e) => h("li", {}, e))) : null,
      rows.length ? h("table", { class: "stbl" }, rows.map(([what, act, ch]) => h("tr", {}, h("td", {}, what), h("td", {}, act), h("td", { class: "muted" }, ch ?? "")))) : null,
      !applied && rows.length && !d.errors.length ? h("button", { "data-op": "import.json", class: "big", type: "button", onclick: async () => {
        const r = await op("import.json", { data: importText, apply: true }, Q);
        if (!r.ok) { err.textContent = r.error; return; }
        showDiff(r.result, true);
        await loadSettings();
        await refresh(true);
      } }, `Apply ${rows.length} change${rows.length === 1 ? "" : "s"}`) : null);
  };
  const file = h("input", { "data-op": "import.json", type: "file", accept: "application/json,.json", "aria-label": "Import a JSON export", onchange: async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    err.textContent = "";
    importText = await f.text();
    const r = await op("import.json", { data: importText }, Q);
    if (!r.ok) { err.textContent = r.error; out.replaceChildren(); return; }
    importDiff = r.result;
    showDiff(importDiff, false);
  } });
  return h("div", { class: "sblock" },
    h("h3", {}, "Export and import"),
    h("p", { class: "muted" }, "JSON with tables, tags, items and changed settings. Import upserts tables and tags by name, items by key (else table and title), settings by key. It shows a dry run first."),
    h("div", { class: "srow" },
      h("button", { "data-op": "export", class: "big", type: "button", onclick: async () => {
        const r = await op("export", {}, Q);
        if (!r.ok) { err.textContent = r.error; return; }
        const a = h("a", { "data-op": "export", href: URL.createObjectURL(new Blob([JSON.stringify(r.result, null, 2)], { type: "application/json" })), download: `${r.result.format}-${r.result.exported_at.slice(0, 10)}.json` });
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      } }, "Export JSON"),
      h("label", { class: "big sfile" }, "Import JSON… ", file)),
    err, out);
}

function resetAllBlock() {
  const err = h("div", { class: "serr", role: "alert" });
  return h("div", { class: "sblock" },
    h("h3", {}, "Reset settings"),
    h("p", { class: "muted" }, "Every setting back to its default (items, tables and tags stay)."),
    h("button", { "data-op": "settings.reset", class: "big danger", type: "button", onclick: async () => {
      if (!confirm("Reset every setting to its default?")) return;
      const r = await op("settings.reset", {}, Q);
      if (!r.ok) { err.textContent = r.error; return; }
      toast(`reset ${r.result.reset.length} setting${r.result.reset.length === 1 ? "" : "s"}`);
      await loadSettings();
      load();
    } }, "Reset all settings"), err);
}

// ---- page ----
// Cleanup (/api/cleanup): agents' requests only the owner applies, each with its exact line, and the disk.
const gbs = (b) => (b == null ? "?" : `${(b / 2 ** 30).toFixed(0)} GB`);
function cleanupSection() {
  if (!cleanup) return [h("p", { class: "muted" }, "Loading…")];
  const copy = (t) => h("button", { "data-op": "ui:copy-text", class: "big", type: "button", title: "copy the line", onclick: () => navigator.clipboard?.writeText(t).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, "Copy");
  const ago = (t) => { const s = Math.floor(Date.now() / 1000) - t; return s < 5400 ? `${Math.round(s / 60)}m ago` : s < 172800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; };
  return [
    h("h3", {}, "Requests waiting on you"),
    cleanup.pending.length ? h("ul", { class: "scleanup" }, cleanup.pending.map((p) => h("li", {},
      h("div", {}, h("b", {}, p.kind === "storage-clean" ? "Storage clean " : "Close focus "), p.title, h("span", { class: "muted small" }, ` · from ${p.by} · ${ago(p.at)}${p.expired ? " · expired: review it again first" : ""}`)),
      p.reason ? h("div", { class: "muted small" }, p.reason) : null,
      h("div", { class: "row" }, h("code", {}, p.apply), copy(p.apply), h("a", { "data-op": "open", href: p.review }, "Review"))))) : h("p", { class: "muted" }, "None. Agents ask with board storage clean request or board focus close request; the request shows here and on Approvals."),
    h("p", { class: "muted small" }, "Only you can apply these: type the line at a terminal, or use Apply on Approvals."),
    h("h3", {}, "Disk"),
    cleanup.disk.length ? h("ul", { class: "sdisk" }, cleanup.disk.map((d) => h("li", { class: d.level === "ok" ? "" : "cbad" },
      `${d.host}: ${gbs(d.free)} free of ${gbs(d.total)} (${d.free_pct == null ? "?" : Math.round(d.free_pct)}%)`, d.full_in_s ? h("span", { class: "muted small" }, ` · full in about ${Math.round(d.full_in_s / 3600)} h at the current rate`) : null))) : h("p", { class: "muted" }, "no disk reads yet"),
    h("a", { "data-op": "open", href: "/fleet/resources?res=storage" }, "Resources → Storage: volumes, the biggest folders and what to remove →"),
  ];
}

/** Game mode (docs/game.md): on or off, and its sound. The same write as G and the off button by the gear. */
function miscSection() {
  const s = globalThis.Game?.state?.();
  if (!s) return [h("p", { class: "muted" }, "Loading…")];
  const key = Keymap.display(Keymap.keyFor("game.toggle") ?? "") || "none";
  const row = (id, label, checked, disabled, help, onchange) => h("div", { class: "sfield sbool" },
    h("label", { for: id, class: "slabel" }, label),
    h("div", { class: "sctl" }, h("input", { "data-op": "game.set", type: "checkbox", id, checked, disabled, onchange: (e) => onchange(e.target.checked) })),
    h("div", { class: "shelp muted" }, help));
  return [
    row("set-game-on", "Game mode", !!s.on, false, `XP, streaks and confetti for closing items. Key: ${key} from any page; while it is on, the button right of the gear turns it off.`, (on) => Game.setOn(on)),
    row("set-game-sound", "Game sound", !!s.sound, !s.on, "Sounds on the page and bells in the terminal while game mode is on.", (on) => Game.setSound(on)),
  ];
}

function sectionBody(id) {
  const fields = (keys) => keys.map((k) => field(k));
  const keysIn = (prefix) => meta.filter((s) => s.key.startsWith(prefix)).map((s) => s.key);
  switch (id) {
    case "keys": return [keysSection()];
    case "cleanup": return cleanupSection();
    case "misc": return miscSection();
    // What the header used to hold: a new window for a view, and the help overlay, with their keys.
    case "window": return [
      h("p", { class: "muted" }, `Open a page in a window of its own: it stays live with this one. From here it opens the page you were on before Settings. Key: ${Keymap.display(Keymap.keyFor("view.popout") ?? "") || "none"}.`),
      h("button", { "data-op": "view.url", class: "big", type: "button", onclick: () => popOut() }, "Open this view in a new window"),
    ];
    case "help": return [
      h("p", { class: "muted" }, `Every key, the status legend and the filter grammar. Key: ${Keymap.display(Keymap.keyFor("help") ?? "") || "none"} from any page.`),
      h("div", { class: "row" },
        h("button", { "data-op": "ui:help", class: "big", type: "button", onclick: () => document.getElementById("help").classList.add("open") }, "Keyboard shortcuts"),
        h("button", { "data-op": "onboarding.reset", class: "big", type: "button", onclick: () => globalThis.startTour?.() }, "Play the start guide"),
        h("a", { "data-op": "ui:doc-link", class: "big", href: "/AGENTS.md", target: "_blank", rel: "noreferrer" }, "Agent guide (AGENTS.md)")),
    ];
    case "appearance": return [themeChoices(), ...fields(["ui.nav_layout", "ui.nav_labels", "ui.glow", "ui.density", "ui.font_scale", "ui.reduced_motion"])];
    case "board": return [...fields(["board.import_table", "board.group_by", "board.default_filter", "filter.tags", "board.default_sort", "board.click", "approvals.stale_d"]), confirmField(), field("board.poll_ms")];
    case "integrations": return [
      ...fields(["cmux.master_surface", "compute.host_probe", "compute.host_ssh", "compute.probe_ttl_s", ...keysIn("stats."), "voice.needs_limit", "secrets.local_names"]),
      h("div", { class: "sblock" }, h("h3", {}, "MCP server"),
        h("p", { class: "muted" }, "Not registered by default; the CLI is the agent surface. To register it anyway:"),
        h("div", { class: "scopy" }, h("code", {}, about?.mcp_line ?? "—"),
          h("button", { "data-op": "ui:copy-text", class: "big", type: "button", onclick: async () => {
            try { await navigator.clipboard.writeText(about?.mcp_line ?? ""); toast("copied"); } catch { toast("copy failed: select the line instead"); }
          } }, "Copy"))),
    ];
    case "agents": return [
      field("agents.require_reason"),
      h("div", { class: "sblock" }, h("h3", {}, "Who writes"),
        actors.length ? h("table", { class: "stbl" }, h("tr", {}, h("th", {}, "Actor"), h("th", {}, "Last write"), h("th", {}, "Writes")),
          ...actors.map((a) => h("tr", {}, h("td", {}, h("code", {}, a.actor)), h("td", {}, when(a.last_at)), h("td", { class: "num" }, String(a.writes)))))
          : h("p", { class: "muted" }, "No writes yet."),
        h("p", {}, "Rules for agents: ", h("a", { "data-op": "ui:doc-link", href: "/AGENTS.md", target: "_blank", rel: "noreferrer" }, "AGENTS.md"))),
    ];
    case "data": return [
      h("div", { class: "sblock" }, h("h3", {}, "Database"),
        h("dl", { class: "kv" }, h("dt", {}, "File"), h("dd", {}, h("code", {}, about?.db.path ?? "—")), h("dt", {}, "Size"), h("dd", {}, about ? bytes(about.db.size) : "—"))),
      backupsBlock(), exportImportBlock(),
      h("h3", { class: "ssub" }, "Inputs"), ...fields([...keysIn("data."), "import.repo_aliases"]),
      h("h3", { class: "ssub" }, "Server (applies on restart)"), ...fields(keysIn("server.")),
      resetAllBlock(),
    ];
    case "about": return [
      h("dl", { class: "kv" },
        h("dt", {}, "Name"), h("dd", {}, about?.name ?? "—"),
        h("dt", {}, "Tagline"), h("dd", {}, about?.tagline ?? "—"),
        h("dt", {}, "Version"), h("dd", {}, about?.version ?? "—"),
        h("dt", {}, "Build"), h("dd", {}, document.querySelector('meta[name="build"]')?.content ?? "dev")),
      h("h3", { class: "ssub" }, "Themes"),
      about?.themes?.length ? h("table", { class: "stbl" }, h("tr", {}, h("th", {}, "Theme"), h("th", {}, "Kind"), h("th", {}, "Origin")),
        ...about.themes.map((t) => h("tr", {}, h("td", {}, t.name), h("td", {}, t.kind), h("td", {}, t.origin)))) : null,
      h("p", { class: "muted" }, "Ported palettes keep their MIT licence notices in THEMES.md."),
    ];
  }
  return [];
}

function render() {
  const scrollY = root.scrollTop;
  const nav = h("nav", { class: "snav", "aria-label": "Settings sections" },
    SECTIONS.map(([id, title]) => h("a", { "data-op": "ui:section-nav", href: `#set-${id}`, onclick: (e) => { e.preventDefault(); root.querySelector(`#set-${id}`)?.scrollIntoView({ block: "start" }); } }, title)));
  const body = h("div", { class: "sbody" },
    SECTIONS.map(([id, title]) => h("section", { id: `set-${id}`, class: "ssect", "aria-labelledby": `set-${id}-h` }, h("h2", { id: `set-${id}-h` }, title), ...sectionBody(id))));
  root.replaceChildren(h("div", { class: "settings" }, nav, body));
  renderKeys();
  root.scrollTop = scrollY;
}

(globalThis.Pages ??= {}).settings = {
  mount(el) { root = el; if (meta.length) render(); load(); unlistenGame ??= globalThis.Game?.listen?.(onGame) ?? null; },
  unmount() { root = null; recording = null; unlistenGame?.(); unlistenGame = null; },
};
document.addEventListener("settingschange", () => { if (root && !recording) renderKeys(); });
// Game mode changes from G, the off button or another tab: redraw Misc only (the rest keeps its inputs).
function onGame(kind, s) {
  if (kind !== "state" || !root) return;
  const sect = root.querySelector("#set-misc");
  const on = sect?.querySelector("#set-game-on"), snd = sect?.querySelector("#set-game-sound");
  if (!sect || (on && on.checked === !!s.on && snd && snd.checked === !!s.sound && snd.disabled === !s.on)) return;
  sect.replaceChildren(h("h2", { id: "set-misc-h" }, "Misc"), ...miscSection());
}
})();
