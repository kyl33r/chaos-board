// A tiny Chrome DevTools Protocol driver for the media scripts (no dependencies, like keys-e2e.ts):
// launch a headless Chromium-family browser, open one page, evaluate, press keys, screenshot,
// rewrite API responses, and record a screencast.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const CANDIDATES = [
  process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  [process.env.HOME, "Library/Caches/ms-playwright", "chromium-1228", "chrome-mac-arm64", "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"].join("/"), // Playwright's browser
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].filter(Boolean) as string[];

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Playwright's headless shell, when installed: built for screenshots. A full Chrome for Testing in headless=new
 * mode can stall Page.captureScreenshot forever on some Macs (measured: never answers, even on a one-line page),
 * where the shell answers in under a second. Newest build first; null when there is none.
 */
export function headlessShell(): string | null {
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  const cache = [process.env.HOME, "Library/Caches/ms-playwright"].join("/"), linux = [process.env.HOME, ".cache/ms-playwright"].join("/");
  for (const root of [cache, linux]) {
    let dirs: string[] = [];
    try { dirs = readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell-")).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1])); } catch { continue; }
    for (const d of dirs) for (const arch of ["chrome-headless-shell-mac-arm64", "chrome-headless-shell-mac-x64", "chrome-headless-shell-linux64"]) {
      const bin = `${root}/${d}/${arch}/chrome-headless-shell`;
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

export type Rewrite = (path: string, body: string) => string | null;

export class Page {
  private ws!: WebSocket;
  private seq = 0;
  private pending = new Map<number, (v: any) => void>();
  private listeners = new Map<string, ((p: any) => void)[]>();
  proc!: ReturnType<typeof Bun.spawn>;
  width = 1600; height = 1000; scale = 2;

  /** `signal`: abort the launch (the browser is killed); a launch that fails also kills the browser it started. */
  static async launch(opts: { width?: number; height?: number; scale?: number; port?: number; signal?: AbortSignal; bin?: string } = {}) {
    const bin = opts.bin ?? CANDIDATES.find((p) => existsSync(p));
    if (!bin) throw new Error("no Chromium-family browser found; set CHAOS_BROWSER");
    const p = new Page();
    p.width = opts.width ?? 1600; p.height = opts.height ?? 1000; p.scale = opts.scale ?? 2;
    const port = opts.port ?? 9341;
    const profile = `${tmpdir()}/chaos-media-profile-${port}`;
    mkdirSync(profile, { recursive: true });
    p.proc = Bun.spawn([bin, "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run",
      "--no-default-browser-check", "--hide-scrollbars", "--force-color-profile=srgb", "--font-render-hinting=none",
      `--window-size=${p.width},${p.height}`, "about:blank"], { stdout: "ignore", stderr: "ignore" });
    const kill = () => { try { p.ws?.close(); } catch {} p.proc.kill(); };
    opts.signal?.addEventListener("abort", kill, { once: true });
    try {
    let target: any;
    for (let i = 0; i < 100 && !target && !opts.signal?.aborted; i++) {
      try { target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as any[]).find((t) => t.type === "page"); } catch {}
      if (!target) await sleep(100);
    }
    if (!target) throw new Error("browser did not start");
    p.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, j) => { p.ws.onopen = r; p.ws.onerror = () => j(new Error("the browser's debugging socket refused the connection")); });
    p.ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id && p.pending.has(d.id)) { p.pending.get(d.id)!(d); p.pending.delete(d.id); }
      else if (d.method) for (const f of p.listeners.get(d.method) ?? []) f(d.params);
    };
    await p.send("Page.enable");
    await p.send("Runtime.enable");
    await p.viewport(p.width, p.height, p.scale);
    } catch (e) { kill(); throw e; }
    return p;
  }

  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => this.pending.set(id, (d) => {
      if (d.error) console.error(`cdp ${method}: ${d.error.message}`);
      r(d.result);
    }));
  }

  on(method: string, f: (p: any) => void) { this.listeners.set(method, [...(this.listeners.get(method) ?? []), f]); }

  async viewport(width: number, height: number, scale = this.scale) {
    this.width = width; this.height = height; this.scale = scale;
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
  }

  /** Rewrite JSON responses whose path matches: `f(path, body)` returns a new body, or null to pass through. */
  async rewrite(pattern: string, f: Rewrite) {
    await this.send("Fetch.enable", { patterns: [{ urlPattern: pattern, requestStage: "Response" }] });
    this.on("Fetch.requestPaused", async (e) => {
      try {
        const { body, base64Encoded } = await this.send("Fetch.getResponseBody", { requestId: e.requestId });
        const text = base64Encoded ? Buffer.from(body, "base64").toString() : body;
        const out = f(new URL(e.request.url).pathname, text);
        if (out == null) return void this.send("Fetch.continueRequest", { requestId: e.requestId });
        await this.send("Fetch.fulfillRequest", { requestId: e.requestId, responseCode: e.responseStatusCode ?? 200,
          responseHeaders: (e.responseHeaders ?? []).filter((h: any) => !/^content-length$/i.test(h.name)), body: Buffer.from(out).toString("base64") });
      } catch { this.send("Fetch.continueRequest", { requestId: e.requestId }); }
    });
  }

  async goto(url: string, settle = 900) {
    await this.send("Page.navigate", { url });
    await this.until(`document.readyState === "complete"`);
    await sleep(settle);
  }

  async eval<T = any>(expr: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r?.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}\n  ${expr.slice(0, 200)}`);
    return r?.result?.value as T;
  }

  async until(expr: string, ms = 10_000) {
    const end = Date.now() + ms;
    for (;;) {
      try { if (await this.eval(expr)) return; } catch {}
      if (Date.now() > end) throw new Error(`timed out waiting for ${expr}`);
      await sleep(100);
    }
  }

  async key(key: string, opts: { ctrl?: boolean; meta?: boolean; shift?: boolean; code?: string; vk?: number } = {}) {
    const text = key.length === 1 && !opts.ctrl && !opts.meta ? key : undefined;
    const vk = opts.vk ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : ({ Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, ArrowLeft: 37, Tab: 9, Backspace: 8 } as any)[key] ?? 0);
    const code = opts.code ?? (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key === "/" || key === "?" ? "Slash" : key === " " ? "Space" : key);
    const modifiers = (opts.ctrl ? 2 : 0) | (opts.meta ? 4 : 0) | (opts.shift || key === "?" ? 8 : 0);
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    await this.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text } : {}) });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await sleep(120);
  }

  async type(text: string, delay = 45) {
    for (const ch of text) { await this.send("Input.insertText", { text: ch }); await sleep(delay); }
  }

  async click(selector: string) {
    const box = await this.eval<{ x: number; y: number } | null>(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!box) throw new Error(`no element ${selector}`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await this.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
    await sleep(250);
  }

  async screenshot(path: string) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(path, Buffer.from(data, "base64"));
  }

  /** Screencast frames (JPEG) with their timestamps; stop() returns them. */
  async startScreencast(quality = 92) {
    const frames: { data: string; t: number }[] = [];
    this.on("Page.screencastFrame", (f) => {
      frames.push({ data: f.data, t: f.metadata.timestamp });
      this.send("Page.screencastFrameAck", { sessionId: f.sessionId });
    });
    await this.send("Page.startScreencast", { format: "jpeg", quality, maxWidth: this.width * this.scale, maxHeight: this.height * this.scale, everyNthFrame: 1 });
    return async () => { await this.send("Page.stopScreencast"); return frames; };
  }

  close() { try { this.ws.close(); } catch {} this.proc.kill(); }
}
