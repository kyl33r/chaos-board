// Game mode's effects (docs/game.md): particles, screen shake and the WebAudio synth, all driven by the game
// theme (game-themes/*.json). Reduced motion: no particles, no shake. Sound: no AudioContext exists until a
// pointerdown or keydown after sound was turned on (browsers block audio before a gesture anyway).
(() => {
  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function drawShape(g, shape, r) {
    if (shape === "circle") { g.beginPath(); g.arc(0, 0, r / 2, 0, Math.PI * 2); g.fill(); return; }
    if (shape === "spark") { g.fillRect(-r, -r / 6, r * 2, r / 3); g.fillRect(-r / 6, -r, r / 3, r * 2); return; }
    if (shape === "star") {
      g.beginPath();
      for (let i = 0; i < 10; i++) { const a = (i * Math.PI) / 5, d = i % 2 ? r / 2.4 : r; g.lineTo(Math.cos(a) * d, Math.sin(a) * d); }
      g.closePath(); g.fill(); return;
    }
    g.fillRect(-r / 2, -r / 4, r, r / 2);
  }

  /** A burst of the theme's particles from (x, y); power scales count, speed and life. */
  function particles(theme, { x = innerWidth / 2, y = innerHeight / 3, power = 1, radial = false } = {}) {
    if (calm()) return;
    const p = theme?.particles ?? { count: 80, colors: ["#888"], shapes: ["square"] };
    const burst = theme?.motion?.burst ?? 1;
    const c = document.createElement("canvas");
    c.className = "game-confetti";
    c.width = innerWidth; c.height = innerHeight;
    document.body.append(c);
    const g = c.getContext("2d");
    const n = Math.round(Math.min(400, Math.max(12, p.count * power)));
    const pick = (a) => a[(Math.random() * a.length) | 0];
    const bits = Array.from({ length: n }, () => {
      const a = Math.random() * Math.PI * 2, v = (radial ? 6 + Math.random() * 10 : 4 + Math.random() * 8) * burst * Math.min(1.6, 0.7 + power / 2);
      return {
        x: x + (radial ? 0 : (Math.random() - 0.5) * 160), y,
        vx: radial ? Math.cos(a) * v : (Math.random() - 0.5) * 14 * burst, vy: radial ? Math.sin(a) * v : -Math.random() * 12 * burst - 4,
        r: Math.random() * 6 + 4, c: pick(p.colors), s: pick(p.shapes), a: Math.random() * Math.PI, spin: (Math.random() - 0.5) * 0.4,
      };
    });
    const life = 1200 + 500 * Math.min(2, power), t0 = performance.now();
    (function frame(t) {
      const k = (t - t0) / life;
      g.clearRect(0, 0, c.width, c.height);
      for (const b of bits) {
        b.vy += radial ? 0.12 : 0.35; b.vx *= 0.99; b.x += b.vx; b.y += b.vy; b.a += b.spin;
        g.save(); g.globalAlpha = Math.max(0, 1 - k); g.translate(b.x, b.y); g.rotate(b.a); g.fillStyle = b.c;
        drawShape(g, b.s, b.r); g.restore();
      }
      if (k < 1 && c.isConnected) requestAnimationFrame(frame); else c.remove();
    })(t0);
    return c;
  }

  /** Shake the page (not the overlays) by up to px pixels. Transforming body would unpin fixed elements. */
  function shake(px, ms = 380) {
    if (calm() || !(px > 0)) return;
    const frames = Array.from({ length: 8 }, (_, i) => {
      const d = px * (1 - i / 8);
      return { transform: `translate(${(Math.random() - 0.5) * 2 * d}px, ${(Math.random() - 0.5) * 2 * d}px)` };
    });
    frames.push({ transform: "none" });
    for (const el of document.querySelectorAll("#top, main.page:not([hidden])")) el.animate?.(frames, { duration: ms, easing: "ease-out" });
  }

  // ---- sound ----
  let ctx = null, want = () => false;
  function unlock() {
    if (!want()) return;
    try {
      const AC = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!ctx && AC) ctx = new AC();
      if (ctx?.state === "suspended") ctx.resume();
    } catch {}
  }
  addEventListener("pointerdown", unlock, true);
  addEventListener("keydown", unlock, true);

  /** Theme sound `name`: an oscillator per note, `step` apart, each enveloped over `dur`; optional lowpass and noise. */
  function play(name, synth, { volume = 0.5, pitch = 1 } = {}) {
    if (!ctx || ctx.state !== "running" || !synth || !(volume > 0)) return;
    if (globalThis.__gameSoundsLog) (globalThis.__gameSounds ??= []).push({ name, notes: synth.notes.map((n) => n * pitch), wave: synth.wave, gain: synth.gain });
    const t0 = ctx.currentTime + 0.01, peak = Math.min(1, synth.gain * volume);
    const out = ctx.createGain();
    out.gain.value = 1;
    let head = out;
    if (synth.filter) { const f = ctx.createBiquadFilter(); f.type = "lowpass"; f.frequency.value = synth.filter; f.connect(out); head = f; }
    out.connect(ctx.destination);
    const env = (start, len) => {
      const v = ctx.createGain();
      v.gain.setValueAtTime(0.0001, start);
      v.gain.linearRampToValueAtTime(peak, start + Math.min(0.02, len / 4));
      v.gain.exponentialRampToValueAtTime(0.0001, start + len);
      v.connect(head);
      return v;
    };
    synth.notes.forEach((hz, i) => {
      const start = t0 + i * synth.step, o = ctx.createOscillator();
      o.type = synth.wave; o.frequency.value = hz * pitch;
      o.connect(env(start, synth.dur));
      o.start(start); o.stop(start + synth.dur + 0.05);
    });
    if (synth.noise) {
      const len = Math.ceil(ctx.sampleRate * synth.dur), buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = ctx.createBufferSource();
      src.buffer = buf; src.connect(env(t0, synth.dur)); src.start(t0);
    }
  }

  globalThis.GameFX = {
    calm, particles, shake, play,
    /** Sound is allowed when this says so (game on and sound on); checked on every gesture. */
    soundWhen(f) { want = f; },
    /** After a control turned sound on: the page has had its gesture by then. */
    wake: unlock,
  };
})();
