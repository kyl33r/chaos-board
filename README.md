# Chaos Board

Un-chaos all the chaos that is agents in the era of agents

![Chaos Board: the board, an agent writing through the CLI, and the board updating live](docs/media/demo-teaser.gif)

▶ **[Watch the 70-second demo](docs/media/demo.mp4)**

A local web app for keeping many coding agents and their work in one place. Work items live in a
few tables (kinds of work, such as Work, Backlog and Personal) and are grouped by tags. The order
inside a table is your priority. Next to them: the agent panes working on them, what each one is
doing, the hosts they run on, token use, and an inventory of the secrets they depend on (metadata
only, never values).

People use the web UI. Agents use the `chaos` CLI. Both run the same operations from one registry,
and every change is logged with who made it and why.

Pages: **Board**, **Compute**, **Stats**, **Secrets**, plus **Settings**.

## Install and run

You need [Bun](https://bun.sh) 1.1 or later, and `bun install` once for the two pinned packages the canvas uses
(@dagrejs/dagre and @xyflow/system, both MIT; docs/canvas.md). Nothing else.

```sh
git clone https://github.com/kyl33r/chaos-board && cd chaos-board
bun install --frozen-lockfile                           # the canvas's two pinned packages
ln -s "$PWD/bin/chaos" "$PWD/bin/board" ~/.local/bin/   # any folder on your PATH
chaos serve            # web UI on 127.0.0.1, port 4790 by default
chaos service install  # or keep it running under launchd / systemd --user (docs/service.md)
chaos help             # every command
chaos help agents      # the short guide for agents
```

`chaos` and `board` are the same command; every doc and help line says `chaos`. Link them rather than
aliasing them: the Claude Code hook (docs/permissions.md) and agents' shells don't read your aliases.

A fresh board starts with one table, "Work". Everything else is set up from the UI or the CLI.

## Screenshots

All screenshots and the demo video come from a fictional demo board (a small team building a
weather app); see [scripts/media/README.md](scripts/media/README.md) to regenerate them.

|   |   |
| --- | --- |
| <a href="docs/media/01-board.png"><img src="docs/media/01-board.png" alt="The board: tables in priority order, items with briefs, tags and status, panes on the right" width="420"></a><br><sub>The board: tables in priority order, items with briefs, tags and status, panes on the right</sub> | <a href="docs/media/02-board-columns.png"><img src="docs/media/02-board-columns.png" alt="Columns view: one column per table" width="420"></a><br><sub>Columns view: one column per table</sub> |
| <a href="docs/media/03-board-split.png"><img src="docs/media/03-board-split.png" alt="Split view: the item's brief, pane and history beside the list" width="420"></a><br><sub>Split view: the item's brief, pane and history beside the list</sub> | |
| <a href="docs/media/05-filter.png"><img src="docs/media/05-filter.png" alt="One filter bar on every page: tags, status with counts, pane, time" width="420"></a><br><sub>One filter bar on every page: tags, status with counts, pane, time</sub> | <a href="docs/media/09-needs-you.png"><img src="docs/media/09-needs-you.png" alt="Approvals (then called Needs You): denied tool calls beside your choices" width="420"></a><br><sub>Approvals: denied tool calls beside your choices (an earlier layout)</sub> |
| <a href="docs/media/06-compute.png"><img src="docs/media/06-compute.png" alt="Compute: hosts, runners, running and queued jobs, load" width="420"></a><br><sub>Compute: hosts, runners, running and queued jobs, load</sub> | <a href="docs/media/07-stats.png"><img src="docs/media/07-stats.png" alt="Stats: token use per pane, table and item" width="420"></a><br><sub>Stats: token use per pane, table and item</sub> |
| <a href="docs/media/08-secrets.png"><img src="docs/media/08-secrets.png" alt="Secrets: where each credential lives and when it expires (never values)" width="420"></a><br><sub>Secrets: where each credential lives and when it expires (never values)</sub> | <a href="docs/media/10-settings.png"><img src="docs/media/10-settings.png" alt="Settings: every setting, the keymap, backups" width="420"></a><br><sub>Settings: every setting, the keymap, backups</sub> |
| <a href="docs/media/11-help.png"><img src="docs/media/11-help.png" alt="? help: the status legend and keys" width="420"></a><br><sub><kbd>?</kbd> help: the status legend and keys</sub> | <a href="docs/media/12-start-guide.png"><img src="docs/media/12-start-guide.png" alt="The first-run start guide" width="420"></a><br><sub>The first-run start guide</sub> |
| <a href="docs/media/13-theme-night-owl.png"><img src="docs/media/13-theme-night-owl.png" alt="Night Owl theme" width="420"></a><br><sub>Night Owl theme</sub> | <a href="docs/media/14-theme-light.png"><img src="docs/media/14-theme-light.png" alt="Light theme" width="420"></a><br><sub>Light theme</sub> |
| <a href="docs/media/15-theme-tokyo-night.png"><img src="docs/media/15-theme-tokyo-night.png" alt="Tokyo Night theme (Stats page)" width="420"></a><br><sub>Tokyo Night theme (Stats page)</sub> |  |

## State and settings

All state lives in one SQLite file: items, tables, tags, history, settings, caches. The only thing
outside it is the file's location: `CHAOS_DB` (default `$XDG_DATA_HOME/chaos-board/chaos.db`, i.e.
`~/.local/share/chaos-board/chaos.db`). The server and the CLI are disposable: stop one, start
another, nothing is lost.

Settings (data folders, integrations, appearance, keymap, and so on) are edited on the Settings page
or with `chaos settings list|get|set|reset`, and validated against a schema.

## Agents

See [AGENTS.md](AGENTS.md) for the data model, the commands, the rules and the tests. In short:
`chaos focus --json`, `chaos search "<words> tag:x is:needs" --json`,
`chaos item add "Work" "<title>" --key <stable-key> --json`, and `chaos item done <id> "<evidence>"`.
The CLI is the agent interface. An MCP server exists in the code but is not registered by default,
because tool schemas would ride in every agent session's prompt.

## Development

```sh
bun test                         # unit and CLI tests against a temporary database
bun scripts/keys-e2e.ts          # keyboard and layout checks in a headless Chromium-family browser
bun scripts/focus-e2e.ts         # the Focus page list view (one row per step, phase headers) in the same browser
bun scripts/procs-e2e.ts         # the Compute page's Processes section, with fixture hosts
bun scripts/runs-e2e.ts          # the run record on the Compute page, fleetq absent
bun scripts/secrets-host-e2e.ts <ssh-target>   # secrets run --host, live, with a made-up value
bun scripts/game-live-e2e.ts     # game mode: an agent's done plays on the open Focus and Board pages
```

Themes credit their sources in [THEMES.md](THEMES.md). Changes are listed in
[CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
