# Denied actions page (design)

Status: built (denials.ts, public/pages/denied.js, public/denials-core.js, gate.ts; shown on the Needs You page, needs.ts and public/pages/needs.js). The owner approved both open decisions below.

## Goal

Agents get tool calls denied: by the permission classifier, by the person answering "no", or by a hook.
Today those denials are scattered across transcripts. This page lists recent denials in one place, shows
exactly what each call would have done, and lets the **person** act on one or many of them. The board
never performs the action itself.

## What it reads (a scope change, called out)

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
| project | the `cwd` of the tool_use entry, only to name the project settings file for an allow rule |

Rules:

- **Redaction.** Every field passes through the same credential redaction as prompts before storage
  and before display. Inputs that redact to nothing useful show as "[redacted]".
- **Retries.** Identical calls (same session, tool and normalised input) collapse into one row with a count.
- **Storage.** Rows live in a `denials` table, kept 14 days by default (setting `denials.keep_days`). Scan
  offsets live in `denial_files` (same pattern as the stats offsets, a separate table because the two scans
  move independently); `denial_pending` holds only tool_use ids and byte offsets whose result is not yet written.
- **Privacy.** The page is for the owner. Agents can list denials read-only (`chaos denials --json`) because
  that is useful for self-correction, and they see the same redacted text.

## Acting on a denial: human only

Each row offers explicit options. Each option shows its exact effect before confirmation.

| Option | Effect | Default |
| --- | --- | --- |
| **Send to pane** | One click, no confirmation: pastes `Approved by the owner: <exact command or action>` into that pane's composer (paste, no Enter) and focuses the pane. The person reads it and presses Enter there. Nothing runs from the board. | available |
| **Copy** | Copies the exact command (Bash) or action description to the clipboard, so it can be run by hand. | available |
| **Allow rule** | Shows the narrowest permission rule that allows exactly this call (for example `Bash(<the exact command>)`, never a wildcard), the target file (project `.claude/settings.local.json` or user settings), and a diff of that file. **Proposed default:** copy the rule, and the person adds it themselves (or via `/permissions`). **Opt-in:** the board writes that one rule (with a backup) only if the setting `denials.allow_rule_writes` is on. That setting is off by default and can only be changed from the UI. | copy only |

Hard rules:

1. **Human only, enforced.** Approving is a UI action with actor `ui` and role `owner`, from the
   browser on the same machine. There is no CLI or agent path: no `denials.approve` op is registered, so
   `call()` can't reach it. The parity test lists this as an explicit exemption, with the reason "a
   person approves their own agents' denied actions; agents must not approve themselves".
   `chaos denials` is read-only.
2. **Bulk send.** Rows have checkboxes. "Send N" pastes each selected call into its own pane at once
   (paste, no Enter); rows without a live pane are skipped and counted. There are no batches and no
   per-batch confirmation: the person still presses Enter in each pane, which is the approval. The
   allow-rule option is never bulk-applied: each rule is shown and confirmed on its own.
3. **Never offered.** Changing the permission mode, turning off the classifier or hooks, wildcard or
   prefix rules (`Bash(*)`, `Bash(git push:*)`), and rules for tools other than the denied one.
4. **High risk.** Merges, pushes, deletes (`rm`, `git branch -D`, `DROP`), anything touching credentials
   (the secrets value-shape check, keychains, `.env*`, auth files), and publishing (`npm publish`,
   `unpublish`, releases) are flagged with a red label on the row. Sending one takes no extra
   click (the person reads the pasted text before pressing Enter); copying one, or its allow rule, still
   asks to confirm the risk by name. An allow rule for a high-risk item is copy only, even when rule
   writes are on.
5. **Logging.** Every action logs an event with what was approved (the redacted command), the option
   (send, copy or rule), the target pane or settings file, and the actor.

## Page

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
  sent, copied, rule copied, rule written, dismissed) · options.
- Filters: pane, tool, risk, time window, state. Group by pane. "Dismiss" hides a row (logged).
- Layout: the same responsive and zoom rules as other pages, with tables becoming cards at narrow
  widths and diffs scrolling inside their own box.

## Ops

| Op | CLI | Notes |
| --- | --- | --- |
| `denials.list` | `chaos denials [--pane --tool --since --risk] --json` | read-only |
| `denials.show` | `chaos denials show <id> --json` | read-only |
| `denials.dismiss` | UI only | exempt, like approve |
| approve (send, copy, rule) | UI only | exempt; human only |

The human-only actions are `POST /api/denials/{send,copy,rule,dismiss}`, one id per call. Each refuses with
403 any request that is not from the board page in a browser (gate.ts: the page's per-process token plus the
browser's `Sec-Fetch-Site: same-origin`; any `x-chaos-actor` other than `ui` is refused). A high-risk row
also needs its risk confirmed by name (`confirm_risk`). `denials.allow_rule_writes` is a UI-only setting:
`settings set` from the CLI or MCP, import and reset-all leave it alone. A request to `/api/op` from a shell
carries no token, so it can't change it either.

## Tests

- Synthetic transcripts covering all three denial kinds, an Edit diff, a Write, a retried-then-succeeded
  call and identical retries. Assert the parsed rows are right and contain no other message text.
- Redaction of tokens in commands. High-risk classification for merges, pushes, deletes, credentials and
  publishing.
- No CLI path to approve. The parity exemption is documented. An agent actor calling the approve endpoint gets 403.
- Rule proposal is exact (no wildcards). With rule writes off, nothing is written. With them on, exactly
  one rule is added, a backup is made, and the diff shown matches the write.
- Send is one click with no confirmation; bulk "Send N" pastes each selected row into its own pane and skips rows without a live pane. There is no batch setting.
- Responsive: no overflow at 360 px and 200% zoom.

## Decisions (approved by the owner)

- Reading the denied tool-call inputs from transcripts, redacted (above).
- Allow rules are copy only by default. Board writes sit behind `denials.allow_rule_writes` (off by
  default, changeable only from the UI). High-risk items are always copy only.
