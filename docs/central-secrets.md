# Central secrets

One machine, the **primary**, holds each API key or token in its macOS Keychain and **pushes** it to the
hosts that need it. Hosts never pull. The board's server and page never show, accept or store a value; the
board keeps only where each secret goes, a salted fingerprint of the value last set, and each host's state.

API keys and tokens only. OAuth and subscription logins stay per machine: a shared refresh token logs the
other machine out.

## Commands

| Command | Who | What |
| --- | --- | --- |
| `chaos secrets need <NAME> <host> <path>` | owner | Declare that `host` needs `NAME` in the env file `path` (a file that host sources). `host` is a name from `compute.host_ssh`, or this machine. |
| `chaos secrets unneed <NAME> <host>` | owner | Remove one host (its file is left as it is). |
| `chaos secrets set <NAME>` | owner, in a terminal, on the primary | The Keychain's own prompt takes the value (hidden, asked twice). An empty value is refused and removed, and so is one with control bytes (a terminal's bracketed-paste markers `ESC[200~`/`ESC[201~` included) or leading or trailing whitespace; the refusal gives counts only. It prints the stored length so a wrong one shows. The board stores a fingerprint only. |
| `chaos secrets push [NAME] [--host H]` | owner, in a terminal, on the primary | Send each needed secret to its hosts over ssh, printing each value's length. A stored value with control bytes is refused. |
| `chaos secrets verify [NAME]` | anyone, agents too | Fingerprint each host's copy and compare: present, stale, missing, unreachable. |
| `chaos secrets run NAME --host H [--cwd DIR] -- <command>` | the owner, or an agent with an exact rule, on the primary | Run one command on a host with the value exported for it only (below). |
| `chaos secrets status` | anyone | What the Secrets page shows: the primary, each secret, its hosts and states, the commands. |

`set` and `push` are CLI-only: they are not registry ops, so there is no MCP, HTTP or page path to them,
and they refuse without a terminal (an agent's shell has none) or without the owner role.

## How a value travels

- **Stored:** the login Keychain, service `chaos-secrets`, account `NAME`.
- **Pushed:** `ssh -o BatchMode=yes <host> sh -c '<script>'`. The script carries only the name and the path; the
  value goes on **stdin**. Never on a command line, in another command's environment, in a log or in shell
  history (ssh runs it non-interactively).
- **On the host:** the script writes `export NAME='…'` into the env file through a temp file, mode **0600**,
  keeping the file's other lines and replacing an older `NAME` line.
- **Verify:** the host sources its file in a subshell and prints `sha256(salt + value)`, cut to 16 hex
  characters, and the file's mode. The board compares that with the fingerprint from the last `set`. The
  salt is random per board. Verify never reads the Keychain. A file mode other than 600 is flagged.
- **Present is not working.** A matching fingerprint proves the host has the value last set, not that the
  key is valid. Test the key live with a cheap call through the guardrail (docs/secret-guardrails.md):
  `chaos secrets run NAME -- <command>`, allowed first with `chaos secrets allow`.

## Running a command on a host with a secret: `secrets run --host`

`push` leaves the value in a file on the host. When a host needs a secret for one command only (a package
install against a private registry, say), run that command from the primary instead:

```
board secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install
```

- **Where it runs:** on the primary. It reads the value from the primary's Keychain each time, so
  **rotation is one `board secrets set NPM_TOKEN`** and nothing else. `need` and `push` aren't involved: no
  file is written, on either machine.
- **How the value travels:** `ssh -o BatchMode=yes <host> sh -c '<script>'`. The script carries the name,
  the folder and the command words, never the value. The value goes on **stdin**. The host's shell `read`s it
  into a variable, exports it as `NPM_TOKEN`, `cd`s to `--cwd` and `exec`s the command with stdin closed. The
  value lives in that one process's environment until it exits.
- **Output:** stdout and stderr are scrubbed for the value (raw, split across writes, base64, base64url,
  url-encoded, JSON-escaped become `[redacted NPM_TOKEN]`). The exit code comes back unchanged; 126 means
  refused, 255 means ssh failed.
- **Refused, for everyone:** a value with control bytes or paste markers (`set` it again), a host not in
  `compute.host_ssh`, a `--cwd` that isn't a plain path, command words with spaces or control characters,
  shells and printers (`env`, `printenv`, `cat`, `sh -c`, inline interpreter code, docs/secret-guardrails.md),
  and any machine other than the primary.
- **Who:** the owner. An agent runs it only through an **exact** rule in the command allowlist
  (docs/permissions.md). Without one it is refused before the Keychain is read, the attempt is logged, and
  the owner gets a notification. The allowlist of `secrets allow` is for local runs and doesn't apply here.

### The rules

```
board perms allow "secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install"
board perms check secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install
  For agents: allow, by "secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install": an agent runs it as the owner
board perms check secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install left-pad
  For agents: no rule: refused (a secret on a host needs an exact allow rule)
```

- Write the rule without `*`, so it names one command in one folder on one host. `bun install left-pad`,
  another folder or another host doesn't match and is refused.
- Quote the rule so `~` stays as written. A `--cwd` under your home folder is matched as `~/…` however it
  was typed, so an agent's `--cwd $HOME/app` (expanded by its shell) matches a rule written `--cwd ~/app`. The host resolves
  `~` against its own home.
- Don't add a catch-all `deny "secrets run NPM_TOKEN *"`: deny beats allow, so it would refuse the allowed
  command too. Anything without an allow rule is refused already.

### The log

`board secrets uses` shows two rows for an agent's allowed run. The first is the rule's decision, made on
the primary. The second is the run on the host, with the reason it was let through:

```
allowed  cli:worker on alpha: secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install  [allow: secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install]
allowed  cli:worker on laptop: secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install  [allow: secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install]
refused  cli:worker on alpha: secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install left-pad  [an agent runs a secret on a host only by the owner's exact rule: …]
```

The owner's own runs show `[the owner]`. No row holds the value.

### Once, by the owner

1. `board secrets set NPM_TOKEN` in your own terminal on the primary. Paste the token at the Keychain's
   hidden prompt (asked twice). It prints the length. Check that it matches the token's length.
2. `board perms allow "secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install"` if an agent should
   run it.
3. `board perms check …` as above.

From then on you or the agent runs `board secrets run NPM_TOKEN --host alpha --cwd ~/app -- bun install`.

`scripts/secrets-host-e2e.ts <ssh-target>` checks the route live with a made-up value. It uses a temp
folder and a small script on the host, then removes them.

## Moving the primary (for example to another Mac)

1. On the new machine, start the board from the same database or copy it, and make sure the new machine
   can reach every host over ssh (`compute.host_ssh`).
2. There, run `chaos secrets set <NAME>` for each secret. Values don't move between Keychains by
   themselves, and the board has no copy.
3. `chaos settings set secrets.primary <new machine name>`. From then on, `set` and `push` refuse on any
   other machine and name the primary.
4. `chaos secrets push`, then `chaos secrets verify`.

The board reads the Keychain only in the owner's own terminal session on the primary. Reading it from a
non-interactive ssh session needs that Keychain unlocked (`security unlock-keychain`), so run set and push
at the primary itself, not over ssh.
