// A small markdown renderer for the drawer's inline docs (briefs, handoff notes). Safe by construction:
// it builds DOM nodes with h() and text nodes only, never innerHTML, and links only http(s).
// Covers what the board's docs use: headings, paragraphs, lists, code blocks, quotes, rules, tables
// (as preformatted text), inline code, bold, italic and links.
(() => {
  function inline(text) {
    const out = [];
    const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      if (m[1]) out.push(h("code", {}, m[1].slice(1, -1)));
      else if (m[2]) out.push(h("strong", {}, m[2].slice(2, -2)));
      else if (m[3]) out.push(h("em", {}, m[3].slice(1, -1)));
      else if (m[4]) out.push(h("a", { "data-op": "open", href: m[5], target: "_blank", rel: "noreferrer" }, m[4].slice(1, m[4].indexOf("]"))));
      last = re.lastIndex;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  /** Markdown text → an array of block elements. */
  function render(md) {
    const lines = String(md ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let para = [], list = null;
    const flushPara = () => { if (para.length) out.push(h("p", {}, ...inline(para.join(" ")))); para = []; };
    const flushList = () => { if (list) out.push(list.el); list = null; };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^```/.test(l)) {
        flushPara(); flushList();
        const code = [];
        while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
        out.push(h("pre", {}, h("code", {}, code.join("\n"))));
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(l)) {
        flushPara(); flushList();
        const rows = [l];
        while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) rows.push(lines[++i]);
        out.push(h("pre", { class: "mdtable" }, rows.join("\n")));
        continue;
      }
      const hd = /^(#{1,6})\s+(.*)$/.exec(l);
      if (hd) { flushPara(); flushList(); out.push(h(`h${Math.min(6, hd[1].length + 2)}`, {}, ...inline(hd[2]))); continue; }
      if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(l)) { flushPara(); flushList(); out.push(h("hr", {})); continue; }
      const li = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(l);
      if (li) {
        flushPara();
        const ordered = li[1] !== undefined;
        if (!list || list.ordered !== ordered) { flushList(); list = { ordered, el: h(ordered ? "ol" : "ul", {}) }; }
        list.el.append(h("li", {}, ...inline(li[2])));
        continue;
      }
      const q = /^>\s?(.*)$/.exec(l);
      if (q) { flushPara(); flushList(); out.push(h("blockquote", {}, ...inline(q[1]))); continue; }
      if (!l.trim()) { flushPara(); flushList(); continue; }
      if (list && /^\s{2,}\S/.test(l)) { list.el.lastChild?.append(" ", ...inline(l.trim())); continue; }
      flushList();
      para.push(l.trim());
    }
    flushPara(); flushList();
    return out;
  }

  /** A doc block that shows its first `keep` lines and expands to the rest. */
  function collapsible(md, keep = 20) {
    const lines = String(md ?? "").split("\n");
    if (lines.length <= keep) return h("div", { class: "md" }, ...render(md));
    const box = h("div", { class: "md collapsed" }, ...render(lines.slice(0, keep).join("\n")));
    const more = h("button", { "data-op": "ui:expand", class: "big", type: "button", onclick: () => { box.replaceChildren(...render(md)); box.classList.remove("collapsed"); more.remove(); } }, `Show all ${lines.length} lines`);
    return h("div", {}, box, more);
  }

  globalThis.Markdown = Object.freeze({ render, collapsible });
})();
