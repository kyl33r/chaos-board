// Themes: one token map per theme, all in this file. `bun themes.ts` turns them into
// public/themes.css (one `[data-theme="<id>"]` block each); test/themes.test.ts checks contrast.
// Loaded in <head> so the saved theme applies before first paint.
// Choice order: ?theme=<id> > the browser's saved choice > "system" (follow the OS light/dark).
// Sources and licences of ported palettes: THEMES.md.
(() => {
  const TAG_LIGHT = ["#3355cc", "#2f8a4c", "#b3541e", "#a33ea1", "#0f7f8a", "#8a6d00", "#c0392b", "#6a4cc4"];
  const TAG_DARK = ["#8ea6f5", "#5cc27e", "#f0a070", "#e48ae0", "#4fc8d0", "#d6c04a", "#ee6b5d", "#b49cf5"];
  const tags = (list) => Object.fromEntries(list.map((c, i) => [`tag-${i + 1}`, c]));

  /** @type {{ id: string, name: string, dark: boolean, glow?: boolean, tokens: Record<string, string> }[]} */
  const THEMES = [
    {
      id: "light", name: "Light", dark: false,
      tokens: {
        bg: "#f6f6f4", surface: "#ffffff", text: "#1d1d1b", muted: "#77756f", border: "#e3e1dc",
        accent: "#3355cc", "on-accent": "#ffffff", focus: "#3355cc", select: "#e7edfb",
        ok: "#2f8a4c", warn: "#b3541e", err: "#c0392b", "warn-bg": "#fbeee5", idle: "#3a78d8", busy: "#d4a017",
        shadow: "rgba(0, 0, 0, .22)", scrim: "rgba(0, 0, 0, .35)", ...tags(TAG_LIGHT),
      },
    },
    {
      id: "dark", name: "Dark", dark: true,
      tokens: {
        bg: "#161615", surface: "#20201e", text: "#ecebe6", muted: "#98968f", border: "#34332f",
        accent: "#8ea6f5", "on-accent": "#161615", focus: "#8ea6f5", select: "#26304a",
        ok: "#5cc27e", warn: "#f0a070", err: "#ee6b5d", "warn-bg": "#3a2a20", idle: "#6aa0ee", busy: "#e6c04a",
        shadow: "rgba(0, 0, 0, .5)", scrim: "rgba(0, 0, 0, .5)", ...tags(TAG_DARK),
      },
    },
    {
      // Original palette: bright pastels, deep grape text.
      id: "candy", name: "Candy", dark: false,
      tokens: {
        bg: "#fff4fa", surface: "#ffffff", text: "#3b2350", muted: "#735a85", border: "#f5d3ea",
        accent: "#d1338a", "on-accent": "#ffffff", focus: "#8a5cf6", select: "#fde3f2",
        ok: "#1d8c55", warn: "#c25e00", err: "#d6334a", "warn-bg": "#fff0dc", idle: "#4a9de0", busy: "#f2b300",
        shadow: "rgba(120, 40, 110, .22)", scrim: "rgba(60, 20, 70, .3)",
        ...tags(["#d1338a", "#7a4fd6", "#1f86bf", "#138a73", "#c25e00", "#9a7400", "#e0365f", "#4f6fd8"]),
      },
    },
    {
      id: "tokyo-night", name: "Tokyo Night", dark: true,
      tokens: {
        bg: "#16161e", surface: "#1a1b26", text: "#c0caf5", muted: "#8a8fb0", border: "#292e42",
        accent: "#7aa2f7", "on-accent": "#16161e", focus: "#7aa2f7", select: "#202330",
        ok: "#9ece6a", warn: "#e0af68", err: "#f7768e", "warn-bg": "#2e2a22", idle: "#7dcfff", busy: "#e0af68",
        shadow: "rgba(0, 0, 0, .55)", scrim: "rgba(0, 0, 0, .5)",
        ...tags(["#7aa2f7", "#bb9af7", "#7dcfff", "#73daca", "#9ece6a", "#e0af68", "#ff9e64", "#f7768e"]),
      },
    },
    {
      id: "night-owl", name: "Night Owl", dark: true,
      tokens: {
        bg: "#011627", surface: "#0b253a", text: "#d6deeb", muted: "#89a4bb", border: "#1d3b53",
        accent: "#82aaff", "on-accent": "#011627", focus: "#7fdbca", select: "#1d3b53",
        ok: "#22da6e", warn: "#ecc48d", err: "#ef5350", "warn-bg": "#2a2a1e", idle: "#82aaff", busy: "#ffeb95",
        shadow: "rgba(0, 0, 0, .55)", scrim: "rgba(1, 22, 39, .6)",
        ...tags(["#82aaff", "#c792ea", "#7fdbca", "#22da6e", "#c5e478", "#ffeb95", "#f78c6c", "#ef5350"]),
      },
    },
    {
      id: "synthwave84", name: "SynthWave '84", dark: true, glow: true,
      tokens: {
        bg: "#171520", surface: "#262335", text: "#ffffff", muted: "#848bbd", border: "#495495",
        accent: "#ff7edb", "on-accent": "#262335", focus: "#36f9f6", select: "#37294d",
        ok: "#72f1b8", warn: "#fede5d", err: "#fe4450", "warn-bg": "#3a3045", idle: "#03edf9", busy: "#fede5d",
        shadow: "rgba(0, 0, 0, .6)", scrim: "rgba(23, 21, 32, .6)",
        ...tags(["#ff7edb", "#36f9f6", "#72f1b8", "#fede5d", "#f97e72", "#fe4450", "#b893ce", "#ff8b39"]),
      },
    },
  ];

  const SYSTEM = { id: "system", name: "System", dark: false };
  const CHOICES = [SYSTEM, ...THEMES];
  const byId = (id) => CHOICES.find((t) => t.id === id) ?? null;
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };

  const Themes = (globalThis.Themes = {
    THEMES, CHOICES, byId,
    /** The chosen id ("system" when none). */
    current() { return document.documentElement.dataset.theme || "system"; },
    /** Apply a theme now; `save` remembers it for this browser. */
    apply(id, save = true) {
      const t = byId(id) ?? SYSTEM;
      const root = document.documentElement;
      if (t.id === "system") delete root.dataset.theme; else root.dataset.theme = t.id;
      if (save) store.set("theme", t.id);
      document.dispatchEvent(new CustomEvent("themechange", { detail: t }));
      return t;
    },
    /** Step through CHOICES; returns the theme now showing. */
    cycle(dir = 1) {
      const i = CHOICES.findIndex((t) => t.id === Themes.current());
      return Themes.apply(CHOICES[(i + dir + CHOICES.length) % CHOICES.length].id);
    },
    glow() { return document.documentElement.dataset.glow === "on"; },
    setGlow(on) {
      if (on) document.documentElement.dataset.glow = "on"; else delete document.documentElement.dataset.glow;
      store.set("theme-glow", on ? "on" : "off");
    },
  });

  if (typeof document === "undefined") return;
  const qs = new URLSearchParams(location.search).get("theme");
  if (qs && byId(qs)) Themes.apply(qs, false);
  else if (byId(store.get("theme"))) Themes.apply(store.get("theme"), false);
  if (store.get("theme-glow") === "on") document.documentElement.dataset.glow = "on";
})();
