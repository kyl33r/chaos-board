// Click-to-jump: where an item (or pane chip) takes you in cmux. Only switches focus or opens a
// viewer; never types into a pane.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { CONFIG } from "./config";
import { INBOX, type Item, type Pane } from "./store";
import { sh } from "./importer";

const dataDir = () => CONFIG.dataDir;
/** The coordinating pane (config masterSurface); null when not configured. */
/**
 * The master pane's surface, resolved live from cmux.master_session: a Claude session id (survives a
 * cmux restart and --resume), a pane name, or a surface UUID. The legacy cmux.master_surface (a
 * surface:N ref, valid only until cmux restarts) is still read when master_session is unset.
 */
export const masterSurface = (): string | null => {
  const v = CONFIG.masterSession || CONFIG.masterSurface;
  if (!v) return null;
  const db = (require("./config") as typeof import("./config")).currentDb();
  const live = (sql: string) => db?.query<{ surface: string }, [string]>(sql).get(v)?.surface ?? null;
  return live("SELECT surface FROM panes WHERE session_id = ? AND state != 'gone'")
    ?? live("SELECT surface FROM panes WHERE name = ? AND state != 'gone'")
    ?? (/^[0-9A-F]{8}-[0-9A-F]{4}-/i.test(v) || v.startsWith("surface:") ? v : null); // a surface UUID (or legacy ref) as given
};
const docRe = () => new RegExp(`^((?:${CONFIG.docDirs.map((d) => d.replace(/[^\\w-]/g, "")).join("|")})\\/[\\w./-]+\\.md)\\b`);

export interface Jump {
  pane?: { name: string; surface: string };
  doc?: string; // absolute path, opened in cmux's markdown viewer
  master?: boolean; // terminal command or a "say …" for the master: focus the master pane
  link?: string; // opened in the system browser (signed in to GitLab/GitHub), not cmux's
  label: string; // tooltip: everything the click does
  short: string; // button text: "Open <pane>", "Open PR !123", "Open doc", "Open master"
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Pane names the item mentions, in order of trust: owner, "pane X" in where, "in the X pane" in the title. */
function paneHints(i: Item, where: string): string[] {
  const out: string[] = [];
  if (i.owner_pane) out.push(i.owner_pane);
  const w = /\bpanes? ([\w.-]+)/.exec(where);
  if (w) out.push(w[1]);
  const t = /\bin the ([\w .-]+?) pane\b/i.exec(i.title);
  if (t) out.push(t[1]);
  return out;
}

export function resolveItem(db: Database, i: Item): Jump | null {
  const panes = db.query<Pane, []>("SELECT * FROM panes WHERE state != 'gone'").all();
  const byNorm = new Map(panes.map((p) => [norm(p.name), p]));
  const where = (i.meta ?? "").split(" · ")[0];

  let pane = paneHints(i, where).map((h) => byNorm.get(norm(h))).find(Boolean);
  const link = i.link || undefined;
  const docRel = docRe().exec(where)?.[1];
  const doc = docRel && existsSync(`${dataDir()}/${docRel}`) ? `${dataDir()}/${docRel}` : undefined;
  const command =
    !!masterSurface() && !!i.needs_you && (/\bterminal\b|^ssh |^bun run /.test(where) || /^(\w+-npm|bun run|ssh) |\bbun run \S+|\bsay "/.test(i.title));

  if (!pane && !doc && !command) {
    // A table with exactly one pane owns its items (PRs mostly).
    const own = db
      .query<Pane, [number, string]>(
        "SELECT p.* FROM panes p JOIN tables t ON t.id = p.table_id WHERE p.table_id = ? AND t.name != ? AND p.state != 'gone'",
      )
      .all(i.table_id, INBOX);
    if (own.length === 1) pane = own[0];
  }

  const p = pane ? { name: pane.name, surface: pane.surface } : undefined;
  const pr = i.kind === "pr" ? /(![0-9]+|#[0-9]+)/.exec(i.title)?.[1] : undefined;
  const linkShort = pr ? `Open PR ${pr}` : "Open link";
  if (p) return { pane: p, link, label: `${link ? "open link + " : ""}focus pane ${p.name}`, short: link ? linkShort : `Open ${p.name}` };
  if (doc) return { doc, link, label: `open ${docRel} in the markdown viewer`, short: "Open doc" };
  if (command) return { master: true, link, label: "focus the master pane", short: "Open master" };
  if (link) return { link, label: "open link in the system browser", short: linkShort };
  return null;
}

/** A doc by its path under the data dir, in one of the configured doc folders (search palette results). */
export function resolveDoc(rel: string): Jump | null {
  if (!docRe().test(rel) || /\.\./.test(rel) || !existsSync(`${dataDir()}/${rel}`)) return null;
  return { doc: `${dataDir()}/${rel}`, label: `open ${rel} in the markdown viewer`, short: "Open doc" };
}

/**
 * The handoff note a closed pane left: the newest <anything>-<pane>.md in the panes.handoff_dir setting
 * (names sort by their date prefix). Null when the setting is empty or no note exists.
 */
export function handoffFor(db: Database, pane: string): string | null {
  if (!pane) return null;
  const raw = String((require("./settings") as typeof import("./settings")).getSetting(db, "panes.handoff_dir") ?? "");
  if (!raw) return null;
  const dir = raw.replace(/^~(?=\/|$)/, homedir());
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; }
  const hit = names.filter((n) => n.endsWith(`-${pane}.md`)).sort().at(-1);
  return hit ? `${dir}/${hit}` : null;
}

export function resolveHandoff(db: Database, pane: string): Jump | null {
  const doc = handoffFor(db, pane);
  return doc ? { doc, label: `open ${pane}'s handoff note in the markdown viewer`, short: "Handoff" } : null;
}

export function resolvePane(db: Database, name: string): Jump | null {
  const p = db.query<Pane, [string]>("SELECT * FROM panes WHERE name = ?").get(name);
  return p ? { pane: { name: p.name, surface: p.surface }, label: `focus pane ${p.name}`, short: "Open" } : null;
}

/** The cmux calls jumps make; tests swap these to record calls instead of driving cmux. */
export const cmux = {
  run: (cmd: string[]) => run(cmd),
  // Ids and refs both: the board stores surface UUIDs (they survive a cmux restart; surface:N refs don't).
  tree: () => sh(["cmux", "tree", "--all", "--json", "--id-format", "both"]),
  /** The surface that has keyboard focus right now (cmux identify's "focused"), by UUID. */
  focused: async (): Promise<string | null> => { try { const f = JSON.parse(await sh(["cmux", "identify", "--json", "--id-format", "both"])).focused; return f?.surface_id ?? f?.surface_ref ?? null; } catch { return null; } },
};

async function run(cmd: string[]): Promise<boolean> {
  const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  const t = setTimeout(() => p.kill(), 5000);
  const code = await p.exited;
  clearTimeout(t);
  return code === 0;
}

/** A live surface: its UUID (what the board stores) and this run's refs (handles cmux also accepts). */
interface Where { surface: string; ref: string; workspace: string; window: string; title: string }

async function liveSurfaces(): Promise<{ all: Where[]; active?: Where }> {
  const tree = JSON.parse(await cmux.tree());
  const all: Where[] = [];
  for (const w of tree.windows ?? [])
    for (const ws of w.workspaces ?? [])
      for (const p of ws.panes ?? [])
        for (const s of p.surfaces ?? []) all.push({ surface: s.id ?? s.ref, ref: s.ref, workspace: ws.id ?? ws.ref, window: w.id ?? w.ref, title: s.title ?? "" });
  const a = tree.active;
  return { all, active: a && all.find((x) => x.surface === (a.surface_id ?? a.surface_ref) || x.ref === a.surface_ref) };
}

/** A stored surface (a UUID, or a legacy surface:N ref) → the live surface, if it exists now. */
export async function liveSurface(stored: string): Promise<Where | null> {
  const { all } = await liveSurfaces();
  return all.find((x) => x.surface === stored || x.ref === stored) ?? null;
}

export interface Focus { focused: string | null; why?: string }

/**
 * Switch cmux to exactly this surface: its window (when another one has focus), its workspace, then the
 * panel. Never matches by title (several panes can share one). Afterwards it checks which surface really
 * has focus (cmux identify), retries once, and reports why when it still isn't the target.
 */
export async function focusSurface(surface: string): Promise<Focus> {
  const { all, active } = await liveSurfaces();
  const hit = all.find((x) => x.surface === surface || x.ref === surface);
  if (!hit) return { focused: null, why: `${surface} is not in cmux any more` };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!active || active.window !== hit.window || attempt) await cmux.run(["cmux", "focus-window", "--window", hit.window]);
    const ok =
      (await cmux.run(["cmux", "workspace", "select", "--workspace", hit.workspace, "--window", hit.window])) &&
      (await cmux.run(["cmux", "focus-panel", "--panel", hit.surface, "--workspace", hit.workspace, "--window", hit.window]));
    const now = await cmux.focused();
    if (ok && (now === hit.surface || now === hit.ref)) return { focused: `${hit.ref} in ${hit.workspace}` };
    if (attempt) return { focused: null, why: ok ? `focus went to ${now ?? "nothing"}, not ${hit.surface}` : "cmux refused the focus command" };
  }
  return { focused: null, why: "unreachable" };
}

/**
 * Paste text into a pane's composer (never Enter), then jump focus there, so the person lands in the
 * pane with the text waiting. Focus happens even when the paste is refused (a draft or dialog is open):
 * the caller then offers the clipboard. focused is null when the pane can't be found.
 */
export async function pasteAndFocus(surface: string, text: string): Promise<{ sent: boolean } & Focus> {
  const sent = await pasteTo(surface, text);
  return { sent, ...(await focusSurface(surface)) };
}

/**
 * Put a prompt in the master pane's composer without submitting it: the owner reviews and presses Enter.
 * `--paste` keeps newlines as newlines (typed keystrokes would press Enter at each one). Without
 * `--force`, cmux refuses when the composer already holds a draft or a dialog is open.
 */
export async function askMaster(text: string): Promise<{ sent: boolean } & Focus> {
  const MASTER_SURFACE = masterSurface();
  if (!MASTER_SURFACE) return { sent: false, focused: null };
  return pasteAndFocus(MASTER_SURFACE, text);
}

/** Paste text into a pane's composer (`--paste`, never Enter): the person reads it and submits it. */
/** A fresh terminal in its own cmux workspace, focused; returns its surface UUID (or null). */
export async function newTerminal(name: string): Promise<string | null> {
  try {
    const out = await sh(["cmux", "workspace", "create", "--name", name, "--focus", "true"]);
    const ref = /workspace:\d+/.exec(out)?.[0];
    if (!ref) return null;
    for (const w of JSON.parse(await cmux.tree()).windows ?? [])
      for (const ws of w.workspaces ?? [])
        if (ws.ref === ref) return ws.panes?.[0]?.surfaces?.find((s: { type?: string }) => s.type === "terminal")?.id ?? null;
  } catch {}
  return null;
}

export function pasteTo(surface: string, text: string): Promise<boolean> {
  return cmux.run(["cmux", "send", "--paste", "--surface", surface, "--", text]);
}

/** Carry out a jump. Returns what it did. */
export async function perform(j: Jump): Promise<string[]> {
  const did: string[] = [];
  if (j.link && /^https:\/\//.test(j.link) && (await run(["/usr/bin/open", j.link]))) did.push("opened link");
  if (j.pane) {
    const r = await focusSurface(j.pane.surface);
    did.push(r.focused ? `focused pane ${j.pane.name} (${r.focused})` : `couldn't focus ${j.pane.name}: ${r.why}`);
  } else if (j.doc) {
    // Open the viewer in the workspace the person is looking at (the board's own), not the server's.
    const { active } = await liveSurfaces();
    const env = { ...process.env, ...(active ? { CMUX_WORKSPACE_ID: active.workspace } : {}) };
    let code = 1;
    try { code = await Bun.spawn(["cmux", "markdown", "open", j.doc], { stdout: "ignore", stderr: "ignore", env }).exited; } catch {} // no cmux installed
    if (code === 0) did.push(`opened ${j.doc.replace(dataDir() + "/", "")}`);
  } else if (j.master && masterSurface()) {
    const r = await focusSurface(masterSurface()!);
    did.push(r.focused ? `focused master pane (${r.focused})` : `couldn't focus the master pane: ${r.why}`);
  }
  return did;
}
