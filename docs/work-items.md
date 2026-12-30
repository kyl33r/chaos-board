# Work items: one primitive, pages as policies (design)

Status: approved by the owner on 2026-12-11 with the proposed answers to the open questions (pane-wait rows
are stored; the old `denials` table stays read-only until `--finalize`; Done on a permission pastes nothing).
Steps 1 and 2 are built (`lifecycle.ts`, `sources.ts`); steps 3-5 follow. Asked for by the owner on 2026-12-11. It replaces today's separate row
families (items, denied calls, synthesized pane-wait rows) with one entity that every page, the CLI and
the agents share, so an action like Done exists on every kind instead of only some.

## Why

Today the board has three row families, each with its own table, lifecycle and page code:

| Family | Stored in | Lifecycle | Gap the owner hit |
| --- | --- | --- | --- |
| Board items (tasks, decisions, imported prompts, PRs) | `items` | open → done / gone | none |
| Denied tool calls | `denials` | new → sent / copied / dismissed / closed / resolved / stale | can be dismissed but not marked done |
| Panes waiting for input | nowhere (built on each request in `needs.ts`) | none | can't be dismissed, done or trashed |

Approvals (`approvals`), reports (`item_reports`), queued submissions (`queued_submissions`) and the event
log (`events`) each hang off one family. The action registry (`actions.ts`) already works across all
three through `RowRef`, but every guard still branches on the row family.

## The model

### `WorkItem`, one entity

```ts
interface WorkItem {
  id: number;                 // existing item ids are kept
  kind: Kind;                 // from the kind registry (below)
  source: string;             // the adapter that owns it: "board", "needs.d", "prs", "denials", "pane-wait", "agent", …
  external_key: string | null;// unique per source; adapters upsert on (source, external_key)
  title: string;
  ask: string;                // the headline: what approving it means (≤ 80 chars shown)
  brief: string;              // today's note / meta
  payload: object;            // typed per kind (below), JSON in the row
  owner_session: string | null; // the Claude session working on it (the pane is resolved live)
  target_session: string | null;// where its approvals and replies go (its owner, else the master)
  table_id: number;
  tags: string[];
  priority: number | null;
  needs_you: boolean;
  state: "open" | "claimed" | "done" | "dismissed" | "superseded";
  archived_at, trashed_at, snoozed_until: number | null; // orthogonal flags, all restorable
  revision: number;           // bumps when the ask changes; decisions bind to it
  created_at, updated_at: number;
}
```

### Kinds (a registry, like the action and filter registries)

| Kind | Today | Payload | Auto-resolve rule (its adapter) |
| --- | --- | --- | --- |
| `task` | items (kind task / run / idea) | none | none |
| `decision` | needs-you items | `{ options?: string[] }` | none |
| `pr` | items from the PR cache | `{ repo, ref, state, pipeline }` | done when merged, gone when closed |
| `prompt` | items from needs.d | `{ file, line }` | done when the needs.d line is removed |
| `permission` | `denials` rows | `{ tool, command, description, path, diff, args, redacted, risk, hash, shape, cwd, count, kind_of_denial, reason, succeeded_later, first_at, last_at, session_id }` | done (handled) when a same-shape call succeeds; dismissed when its session ends; archived after `denials.stale_after_hours` |
| `pane-wait` | built per request in `needs.ts` | `{ waiting_for }` | done when the pane leaves the waiting state |

A kind declares its payload type, its Row parts (below), which actions apply, and its auto-resolve rule.
New kinds (for example `schedule-failed` or `notification`) register here and get every shared feature.

### One lifecycle

```
open ──claim──▶ claimed ──done──▶ done
  │                │
  ├── dismiss ─────┴──▶ dismissed
  └── supersede ──────▶ superseded (→ the new item, linked)
flags at any state: archived · trashed · snoozed · needs_you
```

- **Done and Dismiss exist on every kind.** For a permission, done means "handled"; for a pane-wait,
  "answered".
- Reopen moves done, dismissed or superseded back to open. Restore clears archived or trashed.
- The hard rules stay: an agent can't clear `needs_you` or mark a needs-you item done (owner or master
  only); agents may archive or restore their own items only.

### Events, one append-only ledger

`item_events (id, item_id, at, actor, session, kind, data JSON)`. Kinds: `created`, `edited`
(field diff), `claimed`, `report`, `approved`, `declined`, `submitted` (text, target, delivery),
`queued`, `delivered`, `superseded` (old and new ask, diff, reason), `done`, `dismissed`, `archived`,
`trashed`, `restored`, `auto` (an adapter's resolve, with its rule). Never edited.

- Approvals, reports, supersedes and queued submissions become event kinds. Their current tables
  migrate into this ledger. The approval-state questions ("pending?", "stalled?") are queries over it.
- The current `events` table (board-wide history: tables, tags, settings) stays for non-item events.
- Notifications stay their own feed and reference items; "promote to item" creates a `task`.

## Sources are adapters

```ts
interface SourceAdapter {
  source: string;                    // "needs.d", "prs", "denials", "pane-wait", …
  kinds: Kind[];
  sync(db, now): Upsert[];           // what it sees now, keyed by external_key
  resolve?(db, item, now): Resolution | null; // its auto-resolve rule
}
```

- One `upsertItems(source, rows)` writes them: insert new keys, update existing ones, and never overwrite
  a field a person or agent edited (the `imp_*` rule, generalized to `payload` and every text field).
  Upsert is idempotent: the same input twice changes nothing.
- Adapters: the needs.d importer, the PR cache, the denials scanner, the pane-wait detector (pane sync),
  agents through `chaos item add`, and the approvals path (an approval on a pane with no item creates a
  `decision` so the agent has an id to report against).
- The denials scanner keeps its incremental transcript scan. It only changes where rows land.

## Pages are policies

```ts
interface ViewPolicy {
  name: string;                      // "board", "needs", "approvals", "trash", …
  base: FilterState;                 // kinds, states, flags (in the shared filter's model)
  groupBy: "table" | "tag" | "kind" | "pane" | null;
  sort: SortKey;
  split?: { by: "kind"; columns: Kind[][] };  // Approvals: [permission] vs the rest
  parts: RowPart[];                  // which Row parts this page shows
  bulk: ActionId[];                  // the selection bar's actions
}
```

| Page | Base | Group | Split | Bulk |
| --- | --- | --- | --- | --- |
| Board | kinds task, decision, pr, prompt; state open or claimed | table | – | done, archive, move, tag |
| Approvals | `needs_you` or kind permission or pane-wait; state open | – | [permission] \| [the rest] | approve, continue, done, dismiss |
| Approvals | items with an approved or declined event | – | – | resend |
| Deleted (a collapsed section at the bottom of Board and Approvals, not a page) | trashed | – | – | restore |

- One `view(name, filter)` function answers every page and the CLI (`chaos view needs --json`). Pages hold
  no queries of their own. The shared filter applies on top of the base.
- The Row renders parts from the kind registry (a permission's command block, a PR's state pills, a
  pane-wait's pane chip) and the actions the registry allows for that kind and state.

## Goals: the Focus page (the owner, 2026-12-11)

"A list of major items, and how each item completed contributes towards them: one major ask, and the steps
taken until we get there."

- A goal is an item of kind `goal`. `goal_links (goal_id, item_id, contributes)` joins items to goals, many
  to many: one item can move several goals forward, each link with its own one-line `contributes`. It is one
  item, so its state (done, waiting, …) shows the same in every goal. Goals don't nest. Agents link their own
  items (`chaos goal link <goal> <item> --contributes "…"`, `chaos goal unlink`, AGENTS.md rule 8). The first
  version's single `parent_id` migrated into links on open.
- The Focus page (2, `/focus`) is the first `ViewPolicy` (`views.ts`, `VIEWS.focus`): base kind goal, state
  open or done. `chaos goals` and `GET /api/goals` answer it. Each goal shows its note and its steps as one
  numbered list in the goal's declared order (2026-12-30, the owner: "explicitly ordered so we know the order right
  now and how far along are we"): `goal_links.seq`, the order the steps were linked in, moved only by
  `chaos step move <goal> <step> <n>` (the owner's call, logged). Its progress reads along that order:
  "4 of 9 steps done · now: step 5 · then: step 6", a bar, and the current step by name (later steps don't count;
  dismissed steps leave the list). The steps before the current one fold under "steps 1–4 done", the current step
  (highlighted) and the two after it show, the rest fold under "N more"; every step keeps its number. Done steps
  carry the evidence and date from `item_events`. Your moves (docs/your-moves.md) head the page; each goal shows its
  own moves, and a step a move unblocks wears "your move #n".
- Steps are work items like any other: the same run state, status mark and filter facts as Board rows
  (filter adapter `steps` shares the Board's `itemFacts`), so the status pills count, filter and look the same
  on Board, Approvals and Focus. A page's policy only picks what is hidden by default (`hide`: the Board and
  Approvals hide done; Focus hides nothing). An item handed to a live pane (a ✓ or reply claims it) runs
  like any other, needs-you or not: running, queued or blocked with that pane.
- Goals are not Board rows. Hidden goals and steps (archived, deleted) leave the page.
- Two views (2026-12-18). **List**: one row per step (a step in several goals shows once), each with its
  owner, state, phase and needs-you chips, under one header per phase. A step's phase is its tag
  `<tag>-p<N>` for the filtered tag (`launch-p1` under `tag:launch`). P1 comes first and steps with no phase come last. A goal tagged
  `<tag>-p<N>` titles that phase's header, and a goal carrying the tag with no phase is the intro above the phases.
  Every phase starts open; a phase the owner folds stays folded while the page polls. **Cards**: one card per
  goal, as above. A tag filter opens List, no tag filter opens Cards, and `?view=list|cards` or the List and
  Cards buttons pick either. `scripts/focus-e2e.ts` checks it in a real browser.

## Closing a focus (the owner, 2026-12-22)

A focus is a tag on a goal. An umbrella tag such as `launch` takes in its phases (`launch-p1` to `launch-p6`). A
phase tag such as `launch-p5` takes in that phase alone. The focus is made of:

- its goals: the goals tagged with it;
- its items: items so tagged, and items linked to those goals.

Closing it never cascades silently. `focus-close.ts` owns the close.

**Preview.** `chaos focus close <tag>` prints a preview and changes nothing. Agents can run it too. The
preview lists each open item with its action already chosen. Each row also shows:

- whether the action is the **default** or **yours**;
- its age;
- what it blocks: the open items whose note or last report says they wait on it. When no item names it, the
  row shows its goal line instead.

Rows come in three groups: needs-you rows first, then rows grouped by owner pane, then rows with no owner.
The preview also names any runs on the focus's items. Done items stay done, as history. The default actions
are:

| Action | When it is the default | What apply does |
|---|---|---|
| carry | The item changed in the last 3 days, or has a run on it. | Moves it to the target focus: tags it with that focus's tag, links it to that focus's goal, and moves it to that goal's table. Its old tags stay, so a tag search still finds it. |
| park | The item is idle, or its title or ask starts with "Optional". | Moves it to the parked table. A needs-you flag is cleared, and the clear is recorded. |
| keep | The item also belongs to another open goal, by link or by that goal's tag. | Unlinks it from this focus only. |
| close | Never the default: only your choice. | Marks it done, with "closed with focus …" as the evidence. |

The target focus is the one `--to <tag>` names. Without `--to`, it is the top focus: the first open goal
with a focus tag, ordered by table rank, then pinned, then position. When there is no other focus, nothing
is carried. A needs-you item is never closed by default.

**Changing rows.** `--carry`, `--park`, `--close` and `--keep` take comma-separated ids and change those
rows. A changed row shows as yours. Every other row stays default, and no row is ever undecided.

**Apply.** `--apply` does everything in one transaction:

- it applies each row's action;
- it closes the focus's open goals;
- it appends a report to each moved item, so its owner pane sees what happened;
- it writes one row to `focus_closes`, recording each item's state before the close (status, table,
  needs-you flag, kind, tags and goal links).

A running run on an item blocks the apply, and the refusal names the run. A stale run is only a warning.

Only the owner applies a close: at a terminal, or from the Focus page with its **Close focus** button. There
the preview opens under the goal with each row's action preselected, and **Apply defaults** applies them in
one click. The button becomes "Apply (N yours)" once you change a row. An agent, the master pane and a
command that audit mode lets through are all refused. Audit mode classes `focus close` and `focus reopen` as
A7.

**After the close.** The focus's goals leave the Focus page. One line takes their place, such as "Launch
closed 2026-12-22: 37 done · 4 carried to Beta launch · …", with a Reopen button. When an item that was parked or
closed needs you again, the needs-you list marks it "from closed <focus>".

**Reopen.** `chaos focus reopen <tag>` (the owner only) puts each item back to its state before the close
and reopens the goals. An item that changed since the close, by any event logged after it, is left as it is
and named in the output.

### Agents and a close

An agent never applies a close. It previews one, and it asks the owner. Each command below runs the same way
from the CLI, from MCP, and from the page.

| Command | MCP tool | Who | What it does |
|---|---|---|---|
| `chaos focus close preview <tag> [--overrides 12=park,14=keep] [--to <tag>]` | `focus_close_preview` | anyone | Returns the same preview table and text as `chaos focus close <tag>`. Changes nothing. |
| `chaos focus close request <tag> --reason "…" [--overrides …] [--to <tag>]` | `focus_close_request` | anyone | Records a request with its preview frozen. |
| `chaos focus close <tag> --request <N> --apply` | `focus_close` | the owner only | Applies the request as it was asked. |
| `chaos focus close notices [<tag>]` | `focus_close_notices` | anyone | Reads the notices a close sent: a focus's notices, or, without a tag, the ones addressed to you. |
| `chaos focus close notify <tag>` | `focus_close_notify` | anyone | Sends any notices a close still owes. |

`--overrides` takes `id=action` pairs, or an object such as `{"12": "park"}` over MCP. The actions are carry,
park, close and keep. An override row shows as the caller's choice.

A request records:

- each row's action;
- the panes the close affects;
- the caller's name and reason.

The request shows as one row on Approvals, on the Focus page and in `chaos mine`. The row reads "Close
<focus>: N items, defaults pre-selected", followed by the caller's name and reason. **Apply defaults** applies
the request as asked, and **Review** opens its preview with the caller's rows marked. A new request for the same
focus replaces the old one, and any close of the focus answers the request.

The owner's apply refuses an out-of-date request. A request is out of date when:

- it is older than 24 hours;
- an item in it changed since it was made (any event other than a report);
- a row would act differently now;
- the target focus changed.

The refusal changes nothing. It names the reason and carries the fresh preview: `data.compact` in JSON, and
printed after the error at a terminal. On the page, the fresh preview opens for review.

### What a close tells the panes

After the owner applies a close, the board appends one report to each owning pane's lowest-numbered item in
the close. The report holds a table of that pane's items, one item per row:

```
To pane-a: focus "Launch" closed 2026-12-22 by cli:owner (asked by mcp:pane-c). Your 2 items:
item  title           action                   choice                          reopen line
#12   Live work       carry to Beta launch     default                         chaos focus reopen launch
#14   Idle follow-up  park                     caller's choice, owner applied  chaos focus reopen launch
```

The choice column reads "default", "owner's choice", or "caller's choice, owner applied".

The caller and the master get one summary instead. It carries the counts, the reopen line, and a table with
the pane, item, title, action and choice of every row. The summary goes in one report on the focus's goal.

A pane reads its notices in three places:

- `chaos mine`, under `notices`, for 14 days;
- the result of its next `chaos item report`, once;
- `chaos focus close notices`.

Each notice is kept as plain text and as markdown in `focus_close_notices`, one per pane per close. A rerun
(`chaos focus close notify <tag>`) sends only the missing notices, so a close made before notices existed can
be backfilled. A reopen sends the mirror notice: each row reads "restored to <table>" or "left as it is:
changed since the close", and its last column is the line that closes the focus again.

## Next 3 per focus (the owner, 2026-12-24)

Each focus shows the three things that most need the owner, one row each: the item, a one-line ask, and the
exact line to type or the button to press. Everything else in the focus folds under "N more (k blocking)",
which opens in place. `next.ts` owns it; the Approvals page's cards (Decide lane), the Board page's needs view and `chaos next`
all read the same `nextList`, so they agree.

**Focuses.** A focus is an open goal on a ranked table, named by its focus tag (the first tag that is not a
phase tag, as in "Closing a focus"), in board order: table rank, pinned, position. Goals that share a tag are
one focus. A needs row belongs to a focus when its item carries the tag (or a phase of it) or is a step of one
of its goals, when its pane is tagged with it (a pane waiting on the owner), or when it asks to close it. A row
in no focus goes under "No focus", last.

**Ranking** (`compareNeeds` in `needs-view.ts`, first wins):

1. A blocking alert, pinned whatever its rank: a red check (the `red-check` tag), a command an agent was refused
   (a `perm-ask:` item), an ops grant ask whose live grant ends within 24 h, or any row tagged `blocking`.
   A blocking row always takes a top-3 slot; with more than three, the top 3 is all alerts and the fold counts
   the blocking rest.
2. The most items waiting on it (open items whose note says "blocked by #id").
3. A line only the owner types (ask kind "type", or an owner-runs item), then a decision, then an FYI.
4. The oldest first.

Approvals uses the same function with steps 2 and 3 swapped: the ask kind before what waits on it. Nobody fills
in anything: an item with no priority ranks by what waits on it and its age.

**Full list.** "Full list →" opens the Board page's needs view, `/work/board?view=needs&focus=<tag>`, with the
filters in the URL: `state` (open, blocking, live, older), `kind` (any, type, decide, fyi), `owner` (any; me: a
line only the owner types; agents: the rest) and `sort` (rank; needs: the ask kind first; waits; age).

**Fold state** is this browser's: one localStorage key per focus (`chaos.next.open.<tag>`). The server keeps
none.

**Agents.** `chaos next [--focus F] [--n 3]` prints the same rows; `--n 0` prints every row, `--focus none` the
rows in no focus, and `--json` returns `{focuses: [{focus, title, goal, total, blocking, next: [{id, ask, line,
kind, owner_only, unblocks_n, pinned, age_s, why, …}], more, more_blocking}]}`.

```
$ chaos next --focus checkout
Checkout redesign: 6 need you, 1 blocking
  ! #12    Nightly build is red                                 decide on the board
  2 #3     Merge the payment form (3 wait)                      git merge --ff-only pay-form
  3 #4     Pick: one page or two steps? (1 wait)                decide on the board
  + 3 more (0 blocking): chaos next --focus checkout --n 0
```

## Focus groups and the jump palette (the owner, 2026-12-26)

The Focus page is readable at a glance: a few task groups (goals), each with the next things to do.

- **At most `focus.limit` groups** (default 5; `chaos focus limit N`), ranked: domain goals (key `domain:*`) first,
  then pinned goals (`chaos focus pin <goal>`), then goals with a blocking step, then the most items waiting on
  their steps, then the most recent. The rest fold under "N more groups"; "Full list →" is `?groups=all`.
- **Each group shows its next 3 steps**, ranked as Next 3 does (a blocking step pinned first, then what most
  waits on it, then the ask kind, then the oldest), and the rest under "N more".
- **One progress line**: "landing: 4 of 5 gate steps" when the goal has gate steps, else "4 of 5 done". A step's
  role in a goal is `goal_links.role`: a gate step, a plain step, or a later-phase step. Later steps are marked
  "later", never count toward the landing bar and never take a next-3 slot.
- **Small badges per step**, each a word with a tooltip: state, owner pane (or "nobody"), risk (the blocking
  reason, or an urgent P0/P1 priority) and age. They are badges, not filters.
- **Group pills**: a sticky row, one pill per shown group with its go-mode keys (`g 1` to `g 5`), short name,
  needs-you count and progress ("1/3"), plus "+N more" for the folded ones. A click scrolls to the group,
  flashes it and sets `#g-<id>` (shareable; a folded group opens). The current group's pill follows the scroll.
  On a narrow screen the pills are tabs.
- **Go mode** (`public/gomode.js`): press `g`, then one key. `1` to `5` jump to Focus group N; letters open a
  page (`g a` Approvals, `g g` Focus, `g b` Board, `g s` Schedules, `g r` Resources, `g j` Jobs, `g $` Spend,
  `g k` Secrets, `g m` Map, `g ,` Settings), an Approvals lane (`g d` Decide, `g v` Review, `g l` Ledger,
  `g G` Grants) and `g t` the tags manager. While the mode is on, a which-key hint lists every target by
  group (Groups, Pages, Approvals, Tools). Esc, a 1.5 s pause or an unknown key
  cancels; it never starts while you type in a field. Plain `1`-`9` still switch pages on every page. The keys
  are the keymap's "go" scope (`go.*`), so they are rebindable in Settings and may reuse a single key. A page
  offers its groups with `GoMode.register(page, () => [{ label, run }])`.
- **The jump palette** (Ctrl+J, the `jump.palette` key, rebindable; Cmd+J is the browser's Downloads): a fuzzy
  list of every target on the current page, then the other pages. A page declares its targets once:
  `Jump.register(page, () => [{ label, anchor, group, badge }])`; a page that declares none gets its headed
  sections. Focus registers its groups, their next steps and the folded groups.

Short verbs (ids or a few words of a title; each prints the next line to type; all take `--json`):

| Task | Before | After |
| --- | --- | --- |
| Goal with 2 gate steps and 1 later step | 7 commands (`item add --kind goal`, 3 × `item add`, 3 × `goal link`), no gate or later at all | `chaos goal add "Launch" --gate "run done" --gate "audit read" --later "policy compare"` |
| Mark a step done with evidence | `chaos item done 233 "evidence"` (id only, no hint) | `chaos step done "run done" "evidence"` (prints the landing and the next step) |
| Put a goal first | `chaos item pin 228` (its own table only) | `chaos focus pin "launch"` |
| Reorder groups | `item move`/`item top` per table | none needed: the rank is computed; pin to override |

## Row buttons (the owner, 2026-12-11)

Every work-item row has ✓, ✗ and the reply box:

- ✓ approves: its pane, or the master, hears `Approved: {what}` (approvals.submit_template). It replaced 🙏 LGTM
  and the Yes / No quick replies.
- ✗ deletes: nothing is sent to any pane; the item leaves every view and count (the trash flag), the top
  note offers Undo, and re-imports never bring it back. "Deleted (N)", collapsed at the bottom of the Board
  and Approvals, restores any of them.
- The reply box sends `Re {what}: {reply}` (replies.template).
- Both end with one track line (approvals.agent_footer): `— track: chaos item report {id} "<progress>" · board
  item done {id} "<evidence>"`, since panes in other repos never read this repo's AGENTS.md. Sending hands the
  item to that pane: the ledger records a `sent` event, the pane claims it (it shows as doing under that
  pane), any pane may report on it, and the session it was sent to may close it with evidence (needs-you
  items too). Every row (Board, Approvals, Focus steps) shows its latest report and its age.

## CLI

- `chaos items [--kind --state --source --needs-you --archived --trashed] [filter flags] --json`
- `chaos view <board|needs|approvals|trash> --json`: exactly what that page shows.
- Existing verbs keep working: `focus`, `needs`, `denials`, `mine` and `approvals` become thin views.
- New verbs: `item dismiss|archive|trash|restore|supersede`.

## Migration (reversible, with a dry run)

`chaos migrate work-items [--dry-run] [--revert]`, in one transaction:

1. Add the new columns to `items` (`kind` gains permission and pane-wait; `source` and `external_key`
   become the upsert key; `payload`, `owner_session`, `target_session`, `state`, `archived_at`,
   `trashed_at`, `snoozed_until`). Existing item ids and fields stay as they are.
2. **Denials → items** (kind permission): each `denials` row becomes one item. The payload is built from
   its columns, and its state maps as:
   - new → open, needs_you;
   - sent or copied → claimed;
   - dismissed → dismissed;
   - closed → dismissed (auto: session ended);
   - resolved → done (auto: succeeded later);
   - stale → archived.

   A `denial_id` in the payload keeps the link, and the old `denials` table is kept read-only until
   `--finalize`.
3. **Pane-wait** rows start being written by the pane sync. There's nothing to migrate.
4. `approvals`, `item_reports` and `queued_submissions` → `item_events`. The old tables are kept until
   `--finalize`.
5. `--dry-run` prints the counts it would write. On today's live data that's 119 items unchanged, and
   226 denials → 14 open, 2 claimed, 133 dismissed, 17 done and 60 archived permissions, plus 3 reports.
   It writes nothing.
6. `--revert` drops what step 1 added (and the migrated rows), and the old tables are untouched.
   `--finalize` drops the old tables once the owner is happy.

## Build steps (each ships alone, tests first)

1. **Built.** Kind registry, lifecycle table, `item_events`; Done, Dismiss, Archive, Trash and Restore on every
   current kind. (This also covers the queued "trash and restore" work.) Notes: `claimed` stays the
   `claimed_by` field on an open item, and the importers' `gone` stays a state until step 2 turns it into an
   adapter's auto-dismiss. Snooze lands with pane-waits in step 3. Every view reads the `live_items` SQL
   view (not archived, not trashed). `item_events` refuses UPDATE and DELETE with triggers.
2. **Built.** SourceAdapter with `upsertItems`; move the needs.d and PR importers onto it (`sources.ts`).
   The importers' old `gone` state became an adapter's dismissal (an `auto` event with its rule); such an
   item reopens when its row comes back, while a person's done or dismiss stays. The item `key` is the
   external key for now; step 3's migration adds `source` + `external_key` as the upsert key.
3. Migration with dry run and revert; the denials scanner writes permission items; the pane-wait adapter.
4. `ViewPolicy` plus `view()`; Board, Needs You, Approvals and the Deleted section become policies; `chaos items` and
   `chaos view`.
5. Approvals, reports and queued submissions on `item_events` (the ledger and watch work lands here),
   then supersede.

## Tests

- **Contract:** every page is a `ViewPolicy`, and no page module or API route queries `items`, `denials`
  or any source table directly (only `view()` and the item store).
- **Lifecycle:** a table-driven test of every (state, action) → state for every kind, including the
  needs-you hard rules.
- **Every kind** supports done, dismiss, archive, trash, restore and purge, and a hidden item leaves
  every view, count, badge and `chaos mine`.
- **Upsert** is idempotent, never overwrites an edited field, and never brings back a trashed or
  archived item.
- **Migration:** a dry run on a copy of a real database prints the counts above; migrate then revert
  leaves the database byte-identical in its old tables.

## Open questions for the owner

1. Pane-wait as stored items (proposed: yes, so they can be done, dismissed or snoozed), or kept
   computed?
2. Keep the old `denials` table read-only until `--finalize` (proposed), or migrate in place?
3. Should Done on a permission also paste anything to the pane? Proposed: no; Done only records that it
   was handled.
