// The one keymap: every key binding in the app, as action → key. Defaults live here; the owner's
// overrides come from the `ui.keymap` setting. keys.js and nav.js dispatch through it, the ? overlay
// and the Settings page list it, and settings.ts validates `ui.keymap` with it (loaded by Bun too).
// Key names: the browser's KeyboardEvent.key ("j", "J", "?", "Enter", "ArrowDown"), "Space" for the
// space bar, with Ctrl-, Alt-, Shift- (named keys and modified keys only) and Meta- prefixes in that
// order. "none" unbinds an action.
(() => {
  /** @type {{ id: string, group: string, label: string, key: string, global?: boolean, scope?: "go", page?: string, anchor?: string }[]} */
  const ACTIONS = [
    { id: "page.board", op: "focus", group: "Pages", label: "Board", key: "3", global: true },
    { id: "page.goals", op: "goals", group: "Pages", label: "Goals", key: "2", global: true },
    { id: "page.fleet", op: "fleet", group: "Pages", label: "Fleet: every agent, its item, jobs and last report", key: "5", global: true },
    { id: "page.compute", op: "compute", group: "Pages", label: "Resources", key: "6", global: true },
    { id: "page.jobs", op: "jobs", group: "Pages", label: "Jobs: fleetq jobs and runs across machines", key: "7", global: true },
    { id: "page.stats", op: "stats", group: "Pages", label: "Spend", key: "8", global: true },
    { id: "page.secrets", op: "secret.list", group: "Pages", label: "Secrets", key: "9", global: true },
    { id: "page.approvals", op: "needs", group: "Pages", label: "Approvals: decide, review, the ledger and the grants", key: "1", global: true },
    { id: "page.schedules", op: "schedules", group: "Pages", label: "Schedules", key: "4", global: true },
    { id: "page.map", op: "game.map", group: "Pages", label: "Map: game mode's map, quests and character (game mode on)", key: "M", global: true },
    { id: "scope.pick", op: "projects", group: "Pages", label: "project scope: then 0 all, 1-9 or a project's first letter", key: "P", global: true },
    { id: "page.settings", op: "settings.list", group: "Pages", label: "Settings", key: ",", global: true },
    { id: "nav.up", op: "settings.set", group: "Pages", label: "move this page up (left in the top bar, up in its sidebar section; the number keys follow)", key: "Alt-Shift-ArrowUp", global: true },
    { id: "nav.down", op: "settings.set", group: "Pages", label: "move this page down (right in the top bar, down in its sidebar section; the number keys follow)", key: "Alt-Shift-ArrowDown", global: true },
    { id: "nav.section_up", op: "settings.set", group: "Pages", label: "move this page's sidebar section up", key: "Ctrl-Alt-Shift-ArrowUp", global: true },
    { id: "nav.section_down", op: "settings.set", group: "Pages", label: "move this page's sidebar section down", key: "Ctrl-Alt-Shift-ArrowDown", global: true },
    { id: "nav.toggle", op: "settings.set", group: "Pages", label: "sidebar: icons only, or icons and names", key: "b", global: true },
    { id: "theme.cycle", op: "settings.set", group: "Pages", label: "next theme", key: "T", global: true },
    { id: "game.toggle", op: "game.set", group: "Pages", label: "game mode on / off: XP, streaks and confetti for closing items", key: "G", global: true },
    { id: "jump.palette", op: "ui:jump", group: "Pages", label: "jump to: a group, item or section on this page, or another page (type, ↑ ↓, Enter)", key: "Ctrl-j", global: true },
    { id: "help", op: "ui:help", group: "Pages", label: "this help (also Settings → Help)", key: "?", global: true },
    { id: "view.popout", op: "view.url", group: "Pages", label: "open this view in a new window (also Settings → Window)", key: "W", global: true },
    { id: "close", op: "ui:close", group: "Move", label: "close the drawer or help; clear the filter", key: "Escape", global: true },
    { id: "row.next", op: "ui:select", group: "Move", label: "next row", key: "j" },
    { id: "row.next.alt", op: "ui:select", group: "Move", label: "next row (second key)", key: "ArrowDown" },
    { id: "row.prev", op: "ui:select", group: "Move", label: "previous row", key: "k" },
    { id: "row.prev.alt", op: "ui:select", group: "Move", label: "previous row (second key)", key: "ArrowUp" },
    { id: "table.next", op: "ui:select", group: "Move", label: "next table", key: "J" },
    { id: "table.prev", op: "ui:select", group: "Move", label: "previous table", key: "K" },
    { id: "item.details", op: "show", group: "Move", label: "item details", key: "Enter" },
    { id: "item.open", op: "open", group: "Selected item", label: "open: its pane, doc or PR", key: "o" },
    { id: "item.copy", op: "prompt", group: "Selected item", label: "copy prompt", key: "c" },
    { id: "item.ask", op: "ask-master", group: "Selected item", label: "ask master (pasted, not sent)", key: "a" },
    { id: "item.pin", op: "item.pin", group: "Selected item", label: "pin / unpin", key: "p" },
    { id: "item.tags", op: "item.tag", group: "Selected item", label: "tags: type to add or create", key: "#" },
    { id: "item.done", op: "item.done", group: "Selected item", label: "done", key: "d" },
    { id: "item.move", op: "item.move", group: "Selected item", label: "move to table N (then 1–9)", key: "m" },
    { id: "item.new", op: "item.add", group: "Selected item", label: "new item in this table", key: "n" },
    { id: "item.up", op: "item.move", group: "Selected item", label: "move up (Manual sort)", key: "{" },
    { id: "item.down", op: "item.move", group: "Selected item", label: "move down (Manual sort)", key: "}" },
    { id: "item.top", op: "item.move", group: "Selected item", label: "move to top", key: "Home" },
    { id: "item.bottom", op: "item.move", group: "Selected item", label: "move to bottom", key: "End" },
    { id: "sort.cycle", op: "focus", group: "Tables", label: "cycle the sort", key: "s" },
    { id: "table.rank_up", op: "table.rank", group: "Tables", label: "rank the item's table up", key: "[" },
    { id: "table.rank_down", op: "table.rank", group: "Tables", label: "rank the item's table down", key: "]" },
    { id: "table.park", op: "table.park", group: "Tables", label: "park its table; on a parked table, unpark", key: "z" },
    { id: "table.new", op: "table.new", group: "Tables", label: "new table", key: "t" },
    { id: "view.cycle", op: "view.url", group: "Tables", label: "cycle the view: list, columns, split", key: "v" },
    { id: "drawer.pin", op: "show", group: "Tables", label: "pin the detail drawer (split view)", key: "\\" },
    { id: "board.filter", op: "focus", group: "Tables", label: "filter the board (tag:a tag:b, tag:a,b, -tag:x)", key: "f" },
    { id: "board.customize", op: "layout.save", group: "Tables", label: "customize the Board: drag, resize and hide its cards (again to finish)", key: "e" },
    // Go mode: the go.mode key, then one of these. They live in their own scope, so "g 3" never clashes with the
    // page key 3, and a go key may reuse any single key (public/gomode.js runs them; the which-key hint lists them).
    { id: "go.mode", op: "ui:go", group: "Pages", label: "go mode: then a key below (Groups, Pages); Esc cancels", key: "g", global: true },
    ...[1, 2, 3, 4, 5].map((n) => ({ id: `go.group${n}`, op: "goals", group: "Go to", scope: "go", label: `Focus: task group ${n}`, key: String(n) })),
    { id: "go.approvals", op: "needs", group: "Go to", scope: "go", label: "Approvals", key: "a" },
    { id: "go.decide", op: "needs", group: "Go to", scope: "go", label: "Approvals: Decide lane", key: "d", page: "approvals", anchor: "decide" },
    { id: "go.review", op: "needs", group: "Go to", scope: "go", label: "Approvals: Review lane", key: "v", page: "approvals", anchor: "review" },
    { id: "go.ledger", op: "decisions", group: "Go to", scope: "go", label: "Approvals: Ledger lane", key: "l", page: "approvals", anchor: "ledger" },
    { id: "go.grants", op: "needs", group: "Go to", scope: "go", label: "Approvals: Grants lane", key: "G", page: "approvals", anchor: "grants" },
    { id: "go.goals", op: "goals", group: "Go to", scope: "go", label: "Focus", key: "g" },
    { id: "go.board", op: "focus", group: "Go to", scope: "go", label: "Board", key: "b" },
    { id: "go.schedules", op: "schedules", group: "Go to", scope: "go", label: "Schedules", key: "s" },
    { id: "go.fleet", op: "fleet", group: "Go to", scope: "go", label: "Fleet", key: "f" },
    { id: "go.compute", op: "compute", group: "Go to", scope: "go", label: "Resources", key: "r" },
    { id: "go.jobs", op: "jobs", group: "Go to", scope: "go", label: "Jobs", key: "j" },
    { id: "go.stats", op: "stats", group: "Go to", scope: "go", label: "Spend", key: "$" },
    { id: "go.secrets", op: "secret.list", group: "Go to", scope: "go", label: "Secrets", key: "k" },
    { id: "go.map", op: "game.map", group: "Go to", scope: "go", label: "Map (game mode on)", key: "m" },
    { id: "go.settings", op: "settings.list", group: "Go to", scope: "go", label: "Settings", key: "," },
    { id: "tags.manage", op: "tag.list", group: "Go to", scope: "go", label: "Tags: list, rename, merge, colour", key: "t" },
    { id: "go.project", op: "projects", group: "Go to", scope: "go", label: "Project scope: then 0 all, 1-9 or a project's first letter", key: "p" },
  ];
  /**
   * Pages and sections folded into another, read through when a saved order or keymap names them: Needs and the
   * Ledger are Approvals now (docs/permissions.md, "The Approvals page"). Nothing stored is rewritten.
   */
  const ALIASES = { needs: "approvals", ledger: "approvals" };
  const BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));
  const DEFAULTS = Object.fromEntries(ACTIONS.map((a) => [a.id, a.key]));
  const NONE = "none";

  /** Presets are override maps (the Default preset is no overrides). */
  const PRESETS = {
    default: { name: "Default", overrides: {} },
    vim: {
      name: "Vim-ish",
      overrides: { "item.details": "l", "close": "h", "item.done": "x", "item.copy": "y", "item.new": "i", "table.new": "O", "board.filter": "F" },
    },
    minimal: {
      name: "Minimal",
      overrides: Object.fromEntries(["item.ask", "item.move", "item.new", "table.rank_up", "table.rank_down", "table.park", "table.new", "tags.manage", "theme.cycle", "row.next.alt", "row.prev.alt"].map((id) => [id, NONE])),
    },
  };

  const MOD = /^((?:Ctrl-)?(?:Alt-)?(?:Shift-)?(?:Meta-)?)(.+)$/;
  /** A key name is one printable character, or a named key (Enter, ArrowDown, F2, Space), with optional prefixes. */
  function validKey(k) {
    if (k === NONE) return true;
    if (typeof k !== "string" || !k) return false;
    const m = MOD.exec(k);
    if (!m) return false;
    const base = m[2];
    if ([...base].length === 1) return base.trim() !== "";
    return /^[A-Z][A-Za-z0-9]*$/.test(base);
  }

  /** The key name of a keydown event; null for a lone modifier. */
  function keyOf(e) {
    let k = e.key;
    if (!k || ["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead", "Unidentified"].includes(k)) return null;
    if (k === " ") k = "Space";
    const mods = (e.ctrlKey ? "Ctrl-" : "") + (e.altKey ? "Alt-" : "");
    const named = [...k].length > 1;
    const withMods = mods || e.metaKey;
    if (withMods && !named) k = k.toLowerCase();
    const shift = e.shiftKey && (named || withMods) ? "Shift-" : "";
    return `${mods}${shift}${e.metaKey ? "Meta-" : ""}${k}`;
  }

  /** Defaults plus overrides: action → key, or null when unbound. Unknown actions are ignored. */
  function resolve(overrides = {}) {
    overrides = unaliasKeys(overrides);
    const out = {};
    for (const a of ACTIONS) {
      const k = Object.prototype.hasOwnProperty.call(overrides ?? {}, a.id) ? overrides[a.id] : a.key;
      out[a.id] = k === NONE ? null : k;
    }
    return out;
  }

  const scopeOf = (id) => BY_ID.get(id)?.scope ?? "";
  /** Keys bound to more than one action in the same scope (go-mode keys are their own): [{ key, actions: [id, …] }]. */
  function conflicts(map) {
    const by = new Map();
    for (const [id, k] of Object.entries(map)) if (k) { const s = `${scopeOf(id)}\0${k}`; (by.get(s) ?? by.set(s, []).get(s)).push(id); }
    return [...by].filter(([, ids]) => ids.length > 1).map(([s, actions]) => ({ key: s.slice(s.indexOf("\0") + 1), actions }));
  }

  /** Problems with an override map, as messages (empty = fine). */
  function check(overrides) {
    const errs = [];
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return ["must be an object of action → key"];
    overrides = unaliasKeys(overrides);
    for (const [id, k] of Object.entries(overrides)) {
      if (!BY_ID.has(id)) errs.push(`unknown action "${id}"`);
      else if (!validKey(k)) errs.push(`"${k}" is not a key name (e.g. j, J, ?, Enter, Ctrl-k, or none)`);
    }
    for (const c of conflicts(resolve(overrides))) errs.push(`"${c.key}" is bound to both ${c.actions.map(label).join(" and ")}`);
    return errs;
  }

  /** Overrides with only the entries that differ from the defaults. */
  function normalize(overrides) {
    const out = {};
    for (const [id, k] of Object.entries(unaliasKeys(overrides) ?? {})) if (BY_ID.has(id) && DEFAULTS[id] !== k) out[id] = k;
    return out;
  }

  /**
   * Bind `key` to `action`. Returns { ok: true, overrides } or { ok: false, error, conflict } where
   * conflict is the action that already has the key.
   */
  function rebind(overrides, action, key) {
    if (!BY_ID.has(action)) return { ok: false, error: `unknown action "${action}"` };
    if (!validKey(key)) return { ok: false, error: `"${key}" is not a key name` };
    if (key !== NONE) {
      const map = resolve(overrides);
      const other = Object.keys(map).find((id) => id !== action && map[id] === key && scopeOf(id) === scopeOf(action));
      if (other) return { ok: false, conflict: other, error: `"${display(key)}" is already bound to ${label(other)}` };
    }
    return { ok: true, overrides: normalize({ ...overrides, [action]: key }) };
  }

  /** Back to the default key for one action. Fails when another action now holds that key. */
  function reset(overrides, action) {
    const next = { ...overrides };
    delete next[action];
    const c = conflicts(resolve(next)).find((x) => x.actions.includes(action));
    if (c) return { ok: false, conflict: c.actions.find((id) => id !== action), error: `the default "${display(DEFAULTS[action])}" is taken by ${label(c.actions.find((id) => id !== action))}` };
    return { ok: true, overrides: normalize(next) };
  }

  const label = (id) => { const a = BY_ID.get(id); return a ? `${a.group}: ${a.label}` : id; };
  const SHOW = { ArrowDown: "↓", ArrowUp: "↑", ArrowLeft: "←", ArrowRight: "→", Escape: "Esc", Meta: "⌘" };
  /** How a key name reads in the UI. */
  function display(k) {
    if (!k) return "—";
    const m = MOD.exec(k);
    const mods = m[1].split("-").filter(Boolean).map((x) => (x === "Meta" ? "⌘" : x));
    return [...mods, SHOW[m[2]] ?? m[2]].join("-");
  }

  // The live map for this page (browser): set from the ui.keymap setting.
  let current = resolve({});
  let reverse = new Map(), goReverse = new Map();
  const index = () => {
    const bound = Object.entries(current).filter(([, k]) => k);
    reverse = new Map(bound.filter(([id]) => !scopeOf(id)).map(([id, k]) => [k, id]));
    goReverse = new Map(bound.filter(([id]) => scopeOf(id) === "go").map(([id, k]) => [k, id]));
  };
  index();

  // ---- the sidebar's sections and pages: the number keys 1–9 follow the shown pages, top to bottom ----
  /** Sections in their built-in order, each with its pages. Settings (,) and Map (M) keep their own keys. */
  const SECTIONS = [
    { id: "approvals", label: "Approvals", pages: ["approvals"] },
    { id: "work", label: "Work", pages: ["goals", "board", "schedules"] },
    { id: "fleet", label: "Fleet", pages: ["fleet", "compute", "jobs", "stats"] },
    { id: "system", label: "System", pages: ["secrets", "settings"] },
    { id: "game", label: "Game", pages: ["map"] },
  ];
  const UNNUMBERED = ["settings", "map"];
  /** A stored list of page or section ids with the old ids read as their new one (the first place wins; Needs before the Ledger). */
  function unalias(list) {
    if (!Array.isArray(list)) return list;
    const hasNeeds = list.includes("needs") || list.includes("approvals");
    return list.filter((p) => !(p === "ledger" && hasNeeds)).map((p) => ALIASES[p] ?? p);
  }
  /** A stored keymap with page.needs read as page.approvals (page.ledger only when nothing else names Approvals). */
  function unaliasKeys(overrides) {
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return overrides;
    const out = {};
    for (const [id, k] of Object.entries(overrides)) {
      const p = /^page\.(.+)$/.exec(id)?.[1], to = p && ALIASES[p] ? `page.${ALIASES[p]}` : id;
      if (to !== id && (Object.prototype.hasOwnProperty.call(overrides, to) || (p === "ledger" && Object.prototype.hasOwnProperty.call(overrides, "page.needs")))) continue;
      out[to] = k;
    }
    return out;
  }
  const NUMBERED = SECTIONS.flatMap((x) => x.pages).filter((p) => !UNNUMBERED.includes(p));
  /** A list made safe against a known set: its known ids in its order, unknown and repeated ones dropped, new ones appended. */
  function pageOrder(stored, available = NUMBERED) {
    const out = [];
    for (const p of Array.isArray(stored) ? stored : []) if (available.includes(p) && !out.includes(p)) out.push(p);
    for (const p of available) if (!out.includes(p)) out.push(p);
    return out;
  }
  /**
   * The stored layout ({ sections: [ids], pages: { section: [pages] } }) made safe: sections and pages the
   * board no longer has are ignored, new ones are appended in their built-in place. An old flat list of pages
   * orders the pages inside each section.
   */
  function layout(saved) {
    const s = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    const flat = Array.isArray(saved) ? unalias(saved) : null;
    const pagesOf = (id) => unalias([...(s.pages?.[id] ?? []), ...Object.entries(ALIASES).filter(([, to]) => to === id).flatMap(([from]) => s.pages?.[from] ?? [])]);
    return pageOrder(unalias(s.sections), SECTIONS.map((x) => x.id)).map((id) => {
      const sec = SECTIONS.find((x) => x.id === id);
      return { id, label: sec.label, pages: pageOrder(flat ? flat.filter((p) => sec.pages.includes(p)) : pagesOf(id), sec.pages) };
    });
  }
  /** The layout after moving a page within its section, or its whole section, by one place. */
  function moveInLayout(lay, page, by, whole) {
    const i = lay.findIndex((x) => x.pages.includes(page));
    if (i < 0) return lay;
    if (whole) { const j = i + by; if (j < 0 || j >= lay.length) return lay; const next = [...lay]; [next[i], next[j]] = [next[j], next[i]]; return next; }
    return lay.map((x, n) => (n === i ? { ...x, pages: movePage(x.pages, page, by) } : x));
  }
  // ---- the top bar's tab strip: one row that scrolls sideways ----
  /** Which edges have more tabs past them (a fade and an arrow show there). */
  const stripEdges = (scrollLeft, scrollWidth, clientWidth) => ({ left: scrollLeft > 1, right: scrollLeft + clientWidth < scrollWidth - 1 });
  /** The scroll position that brings a tab fully into view, moving as little as possible (pad: room left beside it). */
  function stripScrollTo(tabLeft, tabWidth, scrollLeft, clientWidth, pad = 24) {
    if (tabLeft - pad < scrollLeft) return Math.max(0, tabLeft - pad);
    if (tabLeft + tabWidth + pad > scrollLeft + clientWidth) return tabLeft + tabWidth + pad - clientWidth;
    return scrollLeft;
  }
  /** The Approvals tab's one badge: what waits on you plus the denied calls awaiting a decision, the split in its tooltip. */
  const needsBadge = (waiting, denied, risky) => ({ n: waiting + denied, risky, title: `${waiting} waiting on you · ${denied} denied call${denied === 1 ? "" : "s"} awaiting a decision` });
  /** What is saved for the sidebar's layout; the top bar's own order (top) is kept as it was. */
  const toSaved = (lay, saved) => ({ ...(saved && typeof saved === "object" && !Array.isArray(saved) && Array.isArray(saved.top) ? { top: saved.top } : {}),
    sections: lay.map((x) => x.id), pages: Object.fromEntries(lay.map((x) => [x.id, x.pages])) });
  // ---- the top bar's order: one flat list, separate from the sidebar's sections ----
  const TOP_PAGES = SECTIONS.flatMap((x) => x.pages).filter((p) => p !== "settings");
  /**
   * The top bar's tabs in order. Its own saved order (saved.top) once a tab has been dragged there; before
   * that, the sidebar's order read flat. Unknown pages are dropped; a page the board added since goes after the
   * page it follows in the built-in order.
   */
  function topOrder(saved) {
    const own = saved && typeof saved === "object" && !Array.isArray(saved) && Array.isArray(saved.top) ? unalias(saved.top) : null;
    const base = own ?? layout(saved).flatMap((x) => x.pages);
    const out = [];
    for (const p of base) if (TOP_PAGES.includes(p) && !out.includes(p)) out.push(p);
    for (const p of TOP_PAGES) {
      if (out.includes(p)) continue;
      const before = TOP_PAGES.slice(0, TOP_PAGES.indexOf(p)).reverse().find((x) => out.includes(x));
      out.splice(before ? out.indexOf(before) + 1 : 0, 0, p);
    }
    return out;
  }
  /** The order after dropping a page before (after: false) or after a target page; unchanged on itself or an unknown page. */
  function dropInOrder(order, page, target, after) {
    if (page === target || !order.includes(page) || !order.includes(target)) return order;
    const next = order.filter((p) => p !== page);
    next.splice(next.indexOf(target) + (after ? 1 : 0), 0, page);
    return next;
  }
  /** The saved value with the top bar's order replaced; the sidebar's sections and pages are kept as they were. */
  const withTop = (saved, order) => ({ ...toSaved(layout(saved)), ...(saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}), top: order });
  /** The order after moving one page by one place (left: -1, right: +1); unchanged at either end. */
  function movePage(order, page, by) {
    const i = order.indexOf(page), j = i + by;
    if (i < 0 || j < 0 || j >= order.length) return order;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  }
  /** Number the shown pages 1–9 left to right: each page.* default becomes its position (a hidden page: unbound). */
  function numberPages(shown) {
    for (const p of NUMBERED) {
      const a = BY_ID.get(`page.${p}`), n = shown.indexOf(p);
      a.key = DEFAULTS[a.id] = n >= 0 && n < 9 ? String(n + 1) : NONE;
    }
  }
  let lastOverrides = {};

  globalThis.Keymap = {
    ACTIONS, DEFAULTS, PRESETS, NONE, NUMBERED, SECTIONS, ALIASES, unalias, pageOrder, movePage, layout, moveInLayout, toSaved, topOrder, dropInOrder, withTop, stripEdges, stripScrollTo, needsBadge,
    /** Number the shown pages in this order, then re-apply the owner's overrides. */
    order(shown) { numberPages(shown); this.use(lastOverrides); },
    validKey, keyOf, resolve, conflicts, check, normalize, rebind, reset, label, display,
    /** Use these overrides from now on. */
    use(overrides) { lastOverrides = overrides ?? {}; current = resolve(lastOverrides); index(); },
    /** The action bound to this keydown event, or null. Go-mode keys answer only goAction. */
    action(e) { const k = keyOf(e); return (k && reverse.get(k)) ?? null; },
    /** The go-mode action bound to this keydown event (the key after the go.mode key), or null. */
    goAction(e) { const k = keyOf(e); return (k && goReverse.get(k)) ?? null; },
    scopeOf,
    /** How an action's key reads, a go-mode key with the go.mode key before it ("g 3"). */
    displayFor(id, k = current[id]) { return k && scopeOf(id) === "go" ? `${display(current["go.mode"] ?? "")} ${display(k)}` : display(k); },
    /** The key now bound to an action (null when unbound). */
    keyFor(id) { return current[id] ?? null; },
    isGlobal(id) { return !!BY_ID.get(id)?.global; },
  };
})();
