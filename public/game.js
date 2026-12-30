// Game mode on the page (docs/game.md): the HUD bar under the header, and the event player. GET /api/game
// carries the last few events, numbered; the page plays each one once, in order (an announcement, confetti,
// a chest, a full-screen level-up…) styled by the game theme (GET /api/game/theme). G toggles the mode.
// Off: no bar, no map link, nothing drawn, no sound, one small GET per refresh.
(() => {
  let last = null, theme = null, seen = null;
  const listeners = new Set();
  const justDone = new Set(); // quest ids ticked off just now: their rows animate
  const top = document.getElementById("top");
  const hud = h("div", { id: "game-hud", hidden: true });
  top.append(hud);
  const layer = h("div", { id: "game-layer", "aria-live": "polite" });
  document.body.append(layer);

  const calm = () => GameFX.calm();
  const fill = (tpl, v) => String(tpl ?? "").replace(/\{(\w+)\}/g, (m, k) => (v[k] === undefined ? m : String(v[k])));
  const rankAt = (level) => {
    const at = Object.keys(theme?.ranks ?? {}).map(Number).sort((a, b) => b - a).find((l) => level >= l);
    return theme?.ranks?.[String(at)] ?? "";
  };
  /** A theme's inline SVG (validated server-side: plain shapes only) as an element. */
  function art(key, cls = "") {
    const box = h("span", { class: `g-art ${cls}`.trim(), "aria-hidden": "true" });
    box.innerHTML = theme?.art?.[key] ?? "";
    return box;
  }
  const emit = (kind, data) => { for (const f of listeners) try { f(kind, data); } catch {} };
  const sound = (key, o = {}) => { if (last?.on && last?.sound) GameFX.play(key, theme?.sounds?.[key], { volume: last.volume, ...o }); };
  GameFX.soundWhen(() => !!(last?.on && last?.sound));

  // ---- the theme's colors and font, as --g-* variables (set only while the mode is on) ----
  const VARS = ["bg", "panel", "text", "muted", "accent", "glow", "done", "open", "here", "boss", "path"];
  function applyTheme(on) {
    const r = document.documentElement.style;
    for (const k of VARS) on && theme ? r.setProperty(`--g-${k}`, theme.colors[k]) : r.removeProperty(`--g-${k}`);
    on && theme ? r.setProperty("--g-font", theme.font) : r.removeProperty("--g-font");
    document.documentElement.dataset.gameTheme = on && theme ? theme.id : "";
  }

  // ---- seen events: localStorage is shared by tabs, so only one tab plays a given event ----
  const KEY = "chaos.game.seen";
  const stored = () => { try { const v = localStorage.getItem(KEY); return v == null ? null : Number(v); } catch { return null; } };
  const markSeen = (n) => { seen = n; try { localStorage.setItem(KEY, String(n)); } catch {} };

  // ---- the HUD ----
  function comboMeter(s, cls = "") {
    const word = theme?.words?.combo ?? "combo";
    const m = h("span", { class: `g-combo ${cls}`.trim(), "data-until": s.combo_until ?? "", "data-window": s.combo_window_s ?? 600, title: `${word}: close another item before the bar runs out` },
      h("b", {}, `${word} ×${s.combo}`), h("span", { class: "g-meter" }, h("i")));
    tickCombo(m);
    return m;
  }
  function tickCombo(m) {
    const until = Number(m.dataset.until), win = Number(m.dataset.window) || 600;
    const left = until ? until - Date.now() / 1000 : 0;
    m.hidden = left <= 0;
    m.querySelector("i").style.width = `${Math.max(0, Math.min(100, (100 * left) / win))}%`;
  }
  setInterval(() => document.querySelectorAll(".g-combo").forEach(tickCombo), 1000);

  const flame = () => { const f = h("span", { class: "g-flame", "aria-hidden": "true" }); f.innerHTML = "<svg viewBox='0 0 16 20'><path d='M8 1c1 4 6 6 6 12a6 6 0 0 1-12 0c0-3 2-5 3-6 0 2 1 3 2 3 0-3-1-6 1-9z' fill='currentColor'/></svg>"; return f; };
  const riskText = (s) => fill(theme?.copy?.streakRisk, { streak: s.streak });

  function questPips(s) {
    return h("span", { class: "g-pips" }, s.quests.map((q) =>
      h("span", { class: `g-pip${q.done ? " done" : ""}${justDone.has(q.id) ? " tick" : ""}`, title: `${q.label}: ${q.cur}/${q.goal} (+${q.xp} XP)`, "data-quest": q.id },
        h("i", { style: `width:${Math.round((100 * q.cur) / q.goal)}%` }))));
  }

  function render(s) {
    hud.hidden = !s.on;
    if (document.body.classList.contains("no-game") === s.on) { document.body.classList.toggle("no-game", !s.on); if (typeof NavBar !== "undefined") NavBar.render(); }
    if (!s.on) return;
    const w = theme?.words ?? {};
    const pct = Math.round(((s.xp - s.level_from) / Math.max(1, s.level_to - s.level_from)) * 100);
    const left = s.quests.filter((q) => !q.done).length;
    const fillBar = h("i");
    hud.replaceChildren(
      h("span", { class: "lv" }, `Lv ${s.level} · ${s.rank}`),
      h("span", { class: "bar", title: `${s.xp} / ${s.level_to} ${w.xp ?? "XP"}` }, fillBar),
      h("span", { class: "xp muted" }, `${s.xp}/${s.level_to} XP`),
      h("span", { class: `g-streak${s.streak ? " lit" : ""}` }, flame(), `${s.streak}-day ${w.streak ?? "streak"}`),
      s.streak_at_risk ? h("span", { class: "g-risk", role: "status" }, riskText(s)) : "",
      questPips(s),
      h("span", { class: "muted g-left" }, `${left} quest${left === 1 ? "" : "s"} left`),
      s.combo >= 2 ? comboMeter(s) : "",
      s.next ? h("span", { class: "muted next" }, `next: #${s.next.id} ${s.next.title.slice(0, 40)}`) : "");
    requestAnimationFrame(() => { fillBar.style.width = `${pct}%`; });
  }

  // ---- feedback: announcements, cards, the level-up ----
  const later = (ms) => new Promise((r) => setTimeout(r, ms));
  function dismiss(el) { if (!el.isConnected) return; el.classList.add("out"); setTimeout(() => el.remove(), calm() ? 0 : 250); }
  function post(el, ms) {
    el.addEventListener("click", () => dismiss(el));
    layer.append(el);
    while (layer.querySelectorAll(".g-note").length > 4) layer.querySelector(".g-note").remove();
    el._timer = setTimeout(() => dismiss(el), ms);
    return el;
  }
  const hudPoint = () => { const r = hud.querySelector(".xp")?.getBoundingClientRect(); return r && r.width ? { x: r.left + r.width / 2, y: r.bottom } : { x: innerWidth / 2, y: 80 }; };

  function score(e) {
    const power = Math.max(0.35, Math.min(2.2, (e.xp ?? 10) / 30)) * (e.big ? 1.5 : 1);
    post(h("div", { class: `g-note g-announce${e.big ? " big" : ""}`, title: "click to dismiss" }, e.text), e.big ? 3200 : 2400);
    const p = hudPoint();
    const f = h("div", { class: "g-float", style: `left:${p.x}px;top:${p.y}px` }, `+${e.xp} XP`);
    document.body.append(f);
    setTimeout(() => f.remove(), 1600);
    GameFX.particles(theme, { power, y: innerHeight / 3 });
    GameFX.shake((theme?.motion?.shake ?? 0) * (e.big ? 1 : 0.4));
    sound("coin", { pitch: 2 ** (Math.min(last?.combo ?? 0, 8) / 12) });
    emit("score", e);
    return later(e.big ? 1100 : 800);
  }

  const chestCard = (title) => h("div", { class: "g-note g-card g-chest" }, art("chest", "chest"), h("div", {}, h("b", {}, title), h("span", { class: "g-loot muted" }, "…")));
  let chest = null;
  function quest(e) {
    justDone.add(e.quest);
    setTimeout(() => { justDone.delete(e.quest); }, 2500);
    if (last) render(last);
    emit("quest", e);
    sound("quest");
    chest = post(chestCard(e.text), 5000);
    return later(900);
  }
  function loot(e) {
    const c = chest?.isConnected ? chest : post(chestCard(""), 5000);
    chest = null;
    c.classList.add("open");
    const l = c.querySelector(".g-loot");
    l.textContent = e.text;
    l.classList.remove("muted");
    clearTimeout(c._timer); c._timer = setTimeout(() => dismiss(c), 4000);
    const r = c.getBoundingClientRect();
    GameFX.particles(theme, { power: 0.4, x: r.left + 30, y: r.top + 20, radial: true });
    sound("chest");
    emit("loot", e);
    return later(1100);
  }
  function badge(e) {
    const b = last?.badges?.find((x) => x.id === e.badge);
    post(h("div", { class: "g-note g-card g-badge" }, h("span", { class: "g-icon" }, b?.icon ?? "★"), h("b", {}, e.text)), 4000);
    sound("chest", { pitch: 1.5 });
    emit("badge", e);
    return later(900);
  }
  function banner(e, kind, ms) {
    post(h("div", { class: `g-note g-announce ${kind}` }, e.text), ms);
    emit(kind.split(" ")[0], e);
  }

  function levelUp(e) {
    const unlocked = [
      ...(theme?.ranks?.[String(e.level)] && e.level > 1 ? [`New rank: ${theme.ranks[String(e.level)]}`] : []),
      ...(last?.badges ?? []).filter((b) => b.at && b.at === e.at).map((b) => `${b.icon} ${b.name}`),
    ];
    const still = calm();
    const skip = h("button", { "data-op": "ui:close", class: "g-skip", type: "button" }, "Continue");
    const ov = h("div", { id: "game-levelup", class: still ? "static" : "", role: "dialog", "aria-label": theme?.copy?.level ?? "Level up" },
      h("div", { class: "g-lv-box" },
        still ? null : h("div", { class: "g-rings", "aria-hidden": "true" }, Array.from({ length: theme?.motion?.rings ?? 2 }, (_, i) => h("i", { style: `animation-delay:${i * 0.35}s` }))),
        art("crest", "crest"),
        h("h2", {}, theme?.copy?.level ?? "LEVEL UP"),
        h("p", { class: "g-lv-sub" }, fill(theme?.copy?.levelSub, { level: e.level, rank: rankAt(e.level) })),
        unlocked.length ? h("ul", { class: "g-unlocked" }, unlocked.map((u) => h("li", {}, u))) : null,
        skip));
    document.body.append(ov);
    sound("level");
    emit("level", e);
    if (!still) {
      GameFX.particles(theme, { power: 2.2, radial: true, y: innerHeight / 2 - 40 });
      GameFX.shake((theme?.motion?.shake ?? 0) + 4, 600);
    }
    skip.focus({ preventScroll: true });
    return new Promise((done) => {
      const close = () => { clearTimeout(t); ov.remove(); document.querySelectorAll("canvas.game-confetti").forEach((c) => c.remove()); done(); };
      const t = setTimeout(close, still ? 6000 : 4000);
      ov.addEventListener("click", close);
      ov._close = close;
    });
  }

  function play(e) {
    switch (e.kind) {
      case "score": return score(e);
      case "quest": return quest(e);
      case "loot": return loot(e);
      case "badge": return badge(e);
      case "zone": banner(e, "zone", 3500); sound("zone"); return later(1000);
      case "boss":
        banner(e, "boss big", 4000);
        GameFX.particles(theme, { power: 1.8 });
        GameFX.shake((theme?.motion?.shake ?? 0) + 6, 700);
        sound("boss");
        return later(1400);
      case "level": return levelUp(e);
      case "milestone":
        banner(e, `milestone ${e.what ?? ""}`, 4500);
        if (!calm()) GameFX.particles(theme, { power: e.what === "phase" || e.what === "goal" ? 1.6 : 0.8, radial: true });
        sound("quest");
        return later(1200);
    }
    return later(0);
  }

  const queue = [];
  let playing = false;
  async function pump() {
    if (playing) return;
    playing = true;
    while (queue.length) { const e = queue.shift(); if (last?.on) try { await play(e); } catch {} }
    playing = false;
  }

  /** Escape skips: the level-up first, then every card. Capture phase, so the board's Escape doesn't also run. */
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const ov = document.getElementById("game-levelup");
    const notes = layer.querySelectorAll(".g-note:not(.out)");
    if (!ov && !notes.length) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (ov) ov._close?.(); else notes.forEach(dismiss);
  }, true);

  let gen = 0;
  async function refresh() {
    const mine = ++gen;
    let s;
    try { s = await (await fetch("/api/game")).json(); } catch { return; }
    if (s.on && theme?.id !== s.theme) { try { theme = await (await fetch("/api/game/theme")).json(); } catch {} }
    if (mine !== gen) return; // an older answer must not look like a reset (seq going back) and replay events
    show(s);
  }
  /** Draw one /api/game answer: the HUD, the theme, and the events not played yet. */
  function show(s) {
    const wasOn = !!last?.on;
    last = s;
    applyTheme(s.on);
    const before = Math.max(seen ?? -1, stored() ?? -1);
    if (before < 0 || before > s.seq || !s.on) markSeen(s.seq); // first visit, a reset, or off: nothing old replays
    else if (s.seq > before) { queue.push(...s.events.filter((e) => e.seq > before).sort((a, b) => a.seq - b.seq)); markSeen(s.seq); }
    render(s);
    if (!s.on) {
      layer.replaceChildren();
      document.getElementById("game-levelup")?._close?.();
      if (wasOn && typeof currentPage === "function" && currentPage() === "map") showPage("board", true);
    }
    emit("state", s);
    pump();
  }

  // Re-read after every live change the page already reloads on, and now and then for the streak warning.
  const reload = reloadViews;
  reloadViews = function (force) { reload(force); refresh(); };
  setInterval(refresh, 60_000);

  /** Game mode on or off (G, the off button in the top bar, Settings → Misc): one write, a toast, a fresh read. */
  async function setOn(on) {
    const r = await op("game.set", { on: on ? "on" : "off" }, { quiet: true, refresh: false });
    if (r && r.ok === false) return;
    if (typeof toast === "function") toast(`Game mode ${on ? "on" : "off"}`);
    await refresh();
  }
  /** Its sound on or off; turning it on plays one coin (the click is the gesture the browser needs). */
  async function setSound(on) {
    const r = await op("game.set", { sound: on ? "on" : "off" }, { quiet: true, refresh: false });
    if (r && r.ok === false) return;
    await refresh();
    if (on) { GameFX.wake(); setTimeout(() => sound("coin"), 60); }
  }

  document.addEventListener("keydown", async (e) => {
    if (Keymap.action(e) !== "game.toggle") return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    setOn(!(last?.on));
  });

  // The off button beside the gear: shown only while the mode is on (CSS keys it on body.no-game).
  const offBtn = document.getElementById("game-off-btn");
  if (offBtn) {
    offBtn.addEventListener("click", () => setOn(false));
    const key = () => { const k = globalThis.Keymap?.display?.(Keymap.keyFor("game.toggle") ?? ""); return k ? ` (${k})` : ""; };
    offBtn.title = `Turn game mode off${key()}`;
  }

  globalThis.Game = {
    state: () => last, theme: () => theme, on: () => !!last?.on, refresh, setOn, setSound, sound, fill, art, rankAt, comboMeter, flame, riskText, justDone,
    /** fn(kind, data) on every refresh ("state") and every event played ("score", "quest", "boss", …). */
    listen(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  // The served page carries the first answer (server.ts), so the HUD is there at first paint; later ones are fetched.
  const seeded = globalThis.PageState?.seed.game;
  if (seeded?.state) { theme = seeded.theme ?? null; show(seeded.state); } else refresh();
})();
