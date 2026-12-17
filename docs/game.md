# Game mode

Optional XP for closing items, so clearing the board feels good. Off by default. Off is a no-op: nothing
is scored, no file is written, and every command prints exactly what it printed before.

```
chaos game on          # start scoring
chaos game status      # level, XP bar, streak, quests, boss, next quick win, progress bars
chaos game sound on    # a terminal bell (and a short tone on the web page) on each score
chaos game off
```

## What scores

Only the owner's own `done` scores (the CLI in your shell, or the web page). Agents' dones don't.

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

**Levels** start at 0, 100, 300, 600, 1000 XP (level L at 50·L·(L−1)). **Ranks:** Rookie (1), Fixer (3),
Closer (5), Finisher (8), Machine (12), Legend (16).

**Streak:** consecutive days with at least one scored done. It lasts until a whole day is missed.

**Daily quests:** three a day, picked from the date: close 3 items, close 5, clear 3 asks (needs-you items),
close the oldest item, hit a 3× combo, close a P0 or P1. Each pays once a day.

## Where it shows

- **Finding it:** `chaos --help` names it near the top, `chaos status` adds one row (`game mode: off, turn
  on with chaos game on`, or the level when on), and the web page's `?` help lists `G`.
- **Terminal:** after `chaos item done`, short lines on stderr (stdout stays the command's result): the XP,
  the combo, a boss, a finished quest, a level-up. After `chaos mine`: the quick win and quests left.
- **Web:** a bar under the header with the level, XP and streak. A score plays confetti and a `+XP` toast.
  `G` toggles the mode.
- **Next quick win:** an open ask first (one answer closes it), then P0–P1, then the oldest. Never an item
  an agent is running.

## State

One JSON file next to the database (`game.json`, mode 0600; `CHAOS_GAME_FILE` overrides). It is never in
the database, never synced, never exported. Delete it to start over.
