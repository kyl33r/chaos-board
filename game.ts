// Game mode (docs/game.md): optional XP, streaks, combos, levels, daily quests and a boss item, so closing
// items feels good. Off by default; off is a no-op (no file, no output). State is one local JSON file next
// to the database, never in the database, never synced. Only the owner's own dones score, once per item
// ever: reopening and closing again scores nothing.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Command } from "./api";
import { env, PRODUCT } from "./config";
import { BoardError, type Ctx } from "./store";

export interface GameState {
  on: boolean;
  sound: boolean;
  xp: number;
  /** item id → XP it scored. An id here never scores again. */
  scored: Record<string, number>;
  /** Local days (YYYY-MM-DD) with at least one scored done, newest last. */
  days: string[];
  last_done_at: number;
  combo: number;
  best_combo: number;
  today: { day: string; done: number; asks: number; boss: boolean; high: boolean; quests: string[] };
}

const fresh = (): GameState => ({ on: false, sound: false, xp: 0, scored: {}, days: [], last_done_at: 0, combo: 0, best_combo: 0, today: { day: "", done: 0, asks: 0, boss: false, high: false, quests: [] } });

/** Seams for tests: the clock. */
export const gameDeps = { now: () => Math.floor(Date.now() / 1000) };

export const COMBO_WINDOW_S = 10 * 60;
const day = (t: number) => new Date(t * 1000).toLocaleDateString("en-CA");

export function gameFile(db: Database) {
  return env("GAME_FILE") ?? `${dirname((db as any).filename || ".")}/game.json`;
}

export function load(db: Database): GameState {
  const f = gameFile(db);
  if (!existsSync(f)) return fresh();
  try { return { ...fresh(), ...JSON.parse(readFileSync(f, "utf8")) }; } catch { return fresh(); }
}

function save(db: Database, s: GameState) {
  const f = gameFile(db);
  writeFileSync(`${f}.tmp`, JSON.stringify(s, null, 1), { mode: 0o600 });
  renameSync(`${f}.tmp`, f);
}

// --- the math -------------------------------------------------------------------------------------

/** What a done is worth before quests: base, age, blocked, priority, boss, streak; times the combo. */
export interface Scored { item: number; base: number; age: number; blocked: number; priority: number; boss: number; streak: number; combo: number; total: number }

export function xpFor(o: { id: number; created_at: number; blocked: boolean; priority: number | null; boss: boolean; streak: number; combo: number; now: number }): Scored {
  const base = 10;
  const age = Math.min(40, 2 * Math.floor(Math.max(0, o.now - o.created_at) / 86400));
  const blocked = o.blocked ? 15 : 0;
  const priority = o.priority === 0 ? 25 : o.priority === 1 ? 15 : o.priority === 2 ? 5 : 0;
  const boss = o.boss ? 50 : 0;
  const streak = Math.min(10, o.streak);
  const combo = 1 + 0.25 * (Math.min(5, Math.max(1, o.combo)) - 1);
  return { item: o.id, base, age, blocked, priority, boss, streak, combo, total: Math.round((base + age + blocked + priority + boss + streak) * combo) };
}

/** Level L starts at 50·L·(L−1) XP: 0, 100, 300, 600, 1000, … */
export function levelOf(xp: number) {
  let l = 1;
  while (50 * (l + 1) * l <= xp) l++;
  return { level: l, from: 50 * l * (l - 1), to: 50 * (l + 1) * l };
}
const RANKS: [number, string][] = [[16, "Legend"], [12, "Machine"], [8, "Finisher"], [5, "Closer"], [3, "Fixer"], [1, "Rookie"]];
export const rankOf = (level: number) => RANKS.find(([l]) => level >= l)![1];

/** Consecutive days with a done, ending today (or yesterday: a streak lives until a day is missed). */
export function streakOf(days: string[], now: number) {
  const set = new Set(days);
  let t = now, n = 0;
  if (!set.has(day(t))) t -= 86400;
  while (set.has(day(t))) { n++; t -= 86400; }
  return n;
}

export const QUESTS: Record<string, { label: string; xp: number; met: (t: GameState["today"], s: GameState) => boolean }> = {
  clear3: { label: "Close 3 items", xp: 30, met: (t) => t.done >= 3 },
  clear5: { label: "Close 5 items", xp: 50, met: (t) => t.done >= 5 },
  asks3: { label: "Clear 3 asks", xp: 30, met: (t) => t.asks >= 3 },
  boss: { label: "Close the oldest item", xp: 40, met: (t) => t.boss },
  combo3: { label: "Hit a 3× combo", xp: 30, met: (_t, s) => s.combo >= 3 },
  high: { label: "Close a P0 or P1", xp: 30, met: (t) => t.high },
};
/** Today's three quests: picked from the day, the same all day. */
export function questsFor(d: string) {
  const ids = Object.keys(QUESTS);
  let h = 0;
  for (const c of d) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const out: string[] = [];
  for (let i = 0; out.length < 3; i++) { const q = ids[(h + i * 7) % ids.length]; if (!out.includes(q)) out.push(q); }
  return out;
}

// --- the board's side -----------------------------------------------------------------------------

interface Facts { id: number; title: string; created_at: number; needs_you: number; priority: number | null; run_state: string; kind: string }
const facts = (db: Database, id: number) => db.query<Facts, [number]>("SELECT id, title, created_at, needs_you, priority, run_state, kind FROM live_items WHERE id = ?").get(id);
const oldestOpen = (db: Database) => db.query<{ id: number; title: string; created_at: number }, []>("SELECT id, title, created_at FROM live_items WHERE status = 'open' AND kind != 'goal' ORDER BY created_at, id LIMIT 1").get();

/** Lines for the person at the terminal, waiting to be printed (the CLI drains them after an op). */
let pending: string[] = [];
let bell = false;
export function drain() { const out = { lines: pending, bell }; pending = []; bell = false; return out; }

/** Called by the lifecycle on an owner's done, before the item moves (so the boss check sees it open). */
export function beforeDone(db: Database, ctx: Ctx, id: number) {
  if (ctx.role !== "owner") return;
  const s = load(db);
  if (!s.on || s.scored[id] !== undefined) return;
  const i = facts(db, id);
  if (!i || i.kind === "goal") return;
  // Done before (even with the mode off) and reopened: closing it again scores nothing.
  if (db.query("SELECT 1 FROM item_events WHERE item_id = ? AND (kind = 'done' OR (kind = 'auto' AND data LIKE '%\"to\":\"done\"%')) LIMIT 1").get(id)) return;
  const now = gameDeps.now();
  const today = day(now);
  if (s.today.day !== today) s.today = { day: today, done: 0, asks: 0, boss: false, high: false, quests: questsFor(today) };
  if (!s.days.includes(today)) s.days = [...s.days, today].slice(-60);
  s.combo = now - s.last_done_at <= COMBO_WINDOW_S ? s.combo + 1 : 1;
  s.best_combo = Math.max(s.best_combo, s.combo);
  s.last_done_at = now;
  const boss = oldestOpen(db)?.id === id && now - i.created_at >= 86400; // a boss has been open a day at least
  const x = xpFor({ id, created_at: i.created_at, blocked: i.run_state === "blocked", priority: i.priority, boss, streak: streakOf(s.days, now), combo: s.combo, now });
  const before = levelOf(s.xp).level;
  s.xp += x.total;
  s.scored[id] = x.total;
  s.today.done++;
  if (i.needs_you) s.today.asks++;
  if (boss) s.today.boss = true;
  if (i.priority === 0 || i.priority === 1) s.today.high = true;
  const lines = [`+${x.total} XP  #${id} ${i.title.slice(0, 50)}`];
  if (s.combo >= 2) lines.push(`Combo ×${s.combo}`);
  if (boss) lines.push(`Boss down: the oldest item (+${x.boss})`);
  for (const q of s.today.quests) {
    const done = (s.today as any)[`q_${q}`];
    if (!done && QUESTS[q].met(s.today, s)) { (s.today as any)[`q_${q}`] = true; s.xp += QUESTS[q].xp; lines.push(`Quest done: ${QUESTS[q].label} (+${QUESTS[q].xp})`); }
  }
  const streak = streakOf(s.days, now);
  if (s.today.done === 1 && streak >= 2) lines.push(`${streak}-day streak`);
  const after = levelOf(s.xp).level;
  if (after > before) lines.push(`▲ LEVEL UP ▲ Level ${after} · ${rankOf(after)}`);
  save(db, s);
  pending.push(...lines);
  if (s.sound) bell = true;
}

/** The quickest win: an open ask first, then P0–P1, then the oldest; never one an agent is working. */
export function nextBest(db: Database) {
  const r = db.query<{ id: number; title: string; needs_you: number; priority: number | null }, []>(
    `SELECT id, title, needs_you, priority FROM live_items WHERE status = 'open' AND kind != 'goal' AND run_state NOT IN ('running', 'queued')
     ORDER BY needs_you DESC, COALESCE(priority, 9), created_at, id LIMIT 1`).get();
  if (!r) return null;
  return { id: r.id, title: r.title, why: r.needs_you ? "an ask: one answer closes it" : r.priority != null && r.priority <= 1 ? `P${r.priority}` : "the oldest open" };
}

/** Done/total per goal and per tag (open and done items; dismissed ones don't count). */
export function progress(db: Database) {
  const goals = db.query<{ name: string; done: number; total: number }, []>(
    `SELECT g.title AS name, SUM(s.status = 'done') AS done, COUNT(*) AS total FROM goal_links l JOIN live_items g ON g.id = l.goal_id JOIN live_items s ON s.id = l.item_id
     WHERE g.status = 'open' AND s.status IN ('open', 'done') GROUP BY g.id ORDER BY g.id`).all();
  const tags = db.query<{ name: string; done: number; total: number }, []>(
    `SELECT g.name, SUM(i.status = 'done') AS done, COUNT(*) AS total FROM item_tags t JOIN tags g ON g.id = t.tag_id JOIN live_items i ON i.id = t.item_id
     WHERE i.status IN ('open', 'done') AND i.kind != 'goal' GROUP BY g.id HAVING SUM(i.status = 'open') > 0 ORDER BY g.name`).all();
  return { goals, tags };
}

export function status(db: Database) {
  const s = load(db);
  const now = gameDeps.now();
  const lv = levelOf(s.xp);
  const today = day(now);
  const t = s.today.day === today ? s.today : { ...fresh().today, day: today, quests: questsFor(today) };
  const boss = oldestOpen(db);
  return {
    on: s.on, sound: s.sound, xp: s.xp, level: lv.level, rank: rankOf(lv.level), level_from: lv.from, level_to: lv.to,
    streak: streakOf(s.days, now), combo: now - s.last_done_at <= COMBO_WINDOW_S ? s.combo : 0, best_combo: s.best_combo, done_today: t.done,
    quests: t.quests.map((q) => ({ id: q, label: QUESTS[q].label, xp: QUESTS[q].xp, done: !!(t as any)[`q_${q}`] })),
    boss: boss ? { id: boss.id, title: boss.title, days: Math.floor((now - boss.created_at) / 86400) } : null,
    next: nextBest(db), ...progress(db),
  };
}

const bar = (done: number, total: number, w = 10) => { const n = total ? Math.round((done / total) * w) : 0; return `${"█".repeat(n)}${"░".repeat(w - n)}`; };

/** `chaos game status` for a person: one fact per row. */
export function statusLines(db: Database) {
  const g = status(db);
  if (!g.on) return [`Game mode is off. Turn it on: chaos game on`];
  return [
    `Level ${g.level} · ${g.rank}`,
    `XP ${bar(g.xp - g.level_from, g.level_to - g.level_from)} ${g.xp}/${g.level_to}`,
    `Streak: ${g.streak} day${g.streak === 1 ? "" : "s"}`,
    ...g.quests.map((q) => `${q.done ? "✓" : "○"} ${q.label} (+${q.xp})`),
    ...(g.boss ? [`Boss: #${g.boss.id} ${g.boss.title.slice(0, 40)} (${g.boss.days}d open)`] : []),
    ...(g.next ? [`Next: #${g.next.id} ${g.next.title.slice(0, 40)} (${g.next.why})`] : []),
    ...[...g.goals, ...g.tags.map((t) => ({ ...t, name: `#${t.name}` }))].slice(0, 8).map((p) => `${bar(p.done, p.total)} ${p.done}/${p.total} ${p.name.slice(0, 30)}`),
  ];
}

/** The one row `chaos status` adds: whether game mode is on, and how to turn it on. */
export function statusRow(db: Database) {
  const s = load(db);
  if (!s.on) return `game mode: off, turn on with ${PRODUCT.cli} game on`;
  const l = levelOf(s.xp).level;
  return `game mode: on · level ${l} · ${rankOf(l)} · ${s.xp} XP (${PRODUCT.cli} game status)`;
}

/** After `chaos mine` with the mode on: the quick-win nudge and the open quests count. */
export function mineLines(db: Database) {
  if (!load(db).on) return [];
  const g = status(db);
  const left = g.quests.filter((q) => !q.done).length;
  return [...(g.next ? [`Quick win: #${g.next.id} ${g.next.title.slice(0, 50)}`] : []), `Quests left today: ${left}`];
}

export function setGame(db: Database, ctx: Ctx, a: { on?: boolean; sound?: boolean }) {
  if (ctx.role !== "owner") throw new BoardError("game mode is the owner's", "forbidden", "the owner runs chaos game on");
  const s = load(db);
  if (a.on !== undefined) s.on = a.on;
  if (a.sound !== undefined) s.sound = a.sound;
  save(db, s);
  return { on: s.on, sound: s.sound };
}

const onOff = (v: unknown) => (v === undefined ? undefined : v === true || /^(on|true|1|yes)$/i.test(String(v)));

export const COMMANDS: Command[] = [
  {
    name: "game.status", tool: "game_status",
    summary: "Game mode: on or off, XP, level and rank, streak, combo, today's quests, the boss (oldest open item), the next quick win, progress per goal and tag.",
    props: {}, run: (db) => status(db),
  },
  {
    name: "game.set", tool: "game_set", write: true,
    summary: "Turn game mode on or off, or its bell. The owner only. Off is a no-op: nothing scored, nothing printed.",
    props: { on: { type: "string", description: "on or off" }, sound: { type: "string", description: "on or off: a bell on each score" } },
    positional: ["on"],
    run: (db, a, ctx) => setGame(db, ctx, { on: onOff(a.on), sound: onOff(a.sound) }),
  },
];

/** GET /api/game: the web view's HUD. */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/game") return null;
  return Response.json(status(db));
}
