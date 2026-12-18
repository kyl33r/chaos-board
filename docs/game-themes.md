# Game themes

A game theme is data: one JSON file in `game-themes/`. It supplies every name, every line of copy, the
colors and font, the art, the particle and motion presets and the sounds. The engine (`game.ts`) keeps
ids only. XP, levels, quests, badges, loot slots, the map layout and the saved state never depend on
which theme is on.

```
chaos game theme            # list them; ▸ marks the current one
chaos game theme plain      # pick one (the owner)
```

Two ship with the board. `fantasy` (Enchanted Realms) is the default. `plain` uses plain words.

## Add a theme

1. Copy `game-themes/plain.json` to `game-themes/<id>.json`, and set `id` to the same `<id>`.
2. Fill in every key below. `bun test test/game-themes.test.ts` names any key that's missing or wrong.
3. Run `chaos game theme <id>`.

The board loads a theme by its file name. It never names a theme in code, except the default.

## The keys

| Key | What it holds |
| --- | --- |
| `id`, `label` | The file's name, and the name `chaos game theme` lists. |
| `font` | A CSS font stack of system fonts. No `url()`, no `@import`: nothing is fetched. |
| `colors` | `bg`, `panel`, `text`, `muted`, `accent`, `glow`, `done`, `open`, `here`, `boss`, `path`. |
| `ranks` | A name for each rank level: `1`, `3`, `5`, `8`, `12`, `16`. |
| `badges` | For each badge id (`first_blood`, `triple_combo`, `frenzy`, `week_streak`, `closer`, `legend`, `full_run`): `name` and `icon` (a character). What unlocks each badge is the engine's. |
| `quests` | A label for each quest id: `clear3`, `clear5`, `asks3`, `boss`, `combo3`, `high`. |
| `loot` | Exactly 10 names: the loot slots a finished quest drops. |
| `zones` | Region names. A tag is shown as one of them, picked from the tag (the same every time), with the tag kept: "Ember Peaks (#backend)". Leave it empty to show tags as they are. |
| `words` | The UI's nouns: `task`, `campaign`, `boss`, `here`, `cleared`, `zone`, `xp`, `level`, `streak`, `combo`, `badges`, `loot`, `map`, `character`, `questlog`, `untagged`, `hp`. |
| `copy` | Templates: `score`, `bigScore` (a score of 40 XP or more), `quest`, `loot`, `badge`, `level`, `levelSub`, `boss`, `zone`, `streakRisk`, `closedBy` (appended to a score someone else closed), and the milestones `goalDone`, `phaseDone`, `merged`, `firstOfDay`, `streakDay`. Placeholders: `{title}`, `{id}`, `{xp}`, `{level}`, `{rank}`, `{quest}`, `{loot}`, `{badge}`, `{zone}`, `{streak}`, `{pane}`. |
| `glyphs` | The terminal map's characters: `done`, `open`, `here`, `boss`, `path`, `campaign`, `heart`. |
| `particles` | `count`, `colors`, `shapes`, for the page's bursts. |
| `motion` | `shake` (pixels), `rings` (how many on a level-up), `burst` (a scale for particle bursts). |
| `sounds` | `coin` (a score; it rises with the combo), `quest`, `level`, `boss`, `chest` (loot and badges), `zone` (a zone cleared). Each is a WebAudio synth: `wave` (`sine`, `square`, `sawtooth` or `triangle`), `notes` (Hz, played `step` seconds apart), `dur` (seconds), `gain` (0 to 1), and optionally `filter` (a lowpass, in Hz) and `noise` (adds a noise burst). There are no audio files. |
| `art` | `node`, `boss`, `chest`, `crest`: inline SVG. Shapes only: no scripts, event handlers or links. |

Use original names and art only, not names or art from existing games, books or films.
