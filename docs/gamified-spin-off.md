# A gamified sibling ("Chaos Quest"): verdict

**Verdict, revised: the map lives in the board.** A separate app is not worth building. Everything it
would have shown (a map, quests, a boss, badges) is now part of game mode (docs/game.md), on the same
page and in the same terminal where items get closed.

## Why in the board, not beside it

- **The reward belongs on the keystroke that closes the item.** Game mode announces each score where
  the item was closed, and the map lights the node in the same moment. A second app is a second place to
  look, and that adds the friction game mode exists to remove.
- **No new data.** Quests, campaigns and zones are items, goals and tags under other names. A sibling would
  add a view, not a capability.
- **Themes cover the "different game" itch.** A whole new look is a theme file (docs/game-themes.md), not
  a new app.

## What would change it

- Several people share one board: team quests and a leaderboard need a home a single-owner board lacks.
- A mobile companion that only shows progress, if the web page doesn't serve that well.

## The old prototype

A local folder next to the board (not published) drew the same map read-only from `chaos game status
--json` and `chaos goals --json`. It's superseded by `chaos game map` and the map page, and can be
deleted.
