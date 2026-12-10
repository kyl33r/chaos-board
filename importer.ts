// Auto items, read-only from files another tool already writes into the data dir:
//   needs.d/*.tsv rows, cached open MR/PR rows (.prs-cache/*.tsv), and Claude panes
//   (cmux tree titles + ~/.claude/sessions/<pid>.json status). Never reads pane screens.
// New items land in Inbox. Items are keyed, so a second run changes nothing it already holds;
// an auto item whose source marks it done is done; one whose row vanished is "gone" and comes back
// if the row does. An item you mark done stays done.
import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { CONFIG } from "./config";
import { ops, INBOX, IMPORT, deriveRunStates, logEvent, type Item } from "./store";

const dataDir = () => CONFIG.dataDir;

interface AutoItem {
  key: string;
  title: string;
  kind: Item["kind"];
  link: string;
  needs_you: number;
  meta: string;
  done: boolean;
  source: string;
}

const STEP = /^(\S.*?) (\d+)\/(\d+) · (.*)$/;

function needsRows(): AutoItem[] {
  const DIR = dataDir();
  const dir = `${DIR}/needs.d`;
  if (!existsSync(dir)) return [];
  const out: AutoItem[] = [];
  // needs.d/<source>.tsv rows, plus the top-level needs.md (the coordinator's own list for the owner).
  const files = readdirSync(dir).filter((f) => f.endsWith(".tsv")).map((f) => ({ src: f.slice(0, -4), path: `${dir}/${f}` }));
  if (existsSync(`${DIR}/needs.md`)) files.push({ src: "master", path: `${DIR}/needs.md` });
  for (const { src, path } of files) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const [prio, , text, where = "", note = ""] = line.split("\t");
      if (!text || /^nothing\b/i.test(note)) continue;
      const step = STEP.exec(text);
      // needs-you: "NEEDS YOU ·"/"LOGIN LIMIT ·" rows anywhere; in needs.md, every row above low priority.
      const isAsk = /^(NEEDS YOU|LOGIN LIMIT) · /.test(text) || (src === "master" && !/^(low|done)$/i.test(prio));
      const title = step ? step[4] : text.replace(/^NEEDS YOU · /, "");
      out.push({
        key: step ? `needs:${src}:${step[1]} ${step[2]}` : `needs:${src}:${title}`,
        title: step ? `${step[1]} ${step[2]}: ${title}` : title,
        kind: isAsk ? "needs-you" : "task",
        link: "",
        needs_you: isAsk ? 1 : 0, // only "NEEDS YOU ·" (or LOGIN LIMIT) rows; a note saying "your" does not count
        meta: [where, note].filter(Boolean).join(" · "),
        done: prio === "done",
        source: `auto:needs:${src}`,
      });
    }
  }
  return out;
}


function prRows(): AutoItem[] {
  const dir = `${dataDir()}/.prs-cache`;
  const REPO_SHORT = CONFIG.repoAliases;
  if (!existsSync(dir)) return [];
  const out: AutoItem[] = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".tsv"))) {
    for (const line of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
      const [ref, url, repo, title, draft, pipeline] = line.split("\t");
      if (!url) continue;
      out.push({
        key: url,
        title: `${REPO_SHORT[repo] ?? repo} ${ref} ${title.replace(/^Draft: /, "")}`,
        kind: "pr",
        link: url,
        needs_you: 0,
        meta: `${draft} · ${pipeline}`,
        done: false,
        source: `auto:pr:${f.slice(0, -4)}`,
      });
    }
  }
  return out;
}

export function upsert(db: Database, rows: AutoItem[], sourcePrefix: string) {
  const inboxName = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
  const seen = new Set<string>();
  const get = db.query<Item, [string]>("SELECT * FROM items WHERE key = ?");
  // A field someone edited since the last import (it no longer equals what the import last wrote) is
  // theirs: the import leaves it alone. Untouched fields follow the source.
  const update = db.query(
    `UPDATE items SET title = ?, meta = ?, needs_you = ?, link = ?, imp_title = ?, imp_meta = ?, imp_needs = ?, imp_link = ?,
       status = CASE WHEN ? THEN 'done' WHEN status = 'gone' THEN 'open' ELSE status END, updated_at = unixepoch()
     WHERE id = ?`,
  );
  let added = 0;
  for (const r of rows) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    const cur = get.get(r.key);
    if (cur) {
      const d = r.done ? 1 : 0;
      const c = cur as Item & { imp_title: string | null; imp_meta: string | null; imp_needs: number | null; imp_link: string | null };
      const mine = (now: unknown, last: unknown) => last !== null && last !== undefined && now !== last; // edited since the last import
      const title = mine(c.title, c.imp_title) ? c.title : r.title;
      const meta = mine(c.meta, c.imp_meta) ? c.meta : r.meta;
      const needs = mine(c.needs_you, c.imp_needs) ? c.needs_you : r.needs_you;
      const link = mine(c.link, c.imp_link) ? c.link : r.link;
      const changed = title !== c.title || meta !== c.meta || needs !== c.needs_you || link !== c.link || c.status === "gone" || (d && c.status !== "done")
        || c.imp_title !== r.title || c.imp_meta !== r.meta || c.imp_needs !== r.needs_you || c.imp_link !== r.link;
      if (changed) update.run(title, meta, needs, link, r.title, r.meta, r.needs_you, r.link, d, cur.id);
      if (d && cur.status !== "done") logEvent(db, IMPORT, { item: cur.id, table: cur.table_id }, `done in ${r.source}`);
      else if (!d && cur.status === "gone") logEvent(db, IMPORT, { item: cur.id, table: cur.table_id }, `back in ${r.source}`);
    } else if (!r.done) {
      ops.itemAdd(db, IMPORT, inboxName, r.title, { kind: r.kind, link: r.link, needs_you: r.needs_you, meta: r.meta, source: r.source, key: r.key });
      db.run("UPDATE items SET imp_title = ?, imp_meta = ?, imp_needs = ?, imp_link = ? WHERE key = ?", [r.title, r.meta, r.needs_you, r.link, r.key]);
      added++;
    }
  }
  const gone = db
    .query<{ id: number; key: string }, [string]>("SELECT id, key FROM items WHERE source LIKE ? AND status = 'open'")
    .all(`${sourcePrefix}%`)
    .filter((i) => !seen.has(i.key));
  for (const g of gone) logEvent(db, IMPORT, { item: g.id }, `gone from ${sourcePrefix.replace(/^auto:|:$/g, "")} source`);
  for (const g of gone) db.run("UPDATE items SET status = 'gone', updated_at = unixepoch() WHERE id = ?", [g.id]);
  return { added, closed: gone.length };
}

export async function sh(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", env: { ...process.env, CMUX_QUIET: "1" } });
  const t = setTimeout(() => p.kill(), 8000);
  const out = await new Response(p.stdout).text();
  clearTimeout(t);
  return out;
}

/** The Claude session behind a live pane, stored on its panes row with every sync. */
export interface PaneSession { pid: number; sessionId: string; name: string; status: string; statusAt: number; socket: string }

/** The session behind a live pane surface, from the panes table. */
export function sessionFor(db: Database, surface: string): PaneSession | undefined {
  const r = db.query<{ pid: number; session_id: string; session_name: string; state: string; status_at: number; socket: string }, [string]>(
    "SELECT pid, session_id, session_name, state, status_at, socket FROM panes WHERE surface = ? AND state != 'gone' AND session_id IS NOT NULL",
  ).get(surface);
  return r ? { pid: r.pid, sessionId: r.session_id, name: r.session_name ?? "", status: r.state, statusAt: r.status_at ?? 0, socket: r.socket ?? "" } : undefined;
}

/** Every live surface → session (for stats attribution). */
export function liveSessions(db: Database): Map<string, PaneSession> {
  const rows = db.query<{ surface: string }, []>("SELECT surface FROM panes WHERE state != 'gone' AND session_id IS NOT NULL").all();
  return new Map(rows.map((r) => [r.surface, sessionFor(db, r.surface)!]));
}

/**
 * A pane's name: its session's own name (claude --name / -n, or /rename), else the surface title, but
 * never a title that is a launch command ("claude --model opus --name x 'Read and follow …'"); then
 * the surface ref.
 */
export function paneNameOf(sessionName: string, title: string, surface: string): string {
  const n = sessionName.trim();
  if (n) return n;
  const t = title.trim();
  const command = /^(claude|codex|opencode|bun|node|npx|ssh|zsh|bash|sh)\b/.test(t) || /\s--?\w/.test(t) || /^[~./]/.test(t);
  return t && !command ? t : `pane ${surface.replace(/^surface:/, "")}`;
}

interface LivePane {
  name: string;
  workspace: string;
  surface: string;
  state: string;
  session: PaneSession;
}

/** Claude panes only: a terminal surface whose tty runs an interactive Claude session. */
async function livePanes(): Promise<(LivePane[] & { surfaces: Set<string>; refs: Map<string, string> }) | null> {
  let tree: any;
  try {
    tree = JSON.parse(await sh(["cmux", "tree", "--all", "--json", "--id-format", "both"])); // ids survive a cmux restart
  } catch {
    return null; // cmux unreachable: leave pane states as they are
  }
  const sdir = `${CONFIG.claudeDir}/sessions`;
  const sess = new Map<number, PaneSession>();
  for (const f of existsSync(sdir) ? readdirSync(sdir).filter((f) => f.endsWith(".json")) : []) {
    try {
      const s = JSON.parse(readFileSync(`${sdir}/${f}`, "utf8"));
      if (s.kind === "interactive" && s.pid)
        sess.set(s.pid, { pid: s.pid, sessionId: s.sessionId ?? "", name: s.name ?? "", status: s.status ?? "idle", statusAt: s.statusUpdatedAt ?? s.updatedAt ?? 0, socket: s.messagingSocketPath ?? "" });
    } catch {}
  }
  const byTty = new Map<string, PaneSession>();
  if (sess.size) {
    const ps = await sh(["ps", "-o", "pid=,tty=", "-p", [...sess.keys()].join(",")]);
    for (const l of ps.split("\n")) {
      const [pid, tty] = l.trim().split(/\s+/);
      if (tty && tty !== "??") byTty.set(tty, sess.get(Number(pid))!);
    }
  }
  const out: LivePane[] = [];
  const surfaces = new Set<string>();
  const refs = new Map<string, string>(); // this run's surface:N → UUID
  for (const w of tree.windows ?? [])
    for (const ws of w.workspaces ?? [])
      for (const p of ws.panes ?? [])
        for (const s of p.surfaces ?? []) {
          surfaces.add(s.ref);
          if (s.id) { surfaces.add(s.id); refs.set(s.ref, s.id); }
          const se = s.type === "terminal" && s.tty ? byTty.get(s.tty) : undefined;
          // A pane is stored by its surface UUID (never the per-run surface:N ref).
          if (se) out.push({ name: paneNameOf(se.name, s.title ?? "", s.ref), workspace: ws.title ?? "", surface: s.id ?? s.ref, state: se.status, session: se });
        }
  return Object.assign(out, { surfaces, refs });
}

export async function syncPanes(db: Database) {
  const live = await livePanes();
  if (!live) return { panes: -1 };
  const now = Math.floor(Date.now() / 1000);
  const up = db.query(
    `INSERT INTO panes (name, workspace, surface, state, seen_at, session_id, session_name, pid, status_at, socket) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET workspace = excluded.workspace, surface = excluded.surface, state = excluded.state, seen_at = excluded.seen_at,
       session_id = excluded.session_id, session_name = excluded.session_name, pid = excluded.pid, status_at = excluded.status_at, socket = excluded.socket`,
  );
  db.transaction(() => {
    for (const p of live) {
      // One surface, one pane: an older row on this surface (a renamed session) merges into the live one.
      for (const old of db.query<{ name: string; table_id: number | null }, [string, string]>("SELECT name, table_id FROM panes WHERE surface = ? AND name != ?").all(p.surface, p.name)) mergePane(db, old.name, p.name, old.table_id);
      up.run(p.name, p.workspace, p.surface, p.state, now, p.session.sessionId, p.session.name, p.session.pid, p.session.statusAt, p.session.socket);
    }
    db.run("UPDATE panes SET state = 'gone' WHERE seen_at < ? AND state != 'gone'", [now]);
    // A resumed session: an older, gone row with the session a live pane runs now merges into it.
    for (const p of live) for (const old of db.query<{ name: string; table_id: number | null }, [string, string]>("SELECT name, table_id FROM panes WHERE session_id = ? AND name != ? AND state = 'gone'").all(p.session.sessionId, p.name)) mergePane(db, old.name, p.name, old.table_id);
    // An exited pane whose surface is gone from cmux leaves the lists at once; one whose surface still
    // exists (a shell after Claude quit) stays for panes.exited_hide_hours.
    const inTree = db.query("UPDATE panes SET in_tree = ? WHERE name = ? AND in_tree != ?");
    for (const r of db.query<{ name: string; surface: string }, []>("SELECT name, surface FROM panes").all()) { const v = live.surfaces.has(r.surface) ? 1 : 0; inTree.run(v, r.name, v); }
    deriveRunStates(db);
    migrateMaster(db, live);
  })();
  await (await import("./submit")).deliverQueued(db).catch(() => {}); // the board's queue: deliver to panes now idle
  return { panes: live.length };
}

/**
 * One-time: a master set as a surface:N ref (cmux.master_surface) becomes cmux.master_session, the
 * session id of the pane on that surface now, which survives cmux restarts.
 */
export function migrateMaster(db: Database, live: LivePane[] & { refs: Map<string, string> }) {
  const get = (k: string): string | null => { const v = db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(k)?.value; return v ? (JSON.parse(v) as string | null) : null; };
  const ref = get("cmux.master_surface");
  if (!ref || get("cmux.master_session")) return;
  const id = live.refs.get(ref) ?? ref;
  const p = live.find((x) => x.surface === id);
  if (!p?.session.sessionId) return;
  db.run("INSERT INTO settings (key, value, updated_by) VALUES ('cmux.master_session', ?, 'system') ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = unixepoch(), updated_by = 'system'", [JSON.stringify(p.session.sessionId)]);
  logEvent(db, { actor: "system", role: "import", reason: "identity migration" }, {}, `cmux.master_surface ${ref} → cmux.master_session ${p.session.sessionId} (${p.name})`);
}

/** Fold an old pane row into the live one on the same surface: its items, tags and table move over. */
export function mergePane(db: Database, from: string, to: string, tableId: number | null) {
  db.run("UPDATE items SET owner_pane = ? WHERE owner_pane = ?", [to, from]);
  db.run("UPDATE items SET claimed_by = ? WHERE claimed_by = ?", [to, from]);
  db.run("UPDATE items SET closed_owner = '', owner_pane = ? WHERE closed_owner = ? AND owner_pane = ''", [to, from]);
  db.run("INSERT OR IGNORE INTO pane_tags (pane, tag_id) SELECT ?, tag_id FROM pane_tags WHERE pane = ?", [to, from]);
  db.run("DELETE FROM pane_tags WHERE pane = ?", [from]);
  if (tableId !== null) db.run("UPDATE panes SET table_id = COALESCE(table_id, ?) WHERE name = ?", [tableId, to]);
  db.run("DELETE FROM panes WHERE name = ?", [from]);
  logEvent(db, { actor: "system", role: "import", reason: "pane renamed" }, {}, `pane ${from} merged into ${to} (same surface)`);
}

export async function runImport(db: Database) {
  const needs = db.transaction(() => upsert(db, needsRows(), "auto:needs:"))();
  const prs = db.transaction(() => upsert(db, prRows(), "auto:pr:"))();
  const panes = await syncPanes(db);
  return { needs, prs, ...panes };
}
