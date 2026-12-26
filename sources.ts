// Sources are adapters (docs/work-items.md): each reads files another tool already writes into the data
// dir and says what it sees now, keyed per row; one upsertItems writes it.
//   needs   needs.d/*.tsv rows and needs.md (the coordinator's list for the owner)
//   pr      the cached open MR/PR rows (.prs-cache/*.tsv)
// upsertItems is idempotent, never overwrites a field someone edited since the last import (imp_*), and
// resolves through the lifecycle as `auto` events: done in the source → done; gone from it → dismissed,
// reopened if the row comes back. A person's done or dismiss stays; archived and trashed items stay hidden
// and keep their state.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { CONFIG } from "./config";
import { INBOX, IMPORT, ops, type Item } from "./store";
import { lastStateEvent, transition } from "./lifecycle";
import { needsRows as pluginNeeds } from "./plugins";

/** One row as its source sees it now. `key` is unique per source (the external key). */
export interface Upsert {
  key: string;
  title: string;
  kind: Item["kind"];
  link: string;
  needs_you: number;
  meta: string;
  done: boolean;
  source: string; // the file it came from: auto:<adapter>:<file>
}

export interface SourceAdapter {
  source: string;
  kinds: Item["kind"][];
  rows(): Upsert[];
}

const STEP = /^(\S.*?) (\d+)\/(\d+) · (.*)$/;

const needs: SourceAdapter = {
  source: "needs", kinds: ["task", "needs-you"],
  rows() {
    const DIR = CONFIG.dataDir, dir = `${DIR}/needs.d`;
    if (!existsSync(dir)) return [];
    const out: Upsert[] = [];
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
  },
};

const pr: SourceAdapter = {
  source: "pr", kinds: ["pr"],
  rows() {
    const dir = `${CONFIG.dataDir}/.prs-cache`;
    if (!existsSync(dir)) return [];
    const out: Upsert[] = [];
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".tsv"))) {
      for (const line of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
        const [ref, url, repo, title, draft, pipeline] = line.split("\t");
        if (!url) continue;
        out.push({
          key: url,
          title: `${CONFIG.repoAliases[repo] ?? repo} ${ref} ${title.replace(/^Draft: /, "")}`,
          kind: "pr", link: url, needs_you: 0, meta: `${draft} · ${pipeline}`, done: false,
          source: `auto:pr:${f.slice(0, -4)}`,
        });
      }
    }
    return out;
  },
};

export const ADAPTERS: readonly SourceAdapter[] = [needs, pr];

type Imported = Item & { imp_title: string | null; imp_meta: string | null; imp_needs: number | null; imp_link: string | null; archived_at: number | null; trashed_at: number | null };

/** Write what one adapter sees now. Returns what changed (all zero when nothing did). */
export function upsertItems(db: Database, source: string, rows: Upsert[]) {
  const table = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
  const get = db.query<Imported, [string]>("SELECT * FROM items WHERE key = ?");
  const update = db.query("UPDATE items SET title = ?, meta = ?, needs_you = ?, link = ?, imp_title = ?, imp_meta = ?, imp_needs = ?, imp_link = ?, updated_at = unixepoch() WHERE id = ?");
  const out = { added: 0, updated: 0, done: 0, dismissed: 0, reopened: 0 };
  const seen = new Set<string>();
  const auto = (i: Imported) => !i.archived_at && !i.trashed_at; // hidden items keep their state
  for (const r of rows) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    const cur = get.get(r.key);
    if (!cur) {
      if (r.done) continue; // never seen open: nothing to track
      ops.itemAdd(db, IMPORT, table, r.title, { kind: r.kind, link: r.link, needs_you: r.needs_you, meta: r.meta, source: r.source, key: r.key });
      db.run("UPDATE items SET imp_title = ?, imp_meta = ?, imp_needs = ?, imp_link = ? WHERE key = ?", [r.title, r.meta, r.needs_you, r.link, r.key]);
      out.added++;
      continue;
    }
    // A field someone edited since the last import (it no longer equals what the import last wrote) is theirs.
    const theirs = (now: unknown, last: unknown) => last !== null && last !== undefined && now !== last;
    const title = theirs(cur.title, cur.imp_title) ? cur.title : r.title;
    const meta = theirs(cur.meta, cur.imp_meta) ? cur.meta : r.meta;
    const needs_you = theirs(cur.needs_you, cur.imp_needs) ? cur.needs_you : r.needs_you;
    const link = theirs(cur.link, cur.imp_link) ? cur.link : r.link;
    if (title !== cur.title || meta !== cur.meta || needs_you !== cur.needs_you || link !== cur.link
      || cur.imp_title !== r.title || cur.imp_meta !== r.meta || cur.imp_needs !== r.needs_you || cur.imp_link !== r.link) {
      update.run(title, meta, needs_you, link, r.title, r.meta, r.needs_you, r.link, cur.id);
      out.updated++;
    }
    if (!auto(cur)) continue;
    if (cur.status !== "open" && autoDismissed(db, cur.id)) { transition(db, IMPORT, cur.id, "reopen", undefined, `back in ${r.source}`); out.reopened++; }
    if (r.done && item(db, cur.id) === "open") { transition(db, IMPORT, cur.id, "done", undefined, `done in ${r.source}`); out.done++; }
  }
  const open = db.query<{ id: number; key: string }, [string]>("SELECT id, key FROM live_items WHERE source LIKE ? AND status = 'open'").all(`auto:${source}:%`);
  for (const g of open.filter((i) => !seen.has(i.key))) { transition(db, IMPORT, g.id, "dismiss", undefined, `gone from the ${source} source`); out.dismissed++; }
  return out;
}

const item = (db: Database, id: number) => db.query<{ status: string }, [number]>("SELECT status FROM items WHERE id = ?").get(id)!.status;

/** Was the item's last state change an adapter dismissing it (it left its source)? Then it comes back with the row. */
function autoDismissed(db: Database, id: number) {
  const e = lastStateEvent(db, id);
  return !!e && e.kind === "auto" && e.to === "dismissed";
}

/** Every adapter, each in its own transaction. */
export function syncSources(db: Database) {
  const out = Object.fromEntries(ADAPTERS.map((a) => [a.source, db.transaction(() => upsertItems(db, a.source, a.rows()))()]));
  // A plugin installed but not granted is one Needs You row with the line to type (docs/plugins.md); it closes on the grant.
  return { ...out, plugin: db.transaction(() => upsertItems(db, "plugin", pluginNeeds(db)))() };
}
