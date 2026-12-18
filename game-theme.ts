// Game themes (docs/game-themes.md): a theme is data. One JSON file in game-themes/ supplies every name,
// every line of copy, the colors and system fonts, the inline SVG art, the particle and motion presets and
// the sound palette (WebAudio synth settings, no audio files). The engine (game.ts) keeps ids only: XP,
// levels, quests, badges, loot slots, the map layout and the state never depend on which theme is on.
import { readdirSync, readFileSync } from "node:fs";
import { BADGE_IDS, QUEST_IDS, RANK_LEVELS, LOOT_SLOTS } from "./game-ids";

export interface Synth { wave: OscillatorType; notes: number[]; step: number; dur: number; gain: number; filter?: number; noise?: boolean }
type OscillatorType = "sine" | "square" | "sawtooth" | "triangle";
export interface GameTheme {
  id: string; label: string; font: string;
  colors: Record<(typeof COLOR_KEYS)[number], string>;
  ranks: Record<string, string>;
  badges: Record<string, { name: string; icon: string }>;
  quests: Record<string, string>;
  loot: string[];
  zones: string[];
  words: Record<(typeof WORD_KEYS)[number], string>;
  copy: Record<(typeof COPY_KEYS)[number], string>;
  glyphs: Record<(typeof GLYPH_KEYS)[number], string>;
  particles: { count: number; colors: string[]; shapes: string[] };
  motion: { shake: number; rings: number; burst: number };
  sounds: Record<(typeof SOUND_KEYS)[number], Synth>;
  art: Record<(typeof ART_KEYS)[number], string>;
}

export const COLOR_KEYS = ["bg", "panel", "text", "muted", "accent", "glow", "done", "open", "here", "boss", "path"] as const;
export const WORD_KEYS = ["task", "campaign", "boss", "here", "cleared", "zone", "xp", "level", "streak", "combo", "badges", "loot", "map", "character", "questlog", "untagged", "hp"] as const;
export const COPY_KEYS = ["score", "bigScore", "quest", "loot", "badge", "level", "levelSub", "boss", "zone", "streakRisk", "closedBy", "goalDone", "phaseDone", "merged", "firstOfDay", "streakDay"] as const;
export const GLYPH_KEYS = ["done", "open", "here", "boss", "path", "campaign", "heart"] as const;
export const SOUND_KEYS = ["coin", "quest", "level", "boss", "chest", "zone"] as const;
export const ART_KEYS = ["node", "boss", "chest", "crest"] as const;
const WAVES = ["sine", "square", "sawtooth", "triangle"];

export const DIR = `${import.meta.dir}/game-themes`;
export const DEFAULT_THEME = "fantasy";

export function themeIds(): string[] {
  return readdirSync(DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
}

/** Every key a theme must define, as "path: problem"; empty when the theme is complete. */
export function validate(t: any): string[] {
  const bad: string[] = [];
  const str = (path: string, v: unknown) => { if (typeof v !== "string" || !v.trim()) bad.push(`${path}: a non-empty string`); };
  const obj = (v: unknown) => (v && typeof v === "object" ? (v as any) : {});
  str("id", t?.id); str("label", t?.label); str("font", t?.font);
  if (/url\(|@import|https?:/i.test(String(t?.font ?? ""))) bad.push("font: system fonts only, nothing fetched");
  for (const k of COLOR_KEYS) str(`colors.${k}`, obj(t?.colors)[k]);
  for (const l of RANK_LEVELS) str(`ranks.${l}`, obj(t?.ranks)[l]);
  for (const b of BADGE_IDS) { str(`badges.${b}.name`, obj(obj(t?.badges)[b]).name); str(`badges.${b}.icon`, obj(obj(t?.badges)[b]).icon); }
  for (const q of QUEST_IDS) str(`quests.${q}`, obj(t?.quests)[q]);
  if (!Array.isArray(t?.loot) || t.loot.length !== LOOT_SLOTS || t.loot.some((x: unknown) => typeof x !== "string" || !x)) bad.push(`loot: exactly ${LOOT_SLOTS} names`);
  if (!Array.isArray(t?.zones) || t.zones.some((x: unknown) => typeof x !== "string" || !x)) bad.push("zones: a list of names (may be empty: then tags show as they are)");
  for (const k of WORD_KEYS) str(`words.${k}`, obj(t?.words)[k]);
  for (const k of COPY_KEYS) str(`copy.${k}`, obj(t?.copy)[k]);
  for (const k of GLYPH_KEYS) str(`glyphs.${k}`, obj(t?.glyphs)[k]);
  const p = obj(t?.particles);
  if (!(p.count > 0) || !Array.isArray(p.colors) || !p.colors.length || !Array.isArray(p.shapes) || !p.shapes.length) bad.push("particles: count, colors, shapes");
  const m = obj(t?.motion);
  for (const k of ["shake", "rings", "burst"]) if (typeof m[k] !== "number" || m[k] < 0) bad.push(`motion.${k}: a number ≥ 0`);
  for (const k of SOUND_KEYS) {
    const s = obj(obj(t?.sounds)[k]);
    if (!WAVES.includes(s.wave) || !Array.isArray(s.notes) || !s.notes.length || s.notes.some((n: unknown) => typeof n !== "number" || n <= 0)
      || !(s.step >= 0) || !(s.dur > 0) || !(s.gain > 0 && s.gain <= 1)) bad.push(`sounds.${k}: wave, notes (Hz), step, dur, gain (0–1]`);
  }
  for (const k of ART_KEYS) {
    const a = obj(t?.art)[k];
    if (typeof a !== "string" || !a.trim().startsWith("<svg")) bad.push(`art.${k}: inline SVG`);
    else if (/<script|\bon\w+\s*=|href\s*=|https?:/i.test(a)) bad.push(`art.${k}: plain shapes only (no scripts, handlers or links)`);
  }
  return bad;
}

const cache = new Map<string, GameTheme>();
export function loadTheme(id: string): GameTheme {
  const want = themeIds().includes(id) ? id : DEFAULT_THEME;
  if (cache.has(want)) return cache.get(want)!;
  const t = JSON.parse(readFileSync(`${DIR}/${want}.json`, "utf8")) as GameTheme;
  const bad = validate(t);
  if (bad.length) throw new Error(`game theme ${want} is incomplete: ${bad.join("; ")}`);
  cache.set(want, t);
  return t;
}

/** A copy template with its {placeholders} filled; unknown ones stay as they are. */
export const fill = (tpl: string, v: Record<string, string | number | undefined>) => tpl.replace(/\{(\w+)\}/g, (m, k) => (v[k] === undefined ? m : String(v[k])));

/** A tag's display name: a themed region picked from the tag (the same every time), with the tag kept. */
export function zoneName(t: GameTheme, tag: string | null) {
  if (!tag) return t.words.untagged;
  if (!t.zones.length) return tag;
  let h = 0;
  for (const c of tag) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `${t.zones[h % t.zones.length]} (#${tag})`;
}

/** The rank's name for a level, from the theme. */
export function rankName(t: GameTheme, level: number) {
  const at = [...RANK_LEVELS].reverse().find((l) => level >= l) ?? 1;
  return t.ranks[String(at)];
}
