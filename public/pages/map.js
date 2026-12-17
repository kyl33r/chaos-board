// Map (game mode only, key M): GET /api/game/map drawn as SVG in its 1000-wide world. Tags are zones, items
// are nodes on each zone's path (done ones lit), "you are here" pulses, each zone's oldest open item is its
// boss gate. Beside it: the character card, today's quest log, the boss, the campaigns (goals), and the sound
// controls. Clicking a node opens the item's drawer. A score on a mapped item lights its node up.
(() => {
  const NS = "http://www.w3.org/2000/svg";
  let root = null, map = null, unlisten = null, themes = null, bossDown = null;
  const flash = new Set();

  function sv(tag, attrs = {}, ...kids) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? "" : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
    return el;
  }
  /** A theme art string as a nested <svg> placed at (x, y), size w×w. */
  function artAt(key, x, y, w, color) {
    const src = Game.theme()?.art?.[key];
    if (!src) return sv("circle", { cx: x + w / 2, cy: y + w / 2, r: w / 2, fill: color });
    const el = new DOMParser().parseFromString(src.replace("<svg", `<svg xmlns="${NS}"`), "image/svg+xml").documentElement;
    if (el.nodeName !== "svg") return sv("circle", { cx: x + w / 2, cy: y + w / 2, r: w / 2, fill: color });
    for (const [k, v] of Object.entries({ x, y, width: w, height: w, style: `color:${color}` })) el.setAttribute(k, v);
    return document.importNode(el, true);
  }
  const W = () => Game.theme()?.words ?? {};
  const open = (id) => openDetails({ kind: "item", id });

  async function load() {
    if (!Game.on()) { map = null; return render(); }
    try { map = await (await fetch("/api/game/map")).json(); } catch { toast("couldn't load the map", "err"); }
    render();
    flash.clear();
  }

  // ---- the SVG map ----
  function node(n) {
    const cls = `g-node${n.done ? " done" : ""}${n.here ? " here" : ""}${n.boss ? " boss" : ""}${flash.has(n.id) ? " lighting" : ""}`;
    const color = n.boss ? "var(--g-boss)" : n.done ? "var(--g-done)" : n.here ? "var(--g-here)" : "var(--g-open)";
    const kids = [sv("title", {}, `#${n.id} ${n.title}${n.boss ? ` · ${W().boss} · ${W().hp} ${n.hp}` : ""}`)];
    if (n.here) kids.push(sv("circle", { class: "g-here-pulse", cx: n.x, cy: n.y, r: 16 }), sv("circle", { class: "g-here-ring", cx: n.x, cy: n.y, r: 17 }));
    if (n.boss) {
      const max = Math.max(10, n.hp ?? 1), hp = Math.min(max, n.hp ?? 1);
      kids.push(artAt("boss", n.x - 19, n.y - 22, 38, color),
        sv("rect", { class: "g-hp-back", x: n.x - 22, y: n.y + 18, width: 44, height: 5, rx: 2.5 }),
        sv("rect", { class: "g-hp", x: n.x - 22, y: n.y + 18, width: (44 * hp) / max, height: 5, rx: 2.5 }),
        sv("text", { class: "g-hp-text", x: n.x, y: n.y + 34, "text-anchor": "middle" }, `${W().hp ?? "HP"} ${n.hp}`));
    } else {
      kids.push(sv("circle", { class: "g-node-bg", cx: n.x, cy: n.y, r: 13 }), artAt("node", n.x - 11, n.y - 11, 22, color));
    }
    return sv("g", { class: cls, "data-id": n.id, "data-op": "show", tabindex: 0, role: "button", "aria-label": `#${n.id} ${n.title}${n.done ? " (done)" : ""}`,
      onclick: () => open(n.id), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(n.id); } } }, kids);
  }

  function zone(z) {
    const pts = z.nodes.map((n) => `${n.x},${n.y}`).join(" ");
    const lit = [];
    for (let i = 1; i < z.nodes.length; i++) if (z.nodes[i - 1].done && z.nodes[i].done) lit.push(sv("line", { class: "g-path lit", x1: z.nodes[i - 1].x, y1: z.nodes[i - 1].y, x2: z.nodes[i].x, y2: z.nodes[i].y }));
    const label = z.label.length > 34 ? `${z.label.slice(0, 33)}…` : z.label;
    return sv("g", { class: `g-zone${z.cleared ? " cleared" : ""}`, "data-zone": z.name },
      sv("rect", { class: "g-zone-bg", x: z.x, y: z.y, width: z.w, height: z.h, rx: 14 }),
      sv("text", { class: "g-zone-name", x: z.x + 14, y: z.y + 26 }, sv("title", {}, z.label), label),
      sv("text", { class: "g-zone-count", x: z.x + z.w - 14, y: z.y + 26, "text-anchor": "end" }, `${z.done}/${z.total}`),
      sv("rect", { class: "g-zone-bar-back", x: z.x + 14, y: z.y + 34, width: z.w - 28, height: 3, rx: 1.5 }),
      sv("rect", { class: "g-zone-bar", x: z.x + 14, y: z.y + 34, width: z.total ? ((z.w - 28) * z.done) / z.total : 0, height: 3, rx: 1.5 }),
      z.nodes.length > 1 ? sv("polyline", { class: "g-path", points: pts }) : null,
      lit, z.nodes.map(node),
      z.cleared ? sv("g", { class: "g-ribbon", transform: `translate(${z.x + z.w - 118}, ${z.y + z.h - 38})` },
        sv("path", { d: "M0 0h108l-10 12 10 12H0z" }), sv("text", { x: 46, y: 16, "text-anchor": "middle" }, (W().cleared ?? "cleared").toUpperCase())) : null);
  }

  function mapSvg() {
    if (!map.zones.length) return h("p", { class: "muted g-empty" }, "The board is empty: nothing to explore yet.");
    return sv("svg", { class: "g-map", viewBox: `0 0 ${map.width} ${map.height}`, role: "img", "aria-label": W().map ?? "Map" }, map.zones.map(zone));
  }

  function campaigns() {
    if (!map.campaigns.length) return null;
    return h("section", { class: "g-panel g-campaigns" }, h("h3", {}, `${W().campaign ?? "Goal"}s`),
      map.campaigns.map((c) => h("div", { class: `g-camp${c.cleared ? " cleared" : ""}` },
        h("div", { class: "g-camp-head" }, h("b", {}, c.title), h("span", { class: "muted" }, `${c.done}/${c.total}`), c.cleared ? h("span", { class: "g-tag-cleared" }, W().cleared ?? "cleared") : null),
        h("ol", { class: "g-steps" }, c.steps.map((s) => h("li", { class: `${s.done ? "done" : ""}${s.here ? " here" : ""}` },
          h("button", { "data-op": "show", type: "button", title: `#${s.id} ${s.title}`, onclick: () => open(s.id) }, h("i"), h("span", {}, s.title))))))));
  }

  // ---- side panels ----
  function character(s) {
    const pct = Math.round(((s.xp - s.level_from) / Math.max(1, s.level_to - s.level_from)) * 100);
    return h("section", { class: "g-panel g-char" },
      h("h3", {}, W().character ?? "Character"),
      h("div", { class: "g-char-top" }, Game.art("crest", "g-char-crest"),
        h("div", {}, h("div", { class: "g-char-lv" }, `${W().level ?? "Level"} ${s.level}`), h("div", { class: "g-char-rank" }, s.rank), s.title ? h("div", { class: "muted small" }, s.title) : null)),
      h("div", { class: "g-xpbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct), "aria-label": "XP to the next level" }, h("i", { style: `width:${pct}%` })),
      h("div", { class: "muted small" }, `${s.xp} / ${s.level_to} ${W().xp ?? "XP"}`),
      h("div", { class: "g-char-row" },
        h("span", { class: `g-streak${s.streak ? " lit" : ""}` }, Game.flame(), `${s.streak}-day ${W().streak ?? "streak"}`),
        s.combo >= 1 && s.combo_until ? Game.comboMeter(s, "big") : h("span", { class: "muted small" }, `${W().combo ?? "combo"}: close items within ${Math.round(s.combo_window_s / 60)} min`)),
      s.streak_at_risk ? h("p", { class: "g-risk", role: "status" }, Game.riskText(s)) : null,
      h("h4", {}, W().badges ?? "Badges"),
      h("ul", { class: "g-badges" }, s.badges.map((b) => h("li", { class: b.unlocked ? "unlocked" : "locked", title: b.unlocked ? b.name : `${b.name}: ${b.how}` },
        h("span", { class: "g-icon" }, b.unlocked ? b.icon : "?"), h("span", {}, h("b", {}, b.name), b.unlocked ? null : h("small", {}, b.how))))));
  }

  function questLog(s) {
    return h("section", { class: "g-panel g-quests" }, h("h3", {}, W().questlog ?? "Quests"),
      h("ul", {}, s.quests.map((q) => h("li", { class: `g-quest${q.done ? " done" : ""}${Game.justDone.has(q.id) ? " tick" : ""}`, "data-quest": q.id },
        h("span", { class: "g-check", "aria-hidden": "true" }, q.done ? "✓" : ""),
        h("span", { class: "g-qlabel" }, q.label),
        h("span", { class: "g-qbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(q.goal), "aria-valuenow": String(q.cur), "aria-label": q.label }, h("i", { style: `width:${Math.round((100 * q.cur) / q.goal)}%` })),
        h("span", { class: "g-qnum muted" }, `${q.cur}/${q.goal}`),
        h("span", { class: "g-qxp" }, `+${q.xp}`)))),
      s.titles.length ? h("p", { class: "muted small" }, `${W().loot ?? "Loot"}: ${s.titles.join(", ")}`) : null);
  }

  function boss(s) {
    const b = bossDown ?? s.boss;
    const head = h("h3", {}, W().boss ?? "Boss");
    if (!b) return h("section", { class: "g-panel g-boss" }, head, h("p", { class: "muted" }, "No boss: nothing has been open a day."));
    const max = Math.max(10, b.hp ?? 0), hp = bossDown ? 0 : b.hp;
    return h("section", { class: `g-panel g-boss${bossDown ? " defeated" : ""}` }, head,
      h("div", { class: "g-boss-row" }, Game.art("boss", "g-boss-art"),
        h("div", {},
          h("button", { "data-op": "show", type: "button", class: "g-boss-title", onclick: () => open(b.id) }, `#${b.id} ${b.title}`),
          b.zone ? h("div", { class: "muted small" }, b.zone) : null,
          h("div", { class: "g-hpbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(max), "aria-valuenow": String(hp), "aria-label": W().hp ?? "HP" }, h("i", { style: `width:${(100 * hp) / max}%` })),
          h("div", { class: "muted small" }, bossDown ? "defeated" : `${W().hp ?? "HP"} ${b.hp} · open ${b.days} day${b.days === 1 ? "" : "s"}`))));
  }

  function controls(s) {
    const snd = h("input", { "data-op": "game.set", type: "checkbox", checked: s.sound, "aria-label": "Sound" });
    snd.addEventListener("change", async () => {
      await op("game.set", { sound: snd.checked ? "on" : "off" }, { quiet: true, refresh: false });
      await Game.refresh();
      if (snd.checked) { GameFX.wake(); setTimeout(() => Game.sound("coin"), 60); } // the click was the gesture
    });
    const vol = h("input", { "data-op": "game.set", type: "range", min: "0", max: "1", step: "0.05", value: String(s.volume), "aria-label": "Volume", disabled: !s.sound });
    vol.addEventListener("change", async () => {
      await op("game.set", { volume: Number(vol.value) }, { quiet: true, refresh: false });
      await Game.refresh();
      Game.sound("coin");
    });
    const pick = h("select", { "data-op": "game.theme", "aria-label": "Game theme" }, (themes ?? [{ id: s.theme, label: Game.theme()?.label ?? s.theme }]).map((t) => h("option", { value: t.id, selected: t.id === s.theme }, t.label)));
    pick.addEventListener("change", async () => { await op("game.theme", { name: pick.value }, { quiet: true, refresh: false }); await Game.refresh(); load(); });
    return h("div", { class: "g-controls" },
      h("label", {}, snd, " Sound"), h("label", { class: "g-vol" }, "Volume ", vol), h("label", {}, "Theme ", pick));
  }

  const ORDER = ["coin", "quest", "chest", "level", "boss", "zone"];
  const length = (x) => ((x.notes.length - 1) * x.step + x.dur) * 1000;
  function audition(s) {
    const sounds = Game.theme()?.sounds ?? {};
    const names = [...ORDER.filter((k) => sounds[k]), ...Object.keys(sounds).filter((k) => !ORDER.includes(k))];
    const off = !s.sound;
    const all = async () => { for (const n of names) { Game.sound(n); await new Promise((r) => setTimeout(r, length(sounds[n]) + 200)); } };
    return h("section", { class: "g-panel g-audition" }, h("h3", {}, "Audition sounds"),
      off ? h("p", { class: "muted small" }, "Turn Sound on to hear them.") : null,
      h("div", { class: "g-audition-row" },
        names.map((n) => h("button", { "data-op": "ui:audition", type: "button", "data-sound": n, disabled: off, onclick: () => Game.sound(n) }, n)),
        h("button", { "data-op": "ui:audition", type: "button", class: "g-all", "data-sound": "all", disabled: off, onclick: all }, "Play all")));
  }

  function render() {
    if (!root) return;
    const s = Game.state();
    if (!s?.on) {
      root.replaceChildren(h("section", { class: "g-map-page off" }, h("h2", {}, "Map"), h("p", { class: "muted" }, "Game mode is off. Press G to turn it on.")));
      return;
    }
    if (!map) { root.replaceChildren(h("section", { class: "g-map-page" }, h("p", { class: "muted" }, "Loading…"))); return; }
    root.replaceChildren(h("section", { class: "g-map-page" },
      h("div", { class: "sect-head g-map-head" }, h("h2", {}, W().map ?? "Map", " ", h("span", { class: "muted" }, Game.theme()?.label ?? "")), controls(s)),
      h("div", { class: "g-map-grid" },
        h("div", { class: "g-map-main" }, h("div", { class: "g-panel g-map-box" }, mapSvg()), campaigns()),
        h("aside", { class: "g-side" }, character(s), questLog(s), boss(s), audition(s)))));
  }

  function onGame(kind, e) {
    if (kind === "state") return render();
    if (kind === "score" && e.item) { flash.add(e.item); load(); return; }
    if (kind === "boss") {
      bossDown = { id: e.item, title: e.title, hp: 0, days: 0 };
      render();
      setTimeout(() => { bossDown = null; load(); }, GameFX.calm() ? 1200 : 2000);
      return;
    }
    if (kind === "zone" || kind === "quest") render();
  }

  (globalThis.Pages ??= {}).map = {
    enabled: () => Game.on(),
    mount(el) {
      root = el;
      unlisten = Game.listen(onGame);
      render();
      load();
      if (!themes) op("game.theme", {}, { quiet: true, refresh: false }).then((r) => { if (r.ok) { themes = r.result.themes; render(); } });
    },
    reload: () => load(),
    unmount() { unlisten?.(); root = null; },
  };
})();
