# Game mode

Optional game mechanics for closing items, so clearing the board feels good: XP, levels, streaks,
combos, daily quests, a boss, loot, badges, a map, announcements and sound. Off by default. Off is a
no-op: nothing is scored, no file is written, every command prints exactly what it printed before, and
the web page shows nothing new.

```
chaos game on            # start
chaos game status        # level, XP bar, streak, quests with progress, boss, you-are-here, progress bars
chaos game map           # the map in the terminal
chaos game theme [id]    # list the themes, or pick one (docs/game-themes.md)
chaos game sound on      # sounds on the page, bells in the terminal (off by default)
chaos game volume 0.4    # the page's master volume, 0 to 1
chaos game off
```

On the web page: `G` turns it on or off, `M` opens the map. Settings → Misc has a checkbox for game mode and one
for its sound. While game mode is on, a button right of the Settings gear turns it off in one click.

## What scores

Every item's first `done` scores for your character, whoever closes it: you (the CLI in your shell, or
the web page), an agent pane from its own shell, or the board's own rules (a merged MR resolving its item).
When it wasn't you, the banner says who: "(closed by alpha)". Agents close most items, and the
point is that you see the progress. (Before 2026-12-18 only the owner's own dones scored. `chaos game
catchup [YYYY-MM-DD]` scores, once each, items whose first done nothing scored, from that day on.)

| Part | XP |
| --- | --- |
| Base | 10 |
| Age | +2 per full day open, at most +40 |
| Blocked | +15 |
| Priority | P0 +25, P1 +15, P2 +5 |
| Boss: the oldest open item, open a day or more | +50 |
| Streak | +1 per streak day, at most +10 |
| Combo: dones within 10 minutes of each other | ×1.25 per step, at most ×2 |

An item scores once, ever. An item that was ever done before, then reopened, scores nothing when it's
closed again, even if the mode was off the first time.

**Levels** start at 0, 100, 300, 600, 1000 XP (level L at 50·L·(L−1)). A rank comes at levels 1, 3, 5, 8,
12 and 16; the theme names it (Apprentice, Adept, Sorcerer, Spellwright, Archmage, Starweaver in the
default theme).

**Streak:** consecutive days with at least one scored done. It lasts until a whole day is missed. After
8 pm with nothing scored yet, it shows as at risk.

**Daily quests:** three a day, picked from the date: close 3 items, close 5, clear 3 asks (needs-you items),
close the oldest item, hit a 3× combo, close a P0 or P1. Each shows its progress, pays once a day, and
drops loot: one of ten slots the theme names. Finishing all three is a full run.

**Badges** (names from the theme): your first score, a 3× combo, a 5× combo, a 7-day streak, level 5,
level 16, a full run. Locked ones say what unlocks them.

**The boss** is the oldest open item. Its HP is its days open. Closing it plays a defeat, and the next
oldest becomes the boss.

## The map

Tags are zones (named by the theme, with the tag kept), and each item is a node on its zone's path. Done
nodes are lit. The next quick win is "you are here". A zone's oldest open item is its boss gate at the
end of the path. A zone with nothing open says it's cleared. Goals are campaigns, with their steps as
waypoints. Items done in the last 30 days stay on the map; at most 20 nodes per zone.

The **next quick win** is an open ask first (one answer closes it), then P0–P1, then the oldest. Never an
item an agent is running.

## Milestones

Banners without XP, each once:

- **A goal done:** its last open step is done, or the goal itself is marked done.
- **A phase done:** the same, for a goal tagged `<tag>-p<N>` (a demo phase, for example).
- **A merge:** an item of kind `pr` is done.
- **The day's first done**, and **a streak day** (the day's first done with a streak of 2 days or more).

`chaos game notify on` also sends a cmux notification on each level-up and milestone. It's off by default.

## Where it shows

- **Finding it:** `chaos --help` names it near the top. `chaos status` adds one row (`game mode: off, turn
  on with chaos game on`, or the level when on). The web page's `?` help lists `G` and `M`.
- **Terminal:** every scored item gets a boxed announcement on stderr (stdout stays the command's result),
  then any boss defeat, zone cleared, quest, loot and badge, one line each. A level-up prints a boxed
  ascension banner with the new rank and what it unlocked. With sound on: one bell for a score, two for
  a quest, three for a level-up. These print only in your own terminal: an agent's shell never gets them.
  `chaos game status` and `chaos mine` start with what scored since your terminal last showed it: "Since
  you last looked: 6 done, +142 XP", then the latest scores, milestones and level-ups. After `chaos mine`:
  the quick win and quests left.
- **Web:** on every page (the Board, the Focus list view, the map, …), each done plays when the page next
  refreshes. That's right away for a change it hears about, and at least every minute otherwise. Nothing
  plays twice, even across tabs. A bar sits under the header (level, rank, XP, streak, combo, quests,
  next). The map page (`M`) holds
  the map, the quest log, the character card and the boss. Every scored item gets an announcement scaled
  to its XP, with confetti, a floating +XP and a short shake. A quest ticks off and opens a chest. A
  level-up fills the screen (particles, rings, the rank crest, a fanfare) until clicked or Escape. The
  combo meter drains over its 10 minutes.
- **Sound:** synthesized in the browser (no audio files): a coin per score rising with the combo, a quest
  jingle, a level-up fanfare, a boss sound, a chest. Off until `chaos game sound on`, and never before
  you've clicked or pressed a key on the page.
- **Reduced motion:** with the system's reduce-motion setting, nothing shakes or bursts, and the level-up
  is a still banner.

## State

One JSON file next to the database (`game.json`, mode 0600; `CHAOS_GAME_FILE` overrides). It is never in
the database, never synced, never exported. Delete it to start over. The page makes no network calls
beyond the board's own.
