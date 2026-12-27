# Identities

`board identity` keeps track of every login your agents use: Claude and Codex accounts, API keys, GitHub,
GitLab, npm and ssh keys. The board stores **references and metadata only**. A credential stays in the tool's
own login store (a config directory or the OS keychain) or in [`board secrets`](central-secrets.md).

Each command runs as exactly one identity, set for that process alone. The shared "active account" of a tool
is never switched. Logging in is the owner's, at a terminal, through the provider's own login flow. Agents
get a grant, never a login.

## What an identity is

| Field | Meaning |
|---|---|
| `id` | `<provider>/<name>`, for example `github/alt`, `claude/team-2`, `ssh/github-alt` |
| `provider` | `github`, `gitlab`, `claude`, `codex`, `npm`, `ssh` or `api` |
| `handle` | the account as the provider reports it (read by the status check) |
| `method` | `oauth`, `subscription`, `ssh-key`, `keychain-token` or `board-secret` |
| `location` | where the login lives: its own config directory, `default` (the tool's normal home), an ssh alias, or a `board secrets` name |
| `machine` | which machine the location is on |
| `route` | billing: `subscription`, `api-key` or `none`; an API-key identity also has a spend cap |
| `pool`, `seats` | optional pool tag, and how many holders may lease it at once |
| health | `ok`, `logged_out`, `expired`, `refresh_failed`, `mismatch`, `unreachable` or `unknown`, with when it was checked |

New config-dir identities get their own directory (mode 0700) under `<data dir>/identities/<provider>/<name>`.

## Running as an identity

```
board identity run github/alt -- gh pr view 12
```

`identity run`:

1. Unsets every credential variable it knows (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`,
   `GITLAB_TOKEN`, `NPM_TOKEN`, and the tools' config-dir variables) in the child's environment.
2. Sets the identity's own location: `GH_CONFIG_DIR`, `GLAB_CONFIG_DIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or
   `NPM_CONFIG_USERCONFIG`. When an ssh identity is the git transport of a GitHub or GitLab identity, git's
   `insteadOf` points GitHub's (or GitLab's) ssh address at that ssh alias for this process only.
3. Prints `identity: <id> · <handle> · route <route>` on stderr before the command starts.
4. Checks the identity first if its last check is older than `identity.fresh_min` minutes.

It refuses, and logs the refusal, when:

- the identity isn't `ok`. It never uses another account or an API key instead;
- an agent has no live grant whose scope covers the command;
- the command is `gh auth switch|login|logout|token|refresh` or the `glab` equivalent: logins are the owner's;
- an API-key identity has no spend cap.

The perms hook (`chaos perms hook`, docs/permissions.md) also denies those commands to agent panes outside
`identity run`, in any segment of a line. The owner's own terminal isn't hooked.

An API-key identity runs through `board secrets run`, so its value stays in the secrets store and its output is
redacted.

## Logging in

```
board identity login github --name alt
```

The owner runs this at a terminal. It adds the identity if it is new, then starts the provider's own login
flow (`gh auth login`, `glab auth login`, `claude /login`, `codex login`, `npm login`) pointed at the identity's
directory. The token goes from the provider to the tool's store. The board never sees it. A check runs
afterwards.

An ssh identity has no login: make the key, add it at the provider, and add a `Host` alias in `~/.ssh/config`.

## Checks and Approvals

`board identity verify [id]` runs each provider's read-only status command in the identity's location:

| Provider | Check |
|---|---|
| github | `gh auth status --hostname github.com --active` |
| gitlab | `glab auth status` |
| claude | `claude auth status` (an API-key login on a subscription identity reads `mismatch`) |
| codex | `codex login status` |
| npm | `npm whoami` |
| ssh | `ssh -T git@<alias>` (the "Hi <login>!" greeting) |
| api | the secret is set in `board secrets` |

Only the state, handle, plan and expiry are kept. Raw output is never stored. A handle other than the recorded
one reads `mismatch`. The server checks each identity every `identity.check_h` hours. Identities on another
machine are checked over ssh (`compute.host_ssh`).

Any state other than `ok` or `unknown` raises a needs-you item on Approvals that carries the exact login line. So does
`unreachable` twice in a row, or expiry within `identity.warn_d` days. The next `ok` check closes the item.

## Grants

```
board identity grant github/alt --holder release-pane --scope "gh pr" --scope "git push" --until 2027-01-07
```

Only the owner at a terminal makes a grant:

- A grant names one holder (a pane, or `#item`).
- `--scope` takes optional command prefixes; an API-key identity requires one.
- A grant lasts at most 14 days.
- Each grant is bound to its row in the permission journal, so a row edited outside the board stops counting.
- Under a grant, each use is logged and needs no further ask.
- Anyone can revoke a grant: `board identity revoke <grant>`.

A GitHub or GitLab identity in the shared default config can't be granted: give it its own directory first.

## Seats, pools and needs

- `board identity lease <id>` or `board identity lease --pool <tag>` holds a seat for `--hours`. The lease is
  recorded in the resources ledger (`resource_allocations`, kind `identity`), so it expires and releases like
  any other allocation.
- An agent leases only identities it holds a grant on.
- A full pool is refused rather than over-committed.
- `board identity need <item> <provider> [--handle H | --pool T]` declares what an item's work needs.

## Repos

`board identity repo <remote-url> <id>` binds a repo to the identity it pushes as. `scripts/hooks/account-check`
reads that binding before `git config chaos.account`. The binding is found from any spelling of the remote:
an ssh alias, https, or `ssh://`.

## Importing today's setup

`board identity import` proposes lines for the owner to type. It never adds anything itself. It proposes:

- one `identity login github --name <account>` for each account in the shared default `gh` config;
- one `identity add ssh <alias>` for each ssh alias of a git host;
- the default Claude and Codex homes.

## Commands

`board identity list|status|add|login|verify|run|env|grant|revoke|repo|retire|uses|lease|release|need|import`.
`board help identity` shows each one's flags.

Audit mode classes:

- `list`, `status`, `verify`, `uses`, `need`, `lease`, `release`, `revoke`, `env` and `repo` (read) are P2.
- `run` is A4.
- `grant`, `add`, `login`, `retire` and `import` need an exact allow rule (the secret class).

## Limits

Agents and the owner run as the same OS user, so an agent that ignores the board can still reach a tool's
config directory. Identities give audit, isolation and consent. They are not a security boundary. A separate
OS user for agents is the real boundary.

This page supersedes the `accounts` table proposed in [agent-accounts.md](agent-accounts.md): a harness account
is a `claude/<name>` or `codex/<name>` identity, its thin home is the identity's location, and its limit state
is the identity's health.
