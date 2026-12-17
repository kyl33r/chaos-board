# A gamified sibling ("Chaos Quest"): verdict

**Verdict: not worth building as a separate product yet.** Keep the local prototype, and decide after two
weeks of game mode in the board itself.

## Why not yet

- **The board is where the work gets closed.** Game mode (docs/game.md) puts the reward on the same
  keystroke that closes an item. A second app is a second place to look, and that adds the friction game
  mode exists to remove.
- **The novelty fades.** XP and confetti lose their pull within weeks. A whole product built on that
  pull needs evidence that it lasts: streak lengths, and whether the mode stays on.
- **Little new data.** Quests, campaigns and zones are items, goals and tags under other names. A sibling
  adds a view, not a capability.

## What would change the verdict

- Game mode stays on for two weeks and the streak holds: the loop works, and a richer screen may be
  worth it.
- The map view gets opened on its own, not only as a novelty: the board lacks an overview it offers.
- Several people share one board: team quests and a leaderboard need a home that a single-owner board
  doesn't have.

## The prototype

A local folder next to the board, not a published repo: `quest.ts`, about 90 lines. It reads the board
through its own CLI (`chaos game status --json`, `chaos goals --json`) and writes nothing. One screen:

| Board | Quest |
| --- | --- |
| Item | Quest |
| Goal | Campaign, with its steps |
| Tag | Zone, with a progress bar ("cleared" when done) |
| Oldest open item | Boss fight, HP from days open |
| Today's quests | Daily run |
| Level, streak, combo | Badge inventory: First Blood, Triple Combo, Frenzy, Week Streak, Closer, Legend, Full Run |

`bun quest.ts` draws it once, `--watch` redraws every 5 seconds, and `--json` prints the data it read.
Two tests cover the screen. Since it only reads the board's CLI, it can become its own repo later with no
change to the board.
