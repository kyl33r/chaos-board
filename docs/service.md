# Keeping the board running (`chaos service`)

`chaos up` starts the board as a plain background process. That process belongs to the shell or agent
session that started it, so it stops when that session ends. `chaos service install` hands the board to the
operating system's service manager instead: the board restarts when it stops, and it starts again at login.

```sh
chaos service install --dry-run   # print the file and the commands; change nothing
chaos service install             # the owner, at a terminal
chaos service status              # installed, running, pid, port, last exit, answering
chaos service logs --lines 100    # the server's log
chaos service uninstall           # undo: unload it and remove the file
```

## What it installs

| Platform | File | Kept alive by |
|---|---|---|
| macOS | `~/Library/LaunchAgents/dev.chaos-board.serve.plist` (a per-user LaunchAgent) | `KeepAlive` and `RunAtLoad` |
| Linux | `~/.config/systemd/user/chaos-board.service` (a systemd `--user` unit) | `Restart=always`, enabled for `default.target` |

Both run this checkout's own serve command, with the bun on your PATH:

```
<bun> <checkout>/cli.ts serve --port <port>
```

- **Port.** The configured port (setting `server.port`), or `--port N`.
- **Log.** The same file `chaos up` writes: `logs/serve.log` next to the database.
- **Environment.** `CHAOS_DB` (the database this install uses), the board's other path settings that are
  set when you install (`CHAOS_OPS_DIR`, `CHAOS_CONFIG`, `CHAOS_DATA_DIR` and the rest of `SERVICE_ENV` in
  service.ts, as a wrapper script sets them), and `PATH` (the installing shell's, so the board finds git,
  ssh and the other tools it runs). Never a pane identity, and never a secret.

`install` stops a plain board server on the port first, so the service can take it. Installing again
replaces the file and reloads the job.

On Linux, a `--user` unit runs only while you are logged in. To start it at boot, run
`loginctl enable-linger $USER` once.

## How the other commands use it

- **`chaos update`** restarts the board through the service (`launchctl kickstart -k`, or
  `systemctl --user restart`) when one is installed on that port, and then runs its smoke checks. A plain
  restart would race the service for the port. A failed smoke check rolls back and restarts the same way.
- **`chaos up`** restarts the service when the board is down or runs old code, rather than starting a
  second server.
- **`chaos down`** stops the server, and says that the service starts it again. To stop it for good, run
  `chaos service uninstall`.
- **`chaos status`** ends with `kept up by chaos service` when the service keeps it.
- **The Schedules page** lists the service with the always-on services, as ours, noted "the live board".

## Who may run it

`chaos service` is CLI only: no page or MCP call installs an OS service.

| Command | Who |
|---|---|
| `install`, `uninstall` | The owner, at a terminal. A `--dry-run` is anyone's. |
| `logs` | The owner, or an agent with an exact `chaos perms allow` rule (the settings class). |
| `status` | Anyone (a board read). |

## Limits

- **cmux.** cmux's socket accepts only processes started inside cmux. A board started by launchd serves
  every page, but it can't sync, focus or paste panes; `chaos status` then says "can't drive cmux". If you
  need those, run `chaos up --watch` in a cmux pane of its own instead of the service.
- **One checkout.** The service runs the checkout that installed it. Install it from the board's own
  checkout, not from a worktree.
