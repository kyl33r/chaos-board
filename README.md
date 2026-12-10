# Chaos Board

Un-chaos all the chaos that is agents in the era of agents

A local web app for keeping many coding agents and their work in one place. Work items live in a
few tables (kinds of work, such as Work, Backlog and Personal) and are grouped by tags. The order
inside a table is your priority. Next to them: the agent panes working on them, what each one is
doing, the hosts they run on, token use, and an inventory of the secrets they depend on (metadata
only, never values).

People use the web UI. Agents use the `chaos` CLI. Both run the same operations from one registry,
and every change is logged with who made it and why.

Pages: **Board**, **Compute**, **Stats**, **Secrets**, plus **Settings**.

## Install and run

You need [Bun](https://bun.sh) 1.1 or later. There are no other dependencies.

```sh
git clone https://github.com/kyl33r/chaos-board && cd chaos-board
alias chaos="bun $PWD/cli.ts"
chaos serve            # web UI on 127.0.0.1, port 4790 by default
chaos help             # every command
chaos help agents      # the short guide for agents
```

A fresh board starts with one table, "Work". Everything else is set up from the UI or the CLI.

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
```

Themes credit their sources in [THEMES.md](THEMES.md). Changes are listed in
[CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
