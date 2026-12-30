// Autosave for what a page arranges by hand (docs/board-layouts.md, "Autosave"): the Board's card layout, and any other
// drag-and-drop state a page keeps on the server (map positions). Changes are optimistic: the page shows them at once,
// queue() keeps only the latest value, and it is saved after a short pause (debounced), one save at a time. A failed
// save is retried with a growing wait until it lands; a newer change replaces the one waiting. chip() is the small
// status that says so: "saving…", then "saved ✓" fading out, or "not saved, retrying in 5 s".
(() => {
  const RETRY_MS = [1000, 3000, 10000, 30000];

  /**
   * create({save, delay, onState}): `save(value)` resolves true (or anything but false) when the server has it, false
   * or a throw when not. `onState(state, info)`: idle, pending, saving, saved, error ({error, retryIn}).
   */
  function create(o) {
    let value, has = false, timer = 0, inflight = null, attempt = 0, state = "idle";
    const set = (s, info = {}) => { state = s; try { o.onState?.(s, info); } catch {} };
    function queue(v) {
      value = v; has = true;
      clearTimeout(timer);
      set("pending");
      timer = setTimeout(flush, o.delay ?? 600);
    }
    async function flush() {
      clearTimeout(timer);
      if (inflight) { await inflight; return has ? flush() : undefined; }
      if (!has) return;
      const v = value;
      has = false;
      set("saving");
      inflight = (async () => {
        try {
          if ((await o.save(v)) === false) throw new Error("not saved");
          attempt = 0;
          if (!has) set("saved");
        } catch (error) {
          if (!has) { value = v; has = true; } // keep it unless a newer change replaced it
          const retryIn = RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)];
          set("error", { error, retryIn });
          timer = setTimeout(flush, retryIn);
        }
      })();
      await inflight;
      inflight = null;
      if (has && state !== "error") return flush();
    }
    /** Drop what waits (the page moved on: a reset, a breakpoint change). */
    function cancel() { clearTimeout(timer); has = false; attempt = 0; if (!inflight) set("idle"); }
    return { queue, flush, cancel, get state() { return state; }, get dirty() { return has || !!inflight; } };
  }

  /** The status line for one autosave: put `el` where the user looks, pass `show` as onState. */
  function chip() {
    const el = document.createElement("span");
    el.className = "autosave";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    let fade = 0;
    const show = (s, info = {}) => {
      clearTimeout(fade);
      el.dataset.state = s;
      el.classList.remove("faded");
      el.textContent = { idle: "", pending: "unsaved…", saving: "saving…", saved: "saved ✓", error: `not saved, retrying in ${Math.round((info.retryIn ?? 0) / 1000)} s` }[s] ?? "";
      if (s === "saved") fade = setTimeout(() => el.classList.add("faded"), 1600);
    };
    return { el, show };
  }

  globalThis.Autosave = { create, chip };
})();
