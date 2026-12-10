// One tag filter shared by every page: the tags and all/any live in the URL (?tags=a,b&tagmode=any),
// survive page switches, and default from the filter.tags / filter.tag_mode settings. The Board keeps it
// in its own filter (tag:a tag:b = all, tag:a,b = any), so its + tag control edits the same value. Other
// pages show the same picker in their own filter bar and send ?tags= to their API; Secrets and Settings
// say tags don't apply. The CLI side is --tag / --tag-mode on needs, denials, panes, stats and compute.
(() => {
  const q = new URLSearchParams(location.search);
  const T = {
    tags: (q.get("tags") ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    mode: q.get("tagmode") === "any" ? "any" : "all",
  };
  const subs = new Set();
  let applyingToBoard = false;

  function syncUrl() {
    const u = new URL(location.href);
    if (T.tags.length) { u.searchParams.set("tags", T.tags.join(",")); u.searchParams.set("tagmode", T.mode); }
    else { u.searchParams.delete("tags"); u.searchParams.delete("tagmode"); }
    history.replaceState(history.state, "", u);
  }

  /** The Board's filter with its positive tag tokens replaced by the shared tags. */
  function boardFilterWith(filter) {
    const rest = (filter ?? "").split(/\s+/).filter((tok) => tok && !/^tag:/i.test(tok));
    const tags = !T.tags.length ? [] : T.mode === "any" ? [`tag:${T.tags.join(",")}`] : T.tags.map((t) => `tag:${t}`);
    return [...rest, ...tags].join(" ");
  }

  function set(tags, mode = T.mode) {
    T.tags = [...new Set(tags.map((t) => String(t).replace(/^#/, "")).filter(Boolean))];
    T.mode = mode === "any" ? "any" : "all";
    syncUrl();
    if (typeof setFilter === "function" && typeof FILTER === "string") {
      const next = boardFilterWith(FILTER);
      if (next !== FILTER) { applyingToBoard = true; try { setFilter(next); } finally { applyingToBoard = false; } }
    }
    for (const fn of subs) try { fn(T); } catch {}
  }

  /** Called by the Board's setFilter: its tag tokens are the shared value. */
  function fromBoard(filter) {
    if (applyingToBoard) return;
    const toks = (filter ?? "").split(/\s+/).filter((tok) => /^tag:/i.test(tok)).map((tok) => tok.slice(4));
    const any = toks.length === 1 && toks[0].includes(",");
    const tags = toks.flatMap((t) => t.split(",")).filter(Boolean);
    if (tags.join(",") === T.tags.join(",") && (any ? "any" : "all") === T.mode) return;
    T.tags = [...new Set(tags)];
    T.mode = any ? "any" : "all";
    syncUrl();
    for (const fn of subs) try { fn(T); } catch {}
  }

  /** Query string for the APIs ("" when no tags). */
  function params() {
    return T.tags.length ? `tags=${encodeURIComponent(T.tags.join(","))}&tagmode=${T.mode}` : "";
  }

  /** The picker every page puts in its filter bar: chips (✕ removes), + tag, all/any, clear. */
  function picker() {
    const known = (typeof S !== "undefined" ? S?.tags ?? [] : []).map((t) => t.name).filter((n) => !T.tags.includes(n));
    return h("div", { class: "tagfilter", role: "group", "aria-label": "Tag filter, shared by every page" },
      h("span", { class: "muted small" }, "Tags"),
      ...T.tags.map((t) => h("button", { "data-op": "ui:tag-filter", class: "tag tf-chip", title: `remove #${t} from the filter`, onclick: () => set(T.tags.filter((x) => x !== t)) }, `#${t} ✕`)),
      h("select", { "data-op": "ui:tag-filter", "aria-label": "Add a tag to the filter", onchange: (e) => { if (e.target.value) set([...T.tags, e.target.value]); } },
        h("option", { value: "" }, T.tags.length ? "+ tag" : "all tags"), ...known.map((n) => h("option", { value: n }, `#${n}`))),
      T.tags.length > 1 ? h("button", { "data-op": "ui:tag-filter", class: "big tf-mode", title: "match all of the tags, or any of them", onclick: () => set(T.tags, T.mode === "all" ? "any" : "all") }, T.mode === "all" ? "all of" : "any of") : null,
      T.tags.length ? h("button", { "data-op": "ui:tag-filter", class: "big", title: "clear the tag filter", onclick: () => set([]) }, "clear") : null);
  }

  /** For pages the filter doesn't reach. */
  const notHere = () => h("span", { class: "muted small tagna", title: T.tags.length ? `the tag filter (${T.tags.map((t) => `#${t}`).join(T.mode === "any" ? " or " : " and ")}) stays set for the other pages` : "" }, "tags don't apply here");

  T.set = set;
  T.fromBoard = fromBoard;
  T.params = params;
  T.picker = picker;
  T.notHere = notHere;
  T.on = (fn) => subs.add(fn);
  T.off = (fn) => subs.delete(fn);
  /** The settings default, applied once when the first state arrives and nothing in the URL set it. */
  T.applyDefault = (prefs) => {
    if (T.defaulted) return;
    T.defaulted = true;
    if (q.has("tags") || q.has("f") || !prefs?.default_tags?.length) return;
    set(prefs.default_tags, prefs.default_tag_mode);
  };
  globalThis.TagFilter = T;

  // A URL with ?tags= opens the Board filtered by them; a Board URL with tag:… tokens sets the shared value.
  if (typeof FILTER === "string") {
    if (T.tags.length && !/(^|\s)tag:/i.test(FILTER)) set(T.tags, T.mode);
    else if (/(^|\s)tag:/i.test(FILTER)) fromBoard(FILTER);
  }
})();
