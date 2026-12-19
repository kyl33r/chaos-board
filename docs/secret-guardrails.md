# Secret guardrails

Agents never read a central secret (docs/central-secrets.md). They run an allowed command with it, and
every attempt is logged.

## The limit, plainly

The agents run as the same OS user as the owner. Anything the owner can read, an agent can read too, by
some route these guardrails don't anticipate. So this **deters and audits**: it makes the right path easy,
the wrong path loud, and every attempt visible. It is **not a security boundary**. The boundary would be a
separate OS user for agents, which can't read the owner's Keychain or files. That is not part of this.

## Using a secret: `board secrets run`

```
board secrets run DEMO_KEY -- glab api projects/123
board secrets run KEY_A KEY_B -- ./deploy.sh staging
```

- The value goes into that command's environment only: never the caller's shell, the command line, a new
  file or a log.
- On the primary the value comes from its Keychain; on a host, from the env file the primary pushed there.
- `--host H [--cwd DIR]` runs the command on a host instead. The value goes from the primary's Keychain over
  ssh on stdin, for that command only. It needs the owner or an exact `perms allow` rule (docs/central-secrets.md).
- The command's stdout and stderr are redacted for the value: raw, split across writes, base64, base64url,
  url-encoded and JSON-escaped forms become `[redacted NAME]`. Output passes through at once and in order.
  Only a tail that could be the start of a value waits for the next write. When the command goes quiet for
  150 ms, a held tail under 4 characters is shown, and a value that completes after it is still replaced.
- The command's exit code comes back unchanged; a refusal exits 126.

## The allowlist (owner only)

```
board secrets allow DEMO_KEY -- glab api
board secrets disallow DEMO_KEY -- glab api
```

An entry is the resolved executable (PATH and symlinks followed) and an argument prefix: `glab api` allows
`glab api …`, not `glab auth …`. A command not on the list is refused. Never allowed, whatever the list
says: shells, `env`, `printenv`, `cat` and other printers (`echo`, `printf`, `head`, `tail`, `less`, `tee`,
`base64`, `od`, `xxd`, `strings`, `sed`, `awk`), wrappers (`xargs`, `sudo`, `nohup`, `timeout`, `nice`,
`time`), `security`, and interpreters given inline code (`python -c`, `node -e`, `bun -e`, `ruby -e`, …).

## The log

Every attempt goes to `secret_uses`, append-only (triggers refuse edits): when, the agent (actor), its
Claude session, pane, host, the secret names, the command (redacted), allowed / refused / blocked, and
why. `board secrets uses` lists it; the Secrets page shows the latest, opened when any were refused. A
refusal or a block also raises a macOS notification on that machine.

## Who counts as the owner

The person at a terminal is the owner: `board secrets set` and `push` need no flag. An agent runs
`secrets push` only when the owner allows it (`board perms allow "secrets push DEMO_KEY --host alpha"`),
and never `secrets set`. There is no `--as` flag. See docs/permissions.md.

## The PreToolUse hook (the owner installs it)

`scripts/hooks/secret-guard.ts` runs before each tool call in Claude Code. It blocks and logs:

- a Read, Edit, Write or Grep of one of this machine's pushed env files (Grep on a folder holding one, too);
- a Bash command that names one of those files (`~/…`, `$HOME/…` or the full path);
- an Edit or Write of the command allowlist (`permissions.json`), a shell write to it, or a command naming
  its hash table (`perm_meta`): only the owner changes the rules (docs/permissions.md);
- a Bash `security` call on the board's Keychain service (`chaos-secrets`) that would print a value
  (`find-generic-password`, `-w`, `-g`, `dump-keychain`).

Everything else passes. It blocks with exit code 2; the agent sees the reason and the right command. It
never reads a secret.

To install it, add this to `~/.claude/settings.json` on each machine that runs agents (merge it into an
existing `hooks` block; replace `<repo>` with the full path of this repo on that machine):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Read|Edit|Write|Grep|NotebookEdit",
        "hooks": [{ "type": "command", "command": "bun <repo>/scripts/hooks/secret-guard.ts" }]
      }
    ]
  }
}
```

New Claude sessions pick it up; running ones keep their old settings until restarted.
