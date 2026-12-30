# Permissions

## Who may run what: the command allowlist

The person at a terminal is the owner. An agent gets what its own items allow, plus what the owner's
allowlist grants. It works like Claude Code's permission rules.

### The file

`permissions.json` next to the database (mode 0600; `CHAOS_PERMISSIONS_FILE` overrides):

```json
{
  "allow": ["item done *", "secrets push DEMO_KEY --host alpha"],
  "ask": ["secrets push *"],
  "deny": ["secrets push * --host beta", "table delete *"]
}
```

| Rule | An agent's command that matches it |
| --- | --- |
| `deny` | Refused, even a command agents may run anyway. |
| `ask` | Refused, and added to the owner's Approvals page with the exact command to run. |
| `allow` | Runs as the owner, an owner-only command too. Logged as granted. |
| none | Unchanged: the command's own checks apply. Owner-only commands refuse agents. |

Deny beats ask beats allow, whatever the order in the file. The owner is never held by the rules.

### Patterns

A pattern is matched against the command line the CLI spells: its words, then the positionals, then
`--flag value` for the rest (never `--reason`). `chaos perms check` prints it.

- Exact: `secrets push DEMO_KEY --host alpha`.
- `*` matches anything, spaces included: `item done *`, `secrets push * --host beta`.
- A trailing ` *` also matches the bare prefix: `secrets *` matches `secrets`.
- Scope per secret or per host by writing it in: `secrets push DEMO_KEY *`, `secrets push * --host alpha`.

Two limits: `item done *` also covers a reopen (`item done 12 --on false`). An allow rule never grants
`secrets set`: the Keychain's hidden prompt needs a person. It can grant `secrets push`.

### Who is calling

- A terminal is the owner: any of stdin, stdout or stderr is a tty. That holds inside a cmux pane too.
- No pane (a script, launchd): the owner, as before.
- A pane with no terminal (an agent's shell), or any MCP client: an agent, or the master on the master
  pane. The rules apply to both.
- The board page in a browser: the owner's page, for everyday calls. The owner's own calls need the owner's
  session too (below).

### Who an HTTP request is

Every request to the board's server passes one door first (`http-gate.ts`), and every handler takes its caller
from it.

1. **The address.** A request whose `Host` isn't the board's own address (its bind address, a loopback name, or
   `approvals.origin`) is refused: a site that renames itself to this machine (DNS rebinding) never reads the page
   or its token. A write whose `Origin` isn't this board, or whose `Sec-Fetch-Site` is `cross-site` or `same-site`,
   is refused too. Each refusal is a 403 and a ledger row (kind `audit`, one per reason per 10 minutes).
2. **The caller.** The board page in a browser (`Sec-Fetch-Site: same-origin` plus the page token) is the owner's
   page. With the owner's session as well (`chaos owner login`: its cookie and its CSRF token, which the page sends
   on every request) it is the owner, proven: its grant-ledger rows are class `owner-page`. Anything else (curl, a
   script, an agent) is `http:unknown`, an agent held to these rules.
3. **The owner's calls.** The page token is in the page, so any process on this machine can send it. A call the
   classes in "Audit mode" mark A-gate or secret needs the owner's session: a panes close or merge with `--apply`
   or `--force`, any setting but the view ones (appearance, page folds, filters, sort, refresh), grants, reviews
   and the ledger's owner marks, backups, secrets, merge trains, spawns, schedules, deletes. An op that previews
   by default needs it only when applied; one that takes `--dry_run` not when dry. On the page, ✓ Approve and
   Decline on an item need it too. Without it: 403, a ledger row, and the fix (`chaos owner login`, once, in a
   terminal of your own).

The CLI never comes through the door: it opens the database itself, and is the owner only at a real terminal (the
rules above; the terminal check for what needs it).

### Commands

```
chaos perms list                      # the rules and the file
chaos perms check <command…>          # which rule decides it for an agent, and why
chaos perms allow|ask|deny <pattern>  # the owner, at a terminal
chaos perms rm <pattern>              # the owner, at a terminal
chaos perms accept                    # trust the file after editing it by hand
```

### An agent can't widen its own allowlist

- `chaos perms` changes are CLI only: no MCP, HTTP or page path. They need the owner at a real terminal,
  never a granted allow rule.
- The board keeps the hash of the file it last wrote. A file changed any other way is not trusted. Its
  deny rules still count, and its allow and ask rules are ignored until the owner runs `chaos perms accept`.
- The PreToolUse hook (docs/secret-guardrails.md) blocks an Edit or Write of the file, a shell write to it,
  and any command naming the hash table (`perm_meta`).
- Every decision also goes to the review journal (see Audit mode). Every rule decision goes to the guard log (`secret_uses`, append-only, `chaos secrets uses`): allowed or
  refused, which rule, the caller, its session. A refusal raises a notification.

**The limit.** Agents run as the same OS user as the owner. An agent that fakes a terminal (`script`) or
writes the database directly gets past this. So it deters and audits; it is not a security boundary. A
separate OS user for agents would be.

### Standing capabilities

`chaos perms list` shows the `[board]` and `[external]` sections, then the standing capability records from the ops folder: what the owner set up
outside the board for agents (a push through one account's ssh key, say), how to use it, what never to
do, and the Claude Code rules the owner adds. A record grants nothing. docs/ops.md, "Standing
capabilities".

### No `--as` flag

There is no flag that makes a caller the owner. A leftover `--as` is refused with a pointer to
`chaos perms`. At a terminal you're the owner already; for an agent, the owner adds an allow rule.

## External commands: the `[external]` section

The board's own rules cover `chaos` commands. Rules for every other command (`git`, `ssh`, `gh`, `npm` …)
go in the same file, under `external`, and a Claude Code PreToolUse hook enforces them. Unlike a Claude
Code `Bash(...)` rule, the hook sees the working directory, so a rule can hold in one repository only.

### The rules

```json
"external": [
  { "id": "x1", "decision": "allow", "class": "write", "argv": ["git", "push", "origin", "HEAD:main"],
    "repo": "~/code/app", "repo_id": "<home>/code/app/.git", "repo_root": "<root commit>",
    "remote": "origin", "remote_url": "git@github-alpha:alpha/app.git", "branch": "main",
    "until": "2027-01-07", "added_at": "2026-12-24", "capability": "app-push" },
  { "id": "x2", "decision": "deny", "argv": ["gh", "auth", "switch", "**"] }
]
```

- **Allow rules are the control.** Each one is an exact argv pattern, added by the owner at a terminal,
  with an expiry at most 14 days after it was added. The expiry is a date that ends at local midnight.
  `*` matches one word, `**` any words, `--flag*` a
  word with that start.
- **A write needs a repository.** `--repo` records the repository's identity: git's common directory
  (a worktree of the same repository counts) and its root commit. The folder's name is only shown. Another
  repository at the same path doesn't match, and a symlinked path or a subfolder does.
- **A push also needs a remote and a branch.** `--remote` records the remote's push URL, so the rule
  stops matching if someone repoints `origin`. `--branch` is where every refspec must land (`feat/*`
  allowed).
- **Never approved, whatever the rule says:** a force push (`-f`, `-fu`, `--force*`, `+ref`), a delete
  (`-d`, `--delete`, `:ref`), `--mirror`, `--all`, `--tags` and `--no-verify`. A rule naming one is
  refused when it's added.
- `**` in a write allow needs `--wide`, typed by the owner; `chaos perms list` flags it.
- **Deny rules are a tripwire**, checked on every part of a line. A deny list by flag can't be complete
  (`git -c alias.p='push -f' p`), so the safety rests on the exact allows.
- **Built in, whatever the rules say:** `gh auth switch|login|logout|refresh|token` and
  `glab auth login|logout` are denied in any part of a line. One switch changes the account for every pane;
  logins are the owner's (`chaos identity login`, [identities.md](identities.md)).
- **`Edit` rules are for files.** See "File edits" below.
- `capability` links a rule to a standing capability record. `chaos perms list` says when the record is
  missing.

Deny beats ask beats allow, across both sections. A `chaos …` part of a line meets the `[board]` rules,
every other part the `[external]` rules, and the strongest decision wins. A file changed outside the board
keeps only its deny rules, in both sections, until `chaos perms accept`.

### Commands

```
chaos perms allow --external "git push origin HEAD:main" --repo ~/code/app --remote origin --branch main --until 14d [--capability app-push]
chaos perms allow --external "ssh -T git@github-alpha" --class read --until 14d
chaos perms ask|deny --external "gh auth switch **"
chaos perms rm --external x2
chaos perms hook --dry "git push origin HEAD:main" --cwd ~/code/app   # what the hook would decide
chaos perms migrate                                                   # owner lines for Claude Code's Bash rules
```

### The hook

The owner installs it once, in `~/.claude/settings.json`:

```json
"hooks": { "PreToolUse": [ { "matcher": "Bash",
  "hooks": [ { "type": "command", "command": "chaos perms hook", "timeout": 5, "onFailure": "block" } ] } ] }
```

The hook runs `chaos` from your PATH, not from your shell's aliases: link `bin/chaos` (and `bin/board`, the same
command) into a folder on PATH first (README, "Install and run"). `chaos perms migrate` prints this line too.

`chaos perms hook` reads the hook's JSON (the command and `cwd`) and decides in this order:

0. **One exception, for two read-only board commands.** `chaos perms hook --dry "<line>" [--cwd DIR]` and
   `chaos perms check "<line>"` only read the line they are given, so words in its quotes (a login switch, a
   force push) are not denied. Only when the whole line is that one plain command: an operator outside the
   quotes, a second command, or `$`, backticks or `\` inside double quotes, and step 1 reads it as usual.
   No other command gets this, and quoted text is never skipped in general. Their own `[board]` rules still apply.
1. **Deny, then ask, on every part.** It splits the line on `;`, `&&`, `||`, `|`, `&`, `$(`, backticks and
   parentheses, drops environment prefixes and wrappers (`sudo`, `env`, `xargs` …), normalizes `git -C`
   and `git -c`, and reads inside `sh -c '…'` and `eval`. Splitting too much can only add a denial.
2. **One plain command, or no opinion.** Words and quotes without `$`. Operators, expansions, globs, `~`
   and escapes get no opinion. So do `sh`, `env`, `xargs` and other commands that run another, and `git`
   with any global option but `-C`.
3. **An environment prefix** on a command an allow rule matches gets ask.
4. **Allow** only when a rule matches, is unexpired, was added within 14 days of its expiry, and its scope
   holds. Outside its repository: no opinion. A remote, a branch or an expiry that doesn't hold: ask.
5. **Nothing matched:** no opinion. Claude Code's own rules and prompts decide.

It prints Claude Code's `hookSpecificOutput` for allow, ask and deny, and nothing for no opinion. Each
allow, ask and deny is a row in the review journal (class `external`, the command with the value guard
applied and its working directory). An allow whose row can't be written is withdrawn.

**Writes with no opinion.** A no-opinion line that writes is a journal row too (class `external-write`,
decision `passed`). The row's actor names the harness found above the hook: `hook:claude:…` or
`hook:codex:…`. A line counts as a write unless it is one plain read: `ls`, `cat`, `grep`, `git status`,
`gh pr view` and the like. A line with operators counts as a write. Plain reads are not journaled.

Under Claude Code, a no-opinion write gets Claude Code's own prompt. `codex exec` doesn't prompt, so the
row is the only record. The setting `perms.no_opinion_default` decides what the hook does with these writes:

- `allow` (the default): no opinion, as before.
- `deny`: refuse them, journaled as `refused`.

The hook works in Codex with the same input. docs/owner-approvals.md, "Every grant goes to the ledger", shows
how to install it there. An allow rule can name its holder (`--holder <pane>`). For another pane the rule asks
instead of allowing, and the ask is journaled.

**Keep denies in settings.json too.** A hook allow can't beat a settings deny or ask rule, and a hook can
fail open; a settings deny holds in every mode. `chaos perms list` shows whether each external deny is also
there and prints the line to add. With `"onFailure": "block"` and a 5 s timeout, a broken or slow hook
blocks the call instead of letting it through.

**Limits.** The hook sees only Claude Code's Bash tool, and its file tools when `perms.edit_hook` is on
(see "File edits"): not another agent tool, not what a script runs.
Agents run as the owner's OS user, so it deters and records; a separate OS user would be a boundary.

### File edits

Claude Code's file tools (Edit, Write, MultiEdit, NotebookEdit) prompt in manual mode unless a rule allows
them. With the setting `perms.edit_hook` set to `worktrees` or `checkouts`, the hook decides them too, as
the command `Edit <path in the repo>`:

```
chaos settings set perms.edit_hook worktrees
chaos perms allow --external "Edit **" --repo ~/code/app --wide --until 14d
chaos perms allow --external "Edit docs/*" --repo ~/code/app --until 14d
```

- The rule is scoped to the repository by identity, like any write. With `worktrees`, it allows only in
  the repository's linked worktrees, never its main checkout. With `checkouts`, it allows in any
  checkout. The default, `off`, gives no opinion on file edits.
- The path is resolved first, symlinks included. A file outside the repository gets no opinion.
- Never allowed, whatever the rule says: env files (except `.env.example`), credential files (`*.key`,
  `*.pem`, `id_*`, `auth.json` and the like), anything under `.git/`, `.claude/` or a `hooks` folder, and
  `CLAUDE.md` and `AGENTS.md`.
- An external deny or ask rule on `Edit …` works as for any command.
- The hook's matcher must include the file tools: `"matcher": "Bash|Edit|Write|MultiEdit|NotebookEdit"`.
  `chaos perms list` shows the matcher installed.

### cmux panes

In cmux, the `claude` on `PATH` is a cmux wrapper. It merges the settings it is given into a file it
generates, which adds cmux's own PreToolUse and PermissionRequest hooks. So, in a cmux pane:

- Claude Code runs every matching PreToolUse hook, the board's and cmux's. A deny from either wins, and
  the board's allow still can't beat a settings deny or ask.
- cmux's PermissionRequest hook runs only when Claude Code would show a prompt, after the PreToolUse
  hooks. A call the board's hook allowed or denied never gets there. A call the board left alone
  (no opinion) can be answered by cmux instead of the owner. The perms drill didn't test that path.
- `review/perms-drill-poc.md` ran against the real binary to keep cmux out of the results. The acceptance
  checklist there runs inside a pane, so it covers the combination.

### Moving Claude Code rules into `[external]`

`chaos perms migrate` reads the Bash rules in `~/.claude/settings.json` (`CHAOS_CLAUDE_SETTINGS`
overrides) and prints the line to type for each one. It changes nothing. A settings deny stays; a settings
allow goes once its rule is in. A rule it can't scope (a wildcard folder, a force push) stays in
settings.json. It also prints the one settings allow the board needs, `Bash(chaos ops run:*)` (and the
`board` spelling), when it's missing: `ops run` checks the grant, digest, version and class itself.

## Audit mode

Two modes, set by the owner at a terminal and kept in `permissions.json` (an untrusted file is explicit):

```
chaos perms mode                  # print it
chaos perms mode explicit|audit   # the owner, at a terminal
```

The rules come first in both modes: deny, ask, allow as above. The mode decides an agent's command that
no rule matches:

| Mode | An agent's command with no rule |
| --- | --- |
| `explicit` (default) | Unchanged from before: the command's own checks apply. |
| `audit` | Its class decides (`perm-classes.ts`). A `go` class runs as the owner, a `gate` class is refused, and so is a command no class names. |

The classes follow the autonomy policy's P-go and A-gate lists. The table lives in `perm-classes.ts`, and
the longest matching prefix of the command line wins:

| Class | Kind | Commands |
| --- | --- | --- |
| P2 | go | reads, item and goal updates, filing items, tags, runs, processes, game |
| A4 | gate | schedule and schedule-source edits, onboarding |
| A5 | gate | `act` |
| A7 | gate | `item purge`, `table delete`, `tag delete`, `import json` |
| secret | secret | `secrets *`, `secret *`, `perms *`, `settings *`, `backup *` |

Secrets are never granted by audit mode. A `secret` command needs an exact allow rule there: a class never
grants it, and neither does a rule with `*`. The rules file stays owner-only in both modes.
`test/perm-audit.test.ts` fails when a registered command has no class.

### The review journal

Every decision about an agent's command, in either mode, is one row of `perm_journal`: who (actor, pane,
session), when, the mode, the command after the value guard (`redact`, the same as the denials log), its
class, what allowed or refused it (`rule allow: …`, `class P2: …`, `no rule: the command's own checks`),
and the exit code. It never holds a value. The owner is not journaled.

The journal is append-only (triggers refuse UPDATE and DELETE) and hash-chained: each row's hash covers
the row and the one before it, and the head is kept in `perm_meta`. An edited, removed or inserted row,
or a cut-off end, breaks the chain, and `chaos perms review` says where.

```
chaos perms review [--since 2h|1d|DATE] [--by PANE] [--denied] [--needs] [--short] [--json]
chaos perms review accept <id…>   # the entry's command becomes an exact allow rule
chaos perms review revoke <id…>   # that exact rule goes; the entry is marked revoked
chaos perms review seen <id…>     # reviewed, no rule
```

"To review" counts the commands audit mode allowed by class that the owner hasn't accepted, revoked or
marked seen. It shows on the focus page and in `chaos brief`. `accept` refuses an entry whose command had
a value taken out or holds a `*`. Review actions are the owner's, at a terminal, and are journaled too.

## Denied actions page (design)

Status: built (denials.ts, public/pages/denied.js, public/denials-core.js, gate.ts; shown on the Approvals page, needs.ts and public/pages/approvals.js). The owner approved both open decisions below.

### Goal

Agents get tool calls denied: by the permission classifier, by the person answering "no", or by a hook.
Today those denials are scattered across transcripts. This page lists recent denials in one place, shows
exactly what each call would have done, and lets the **person** act on one or many of them. The board
never performs the action itself.

### What it reads (a scope change, called out)

Until now the board reads only usage fields and timestamps from transcripts, never content. This page
needs more: the **tool call** that was denied and the denial text. Nothing else is read: no assistant or
user messages, no other tool results.

For each denied call:

| Field | Source |
| --- | --- |
| time, session, pane | transcript entry timestamp; session → pane via the panes table |
| tool | the `tool_use` block's `name` |
| input | the `tool_use` input. For Bash: `command` and `description`. For Edit/Write: `file_path`, plus a diff preview built from `old_string`/`new_string` (Edit) or the first lines of `content` (Write). For other tools: the arguments, truncated |
| reason | the matching `tool_result` with `is_error` whose text marks a denial: the classifier's denial message, "The user doesn't want to proceed", or a hook block |
| later | whether an equivalent call (same tool, same normalised input) succeeded later in the same session (compared by hash; successful calls are never stored) |

Rules:

- **Redaction.** Every field passes through the same credential redaction as prompts before storage
  and before display. Inputs that redact to nothing useful show as "[redacted]".
- **Retries.** Identical calls (same session, tool and normalised input) collapse into one row with a count.
- **Storage.** Rows live in a `denials` table, kept 14 days by default (setting `denials.keep_days`). Scan
  offsets live in `denial_files` (same pattern as the stats offsets, a separate table because the two scans
  move independently); `denial_pending` holds only tool_use ids and byte offsets whose result is not yet written.
- **Privacy.** The page is for the owner. Agents can list denials read-only (`chaos denials --json`) because
  that is useful for self-correction, and they see the same redacted text.

### Acting on a denial: human only

Each row offers exactly three options: Send to pane, Copy and Dismiss. The page is for getting a denied
call to its pane fast; it never changes permission rules or settings files.

| Option | Effect | Default |
| --- | --- | --- |
| **Send to pane** | One click, no confirmation: pastes `Approved by the owner: <exact command or action>` into that pane's composer (paste, no Enter) and focuses the pane. The person reads it and presses Enter there. Nothing runs from the board. | available |
| **Copy** | Copies the exact command (Bash) or action description to the clipboard, so it can be run by hand. | available |

Hard rules:

1. **Human only, enforced.** Approving is a UI action with actor `ui` and role `owner`, from the
   browser on the same machine. There is no CLI or agent path: no `denials.approve` op is registered, so
   `call()` can't reach it. The parity test lists this as an explicit exemption, with the reason "a
   person approves their own agents' denied actions; agents must not approve themselves".
   `chaos denials` is read-only.
2. **Bulk send.** Rows have checkboxes. "Send N" pastes each selected call into its own pane at once
   (paste, no Enter); rows without a live pane are skipped and counted. There are no batches and no
   per-batch confirmation: the person still presses Enter in each pane, which is the approval.
3. **Never offered.** Changing the permission mode, turning off the classifier or hooks, or writing any
   permission rule (an earlier Allow rule option was removed: it isn't what the page is for).
4. **High risk.** Merges, pushes, deletes (`rm`, `git branch -D`, `DROP`), anything touching credentials
   (the secrets value-shape check, keychains, `.env*`, auth files), and publishing (`npm publish`,
   `unpublish`, releases) are flagged with a red label on the row, and that is all: sending or copying
   one takes no extra step (the person reads the text before pressing Enter or running it).
5. **Logging.** Every action logs an event with what was approved (the redacted command), the option
   (send, copy or dismiss), the target pane, and the actor.
6. **System cleanup** (applied on read, logged with actor `system`; never an approval):
   - **closed:** a new row whose session ended (no pane recorded, the pane exited or closed, or another
     session now runs in that pane) after a 10-minute grace. Closed rows are hidden unless "show closed
     panes" is ticked, stay out of the badge, and can't be sent. A closed row reopens if its session runs
     again (a resumed session keeps its id).
   - **resolved:** a new row whose identical call later succeeded in the same session, after
     `denials.resolve_after_minutes` (default 30). Hidden by default.
   - Read side: `chaos denials --state closed|resolved`, `--include-closed`. Dismiss stays the person's.

### Page

- Its place: the "Denied calls" section of the **Approvals** page's Decide lane (key 1, keymap action
  `page.approvals`, route `/approvals#denied`; `/denied` redirects there; see "The Approvals page" below). The "Waiting on you" section lists
  needs-you items, imported prompts and panes waiting for input (`chaos needs --json`, read-only; clearing
  an item is the owner's). The nav badge counts both: your choices plus new denied rows, red when a denied
  one is high risk. Shared filters (pane, tag, time) apply to both tables; each has its own sort (kept in the
  URL; Your choice defaults from the `needs.sort` setting) and Your choice has a text filter. `[` focuses the
  left table and `]` the right one (Tab toggles; the left is focused first), j/k move within one. These are
  the keymap's `[`/`]` and j/k keys, so rebinding follows, and ? help lists them. Below 1100 px (narrow
  screens, zoom) the tables stack, Permission denied first.
- List: time · pane · tool · the command or diff (monospace, wraps, redacted) · reason · state (new,
  sent, copied, dismissed, closed, resolved) · options (Send to pane, Copy, Dismiss).
- Filters: pane, tool, risk, time window, state, show closed panes. Group by pane. "Dismiss" hides a row (logged).
- Related cleanup outside this page: exited panes leave the Panes list after `panes.exited_hide_hours`
  (default 6; `chaos panes --include-exited` lists them, and Stats keeps them). An open item whose owner
  pane closed becomes unowned and shows "owner closed: <pane>", with a link to the newest
  `<anything>-<pane>.md` in the `panes.handoff_dir` setting when one exists.
- Layout: the same responsive and zoom rules as other pages, with tables becoming cards at narrow
  widths and diffs scrolling inside their own box.

### Ops

| Op | CLI | Notes |
| --- | --- | --- |
| `denials.list` | `chaos denials [--pane --tool --since --risk] --json` | read-only |
| `denials.show` | `chaos denials show <id> --json` | read-only |
| `denials.dismiss` | UI only | exempt, like approve |
| approve (send, copy) | UI only | exempt; human only |

The human-only actions are `POST /api/denials/{send,copy,dismiss}`, one id per call. Each refuses with
403 any request that is not from the board page in a browser (gate.ts: the page's per-process token plus the
browser's `Sec-Fetch-Site: same-origin`; any `x-chaos-actor` other than `ui` is refused). No action asks
for a risk confirmation; high risk is a label.

### Tests

- Synthetic transcripts covering all three denial kinds, an Edit diff, a Write, a retried-then-succeeded
  call and identical retries. Assert the parsed rows are right and contain no other message text.
- Redaction of tokens in commands. High-risk classification for merges, pushes, deletes, credentials and
  publishing.
- No CLI path to approve. The parity exemption is documented. An agent actor calling the approve endpoint gets 403.
- Allow rule is gone: no setting, no endpoint (404), no rule in `denials show`.
- Send is one click with no confirmation; bulk "Send N" pastes each selected row into its own pane and skips rows without a live pane. There is no batch setting.
- Responsive: no overflow at 360 px and 200% zoom.

### Decisions (approved by the owner)

- Reading the denied tool-call inputs from transcripts, redacted (above).
- Send to pane is one click; bulk Send N has no batches (2026-12-10).
- No Allow rule option: the page gets a denied call to its pane, nothing else (2026-12-10).

Every grant, whatever store keeps it, is made, listed, changed and ended with one command, `chaos grant`; how
long grants last is the setting `grants.max_duration`. See docs/grants.md.

## The Approvals page (the owner, 2026-12-28)

Approvals (key 1, `/approvals`) is the old Needs and Ledger pages folded into one. It has four lanes that scroll
in one view, in this order. Each lane has an anchor, and pills at the top jump to it:

| Lane | Anchor | What it holds |
|---|---|---|
| Decide | `#decide` | What waits on you now. **Next 3 per focus** (`#next`; docs/work-items.md, "Next 3 per focus"), **Waiting on you** (`#waiting`: needs-you items, imported prompts, panes waiting, close and clean requests, and ledger rows pending you, each with the exact line to type and Copy), and **Denied calls** (`#denied`: agents' denied tool calls, with Send to pane, Copy, Dismiss and the bulk approve). |
| Review | `#review` | Things to read: the rows whose lane is Review (below). Read, then Done from the row's ▸. |
| Ledger | `#ledger` | The decision trail (docs/decisions.md, "The Ledger lane"): the append-only list with filter pills by project, kind and actor, a status filter, a count per basis (each a filter), a search, sort and history. |
| Grants | `#grants` | Every grant in force, soonest to end first, each with its end and the exact line that revokes it (Copy), then **Allow rules** (`#rules`: the allowlist, the mode and the review journal). |

**Stale rows.** A Decide row with no activity for `approvals.stale_d` days (default 5) shows a **stale N d**
chip, in Waiting on you and in Next 3, and the lane's header counts them. Activity is the row changing or
anything on its item's history (a report, an edit, a move). A stale row is still listed: close it, or report
why it waits, which makes it fresh again.

**The default filter.** A fresh page starts from `board.default_filter` plus `filter.tags` (Settings,
Board). Settings shows who set each and how many days ago. A tag whose focus was closed (and not reopened)
is skipped when a page starts, the page says so once per tab, and Settings flags the setting until it's
reset (`chaos settings reset filter.tags`).

The Grants lane reads one endpoint, `GET /api/grants` (`grants.ts`; the CLI is `chaos grants [--source]`,
read-only). It lists:

| Kind | Store | Revoke line |
|---|---|---|
| ops grant | `ops_grants` (docs/ops.md) | `chaos ops revoke <op>` |
| external allow rule with an expiry | the allowlist's `[external]` section | `chaos perms rm --external <id>` |
| identity grant | `identity_grants` (docs/identities.md) | `chaos identity revoke <grant>` |
| resource allocation grant | `resource_grants` (docs/processes.md) | `chaos resources <kind> revoke <grant>` |
| cleanup grant | `storage_clean_grants`, read only when the board has that table | `chaos storage clean revoke <id>` |
| ledger grant (for example full-autonomy) | the decision ledger, kind `grant` | `chaos decide supersede <id> --status reversed` |

A revoked or ended grant, and a deny or ask rule, is left out. A ledger grant has no end and shows "until revoked".

**Review or Decide.** Each row keeps its kind of ask (below), so Next 3 and its kind filter rank exactly as
before; the lane is a separate fact, `view.lane` on `/api/needs` (`needs-view.ts` `laneOf`). A row is Review when
it is an FYI, or when its ask or title starts with "review" or "read", or it names a report without asking a
question. A line to type, a question, a pane waiting, and a close, clean or ledger request are Decide. An owner tag
`ask-review` puts a row in Review; `ask-type` or `ask-decide` keeps it in Decide.

A summary line at the top reads, for example, "3 to decide, 1 to review, 2 denied, 4 grants in force, audit mode
off". The page reads the rules from `/api/perms`, read-only; they still change only through `chaos perms …`, by
the owner at a terminal. Every action and every owner-only gate is as before, and the CLI and MCP are unchanged
except for the new read-only `chaos grants`.

`/needs` redirects to `/approvals`, `/system/ledger` to `/approvals#ledger`, and `/denied`, `/system/permissions`
and `/permissions` to `/approvals#denied`, each with its query. The Ledger's key 9 is free: the number keys follow
the pages shown. A saved page order or keymap that still names `needs` or `ledger` (or `page.needs`,
`page.ledger`) is read as Approvals; nothing stored is rewritten. `[` focuses Waiting on you and `]` focuses
Denied calls; Tab switches between them. Ctrl+J lists the lanes, their sections and the ledger's rows.

### Waiting on you, by kind of ask (the owner, 2026-12-23)

Waiting on you groups what waits by what you do about it, so you can clear every line to type in one sitting:

```
focus Launch (#12 Launch the beta) · 5 live, 11 older
TYPE THIS LINE (2)
  #21  1d  merge 41 then 42                          → the beta build        [Copy] ▸
  #24  2d  security unlock-keychain …                → #30                   [Copy] ▸
DECIDE (2)
  #17  4d  which region: east or west?               → Launch the beta              ▸
  close request  1d  Close launch: 9 items …                          [Apply defaults] ▸
FYI (1)
  #25  1d  optional: the perms audit                                                ▸
▸ Older, not this focus (11)
```

- **Kind of ask.** Type: an exact line for a pane or a terminal (an ask that starts `run:` or `say`, a
  command the owner must run, or a title such as "merge …" or "go …"). Decide: a question, a pane waiting for
  input, or a close or clean request. FYI: "optional" or "FYI" in the ask. Anything else is Decide. An owner
  tag `ask-type`, `ask-decide` or `ask-fyi` on the item overrides the guess.
- **One line per row.** The item id, its age, the exact line to type (Copy copies it) or the question, and
  `→` what it unblocks: the items whose note says "blocked by #id", else the goal's "contributes" line, else
  the pane. ▸ opens the row's full set of buttons, the same row as before.
- **Focus first.** The focus is the top-ranked table that isn't parked. Its items, and the steps of its
  goals, come first, marked with a bar on the left. Then Type, Decide, FYI; then the rows that unblock the
  most; then the oldest.
- **At most 5 live rows**, then "+N more". A row is live when it changed in the last 7 days and is in the
  focus, in a ranked table, or a step of an open goal (a pane waiting, or a request, is live when it is
  recent). Everything else folds under **Older, not this focus (N)**, closed by default.
- **Full rows.** The "Full rows" switch in the section's head (`?nview=list`) shows every row in full, as
  before. The filters, the sort and the bulk selection apply to both.

`needs-view.ts` works out each row's facts, served on `/api/needs` as `view` and `focus`;
`test/needs-view.test.ts` tests them.

### Resolved elsewhere

A row stays in Decide until the owner (or its pane) closes it, even when what it asks for already happened another
way. `resolved.ts` marks such a row **resolved elsewhere**, with why, the evidence, and a Copy button for the one
line that closes it. It never closes or hides a row: a wrong match costs a look, never a lost ask. A row is marked
when:

- an approval request's exact action was approved directly (`chaos approve --what …` instead of the request), for
  the same pane, after the request;
- a merge it asks for (a request `merge <ref> at <sha>`, or an item or pending ledger row that says "merge" and
  names a PR, an MR or a commit) has an applied `merge` row in the ledger naming the same ref (a bare `#N` that is
  an item on the board counts as the item, not a PR) or the same sha (prefixes match). The owner's approval row, a
  train's queued or stopped row, and a reversed row don't count as merges;
- every entry of a merge train it asks about has such a merge row;
- a pending ledger row is cited by a later row on the owner's word (`D<id>` in its title, choice, evidence or why);
- the item a "go #N" names is done, archived or deleted.

The close lines: `chaos approval decline <id>` for a request, `chaos decide supersede <id> --status applied --basis
owner --why "resolved elsewhere: …"` for a ledger row, `chaos item done <id> "resolved elsewhere: …"` for an item.
`chaos needs stale` lists the marked rows with their evidence and close lines; `chaos needs` and `/api/needs`
carry the mark as `resolved`.

### What reaches you, and how

Everything that waits on the owner shows on Approvals and counts in its tab's badge. Only two events also raise a
desktop notification. The table lists each event, where it shows, and what else happens.

| Event | Where it shows | Notification | Afterwards |
|---|---|---|---|
| An agent marks an item needs-you, or a prompt is imported | Approvals → Decide → Waiting on you (by kind of ask), or Review when it is something to read; the badge | none | Approve, reply, Done or delete it from its row |
| A pane waits for input (a question, a dialog) | Waiting on you, "pane waiting"; the badge | none | Open the pane and answer |
| An agent's tool call is denied | Approvals → Decide → Denied calls; the badge, red when high risk | none | Send to the pane, Copy, Dismiss, or approve in bulk |
| A secret use is refused or blocked (docs/secret-guardrails.md) | the secret's history and the board's history | yes, a macOS notification "Chaos Board: secret refused" | none needed; the agent was told why |
| A machine's main disk falls below `storage.alert_pct` (10%) | an Inbox needs-you item; Machines → Storage; Settings → Cleanup | none | Clears itself above `storage.clear_pct` (12%) |
| An agent asks to clean worktrees or close a focus | Waiting on you with the exact line (a cleanup is applied only by typing it at a terminal; a focus close has Apply); Settings → Cleanup | none | On apply, each affected pane gets one notice: a report on its item and in `chaos mine` |
| Game mode: a level-up or a milestone (`chaos game notify on`) | the game bar | yes, a cmux notification | none |

A pane is told about a close, a reopen or a clean once per event (`focus_close_notices`), so applying twice
never sends twice.
