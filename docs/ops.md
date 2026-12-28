# Ops: named operations under the owner's grant

`chaos ops` lets an agent run an operational command alone, such as moving a checkout to a release tag,
without loosening any control. Each command becomes a named op. An op declares exactly what it runs and
where, the checks that must pass first, how it is verified, and how it is undone. An agent can run an op
only under a grant the owner adds at a terminal. The grant expires, and an edit to the op voids it.
Destructive, merge, release and publish ops never run alone: they prepare everything and print the line
for the owner to type.

## The limit

Agents run as the same OS user as the owner (see docs/permissions.md, "The limit"). An agent that writes
the database directly or fakes a terminal gets past any gate here. Ops deter mistakes and audit every run.
They are not a security boundary. A separate OS user for agents would be.

## Where op files live

One file per op, named `<name>.op.toml`, in the ops folder: setting `ops.dir`, or `CHAOS_OPS_DIR`. The
folder sits outside the repo, so a deployment's machine names and paths never enter it. Back it up in a
private repo of your own.

## Risk classes

| Class | Who may run it | Grant |
| --- | --- | --- |
| `read` | Anyone, any time | None needed |
| `reversible-write` | An agent under a live grant; the owner at a terminal | `chaos ops grant <op> --until DATE`, at most 14 days |
| `spend` | Same, within the grant's cap | `--until DATE --cap USD`, at most the op's own `cap_usd` |
| `destructive`, `merge`, `release`, `publish` | Nobody runs it: the op prepares and prints the owner's line | No grant exists for these classes |
| `merge`, `release` with `approves` | The owner at a terminal, or a pane holding an owner approval for the exact action | An owner approval (docs/owner-approvals.md), consumed by the run |

**Approved merges and releases.** A merge or release op may declare the exact action an owner approval must name,
with its argument slots, and the steps it runs once approved:

```toml
approves = "merge {ref} at {sha}"
rollback = "none: a merge is undone by a revert, which is its own approval"
[apply]
argv = ["./merge.sh", "{ref}", "{sha}"]
[verify]
argv = ["./merged.sh", "{ref}"]
expect = "{sha}"
```

`chaos ops run` fills the slots, checks that the calling pane holds a live owner approval for that exact text,
runs the checks, consumes the approval right before apply, then applies and verifies. Without the approval it
prepares and prints the owner's line (when the op has a `[prepare]`), or refuses and prints the
`chaos approval request` line. Publish and destructive ops never take `approves`.

Agents can list, describe, dry-run, request and run under a grant, revoke, and halt. They can never grant,
resume after a halt, or clear a failed rollback. Those are CLI only and need the owner at a real terminal,
as `chaos perms` changes do.

A grant stops counting when it expires, when anyone revokes it, on `chaos ops halt`, when the op file or
a script it names changes, or when its journal entry is missing or the journal's chain is broken.

A grant is bound to the op's digest and to its version. The version counts the digests the board has seen
for the op, in order. Putting an edited file back byte for byte restores the old digest, but under a new
version, so the old grant stays void. The board sees a digest when it lists, describes, grants or runs the
op. An edit made and undone between two of those was never seen, and so never ran.

## The op file

A generic example:

```toml
name     = "app-pin"
purpose  = "Move the app checkout on a build host to a pinned release tag"
class    = "reversible-write"
machines = ["build-1"]          # the first is where it runs; "local" means this machine
timeout  = "10m"
# fleetq = { label = "macos", pane = "master" }   # run apply through fleetq (paths must be absolute)

[args.tag]
pattern = '^v\d+\.\d+\.\d+$'    # anchored; may not accept an empty value, a space, ; or $(
help    = "a release tag, like v1.4.2"

[[pre]]
check   = ["load-below", "6"]
message = "build-1 load under 6"
[[pre]]
check   = ["git-clean", "~/app"]
message = "~/app has no uncommitted changes"

[dry_run]
argv = ["git", "-C", "~/app", "log", "--oneline", "-1", "{tag}"]

[apply]
argv   = ["git", "-C", "~/app", "checkout", "--detach", "{tag}"]
record = ["git", "-C", "~/app", "rev-parse", "HEAD"]   # runs first; its last line is {recorded}

[verify]
argv   = ["git", "-C", "~/app", "describe", "--tags", "--exact-match"]
expect = "{tag}"                 # some output line must equal this

[rollback]
argv = ["git", "-C", "~/app", "checkout", "--detach", "{recorded}"]
```

The parser refuses:

- a shell as a program (`sh`, `bash`, `env`, `sudo` and the like), or program text passed with `-c`/`-e`;
- an argument slot whose pattern isn't anchored or is too wide, a placeholder with no slot, an unknown
  argument at run time;
- a write class with no `[verify]` or no `[rollback]`;
- an `[apply]` on a destructive, merge, release or publish op (those have a `[prepare]` step instead);
- a check that isn't built in, and a script outside the ops folder.

When nothing needs undoing, write `rollback = "none: <why>"`. Put it at the top level, before the first
`[table]`: in TOML a key after a table header belongs to that table.

A step can run a script kept in the ops folder (`argv = ["./bin/report.sh"]`). The script's bytes are part
of the digest. Scripts run only on this machine.

**Spend ops** add `cap_usd`, `estimate_usd` and `spend_log` (a path on the machine). A run is refused when
the estimate exceeds what's left of the grant's cap. During apply the log is read every 30 seconds, and
the op is stopped and rolled back at the cap. The tool's own spend guard stays the first stop.

**Owner-line ops** have a `[prepare]` step and either a `line` pattern, which finds the owner's line in
the prepare output, or `print`, the owner's line as text (argument slots filled in). The op runs its checks
and the prepare step (a read, such as a size report, or a request the board keeps), then prints the line:

```toml
name     = "scratch-clean"
purpose  = "Ask the owner to clean regenerable scratch folders"
class    = "destructive"
machines = ["local"]
timeout  = "5m"
[prepare]
argv = ["chaos", "storage", "clean", "request", "build-1", "--candidates", "~/scratch", "--reason", "regenerable scratch"]
line = 'chaos storage clean --request \d+ --apply'
```

## Built-in checks

| Check | Passes when |
| --- | --- |
| `load-below N` | The 1-minute load average is under N |
| `free-disk-above SIZE PATH` | Free space on PATH's volume is above SIZE (`45GiB`) |
| `git-clean DIR` | No uncommitted changes |
| `git-at DIR REF` | HEAD is exactly that tag, or starts with that commit |
| `git-remote-tag DIR TAG` | The tag exists on origin |
| `no-fleetq-job LABEL` | No queued or running fleetq job has that label, or a label starting with it |
| `no-process PATTERN` | `pgrep -f` finds nothing |
| `git-files-unchanged DIR REF PATHS` | Those files (comma-separated) are the same at HEAD and at REF, and REF exists |
| `path-exists PATH` | The path exists |
| `host-reachable` | The machine answers |
| `gh-account-is LOGIN` | gh's active account is LOGIN (read with `gh api user`, never a token) |

A new kind of check goes into `ops.ts` with a test. An op can't run its own command as a check.

## A run

```
refusals: halted · a failed rollback not cleared · no live grant · over the cap · already running
checks → dry run → record → apply → verify ─ ok
                                          └ fail → rollback → record again, must match → rolled-back
```

A failed apply, a failed verify, the timeout, a halt or the spend cap all roll back. A rollback that fails
leaves the op `rollback-failed`; it refuses to run until the owner checks the machine and types
`chaos ops clear <op>`. Failures add a needs-you row on Approvals and a cmux notification. A refusal for want of a
grant adds a needs-you row on Approvals with the exact grant line, and prints the same line on the refusal
(`run: chaos ops grant <op> --until <a week out>`), so the pane can pass it to the owner.

Remote machines are reached over ssh (setting `compute.host_ssh`), each argument quoted. With `fleetq`
set, the apply and rollback steps go through fleetq with the labels `pane=` and `run=op-<name>`, and a
halt or timeout cancels the job.

## Audit

Every run, refusal, grant, revoke, halt, resume and clear is one row of the review journal
(`perm_journal`, append-only and hash-chained, class `ops`), plus a row in `ops_runs` with every check
and what it saw, each step's argv, exit code, duration and output (capped), and load and free disk
before and after. A write also gets a run record, so the Machines page shows it. `chaos ops log` reads
them; `chaos perms review` shows the journal rows.

## Commands

```
chaos ops list                              # ops, class, grant, last run; refused files with why
chaos ops describe <op>
chaos ops dry-run <op> [--arg value…]       # checks and the dry-run step; nothing changes
chaos ops run <op> [--arg value…]
chaos ops request <op> [--arg value…]       # a dry run that asks the owner for a grant on Approvals
chaos ops grant <op> --until YYYY-MM-DD [--cap USD]   # the owner, at a terminal
chaos ops revoke <op>                       # anyone
chaos ops halt                              # anyone: stop running ops, revoke every grant
chaos ops resume                            # the owner, at a terminal
chaos ops clear <op>                        # the owner, at a terminal, after a failed rollback
chaos ops status
chaos ops log [--op NAME] [--since 1d]
```

## Letting an agent's shell call it

Claude Code asks before an agent runs an unknown command. One allow rule in the owner's Claude Code
settings lets agents call ops: `Bash(chaos ops run:*)` (use the binary name your install has). The rule
adds no power by itself. Every gate after it is the board's: the grant, its digest and expiry, the checks,
the halt switch. Only the owner adds the rule. `chaos perms migrate` prints it when it's missing.

## Testing and drills: `CHAOS_NOW`

`CHAOS_NOW` sets the clock that grants, external rules, identity grants and resource leases are checked
against: `2027-01-09`, `2027-01-09T14:05` (local time) or epoch seconds. It works only when the database
(`CHAOS_DB`) is in the system's temp folder. On a real board it is ignored, because an agent could set
the clock back to revive an expired grant.

## Standing capabilities

Some things the owner sets up for agents live outside the board: a push through an ssh key bound to one
account, for example. A standing capability is a read-only record of one, so agents find it instead of
guessing (or switching accounts). It sits in the ops folder as `<name>.cap.toml`, and `chaos ops list`,
`chaos ops describe <name>` and `chaos perms list` show it.

```toml
name        = "app-push"
summary     = "Push the app checkout to main as alpha"
how         = "push URL on the ssh alias github-alpha; git config chaos.account alpha"
use         = ["git -C ~/app push origin HEAD:main"]
requires    = ["the pre-push guard passes (it runs on every push)"]
never       = ["gh auth switch", "git push --no-verify", "pushing a tag"]
owner_only  = ["tags and releases", "changing the push URL, chaos.account or the key"]
owner_rules = ["Bash(git -C ~/app push origin HEAD:main)", "Bash(ssh -T git@github-alpha)"]
granted_by  = "the owner"
granted_at  = "2026-12-24"
recorded_by = "agent alpha, on the owner's word"
```

A record grants nothing. Agents run as the owner's OS user, so anyone can write one; `recorded_by` says
who did, on whose word. What enforces the capability is elsewhere: the key, the hook, and the owner's
Claude Code rules in `owner_rules`, which only the owner adds.

A push rule belongs in `chaos perms`' `[external]` section (docs/permissions.md, "External commands"),
scoped to the repository, the remote and the branch, with `capability` naming this record. Without the hook,
it belongs in Claude Code's settings. A Claude Code `Bash(...)` rule matches the command's text and knows nothing of the
working directory: `Bash(git push origin HEAD:main)` would allow that push in every repository on the
machine. Scope it by writing the checkout into the command, `git -C <checkout> push origin HEAD:main`, and
allow exactly that line.

## One account per repo

`gh auth switch` changes the active GitHub account for the whole machine. Two sessions working for
different accounts flip it under each other, and a push goes out as whoever switched last. Taking more
care in each session doesn't fix that race. Never switching does:

1. Give each account its own SSH key and a host alias in `~/.ssh/config`:

   ```
   Host github-alpha
     HostName github.com
     User git
     IdentityFile ~/.ssh/id_ed25519_alpha
     IdentitiesOnly yes
   ```

2. Point each repo's remote at its account's alias: `git remote set-url origin git@github-alpha:org/app.git`.
   A push then uses that key, whatever gh's active account is.
3. Name the account the repo pushes as: `git config chaos.account alpha`. The pre-push guard runs
   `scripts/hooks/account-check`, which asks GitHub who the push authenticates as (`ssh -T`, or
   `gh api user` for an HTTPS remote; neither reads a token) and refuses a mismatch. Another repo can use
   the script as its own pre-push hook.
4. For `gh` commands (which have no per-repo account), pin one active account and stop switching it. An
   op that calls gh adds the check `gh-account-is <login>`. A deny rule for `Bash(gh auth switch:*)` in
   agents' Claude Code settings stops the flips at the source; only the owner adds it.

Putting `gh auth token` into `GH_TOKEN` per command would also avoid the race, but it moves a token
through the environment; the SSH aliases make it unnecessary.

## Merge trains

A batch of merges under one owner approval is a merge train, not an op: `chaos train run <name>`
(docs/merge-train.md).

## What ops will not do

- Handle a credential. An op never reads, passes or stores a key; a step that needs one calls
  `chaos secrets run`, which has its own exact allow rule.
- Run a shell, a free-form command, or an argument outside its declared slots.
- Grant a destructive, merge, release or publish op.
- Let an agent grant, extend, resume or clear.
- Write anywhere but the machines and paths its op file names.
