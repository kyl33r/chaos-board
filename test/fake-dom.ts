// A small stand-in DOM for running the page's own scripts in a vm context (test/card-views.test.ts): elements, text
// nodes, attributes, classes, simple selectors (".a", "tag", "tag.a", ".a .b"), and a fake clock for the page's
// timers. Enough for the glance, the cleanup page, the Board's grid and public/morph.js; nothing a test could mistake
// for a browser's layout or styles.
export class Node_ {
  parentNode: El | null = null;
  constructor(public nodeType: number, public nodeName: string) {}
  get isConnected(): boolean { let n: Node_ | null = this; while (n?.parentNode) n = n.parentNode; return (n as any)?.root === true; }
  remove() { const p = this.parentNode; if (p) { p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentNode = null; } }
  replaceWith(n: Node_) { const p = this.parentNode; if (!p) return; n.remove(); p.childNodes.splice(p.childNodes.indexOf(this), 1, n); n.parentNode = p; this.parentNode = null; }
}
export class Text_ extends Node_ {
  constructor(public nodeValue: string) { super(3, "#text"); }
  get textContent() { return this.nodeValue; }
}
export class El extends Node_ {
  childNodes: Node_[] = [];
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  listeners: Record<string, Function[]> = {};
  root = false;
  [k: string]: any;
  constructor(public tag: string) { super(1, tag.toUpperCase()); }
  get children() { return this.childNodes.filter((n): n is El => n instanceof El); }
  get firstChild() { return this.childNodes[0] ?? null; }
  // A control's live state: its attribute until something sets it (a person's click, a script), as in a browser.
  private live: Record<string, unknown> = {};
  get checked() { return (this.live.checked as boolean) ?? this.attrs.has("checked"); }
  set checked(v: boolean) { this.live.checked = v; }
  get value() { return (this.live.value as string) ?? this.attrs.get("value") ?? ""; }
  set value(v: string) { this.live.value = v; }
  get type() { return this.attrs.get("type") ?? ""; }
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  get id() { return this.attrs.get("id") ?? ""; }
  get dataset() { return Object.fromEntries([...this.attrs].filter(([k]) => k.startsWith("data-")).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v])); }
  get classList() {
    const get = () => new Set(this.className.split(/\s+/).filter(Boolean)), set = (s: Set<string>) => { this.className = [...s].join(" "); };
    return { contains: (c: string) => get().has(c), add: (c: string) => { const s = get(); s.add(c); set(s); }, remove: (c: string) => { const s = get(); s.delete(c); set(s); },
      toggle: (c: string, on?: boolean) => { const s = get(); if (on ?? !s.has(c)) s.add(c); else s.delete(c); set(s); } };
  }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  toggleAttribute(k: string, on?: boolean) { if (on ?? !this.attrs.has(k)) this.attrs.set(k, ""); else this.attrs.delete(k); }
  addEventListener(t: string, f: Function) { const l = (this.listeners[t] ??= []); if (!l.includes(f)) l.push(f); }
  removeEventListener(t: string, f: Function) { this.listeners[t] = (this.listeners[t] ?? []).filter((x) => x !== f); }
  /** Fire an event at this node and up its parents, the way a click bubbles. */
  dispatch(type: string, init: Record<string, unknown> = {}) {
    const e: any = { type, target: this, preventDefault() {}, stopPropagation() {}, ...init };
    for (let n: El | null = this; n; n = n.parentNode) { e.currentTarget = n; for (const f of n.listeners[type] ?? []) f.call(n, e); }
  }
  insertBefore(n: Node_, ref: Node_ | null) { n.remove(); const i = ref ? this.childNodes.indexOf(ref) : -1; if (i < 0) this.childNodes.push(n); else this.childNodes.splice(i, 0, n); n.parentNode = this; return n; }
  appendChild(n: Node_) { return this.insertBefore(n, null); }
  append(...k: any[]) { for (const x of k.flat()) if (x != null && x !== false) this.appendChild(typeof x === "object" ? x : new Text_(String(x))); }
  replaceChildren(...k: any[]) { for (const c of [...this.childNodes]) c.remove(); this.append(...k); }
  contains(n: Node_ | null) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  matches(sel: string) {
    const m = /^([a-z0-9-]*)((?:\.[\w-]+)*)$/i.exec(sel.trim());
    if (!m) return false;
    return (!m[1] || this.tag === m[1].toLowerCase()) && m[2].split(".").filter(Boolean).every((c) => this.classList.contains(c));
  }
  closest(sel: string) { for (let n: El | null = this; n; n = n.parentNode) if (sel.split(",").some((s) => n!.matches(s))) return n; return null; }
  querySelectorAll(sel: string): El[] {
    const parts = sel.trim().split(/\s+/), out: El[] = [];
    const walk = (n: El) => { for (const c of n.children) { if (c.matches(parts[parts.length - 1]) && parts.slice(0, -1).every((p) => { for (let a = c.parentNode; a && a !== this.parentNode; a = a.parentNode) if (a.matches(p)) return true; return false; })) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  focus() { doc.activeElement = this; } blur() {} scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; }
  get textContent(): string { return this.childNodes.map((c) => (c as any).textContent).join(" "); }
  set textContent(v: string) { this.replaceChildren(v); }
}
let doc: any;

/** A document whose getElementById answers the ids given (each a root element: connected). */
export function fakeDocument(ids: string[]) {
  const els = new Map(ids.map((id) => { const e = new El("div"); e.setAttribute("id", id); e.root = true; return [id, e]; }));
  const listeners: Record<string, Function[]> = {};
  doc = {
    els, activeElement: null,
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => new El(t), createElementNS: (_: string, t: string) => new El(t), createTextNode: (s: string) => new Text_(s),
    querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {} }, body: Object.assign(new El("body"), { root: true }), visibilityState: "visible",
    addEventListener: (t: string, f: Function) => { (listeners[t] ??= []).push(f); }, removeEventListener() {},
    dispatchEvent: (e: { type: string }) => { for (const f of listeners[e.type] ?? []) f(e); return true; },
  };
  return doc;
}

/** The page's timers on a clock a test moves: advance(ms) runs everything due, in time order. */
export function fakeClock(start = Date.now()) {
  let now = start, seq = 0;
  const timers = new Map<number, { at: number; every: number | null; f: Function }>();
  const add = (f: Function, ms: number, every: boolean) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms || 0), every: every ? Math.max(1, ms || 0) : null, f }); return id; };
  const clock = {
    now: () => now,
    setTimeout: (f: Function, ms = 0) => add(f, ms, false), setInterval: (f: Function, ms = 0) => add(f, ms, true),
    clearTimeout: (id: number) => { timers.delete(id); }, clearInterval: (id: number) => { timers.delete(id); },
    /** Run every timer due within the next `ms`, letting the page's promises settle after each. */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, t] = next;
        now = t.at;
        if (t.every) t.at += t.every; else timers.delete(id);
        t.f();
        for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); // the page's fetches and their .json()
      }
      now = end;
    },
  };
  // Date with this clock's now, for the page's own "how long since" checks.
  const RealDate = Date;
  class ClockDate extends RealDate { constructor(...a: any[]) { super(...((a.length ? a : [now]) as [])); } static now() { return now; } }
  return { ...clock, Date: ClockDate as DateConstructor, RealDate };
}
