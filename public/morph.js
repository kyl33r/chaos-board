// New data patches the page in place (docs/performance.md, "Live updates patch in place"). A view builds its nodes
// afresh on every update (h() in app.js); Morph.children(parent, nodes) makes parent's children look like those
// nodes while keeping every node that still matches, so what a person has open stays open: the scroll inside a card,
// the focus, a hover, an open <details> or popover anchor, a text selection, a playing iframe. Only what changed is
// written; an update that changes nothing writes nothing. Pure DOM, no page state; Bun loads it in tests.
(() => {
  /** h()'s one listener: it calls the handler the node's latest build gave it, so a kept node runs the new code. */
  function dispatch(e) { return this.__on?.[e.type]?.call(this, e); }
  /** Give el a handler for an event type (h() calls this for each on<type> attribute). */
  function on(el, type, fn) { (el.__on ??= {})[type] = fn; el.addEventListener(type, dispatch); }

  // What a node is, for matching: its kind and, when it has one, its key (the same card, row or grid cell).
  const KEYS = ["id", "data-key", "data-widget", "data-card", "data-table", "gs-id"];
  const keyOf = (n) => { if (n.nodeType !== 1) return ""; for (const k of KEYS) { const v = n.getAttribute(k); if (v != null) return `${k}=${v}`; } return ""; };
  const same = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName && keyOf(a) === keyOf(b);
  // State the person sets on the node itself, which a fresh build does not know: left as it is.
  const OWN = { DETAILS: ["open"] };

  /** Make `a` look like `b`; returns the node that is now in the page (a, or b when they don't match). */
  function patch(a, b) {
    if (!same(a, b)) { a.replaceWith(b); return b; }
    if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return a; }
    const own = OWN[a.nodeName] ?? [];
    for (const { name } of [...a.attributes]) if (!b.hasAttribute(name) && !own.includes(name)) a.removeAttribute(name);
    for (const { name, value } of [...b.attributes]) if (!own.includes(name) && a.getAttribute(name) !== value) a.setAttribute(name, value);
    if (b.__on) for (const t of Object.keys(b.__on)) a.addEventListener(t, dispatch); // the same function: added once
    a.__on = b.__on;
    // A form control's live state follows the build (a "tick every row" ticks a box the person unticked), except the
    // control the person is in: a text box keeps what they typed. An iframe keeps its page (same src: untouched above).
    if ((a.nodeName === "INPUT" || a.nodeName === "OPTION") && a !== document.activeElement) {
      if (a.checked !== b.checked) a.checked = b.checked;
      if (!!a.indeterminate !== !!b.indeterminate) a.indeterminate = !!b.indeterminate; // a group's mixed tick (public/cleanup-list.js)
      if (a.selected !== b.selected) a.selected = b.selected;
      if (a.nodeName === "INPUT" && a.type !== "checkbox" && a.type !== "radio" && a.value !== b.value) a.value = b.value;
    }
    if (a.nodeName !== "TEXTAREA" && !(a.nodeName === "INPUT" && a === document.activeElement)) children(a, [...b.childNodes]);
    return a;
  }
  /** Make parent's children the given nodes (Nodes or strings, nulls skipped), patching the ones that match. */
  function children(parent, next) {
    const want = next.flat().filter((n) => n != null && n !== false).map((n) => (typeof n === "object" ? n : document.createTextNode(String(n))));
    const have = [...parent.childNodes];
    // Keyed nodes match by key wherever they moved; the rest by position among the unkeyed.
    const byKey = new Map(have.filter((n) => keyOf(n)).map((n) => [keyOf(n), n]));
    const loose = have.filter((n) => !keyOf(n));
    const used = new Set();
    want.forEach((b, i) => {
      const k = keyOf(b);
      let a = k ? byKey.get(k) : null;
      if (!k) { while (loose.length && !same(loose[0], b)) loose.shift().remove(); a = loose.shift() ?? null; }
      const node = a && !used.has(a) ? patch(a, b) : b;
      used.add(node);
      const at = parent.childNodes[i];
      if (at !== node) parent.insertBefore(node, at ?? null);
    });
    for (const n of [...parent.childNodes]) if (!used.has(n)) n.remove();
  }
  globalThis.Morph = { on, patch, children };
})();
