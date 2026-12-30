# Grants

A grant lets agents do something without asking you each time: clean caches on a machine, run an op, use an
account, run a command outside the board. Every kind of grant is made, listed, changed and ended with one command,
`chaos grant`.

## Make a grant

```sh
chaos grant <domain> <resource…> <target> [--kinds …] [--until …] [--holder …] [--cap …]
```

The shortest form works. Everything you leave out gets a default, and the output says what was granted and how
to change it.

```sh
chaos grant resources storage all
# Granted cleanup 7 to any agent: agents apply clean requests on every machine whose every row is
# fleetq-workspaces idle at least 2 d, fleetq-archives idle at least 7 d, ci-scratch idle at least 7 d,
# and the board clears every cache class, until 2027-03-30 18:00 (the maximum, grants.max_duration).
# Tweak it: chaos grant edit G42 --kinds +…/-… · --older-than N · --until … · chaos grant revoke G42
```

| Domain | Line | What it lets agents do |
| --- | --- | --- |
| resources | `chaos grant resources storage <machine\|all> [--kinds …] [--older-than N]` | Clean those kinds on that machine. `all` covers every machine. |
| resources | `chaos grant resources memory\|cpu\|gpu\|storage <machine> --holder P --max 8GiB` | One holder allocates up to the amount without asking. |
| identity | `chaos grant identity github <name> --holder P [--scope "gh pr"]` | One holder runs commands as that account. |
| perms | `chaos grant perms external "git push origin HEAD:main" --repo DIR --remote origin --branch main` | The Claude Code hook allows that command. |
| perms | `chaos grant perms board "<pattern>" [--holder P]` | An agent runs that board command as you. |
| ops | `chaos grant ops <op> [--cap '$10']` | Run that op without asking. |
| secrets | `chaos grant secrets <NAME> -- <command words>` | That command uses the secret through `chaos secrets run`. |
| approvals | `chaos grant approvals <pane> --what "<exact action>"` | One exact action for one pane. |
| plugins | `chaos grant plugins <id> <permission…>` | The plugin holds those permissions. |
| network | `chaos grant network device <node> --as owner\|viewer` | That tailnet device opens the board under `chaos network serve` (docs/network.md). |
| ledger | `chaos grant ledger <name> --scope "…"` | A standing grant that ledger rows cite. |

`chaos grant` runs the store's own command for that domain, so the same checks apply: only you, at a terminal of
your own, can grant, and every grant writes a ledger row. Add `--dry-run` to see the command it runs.

The old commands still work (`chaos resources storage grant …`, `chaos ops grant …`, `chaos perms allow …`,
`chaos identity grant …`, `chaos secrets allow …`, `chaos approve --what …`, `chaos plugin grant …`). The first
time you use one, it prints its new form.

## Kinds and aliases

`chaos grant kinds` lists every domain and its grammar. `chaos grant kinds resources storage` lists the storage
kinds and the other spellings each one takes:

- `brew`, `caches:brew` and `homebrew` all mean `caches:homebrew`.
- `npm` means `caches:npm`, and so on for every cache class.
- `workspaces` means `fleetq-workspaces`. `scratch` means `ci-scratch`.
- `caches` means every cache class.

A typo gets the nearest words: `not a cleanup kind: caches:brw (did you mean caches:homebrew or caches:bun?)`.
A grant never covers a git worktree or a clone.

Without `--kinds`, a storage grant covers every cache class and every removal kind. Without `--older-than`, each
removal kind waits its own default age: fleetq workspaces 2 days, fleetq archives and CI scratch 7 days.

## How long a grant lasts

One setting decides the longest any grant lasts: `grants.max_duration`. The default is 90 days. It takes a
duration (`14d`, `3mo`) or `none`, which means grants have no expiry.

- Leave out `--until`, and the grant lasts the maximum. With `none`, it has no expiry.
- Ask for longer than the maximum, and the grant ends at the maximum. The command prints a note; it never refuses.
- `--until` takes a date (`2027-01-13`), a date and time, a duration (`30d`), or `none`.

You can set a shorter maximum for one domain, for example `chaos settings set grants.max_duration.ops 14d`. The
keys are `grants.max_duration.resources`, `.resources.storage`, `.identity`, `.perms`, `.perms.external`, `.ops`,
`.approvals` and `.plugins`. The most specific key wins.

An override is never longer than `grants.max_duration`. Setting a longer one is refused, with the longest it can
be. When `grants.max_duration` is `none`, any override is allowed. When you lower `grants.max_duration`, overrides
above it read as the new value, and grants made earlier end at most that long after they were made. The command
lists each override and grant the change shortens.

A grant with no expiry shows "no expiry" wherever it is listed. `chaos grant list --no-expiry` lists only those.

## See, change and end grants

```sh
chaos grant list                  # every grant in force, by domain, then the deny and ask rules
chaos grant list --holder <pane>  # what covers one pane (also: chaos grant can <pane>)
chaos grant list --self           # grants agents made for themselves
chaos grant show G42              # every field, its ledger rows, the lines that revoke and extend it
chaos grant edit G42 --kinds +npm,-ci-scratch --until 30d   # the same grant with those changes; the old one ends
chaos grant revoke G42            # anyone may revoke: it only takes access away
chaos grant review                # agent self-grants since your last review
chaos grant reviewed              # mark them reviewed
```

A grant's id is `G` and its ledger row number, so one id names it everywhere. A grant made before the ledger keeps
its store's id, such as `ops:3`.

`chaos grants` and `chaos grants review|revoke|reviewed` still work. They print the new forms once.

## On the Approvals page

Approvals → Grants lists every grant in one place, grouped by domain.

- **Filters:** a chip per domain with its count, `no expiry`, and `self-grants` (grants agents made for themselves).
- **A pane box:** type a pane to see only the grants that cover it. *What can it do?* lists every grant that covers
  that pane, by domain, and the deny and ask rules that hold it.
- **Each grant:** what it lets happen, for whom, its end (or a `no expiry` chip), and a `self-grant` chip when an
  agent made it. **Revoke** ends it at once. **Edit** and **Extend** copy the `chaos grant edit …` or `chaos grant …`
  line to type at a terminal, because only you, at a terminal, can grant.
- **Rules:** the deny and ask rules come last. They hold an agent before any grant is read; **Remove** copies the
  line that removes one.

The agent self-grants review stays at the top of the lane, with its count and *Mark reviewed*.

## One decision

Every gate asks the same function: may this agent do this action, on this resource, for this target? The answer
is allow, ask, deny, or pass (no rule or grant has an opinion; the command's own checks decide), with one reason.

Gates that ask it: ops runs and their owner approvals, cleanups and cache clears, resource allocations, identity
runs, env and leases, the board's rules for every agent command, the Claude Code hook (commands and file edits),
owner approvals (checks, moves and merge trains), plugin reads, and secrets runs.

Each answer comes from the check that store has always run, such as an ops grant's digest and journal row, or a
rule's deny-ask-allow order. Routing a gate through the one function changes no answer. A test fails if any module
outside the rules engine calls a store's check itself.

Agents acting on the board itself, such as moving a card, go through the same function as `board/<object>`. They
need an agent token (`chaos token mint <pane>`) and a rule or grant that covers the command, and every grant behind
them is ledgered. Nothing uses this yet; it is where agent board actions will plug in.

## Explain

`chaos grant explain` shows every gate a command meets, in order, and what each one decides:

```sh
chaos grant explain "chaos ops run deploy-docs" --for builder
# 1. perms/board          pass  no rule: the command's own checks
# 2. ops/deploy-docs      allow covered by grant G42 until 2027-01-13
# Decision: allow, covered by grant G42 until 2027-01-13

chaos grant explain "git push origin HEAD:main" --for builder --cwd ~/code/app
chaos grant explain --what "merge !123 at 1a2b3c4d" --for builder
```

The board's rules come first: a deny or an ask rule stops a command before any grant is read. Explain reads the
same checks the gates run, so what it says is what happens.
