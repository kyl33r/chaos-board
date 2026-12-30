// Appearance settings (ui.*): density, font scale, reduced motion, theme and glow. Loaded in <head> after themes.js and
// public/uistate.js, so the first paint already wears the saved settings the server put into the page.
(() => {
  const root = document.documentElement;
  globalThis.Appearance = {
    /** Apply the ui.* settings (key → value). ?theme=<id> in the URL wins over ui.theme. */
    apply(settings) {
      if (settings["ui.density"] === "compact") root.dataset.density = "compact"; else delete root.dataset.density;
      const scale = Number(settings["ui.font_scale"]);
      root.style.fontSize = scale && scale !== 100 ? `${scale}%` : "";
      if (settings["ui.reduced_motion"]) root.dataset.reducedMotion = ""; else delete root.dataset.reducedMotion;
      const forced = new URLSearchParams(location.search).get("theme");
      if (!forced && settings["ui.theme"] && settings["ui.theme"] !== Themes.current()) Themes.apply(settings["ui.theme"]);
      if (Themes.glow() !== !!settings["ui.glow"]) Themes.setGlow(!!settings["ui.glow"]);
    },
  };
  Appearance.apply(PageState.values);
})();
