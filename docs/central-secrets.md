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
