# Multi-device board and handoff (design)

Status: proposal, not built.

## Goal

One board for every device that runs agents. Today the server and its SQLite file live on a laptop
that sleeps, so the board goes dark overnight, and panes on other hosts are invisible. The aim:

- the server runs on an always-on host;
- every device reports its own panes, usage and compute facts to that server;
- the owner (or the master pane on the owner's word) can hand an item, and the work behind it,
  to a fresh session on another device.

## Topology

```
  device A (laptop) ─┐                       ┌─ web UI (any device, token cookie)
  device B (emu)  ───┼── reporter push ──▶ server on the always-on host ◀── chaos --server <name> …
  device C (host) ───┘   (every 30-60 s)        SQLite: the single writer
```

- **Server.** `chaos serve` runs on the always-on host. It binds only to that host's private-network
  address (`serve.bind`; for example the Tailscale IP), never `0.0.0.0`. It is the only process that
  opens the database for writing.
- **Auth.** Every request needs a bearer token. It is created once on the server host and stored in that
  host's keychain or a 0600 file that only the server reads. Its value is never printed, logged,
  put in a URL or sent to an agent. Clients read their copy the same way, from their own keychain or
  0600 file, and send it as `Authorization: Bearer …`.
- **Web login.** A one-time page sets an HttpOnly, SameSite=Strict cookie from the token. The page reads
  the token from a paste field and posts it in the request body. No token in query strings.
- **Missing token.** No token, or the wrong one, gets 401. Health (`/healthz`) is the only open route,
  and it returns build and uptime only.
- **Secrets inventory.** The token gets a Secrets row: metadata only (location, machine, created date,
  rotate command).

## Clients

- `chaos --server <name> …` (or `CHAOS_SERVER`) sends every command to the server over HTTP. The
  server runs the same `call()` with an actor built from the client's device and pane:
  `cli:<pane>@<device>`, `mcp:…`, `ui@<device>`. The registry, validation and guardrails stay on
  the server, so there is still one write path.
- The client config maps server names to URLs (`servers: { home: "http://<private-ip>:4790" }`).
- With no `--server` and no `CHAOS_SERVER`, the CLI opens the local DB as today. That keeps tests and
  single-device use simple.

## Per-device reporter

`chaos agent run` (a loop in a pane or a launchd/systemd unit) runs on every device. Every 30-60 s it pushes:

- **panes:** title, cmux or tmux location, state, since, and the session id;
- **sessions:** context size and last-usage time, read from transcript usage lines only;
- **usage aggregates:** the same hourly rows the Stats page keeps today, for that device's transcripts;
- **compute facts:** that device's fleetq view and top processes (command name, %CPU, age).

Rules: metadata only. No message text, no secret values, no environments, no arguments past the
command name. The server stores every row with its `device`. Panes, Stats and Compute gain a
device column and a device filter. A device that stops reporting goes grey after 3 missed pushes.

## Open across devices

- A pane on this device opens as today (cmux focus).
- A pane on another device shows "on <device>" and a copy button with the attach command from that
  device's config. Examples: `ssh -t <host> tmux attach -t <session>`, or the cmux equivalent.
  Nothing is run remotely on click.

## Handoff

`chaos handoff <item> --to <device> [--dry-run]`, and "Hand off to ▸" in the drawer.

1. **Handoff note.** The board asks the owning pane for one: a needs item addressed to it, plus the
   instruction to run `chaos handoff write <item>`. The note is short:
   - state;
   - repo, branch and worktree;
   - what's done;
   - next steps;
   - rules to keep.

   If the pane is gone or silent past a timeout, the master writes the note.
2. **Pushed work.** The branch named in the note must exist on its remote at the same commit. If it
   doesn't, the handoff stops with the exact `git push` command to run.
3. **Fresh session.** It starts on the target with that device's launcher (`devices.<name>.launch`, a
   command taking workspace, name and a brief path). It is never a resumed large context: the brief
   is the handoff note plus the item's prompt. Before launching, the target's Claude login is checked
   with its status command. If the login is missing, the handoff stops and names the login command.
4. **The item.** It is copied to the new pane@device. The original is marked "handed off → <device>",
   both items link to each other, events are logged on both, and the old pane gets a needs item
   asking it to stop.
5. **Bulk.** `chaos handoff --all-active --to <device>` runs 1-4 for every Work item whose owner pane is
   busy or idle on this device. This is the evening move-to-host flow.

Guardrails:

- Only the owner, or the master on the owner's word, can start a handoff (role owner or master; agents
  get `forbidden`). A pane never hands itself off.
- `--dry-run` prints every step without acting.
- Every step logs an event with its actor and reason.

## Migration

1. Back up the laptop's board.db (`.backup`, kept in the backups folder).
2. Copy it to the server host. Start `chaos serve` there with the token. Check `/healthz` and an
   authenticated `chaos --server … focus`.
3. Point the laptop's `CHAOS_SERVER` at it. Stop the laptop's server (its DB stays as a read-only
   fallback copy).
4. Start `chaos agent run` on each device.

Rollback: stop the remote server, unset `CHAOS_SERVER`, and start the local server on the backup.

## Tests

- Two-device simulation: two temp data dirs, each with a reporter, and one server. Each device's panes
  and usage show up with their device, and stale devices grey out.
- Token: no token → 401; wrong token → 401; right token → 200; `/healthz` open; no token in any log line.
- Handoff refuses when the branch is unpushed, and names the push command. A dry run changes nothing.
- Payload scan: reporter payloads contain no message text and nothing that the secrets value-shape
  check flags.

## What needs the owner's go-ahead before building

- Running a server on another host and migrating the live DB there.
- Creating the token and its keychain item on the server host and on each client. The agent never
  sees the value: a setup script generates it into the keychain on each host, and the owner runs it.
- Installing reporters and launchers on the other devices.
