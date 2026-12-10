// Appearance settings (ui.*): density, font scale, reduced motion, theme and glow. The settings
// table is the source of truth; this browser keeps a copy in localStorage only so the first paint
// doesn't flash before /api/op answers. Loaded in <head> after themes.js.
(() => {
  const KEY = "ui-prefs";
  const root = document.documentElement;
  const store = {
    get() { try { return JSON.parse(localStorage.getItem(KEY) ?? "null"); } catch { return null; } },
    set(v) { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch {} },
  };

  function paint(p) {
    if (p.density === "compact") root.dataset.density = "compact"; else delete root.dataset.density;
    const scale = Number(p.font_scale);
    root.style.fontSize = scale && scale !== 100 ? `${scale}%` : "";
    if (p.reduced_motion) root.dataset.reducedMotion = ""; else delete root.dataset.reducedMotion;
  }

  const saved = store.get();
  if (saved) paint(saved);

  globalThis.Appearance = {
    /** Apply the ui.* settings (key → value) and remember them for the next first paint. */
    apply(settings) {
      const p = { density: settings["ui.density"], font_scale: settings["ui.font_scale"], reduced_motion: !!settings["ui.reduced_motion"] };
      paint(p);
      store.set(p);
      const forced = new URLSearchParams(location.search).get("theme");
      if (!forced && settings["ui.theme"] && settings["ui.theme"] !== Themes.current()) Themes.apply(settings["ui.theme"]);
      if (Themes.glow() !== !!settings["ui.glow"]) Themes.setGlow(!!settings["ui.glow"]);
    },
  };
})();
