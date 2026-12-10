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

function upsert(db: Database, rows: AutoItem[], sourcePrefix: string) {
  const inboxName = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
  const seen = new Set<string>();
  const get = db.query<Item, [string]>("SELECT * FROM items WHERE key = ?");
  const update = db.query(
    `UPDATE items SET title = ?, meta = ?, needs_you = ?, link = ?,
       status = CASE WHEN ? THEN 'done' WHEN status = 'gone' THEN 'open' ELSE status END, updated_at = unixepoch()
     WHERE id = ? AND (title != ? OR meta != ? OR needs_you != ? OR link != ? OR status = 'gone' OR (? AND status != 'done'))`,
  );
  let added = 0;
  for (const r of rows) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    const cur = get.get(r.key);
    if (cur) {
      const d = r.done ? 1 : 0;
      update.run(r.title, r.meta, r.needs_you, r.link, d, cur.id, r.title, r.meta, r.needs_you, r.link, d);
      if (d && cur.status !== "done") logEvent(db, IMPORT, { item: cur.id, table: cur.table_id }, `done in ${r.source}`);
      else if (!d && cur.status === "gone") logEvent(db, IMPORT, { item: cur.id, table: cur.table_id }, `back in ${r.source}`);
    } else if (!r.done) {
      ops.itemAdd(db, IMPORT, inboxName, r.title, { kind: r.kind, link: r.link, needs_you: r.needs_you, meta: r.meta, source: r.source, key: r.key });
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

interface LivePane {
  name: string;
  workspace: string;
  surface: string;
  state: string;
  session: PaneSession;
}

/** Claude panes only: a terminal surface whose tty runs an interactive Claude session. */
async function livePanes(): Promise<LivePane[] | null> {
  let tree: any;
  try {
    tree = JSON.parse(await sh(["cmux", "tree", "--all", "--json"]));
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
  for (const w of tree.windows ?? [])
    for (const ws of w.workspaces ?? [])
      for (const p of ws.panes ?? [])
        for (const s of p.surfaces ?? []) {
          const se = s.type === "terminal" && s.tty ? byTty.get(s.tty) : undefined;
          if (se && s.title) out.push({ name: s.title, workspace: ws.title ?? "", surface: s.ref, state: se.status, session: se });
        }
  return out;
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
    for (const p of live) up.run(p.name, p.workspace, p.surface, p.state, now, p.session.sessionId, p.session.name, p.session.pid, p.session.statusAt, p.session.socket);
    db.run("UPDATE panes SET state = 'gone' WHERE seen_at < ? AND state != 'gone'", [now]);
    deriveRunStates(db);
  })();
  return { panes: live.length };
}

export async function runImport(db: Database) {
  const needs = db.transaction(() => upsert(db, needsRows(), "auto:needs:"))();
  const prs = db.transaction(() => upsert(db, prRows(), "auto:pr:"))();
  const panes = await syncPanes(db);
  return { needs, prs, ...panes };
}
