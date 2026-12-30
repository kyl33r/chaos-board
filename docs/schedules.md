# Schedules

The Schedules page (`chaos schedules`) lists every scheduled task and always-on service the board can see.
It only reads.

## Sources

`chaos schedule sources` lists them. This Mac and each Compute host are sources from the start.

| Source | What it reads |
|---|---|
| host (macOS) | launchd agents in `~/Library/LaunchAgents` with a calendar or an interval, KeepAlive agents (services), and the crontab |
| host (Linux) | systemd `--user` timers, enabled `--user` services, and the crontab |
| gitlab | one project's pipeline schedules, through `glab` (`chaos schedule source add gitlab gitlab.com/group/project`) |
| manual | `chaos schedule add`, for what can't be discovered (a cloud routine) |

Secret values are never read. A plist's environment, a crontab's assignments and arguments, and GitLab
schedule variables stay where they are.

## What each row says

- **type**: `schedule` (runs at times) or `service` (always on: launchd KeepAlive, an enabled systemd
  `--user` service). A service has no next run. Its last result is `ok` while it runs.
- **origin**: `system` (the OS or an app vendor: `com.apple.*`, `homebrew.mxcl.*` and the like), `ours`
  (added through the board, the board's own service from `chaos service install` (docs/service.md), a
  GitLab project you added, or a name that starts with one of the setting `schedules.ours`), or `other`.
- **creator**: who made it, when the board knows. That is the owner or the agent that added it, or the
  GitLab schedule's owner.
- **flags**: `never ran`, `failed`, `inactive`, `not running` (a service), `dormant` (on, but no run in
  `schedules.dormant_d` days, 14 by default), and `new`.

A row is `new` when it appeared after its source was first read and nobody has labelled it. What a
source shows the first time is the baseline. The owner labels a row with
`chaos schedule label <key> ours|system|other [--creator X]`, which clears `new`.

## Agents ask, the owner applies

An agent never adds a schedule. `chaos schedule add` from an agent records a request and puts a needs-you
item with the line to type:

```
chaos schedule apply <id>     # the owner: it becomes a manual schedule, created by that agent
chaos schedule drop <id>      # the owner, or the agent that asked
chaos schedule requests       # what's waiting
```

The Schedules page shows the waiting requests above the table, each with a Copy button for its line.

A schedule an agent makes outside the board (a `crontab` line, a launchd plist) shows up as `new` on the
next read, so the owner sees it and labels or removes it. To stop agents doing that at all, add external
deny rules (`chaos perms deny --external "crontab **"`, `"launchctl load **"`, docs/permissions.md).

## Commands

```
chaos schedules [--fresh] [--text …]
chaos schedule add --name N --cron "0 6 * * *" [--tz UTC] [--where W] [--owner O] [--note …] [--link URL]
chaos schedule rm <id>                       # the owner
chaos schedule requests · apply <id> · drop <id>
chaos schedule label <key> ours|system|other [--creator X]   # the owner
chaos schedule sources · source add|rm <host|gitlab> <target>  # add and rm: the owner
```
