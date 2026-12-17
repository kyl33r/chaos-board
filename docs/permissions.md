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
| `ask` | Refused, and added to the owner's Needs You list with the exact command to run. |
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
- The board page in a browser: the owner.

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
  never `--as owner` and never a granted allow rule.
- The board keeps the hash of the file it last wrote. A file changed any other way is not trusted. Its
  deny rules still count, and its allow and ask rules are ignored until the owner runs `chaos perms accept`.
- The PreToolUse hook (docs/secret-guardrails.md) blocks an Edit or Write of the file, a shell write to it,
  and any command naming the hash table (`perm_meta`).
- Every rule decision goes to the guard log (`secret_uses`, append-only, `chaos secrets uses`): allowed or
  refused, which rule, the caller, its session. A refusal raises a notification.

**The limit.** Agents run as the same OS user as the owner. An agent that fakes a terminal (`script`) or
writes the database directly gets past this. So it deters and audits; it is not a security boundary. A
separate OS user for agents would be.

### `--as owner` (deprecated)

It still works for one release. Each use prints a deprecation line and is logged with the real caller.
It goes away in the next release. At a terminal you don't need it; for an agent, add an allow rule.

## Denied actions page (design)

Status: built (denials.ts, public/pages/denied.js, public/denials-core.js, gate.ts; shown on the Needs You page, needs.ts and public/pages/needs.js). The owner approved both open decisions below.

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

- Its place: the left-hand table, "Permission denied", of the **Needs You** page (key 5, keymap action
  `page.needs`, route `/needs`; `/denied` redirects there). The right-hand table, "Your choice", lists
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
