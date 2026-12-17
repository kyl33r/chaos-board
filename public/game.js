// Game mode on the page (docs/game.md): a bar under the header (level, XP, streak, combo), confetti and a
// "+XP" toast when the score goes up, an optional short tone, and the game.toggle key (G). Off: no bar,
// nothing drawn, one small GET per refresh.
(() => {
  let last = null;
  const top = document.getElementById("top");
  const hud = document.createElement("div");
  hud.id = "game-hud";
  hud.hidden = true;
  top.append(hud);

  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function confetti() {
    if (calm()) return;
    const c = document.createElement("canvas");
    c.className = "game-confetti";
    c.width = innerWidth; c.height = innerHeight;
    document.body.append(c);
    const g = c.getContext("2d");
    const hues = [12, 45, 140, 200, 280, 330];
    const bits = Array.from({ length: 140 }, () => ({
      x: innerWidth / 2 + (Math.random() - 0.5) * 200, y: innerHeight / 3,
      vx: (Math.random() - 0.5) * 14, vy: -Math.random() * 12 - 4, r: Math.random() * 6 + 3,
      h: hues[(Math.random() * hues.length) | 0], a: Math.random() * Math.PI,
    }));
    const t0 = performance.now();
    (function frame(t) {
      const k = (t - t0) / 1400;
      g.clearRect(0, 0, c.width, c.height);
      for (const b of bits) {
        b.vy += 0.35; b.x += b.vx; b.y += b.vy; b.a += 0.2;
        g.save(); g.globalAlpha = Math.max(0, 1 - k); g.translate(b.x, b.y); g.rotate(b.a);
        g.fillStyle = `hsl(${b.h} 85% 58%)`; g.fillRect(-b.r / 2, -b.r / 4, b.r, b.r / 2); g.restore();
      }
      if (k < 1) requestAnimationFrame(frame); else c.remove();
    })(t0);
  }

  function tone(up) {
    try {
      const a = new AudioContext(), o = a.createOscillator(), v = a.createGain();
      o.frequency.value = up ? 880 : 660; o.type = "triangle";
      v.gain.setValueAtTime(0.08, a.currentTime); v.gain.exponentialRampToValueAtTime(0.001, a.currentTime + 0.25);
      o.connect(v).connect(a.destination); o.start(); o.stop(a.currentTime + 0.25);
    } catch {}
  }

  function render(s) {
    hud.hidden = !s.on;
    if (!s.on) return;
    const pct = Math.round(((s.xp - s.level_from) / Math.max(1, s.level_to - s.level_from)) * 100);
    const left = s.quests.filter((q) => !q.done).length;
    hud.innerHTML = "";
    const lv = Object.assign(document.createElement("span"), { className: "lv", textContent: `Lv ${s.level} · ${s.rank}` });
    const bar = Object.assign(document.createElement("span"), { className: "bar", title: `${s.xp} / ${s.level_to} XP` });
    const fill = Object.assign(document.createElement("i"), {});
    bar.append(fill);
    const xp = Object.assign(document.createElement("span"), { className: "xp muted", textContent: `${s.xp}/${s.level_to} XP` });
    const streak = Object.assign(document.createElement("span"), { textContent: `${s.streak}-day streak` });
    const quests = Object.assign(document.createElement("span"), { className: "muted", textContent: `${left} quest${left === 1 ? "" : "s"} left` });
    hud.append(lv, bar, xp, streak, quests);
    if (s.combo >= 2) hud.append(Object.assign(document.createElement("span"), { className: "combo", textContent: `combo ×${s.combo}` }));
    if (s.next) hud.append(Object.assign(document.createElement("span"), { className: "muted next", textContent: `next: #${s.next.id} ${s.next.title.slice(0, 40)}` }));
    requestAnimationFrame(() => { fill.style.width = `${pct}%`; });
  }

  async function refresh() {
    let s;
    try { s = await (await fetch("/api/game")).json(); } catch { return; }
    if (last && s.on && s.xp > last.xp) {
      const up = s.level > last.level;
      confetti();
      if (typeof toast === "function") toast(up ? `Level ${s.level} · ${s.rank}` : `+${s.xp - last.xp} XP`, "ok");
      if (s.sound) tone(up);
    }
    last = s;
    render(s);
  }

  // Re-read after every live change the page already reloads on.
  const reload = reloadViews;
  reloadViews = function (force) { reload(force); refresh(); };

  document.addEventListener("keydown", async (e) => {
    if (Keymap.action(e) !== "game.toggle") return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    const on = !(last?.on);
    await op("game.set", { on: on ? "on" : "off" }, { quiet: true, refresh: false });
    if (typeof toast === "function") toast(`Game mode ${on ? "on" : "off"}`);
    last = null;
    refresh();
  });

  refresh();
})();
