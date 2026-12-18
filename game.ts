// Game mode (docs/game.md): optional XP, streaks, combos, levels, daily quests and a boss item, so closing
// items feels good. Off by default; off is a no-op (no file, no output). State is one local JSON file next
// to the database, never in the database, never synced. Every item's first done scores, whoever closes it
// (the owner, an agent pane, or the board's own rules), for the owner's character, once per item ever:
// reopening and closing again scores nothing. Milestones (a goal or phase done, a merge, the day's first,
// a streak day) are banners, each once.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Command } from "./api";
import { env, PRODUCT } from "./config";
import { BoardError, type Ctx } from "./store";
import { DEFAULT_THEME, fill, loadTheme, rankName, themeIds, zoneName, type GameTheme } from "./game-theme";
import { LOOT_SLOTS, RANK_LEVELS } from "./game-ids";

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
  today: Today;
  /** Master volume for the web page's sounds, 0 to 1. */
  volume: number;
  bosses: number;
  full_runs: number;
  /** badge id → when it unlocked */
  badges: Record<string, number>;
  /** Loot won from quests: slots 0–9, which the theme names (relics, titles…); the newest is shown. */
  titles: number[];
  /** The game theme's id (game-themes/<id>.json). Copy, art and sound only: never XP or the map. */
  theme: string;
  /** The last few things that happened, numbered, so the page plays each one once. */
  events: GameEvent[];
  seq: number;
  /** Milestones already announced, by key (goal:<id>, merged:<id>, first:<day>, streak:<day>). */
  milestones: Record<string, number>;
  /** A cmux notification on level-ups and milestones (opt-in). */
  notify: boolean;
  /** The last event the terminal digest showed ("since you last looked"). */
  cli_seen: number;
}
export interface Today { day: string; done: number; asks: number; boss: boolean; high: boolean; combo: number; quests: string[]; won: string[] }
/** What happened, as data: the theme writes the words when it's shown. */
export interface GameEvent {
  seq: number; at: number; kind: "score" | "quest" | "loot" | "badge" | "level" | "boss" | "zone" | "milestone";
  xp?: number; item?: number; title?: string; quest?: string; badge?: string; loot?: number; level?: number; zone?: string; big?: boolean;
  /** Who closed it when it wasn't the owner: a pane's name, or "the board" for a rule. */
  by?: string;
  what?: Milestone; streak?: number;
}
export type Milestone = "goal" | "phase" | "merged" | "first" | "streak";

const freshToday = (d = ""): Today => ({ day: d, done: 0, asks: 0, boss: false, high: false, combo: 0, quests: d ? questsFor(d) : [], won: [] });
const fresh = (): GameState => ({ on: false, sound: false, xp: 0, scored: {}, days: [], last_done_at: 0, combo: 0, best_combo: 0, today: freshToday(), volume: 0.5, bosses: 0, full_runs: 0, badges: {}, titles: [], events: [], seq: 0, theme: DEFAULT_THEME, milestones: {}, notify: false, cli_seen: 0 });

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
  try {
    const s = { ...fresh(), ...JSON.parse(readFileSync(f, "utf8")) } as GameState;
    // Older files marked a won quest as q_<id>: true.
    const legacy = Object.keys(s.today ?? {}).filter((k) => k.startsWith("q_") && (s.today as any)[k]).map((k) => k.slice(2));
    s.today = { ...freshToday(), ...s.today, won: s.today?.won ?? legacy };
    s.titles = (s.titles ?? []).filter((x) => typeof x === "number");
    return s;
  } catch { return fresh(); }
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
export const rankOf = (level: number, t: GameTheme = loadTheme(DEFAULT_THEME)) => rankName(t, level);
const themeOf = (s: GameState) => loadTheme(s.theme);

/** Consecutive days with a done, ending today (or yesterday: a streak lives until a day is missed). */
export function streakOf(days: string[], now: number) {
  const set = new Set(days);
  let t = now, n = 0;
  if (!set.has(day(t))) t -= 86400;
  while (set.has(day(t))) { n++; t -= 86400; }
  return n;
}

/** Each quest: its reward, its goal, and how far today got toward it. */
export const QUESTS: Record<string, { xp: number; goal: number; cur: (t: Today) => number }> = {
  clear3: { xp: 30, goal: 3, cur: (t) => t.done },
  clear5: { xp: 50, goal: 5, cur: (t) => t.done },
  asks3: { xp: 30, goal: 3, cur: (t) => t.asks },
  boss: { xp: 40, goal: 1, cur: (t) => (t.boss ? 1 : 0) },
  combo3: { xp: 30, goal: 3, cur: (t) => t.combo },
  high: { xp: 30, goal: 1, cur: (t) => (t.high ? 1 : 0) },
};
export const questMet = (q: string, t: Today) => QUESTS[q].cur(t) >= QUESTS[q].goal;

/** Badges: fixed, each with what unlocks it. */
export const BADGES: { id: string; how: string; got: (s: GameState, now: number) => boolean }[] = [
  { id: "first_blood", how: "Score your first item", got: (s) => s.xp > 0 },
  { id: "triple_combo", how: "Close 3 items within 10 minutes of each other", got: (s) => s.best_combo >= 3 },
  { id: "frenzy", how: "Hit a 5× combo", got: (s) => s.best_combo >= 5 },
  { id: "week_streak", how: "Score on 7 days in a row", got: (s, now) => streakOf(s.days, now) >= 7 },
  { id: "closer", how: "Reach level 5", got: (s) => levelOf(s.xp).level >= 5 },
  { id: "legend", how: "Reach level 16", got: (s) => levelOf(s.xp).level >= 16 },
  { id: "full_run", how: "Finish all three quests in one day", got: (s) => s.full_runs >= 1 },
];

/** Quest loot: one of ${LOOT_SLOTS} slots the theme names. A quest gives the first slot not yet owned. */
export function lootFor(key: string, owned: number[]) {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  for (let i = 0; i < LOOT_SLOTS; i++) { const k = (h + i) % LOOT_SLOTS; if (!owned.includes(k)) return k; }
  return h % LOOT_SLOTS;
}

/** Boss HP: one per day open, at least 1. */
export const bossHp = (created_at: number, now: number) => Math.max(1, Math.floor((now - created_at) / 86400));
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
/** The terminal's sound: a bell pattern per sound (ms before each bell). The page plays the theme's synth. */
export const BELLS: Record<string, number[]> = { coin: [0], chest: [0, 90], quest: [0, 160, 160], zone: [0, 120, 120, 120], level: [0, 200, 200, 200, 400, 120], boss: [0, 450, 450] };
/** Which sound each event plays, on the page and in the terminal. */
export const SOUND_OF: Record<GameEvent["kind"], string> = { score: "coin", loot: "chest", badge: "chest", quest: "quest", zone: "zone", level: "level", boss: "boss", milestone: "quest" };
const LOUDEST = ["level", "boss", "zone", "quest", "chest", "coin"];
/** The bell pattern to ring after this command, or null (sound off, or nothing scored). */
let bell: string | null = null;
export function drain() { const out = { lines: pending, bell: bell ? BELLS[bell] : null }; pending = []; bell = null; return out; }

/** Who closed it, for the banner: nobody for the owner, else the pane (or "the board" for a rule). */
function closer(ctx: Ctx, auto?: string): string | undefined {
  if (auto) return "the board";
  if (ctx.role === "owner") return undefined;
  return ctx.actor.replace(/^(cli|mcp|api|ui):/, "") || ctx.actor;
}

/** The goals this item completes: every other live step of the goal is done (dismissed ones don't count). */
function goalsCompleted(db: Database, id: number) {
  return db.query<{ id: number; title: string; phase: number }, [number, number]>(
    `SELECT g.id, g.title, EXISTS (SELECT 1 FROM item_tags t JOIN tags n ON n.id = t.tag_id WHERE t.item_id = g.id AND n.name GLOB '*-p[0-9]*') AS phase
     FROM goal_links l JOIN live_items g ON g.id = l.goal_id WHERE l.item_id = ? AND g.status != 'dismissed'
     AND NOT EXISTS (SELECT 1 FROM goal_links o JOIN live_items s ON s.id = o.item_id WHERE o.goal_id = g.id AND s.id != ? AND s.status = 'open')`).all(id, id);
}

/**
 * Called by the lifecycle on every done (owner, agent or rule), before the item moves, so the boss check sees
 * it open. `catchup` scores an item whose only done is already logged (chaos game catchup).
 */
export function beforeDone(db: Database, ctx: Ctx, id: number, auto?: string, catchup = false) {
  const s = load(db);
  if (!s.on || s.scored[id] !== undefined) return;
  const i = facts(db, id);
  if (!i) return;
  const by = closer(ctx, auto);
  const owner = !by;
  const first = s.seq + 1; // this done's events: seq first and on
  const now = gameDeps.now();
  const ev = (e: Omit<GameEvent, "seq" | "at">) => { s.events = [...s.events, { seq: ++s.seq, at: now, ...e }].slice(-EVENTS_KEPT); };
  const milestone = (key: string, e: Omit<GameEvent, "seq" | "at" | "kind">) => { if (s.milestones[key]) return; s.milestones[key] = now; ev({ kind: "milestone", ...e }); };
  if (i.kind === "goal") { // a goal marked done itself: its milestone, no XP
    milestone(`goal:${id}`, { what: "goal", item: id, title: i.title, by });
    return finish(db, s, first, owner);
  }
  // Done before (even with the mode off) and reopened: closing it again scores nothing.
  if (!catchup && db.query("SELECT 1 FROM item_events WHERE item_id = ? AND (kind = 'done' OR (kind = 'auto' AND data LIKE '%\"to\":\"done\"%')) LIMIT 1").get(id)) return;
  const today = day(now);
  if (s.today.day !== today) s.today = freshToday(today);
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
  s.today.combo = Math.max(s.today.combo, s.combo);
  ev({ kind: "score", xp: x.total, item: id, title: i.title, big: x.total >= BIG_SCORE, by });
  if (s.today.done === 1) milestone(`first:${today}`, { what: "first" });
  const streakNow = streakOf(s.days, now);
  if (s.today.done === 1 && streakNow >= 2) milestone(`streak:${today}`, { what: "streak", streak: streakNow });
  if (i.kind === "pr") milestone(`merged:${id}`, { what: "merged", item: id, title: i.title, by });
  for (const g of goalsCompleted(db, id)) milestone(`goal:${g.id}`, { what: g.phase ? "phase" : "goal", item: g.id, title: g.title });
  if (boss) { s.bosses++; ev({ kind: "boss", item: id, title: i.title }); }
  // A zone (tag) cleared: this was its last open item.
  for (const z of db.query<{ name: string }, [number, number]>(
    `SELECT g.name FROM item_tags t JOIN tags g ON g.id = t.tag_id WHERE t.item_id = ?
     AND NOT EXISTS (SELECT 1 FROM item_tags t2 JOIN live_items o ON o.id = t2.item_id WHERE t2.tag_id = t.tag_id AND o.status = 'open' AND o.kind != 'goal' AND o.id != ?)`).all(id, id))
    ev({ kind: "zone", zone: z.name });
  for (const q of s.today.quests) {
    if (s.today.won.includes(q) || !questMet(q, s.today)) continue;
    s.today.won.push(q);
    s.xp += QUESTS[q].xp;
    ev({ kind: "quest", quest: q, xp: QUESTS[q].xp });
    const slot = lootFor(`${today}:${q}`, s.titles);
    if (!s.titles.includes(slot)) s.titles.push(slot);
    ev({ kind: "loot", loot: slot });
  }
  if (s.today.quests.length && s.today.quests.every((q) => s.today.won.includes(q)) && !s.today.won.includes("*")) { s.today.won.push("*"); s.full_runs++; }
  for (const b of BADGES) {
    if (s.badges[b.id] || !b.got(s, now)) continue;
    s.badges[b.id] = now;
    ev({ kind: "badge", badge: b.id });
  }
  const after = levelOf(s.xp).level;
  if (after > before) ev({ kind: "level", level: after });
  finish(db, s, first, owner);
}

/** How many events the state keeps: enough for a page that was closed a while, and the terminal digest. */
const EVENTS_KEPT = 100;

/** Save; for the owner at a terminal, queue the lines and the bell; notify on level-ups and milestones (opt-in). */
function finish(db: Database, s: GameState, first: number, owner: boolean) {
  save(db, s);
  const t = themeOf(s);
  const mine = s.events.filter((e) => e.seq >= first);
  if (s.notify) for (const e of mine) if (e.kind === "level" || e.kind === "milestone") notify(t.label, eventText(t, e, s));
  if (!owner) return; // an agent's or a rule's done: the page and the terminal digest show it to the owner
  const lines: string[] = [];
  for (const e of mine) {
    if (e.kind === "score") lines.push(...box([eventText(t, e, s)]));
    else if (e.kind === "level") lines.push(...ascension(t, e.level!, s));
    else lines.push(eventText(t, e, s));
  }
  if (s.combo >= 2) lines.push(`${t.words.combo} ×${s.combo}`);
  pending.push(...lines);
  s.cli_seen = s.seq; // the owner just saw these
  save(db, s);
  if (s.sound) {
    const played = mine.map((e) => SOUND_OF[e.kind]);
    const top = LOUDEST.find((x) => played.includes(x)) ?? null;
    if (top && (!bell || LOUDEST.indexOf(top) < LOUDEST.indexOf(bell))) bell = top;
  }
}

/** A cmux notification, fire and forget; nothing happens where cmux isn't installed. */
export const notifyDeps = { spawn: (argv: string[]) => { try { Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref(); } catch {} } };
function notify(title: string, body: string) {
  notifyDeps.spawn(["cmux", "notify", "--title", title, "--body", body]);
}

/** Each milestone's line in the theme's copy. */
const MILESTONE_COPY = { goal: "goalDone", phase: "phaseDone", merged: "merged", first: "firstOfDay", streak: "streakDay" } as const;

/** A score this big or more gets the bigger announcement. */
export const BIG_SCORE = 40;

/** An event in the theme's words: one line. */
export function eventText(t: GameTheme, e: GameEvent, s: Pick<GameState, "titles"> = { titles: [] }) {
  const v = { id: e.item, title: e.title?.slice(0, 50), xp: e.xp, level: e.level, rank: e.level ? rankName(t, e.level) : undefined,
    quest: e.quest ? t.quests[e.quest] : undefined, badge: e.badge ? t.badges[e.badge].name : undefined, loot: e.loot !== undefined ? t.loot[e.loot] : undefined,
    zone: e.zone ? zoneName(t, e.zone) : undefined, streak: e.streak, pane: e.by };
  const by = e.by ? ` ${fill(t.copy.closedBy, v)}` : "";
  switch (e.kind) {
    case "score": return `${fill(e.big ? t.copy.bigScore : t.copy.score, v)}${by}`;
    case "milestone": return fill(t.copy[MILESTONE_COPY[e.what ?? "goal"]], v);
    case "boss": return fill(t.copy.boss, v);
    case "zone": return fill(t.copy.zone, v);
    case "quest": return fill(t.copy.quest, v);
    case "loot": return fill(t.copy.loot, v);
    case "badge": return fill(t.copy.badge, v);
    case "level": return `${t.copy.level} ${fill(t.copy.levelSub, v)}`;
  }
}

/** The terminal's level-up banner: several lines, boxed, with what the new level unlocked. */
export function ascension(t: GameTheme, level: number, s: Pick<GameState, "xp">) {
  const unlocked = BADGES.filter((b) => (b.id === "closer" && level === 5) || (b.id === "legend" && level === 16)).map((b) => t.badges[b.id].name);
  const rankUp = RANK_LEVELS.includes(level as any);
  const inner = [
    `${t.glyphs.done} ${t.glyphs.here} ${t.copy.level} ${t.glyphs.here} ${t.glyphs.done}`,
    "",
    fill(t.copy.levelSub, { level, rank: rankName(t, level) }),
    ...(rankUp ? [`New rank: ${rankName(t, level)}`] : []),
    ...(unlocked.length ? [`Unlocked: ${unlocked.join(", ")}`] : []),
    `${t.words.xp} ${s.xp} · next at ${levelOf(s.xp).to}`,
  ];
  const w = Math.max(...inner.map((l) => [...l].length)) + 4;
  const pad = (l: string) => { const n = w - [...l].length; return `${" ".repeat(Math.floor(n / 2))}${l}${" ".repeat(Math.ceil(n / 2))}`; };
  return ["", `╔${"═".repeat(w)}╗`, ...inner.map((l) => `║${pad(l)}║`), `╚${"═".repeat(w)}╝`, ""];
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
  const t = s.today.day === today ? s.today : freshToday(today);
  const boss = oldestOpen(db);
  const streak = streakOf(s.days, now);
  const live = now - s.last_done_at <= COMBO_WINDOW_S;
  const th = themeOf(s);
  return {
    on: s.on, sound: s.sound, volume: s.volume, theme: th.id, xp: s.xp, level: lv.level, rank: rankName(th, lv.level), title: s.titles.length ? th.loot[s.titles.at(-1)!] : null, level_from: lv.from, level_to: lv.to,
    streak, combo: live ? s.combo : 0, combo_until: live ? s.last_done_at + COMBO_WINDOW_S : null, combo_window_s: COMBO_WINDOW_S, best_combo: s.best_combo, done_today: t.done,
    // At risk: a streak going, nothing scored today, and the evening has started.
    streak_at_risk: streak > 0 && t.done === 0 && new Date(now * 1000).getHours() >= 20,
    quests: t.quests.map((q) => ({ id: q, label: th.quests[q], xp: QUESTS[q].xp, goal: QUESTS[q].goal, cur: Math.min(QUESTS[q].goal, QUESTS[q].cur(t)), done: t.won.includes(q) })),
    boss: boss ? { id: boss.id, title: boss.title, zone: zoneName(th, db.query<{ name: string }, [number]>("SELECT g.name FROM item_tags t JOIN tags g ON g.id = t.tag_id WHERE t.item_id = ? ORDER BY g.priority DESC, g.name LIMIT 1").get(boss.id)?.name ?? null), days: Math.floor((now - boss.created_at) / 86400), hp: bossHp(boss.created_at, now) } : null,
    bosses: s.bosses,
    badges: BADGES.map((b) => ({ id: b.id, name: th.badges[b.id].name, icon: th.badges[b.id].icon, how: b.how, unlocked: !!s.badges[b.id] || b.got(s, now), at: s.badges[b.id] ?? null })),
    titles: s.titles.map((k) => th.loot[k]), events: s.events.map((e) => ({ ...e, text: eventText(th, e, s) })), seq: s.seq,
    next: nextBest(db), ...progress(db),
  };
}

const bar = (done: number, total: number, w = 10) => { const n = total ? Math.round((done / total) * w) : 0; return `${"█".repeat(n)}${"░".repeat(w - n)}`; };

/** `chaos game status` for a person: one fact per row. */
export function statusLines(db: Database) {
  const g = status(db);
  if (!g.on) return [`Game mode is off. Turn it on: ${PRODUCT.cli} game on`];
  const w = loadTheme(g.theme).words;
  return [
    `${w.level} ${g.level} · ${g.rank}${g.title ? ` · ${g.title}` : ""}`,
    `${w.xp} ${bar(g.xp - g.level_from, g.level_to - g.level_from)} ${g.xp}/${g.level_to}`,
    `${w.streak[0].toUpperCase()}${w.streak.slice(1)}: ${g.streak} day${g.streak === 1 ? "" : "s"}`,
    ...g.quests.map((q) => `${q.done ? "✓" : "○"} ${q.label} ${q.cur}/${q.goal} (+${q.xp})`),
    ...(g.boss ? [`${w.boss}: #${g.boss.id} ${g.boss.title.slice(0, 40)} (${g.boss.days}d open)`] : []),
    ...(g.next ? [`${w.here}: #${g.next.id} ${g.next.title.slice(0, 40)} (${g.next.why})`] : []),
    ...[...g.goals, ...g.tags.map((t) => ({ ...t, name: `#${t.name}` }))].slice(0, 8).map((p) => `${bar(p.done, p.total)} ${p.done}/${p.total} ${p.name.slice(0, 30)}`),
  ];
}

/** The one row `chaos status` adds: whether game mode is on, and how to turn it on. */
export function statusRow(db: Database) {
  const s = load(db);
  if (!s.on) return `game mode: off, turn on with ${PRODUCT.cli} game on`;
  const l = levelOf(s.xp).level;
  return `game mode: on · level ${l} · ${rankName(themeOf(s), l)} · ${s.xp} XP (${PRODUCT.cli} game status)`;
}

// --- the map -------------------------------------------------------------------------------------
// Tags are zones, each item a node on its zone's path; goals are campaigns with their steps as waypoints.
// Done nodes are lit, the next quick win is "you are here", a zone's oldest open item is its boss gate at
// the end of the path. The layout is plain numbers (a 1000-wide world) that the page and the terminal share.

export interface MapNode { id: number; title: string; done: boolean; here: boolean; boss: boolean; hp: number | null; x: number; y: number }
export interface Zone { name: string; label: string; done: number; total: number; cleared: boolean; x: number; y: number; w: number; h: number; nodes: MapNode[] }
export interface Campaign { id: number; title: string; done: number; total: number; cleared: boolean; steps: { id: number; title: string; done: boolean; here: boolean }[] }

export const MAP = { width: 1000, cols: 3, zoneW: 300, zoneH: 240, gap: 25, perRow: 5, step: 52, maxNodes: 20 } as const;

/** Where each zone and node sits: zones in a 3-column grid, each as tall as its path needs (a grid row as
 * tall as its tallest zone), nodes along a winding path inside each zone. */
export function layout(zones: { name: string; n: number }[]) {
  const rowsOf = (n: number) => Math.max(1, Math.ceil(Math.min(n, MAP.maxNodes) / MAP.perRow));
  const hOf = (n: number) => Math.min(MAP.zoneH, Math.max(130, 64 + rowsOf(n) * 44 + 8)); // room for the cleared ribbon under one row
  const gridRows: number[] = [];
  zones.forEach((z, i) => { const r = Math.floor(i / MAP.cols); gridRows[r] = Math.max(gridRows[r] ?? 0, hOf(z.n)); });
  const top = gridRows.map((_, r) => gridRows.slice(0, r).reduce((a, h) => a + h + MAP.gap, MAP.gap / 2));
  return zones.map((z, i) => {
    const r = Math.floor(i / MAP.cols);
    const x = (i % MAP.cols) * (MAP.zoneW + MAP.gap) + MAP.gap / 2, y = top[r];
    const nodes = Array.from({ length: Math.min(z.n, MAP.maxNodes) }, (_, k) => {
      const row = Math.floor(k / MAP.perRow), col = k % MAP.perRow;
      const c = row % 2 ? MAP.perRow - 1 - col : col; // back and forth: a path, not a grid
      return { x: x + 46 + c * MAP.step, y: y + 64 + row * 44 };
    });
    return { name: z.name, x, y, w: MAP.zoneW, h: gridRows[r], nodes };
  });
}

const WILDS = "untagged";
export function mapData(db: Database) {
  const now = gameDeps.now();
  const th = themeOf(load(db));
  const here = nextBest(db)?.id ?? null;
  const rows = db.query<{ id: number; title: string; status: string; created_at: number; updated_at: number; tag: string | null }, []>(
    `SELECT i.id, i.title, i.status, i.created_at, i.updated_at,
       (SELECT g.name FROM item_tags t JOIN tags g ON g.id = t.tag_id WHERE t.item_id = i.id ORDER BY g.priority DESC, g.name LIMIT 1) AS tag
     FROM live_items i WHERE i.kind != 'goal' AND (i.status = 'open' OR (i.status = 'done' AND i.updated_at >= ?))`).all(now - 30 * 86400);
  const by = new Map<string, typeof rows>();
  for (const r of rows) { const k = r.tag ?? WILDS; (by.get(k) ?? by.set(k, []).get(k)!).push(r); }
  const names = [...by.keys()].sort((a, b) => (a === WILDS ? 1 : b === WILDS ? -1 : a.localeCompare(b)));
  const ordered = names.map((name) => {
    const all = by.get(name)!;
    const open = all.filter((r) => r.status === "open").sort((a, b) => b.created_at - a.created_at || b.id - a.id); // the oldest last: the gate
    const done = all.filter((r) => r.status === "done").sort((a, b) => a.updated_at - b.updated_at);
    const keepDone = done.slice(Math.max(0, done.length - Math.max(0, MAP.maxNodes - open.length)));
    return { name, open, nodes: [...keepDone, ...open].slice(-MAP.maxNodes), done: done.length, total: all.length };
  });
  const placed = layout(ordered.map((z) => ({ name: z.name, n: z.nodes.length })));
  const zones: Zone[] = ordered.map((z, i) => {
    const gate = z.open.at(-1)?.id ?? null;
    return {
      name: z.name, label: zoneName(th, z.name === WILDS ? null : z.name), done: z.done, total: z.total, cleared: z.total > 0 && z.done === z.total,
      x: placed[i].x, y: placed[i].y, w: placed[i].w, h: placed[i].h,
      nodes: z.nodes.map((r, k) => ({ id: r.id, title: r.title, done: r.status === "done", here: r.id === here, boss: r.id === gate, hp: r.id === gate ? bossHp(r.created_at, now) : null, ...placed[i].nodes[k] })),
    };
  });
  const goals = db.query<{ id: number; title: string }, []>("SELECT id, title FROM live_items WHERE kind = 'goal' AND status = 'open' ORDER BY id").all();
  const campaigns: Campaign[] = goals.map((g) => {
    const steps = db.query<{ id: number; title: string; status: string }, [number]>(
      "SELECT s.id, s.title, s.status FROM goal_links l JOIN live_items s ON s.id = l.item_id WHERE l.goal_id = ? AND s.status IN ('open', 'done') ORDER BY (s.status = 'open'), s.created_at, s.id").all(g.id);
    const done = steps.filter((s) => s.status === "done").length;
    return { id: g.id, title: g.title, done, total: steps.length, cleared: steps.length > 0 && done === steps.length, steps: steps.map((s) => ({ id: s.id, title: s.title, done: s.status === "done", here: s.id === here })) };
  });
  return { width: MAP.width, height: zones.length ? Math.max(...zones.map((z) => z.y + z.h)) + MAP.gap / 2 : MAP.gap, zones, campaigns, here };
}

const box = (lines: string[]) => {
  const w = Math.max(...lines.map((l) => [...l].length));
  return [`╭${"─".repeat(w + 2)}╮`, ...lines.map((l) => `│ ${l}${" ".repeat(w - [...l].length)} │`), `╰${"─".repeat(w + 2)}╯`];
};

/** `chaos game map`: the map in a terminal, in the theme's words and glyphs. */
export function mapLines(db: Database) {
  const g = status(db);
  if (!g.on) return [`Game mode is off. Turn it on: ${PRODUCT.cli} game on`];
  const t = loadTheme(g.theme), w = t.words, gl = t.glyphs;
  const m = mapData(db);
  const node = (n: { here: boolean; boss?: boolean; done: boolean }) => (n.here ? gl.here : n.boss ? gl.boss : n.done ? gl.done : gl.open);
  const head = (s: string) => s.toUpperCase();
  const out = box([`${w.level} ${g.level} · ${g.rank}${g.title ? ` · ${g.title}` : ""}`, `${w.xp} ${bar(g.xp - g.level_from, g.level_to - g.level_from, 20)} ${g.xp}/${g.level_to}`,
    `${g.streak}-day ${w.streak}${g.streak_at_risk ? " (at risk: score today)" : ""} · ${w.combo} ×${g.combo || 0}`]);
  out.push("", head(w.questlog));
  for (const q of g.quests) out.push(` ${q.done ? "✓" : "○"} ${q.label.slice(0, 26).padEnd(26)} ${bar(q.cur, q.goal, 6)} ${q.cur}/${q.goal}`);
  out.push("", head(w.map));
  if (!m.zones.length) out.push(" The board is empty: nothing to explore");
  for (const z of m.zones) {
    out.push(` ${z.label.slice(0, 40).padEnd(40)} ${z.done}/${z.total}${z.cleared ? `  ★ ${w.cleared}` : ""}`);
    out.push(`   ${z.nodes.map(node).join(gl.path)}`);
    const gate = z.nodes.find((n) => n.boss);
    if (gate) out.push(`   ${gl.boss} ${w.boss}: #${gate.id} ${gate.title.slice(0, 36)} ${w.hp} ${gl.heart.repeat(Math.min(10, gate.hp ?? 1))}`);
  }
  if (m.campaigns.length) {
    out.push("", head(`${w.campaign}s`));
    for (const c of m.campaigns) out.push(` ${gl.campaign} ${c.title.slice(0, 28).padEnd(28)} ${c.steps.map(node).join(gl.path) || "·"}  ${c.done}/${c.total}${c.cleared ? " ★" : ""}`);
  }
  if (g.next) out.push("", `${gl.here} ${w.here}: #${g.next.id} ${g.next.title.slice(0, 50)}`);
  out.push("", head(w.badges));
  for (const b of g.badges) out.push(` ${b.unlocked ? b.icon : "·"} ${b.name.padEnd(20)} ${b.unlocked ? "" : b.how}`.trimEnd());
  return out;
}

/**
 * "Since you last looked": what scored, and the milestones and level-ups, since the terminal last showed them
 * (agents and rules close most items). `seen` marks them shown: the owner's own terminal only.
 */
export function digestLines(db: Database, seen: boolean) {
  const s = load(db);
  if (!s.on) return [];
  const evs = s.events.filter((e) => e.seq > s.cli_seen);
  if (!evs.length) return [];
  const t = themeOf(s);
  const scores = evs.filter((e) => e.kind === "score");
  const xp = evs.reduce((n, e) => n + (e.kind === "score" || e.kind === "quest" ? (e.xp ?? 0) : 0), 0);
  const shown = evs.filter((e) => e.kind === "score" || e.kind === "milestone" || e.kind === "level");
  const lines = [`Since you last looked: ${scores.length} done, +${xp} ${t.words.xp}`, ...shown.slice(-8).map((e) => `  ${eventText(t, e, s)}`)];
  if (shown.length > 8) lines.push(`  …and ${shown.length - 8} more (${PRODUCT.cli} game status --json lists the events)`);
  if (seen) { s.cli_seen = s.seq; save(db, s); }
  return lines;
}

/**
 * Score items whose first done was logged while nothing scored them (the mode was off, or before every
 * done counted): each once, for the closer on record, now.
 */
export function catchUp(db: Database, since: number) {
  const s = load(db);
  if (!s.on) throw new BoardError("game mode is off", "invalid", `${PRODUCT.cli} game on`);
  const rows = db.query<{ item_id: number; actor: string; kind: string; data: string }, [number]>(
    `SELECT e.item_id, e.actor, e.kind, e.data FROM item_events e JOIN live_items i ON i.id = e.item_id
     WHERE i.status = 'done' AND (e.kind = 'done' OR (e.kind = 'auto' AND e.data LIKE '%"to":"done"%')) AND e.at >= ?
     AND NOT EXISTS (SELECT 1 FROM item_events p WHERE p.item_id = e.item_id AND p.id < e.id AND (p.kind = 'done' OR (p.kind = 'auto' AND p.data LIKE '%"to":"done"%')))
     ORDER BY e.id`).all(since);
  const before = load(db).xp;
  let n = 0;
  for (const r of rows) {
    if (load(db).scored[r.item_id] !== undefined) continue;
    const ctx = { actor: r.actor, role: r.actor === "ui" || r.actor === "cli" ? "owner" : "agent" } as Ctx;
    beforeDone(db, ctx, r.item_id, r.kind === "auto" ? "rule" : undefined, true);
    n++;
  }
  return { scored: n, xp: load(db).xp - before };
}

/** After `chaos mine` with the mode on: the quick-win nudge and the open quests count. */
export function mineLines(db: Database) {
  if (!load(db).on) return [];
  const g = status(db);
  const left = g.quests.filter((q) => !q.done).length;
  return [...(g.next ? [`Quick win: #${g.next.id} ${g.next.title.slice(0, 50)}`] : []), `Quests left today: ${left}`];
}

export function setGame(db: Database, ctx: Ctx, a: { on?: boolean; sound?: boolean; volume?: number; theme?: string; notify?: boolean }) {
  if (ctx.role !== "owner") throw new BoardError("game mode is the owner's", "forbidden", "the owner runs chaos game on");
  const s = load(db);
  if (a.on !== undefined) s.on = a.on;
  if (a.sound !== undefined) s.sound = a.sound;
  if (a.notify !== undefined) s.notify = a.notify;
  if (a.volume !== undefined) {
    if (!(a.volume >= 0 && a.volume <= 1)) throw new BoardError("volume is 0 to 1", "invalid", "e.g. chaos game set --volume 0.4");
    s.volume = a.volume;
  }
  if (a.theme !== undefined) {
    if (!themeIds().includes(a.theme)) throw new BoardError(`no game theme "${a.theme}"`, "invalid", `one of: ${themeIds().join(", ")}`);
    s.theme = a.theme;
  }
  save(db, s);
  return { on: s.on, sound: s.sound, volume: s.volume, theme: s.theme, notify: s.notify };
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
    props: { on: { type: "string", description: "on or off" }, sound: { type: "string", description: "on or off: sounds on the page, bells in the terminal" }, volume: { type: "number", description: "the page's master volume, 0 to 1" }, notify: { type: "string", description: "on or off: a cmux notification on level-ups and milestones" } },
    positional: ["on"],
    run: (db, a, ctx) => setGame(db, ctx, { on: onOff(a.on), sound: onOff(a.sound), volume: a.volume === undefined ? undefined : Number(a.volume), notify: onOff(a.notify) }),
  },
  {
    name: "game.catchup", tool: "game_catchup", write: true,
    summary: "Score items whose first done nothing scored yet (closed while the mode was off, or by agents before every done counted), each once, now. The owner only.",
    props: { since: { type: "string", description: "YYYY-MM-DD: dones on or after this day (default: today)" } },
    positional: ["since"],
    run: (db, a, ctx) => {
      if (ctx.role !== "owner") throw new BoardError("game mode is the owner's", "forbidden", "the owner runs chaos game catchup");
      const d = String(a.since ?? day(gameDeps.now()));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00`))) throw new BoardError(`since must be YYYY-MM-DD, got "${d}"`, "invalid", "e.g. chaos game catchup 2026-12-17");
      return catchUp(db, Math.floor(new Date(`${d}T00:00:00`).getTime() / 1000));
    },
  },
  {
    name: "game.theme", tool: "game_theme", write: true,
    summary: "Game mode's theme: list them, or pick one (copy, art, colors and sounds; never XP or the map). The owner only to pick.",
    props: { name: { type: "string", description: "a theme id, or list" } }, positional: ["name"],
    run: (db, a, ctx) => {
      const list = themeIds().map((id) => ({ id, label: loadTheme(id).label, current: id === load(db).theme }));
      if (!a.name || a.name === "list") return { themes: list };
      setGame(db, ctx, { theme: String(a.name) });
      return { themes: list.map((x) => ({ ...x, current: x.id === a.name })) };
    },
  },
  {
    name: "game.sounds", tool: "game_sounds",
    summary: "Game mode's sounds: each one, which events play it, its synth settings in the current theme (for the page) and its terminal bell pattern. chaos game sound test plays each once.",
    props: {}, run: (db) => {
      const t = themeOf(load(db));
      return { theme: t.id, sound: load(db).sound, sounds: Object.keys(BELLS).map((name) => ({ name, events: Object.entries(SOUND_OF).filter(([, v]) => v === name).map(([k]) => k), synth: t.sounds[name as keyof typeof t.sounds], bells: BELLS[name] })) };
    },
  },
  {
    name: "game.map", tool: "game_map",
    summary: "Game mode's map: zones (tags) with each item as a node, campaigns (goals) with their steps, the boss gate per zone, you-are-here. Layout as plain numbers.",
    props: {}, run: (db) => mapData(db),
  },
];

/** GET /api/game: the web view's HUD. */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/game/map") return Response.json(mapData(db));
  if (url.pathname === "/api/game/theme") return Response.json(themeOf(load(db)));
  if (url.pathname !== "/api/game") return null;
  return Response.json(status(db));
}
