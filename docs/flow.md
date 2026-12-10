# Item links and the flow view (design)

Status: proposal, not built. Asked by the owner on 2026-12-10: link items to each other so the
order of work is visible, and let the owner lay out that order on a canvas (n8n-style) so agents
work through it in that order.

Fixed principles this design keeps: all state in SQLite; the CLI is the agent surface (no MCP); each
op goes in the registry, with CLI parity and tests; no hard-coded deployment choices (they go in
Settings); agents never clear needs-you; tags group work and tables are kinds of work.

## 1. Links

### Kinds

| Kind | Stored as | Meaning | CLI aliases |
| --- | --- | --- | --- |
| `blocks` | `src` blocks `dst` | `dst` can't start until `src` is done | `blocked_by` (swaps ends) |
| `parent` | `src` is the parent of `dst` | `dst` is a subtask of `src` | `child` (swaps ends) |
| `relates` | `min(a,b)` → `max(a,b)` | context only, no effect on order | |
| `duplicates` | `src` duplicates `dst` | `src` is the same work as `dst` | |
| `handoff_of` | `src` is the handoff copy of `dst` | written only by `chaos handoff` (docs/multi-device.md) | |

Each pair is stored in one direction only. The aliases swap the ends before storing, so
`chaos link add 7 blocked_by 3` and `chaos link add 3 blocks 7` write the same row.

### Storage

```sql
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY,
  src INTEGER NOT NULL REFERENCES items(id),
  dst INTEGER NOT NULL REFERENCES items(id),
  kind TEXT NOT NULL,                      -- blocks | parent | relates | duplicates | handoff_of
  state TEXT NOT NULL DEFAULT 'active',    -- active | proposed
  actor TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (src, dst, kind), CHECK (src != dst)
);
CREATE INDEX IF NOT EXISTS links_dst ON links (dst, kind);
```

Every add, remove and accept also writes an `events` row on both items, so `chaos history` shows it.

### Rules

- **No cycles.** Adding a `blocks` or `parent` link fails with `conflict` if it would close a loop in
  the graph of `blocks` ∪ `parent` edges. Both kinds count because a child inherits its parent's
  blockers (see "Ready"). The check is a recursive CTE from `dst` looking for `src`. The error's
  `fix` names the path, for example `#3 → #7 → #3`.
- **Cross-table links are allowed.** A link ignores tables. A Work item can wait on a Backlog item;
  the canvas shows that.
- **Done.** When a blocker is marked done, each item it blocks gets an event `unblocked by #n`, and
  any item now ready shows up in `chaos next`. Reopening the blocker makes those items blocked again.
  If one of them is already running, it is not stopped; the board adds a note to it
  (`blocker #n reopened`).
- **Park.** An open item in a parked table still blocks its dependents. The blocked item shows
  `held by #n (parked)`, so the reason is visible.
- **Gone/deleted.** When an item goes (`status = 'gone'`), its links are deleted with an event on
  each item at the other end. A deleted blocker never counts as done.
- **Duplicates.** `chaos next` never returns the `src` of a `duplicates` link. Closing it is the
  owner's call, as with any item.
- **Who can add links.**
  - The owner and the master: any link, with state `active`.
  - An agent:
    - `relates`: `active`.
    - `blocks`, `parent` or `duplicates` between two items its own pane owns: `active`.
    - Any other link: `proposed`. A proposed link has no effect on order. It appears in
      `chaos needs` and on the canvas as a dashed edge, and the owner accepts or rejects it.
  - Agents must pass `--reason` on every link write.

### Ops

| Command | | What it does |
| --- | --- | --- |
| `chaos link add <a> <kind> <b> [--reason]` | write | Add a link. Aliases `blocked_by` and `child` swap the ends. |
| `chaos link rm <a> <kind> <b> [--reason]` (or `chaos link rm --id N`) | write | Remove a link. Agents may remove only links they added that are still proposed. |
| `chaos link accept <id> [--reject --reason]` | write | Owner or master only: make a proposed link active, or delete it. |
| `chaos graph [id] [--tag --table --depth --json]` | read | Nodes (items with run state) and edges around an item, or for a tag or table. This is the canvas's data source. |

`chaos show <id>` gains a `links` block with incoming and outgoing links. The board drawer gains a
**Links** section: a list grouped by kind, an add row (kind select plus item search), and a remove
button on each link.

## 2. Ready, next and claim

### Ready

An item is **ready** when all of these are true:

- `status = 'open'`, `needs_you = 0`, and its table is not parked and is not Inbox;
- every active `blocks` source, of the item itself and of each of its ancestors through `parent`, is
  `done`;
- it has no open children. A parent is the "integrate and finish" step, so it becomes ready once its
  subtasks are done;
- it is not the `src` of a `duplicates` link;
- it has no live claim (see below).

`ready` is computed, not stored. `deriveRunStates` gains one state: an item that would be `queued` or
`unowned` but has an undone blocker becomes **`held`**. This is a separate state from `blocked`,
which today means "the owner pane is waiting for input", and the board needs to tell the two apart. It is
named `held`, not `waiting`, because `waiting` is already a pane state (a session waiting for input,
`pstate:waiting`, listed on the Needs You page).

### `chaos next`

```sh
chaos next [--pane X] [--tag T] [--table N] [--claim] [--limit 1] --json
```

It returns ready items in the owner's order: pinned first, then table rank, then position in the
table (the manual order). `--pane X` keeps items owned by X, plus unowned items in X's table or
sharing one of X's topic tags. `--claim` picks and claims the first item in a single transaction,
so two agents calling it at once never get the same item. Agents should use `--claim`.

Positions are unique within a table, so agent priority (P0-P3) breaks ties only when the owner asks
for it with `--sort priority`, which ranks by priority first and manual order second. **Open question
for the owner:** is that what "priority as tie-break" was meant to cover, or should priority outrank
manual order across tables?

### Claim with a lease

Today `claimed_by` has no expiry. Two columns are added: `claim_at` and `lease_until`.

- `chaos claim <id>` (and `next --claim`) sets `lease_until = now + flow.lease_s` (default 900 s).
  If another pane holds a live lease, it fails with `conflict`, naming that pane.
- **Heartbeat, with no extra call.** The lease is renewed by any write the claiming pane makes to
  the item, and by the existing pane sync whenever that pane's state is `moving`. An idle pane's
  lease runs out on its own.
- **Release.** A claim is released by `chaos item done`, `chaos claim --release`, a handoff, the
  pane being `exited`, or the lease expiring. Each release logs an event that names the cause
  (`claim expired (pane idle 15m)`).
- All of this lives in SQLite with `BEGIN IMMEDIATE`, so the single writer makes claims atomic.
  No process memory is involved.

## 3. Flow canvas (`/flow`, key `g w`)

- **Scope.** One canvas shows one tag or one table (`/flow?tag=roadmap`). A scope is required for
  boards over `flow.max_nodes` nodes (default 150). The scope picker lists tags by open-item count.
  Items outside the scope that are linked to items inside it show as small grey "ghost" nodes, so
  edges never point at nothing.
- **Node.** Shows the title, the first line of the brief, tag pills, a state colour (run state, plus
  `held` and the run states in section 5), the owner pane and device, and an Open button. The
  colours are theme tokens.
- **Edges.**
  - Drawing: drag from a node's right-hand handle onto another node. A small menu picks the kind
    (default `blocks`).
  - Look: `blocks` is a solid arrow, `parent` is a thick line, `relates` and `duplicates` are dotted,
    and proposed links are dashed.
  - Removing: click an edge, then press Delete, or use its ✕.
- **Layout.**
  - The default is a layered left-to-right layout: longest-path layers, then barycenter ordering
    within each layer. It is a pure function, about 150 lines, so the board takes on no new
    dependency, and its unit tests are cheap.
  - If it isn't good enough, vendor `@dagrejs/dagre` at a pinned version into `public/vendor/` with a
    checksum test. No CDN at runtime, because the board must work offline on the host.
  - Manual positions: dragging a node saves its position:

    ```sql
    CREATE TABLE IF NOT EXISTS flow_pos (scope TEXT NOT NULL, item_id INTEGER NOT NULL, x REAL, y REAL,
      PRIMARY KEY (scope, item_id));
    ```

    Positions are kept per scope, so an item can sit in different places on different canvases.
    "Re-layout" clears the scope's positions. Op: `chaos flow pos <scope> --json '[{"id","x","y"}]'`.
- **Zoom and pan.** Mouse wheel, pinch, and drag on empty space. The whole graph is one transformed
  layer, with HTML nodes and SVG edges.
- **Keyboard.**

  | Key | Action |
  | --- | --- |
  | arrows | Move the selection along edges, or to the nearest node. |
  | `l` | Link mode: pick a target with the arrows, Enter adds `blocks`, Tab cycles the kind. |
  | `x` or Delete | Remove the selected edge. |
  | Enter | Open the item drawer. |
  | `o` | Open the item's pane. |
  | `f` | Fit the graph to the screen. |
  | `+` and `-` | Zoom in and out. |
  | `r` | Re-layout. |

  All keys go in keymap.js, so they show in `?` and in Settings.
- **Narrow screens (< 720 px).** A list of the same scope in topological order, with layers as
  sections and `after #3, #5` under each row. Links are edited in the drawer. There is no canvas
  on phones.
- **Tests.** The layout is unit tested (no overlaps, edges point left to right, it is stable for the
  same input). `keys-e2e` covers link mode and edge delete. `responsive-check` covers 360-1440 px.
  The parity test covers the new ops.

## 4. Running a flow

### Model

```sql
CREATE TABLE IF NOT EXISTS flow_runs (
  id INTEGER PRIMARY KEY, scope TEXT NOT NULL,             -- tag:x or table:y
  state TEXT NOT NULL,                                     -- running | paused | stopped | done
  concurrency INTEGER NOT NULL, budget INTEGER NOT NULL,   -- weighted tokens, as on Stats
  started_by TEXT NOT NULL, reason TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS flow_run_items (
  run_id INTEGER NOT NULL, item_id INTEGER NOT NULL,
  state TEXT NOT NULL,          -- queued | dispatched | running | done | failed | held | skipped
  pane TEXT, device TEXT, agent TEXT, dispatched_at INTEGER, finished_at INTEGER, cause TEXT,
  PRIMARY KEY (run_id, item_id)
);
CREATE TABLE IF NOT EXISTS item_exec (       -- per-item "how to run me", set on the canvas or CLI
  item_id INTEGER PRIMARY KEY, agent TEXT NOT NULL DEFAULT 'claude',   -- claude | codex
  device TEXT NOT NULL DEFAULT '', pane TEXT NOT NULL DEFAULT ''       -- '' = fresh session on default device
);
```

### Dispatcher

`flowTick(db)` is an idempotent function called from the existing pane-sync loop. It keeps no
in-memory state. For each `running` run:

1. Reconcile each in-flight node:
   - the item is done → `done`;
   - the item has `needs_you`, or the pane is `exited` or `limited` without the item being done, or
     its lease has expired → `failed`, with a cause.
2. Each `failed` node marks every downstream node `held`, which means it won't be dispatched. Other,
   independent branches go on. The run raises one needs-you item: `Flow tag:x: #n failed (cause)`,
   with Open, Retry and Skip.
3. While the in-flight count is below `concurrency` and the budget isn't used up, it takes
   `chaos next --tag x` (ready, in the owner's order) and dispatches it:
   - The item's `item_exec` row picks the agent, device and pane.
   - An existing pane gets the item prompt pasted and submitted through the existing send-to-pane
     path. Otherwise a fresh session starts through the launcher path: `devices.<name>.launch` from
     docs/multi-device.md, or a local cmux launcher on this device. The brief is the item's
     `chaos prompt` text.
   - The dispatched session claims the item with its first `chaos next --claim`, or the dispatcher
     claims it for the new pane.
4. When no node is queued or in flight, the run goes to `done`.

Every dispatch, reconcile and hold is logged with actor `flow:<run id>` and reason
`run #r started by <actor>: "<reason>"`.

### Guardrails

- **Never starts by itself.** Only the owner or the master can call `flow.run`; agents get
  `forbidden`. In the CLI, `chaos flow run tag:x` is a dry run that prints the plan (order, targets,
  expected cost). Only `--confirm` starts it. The UI's Run button shows the same plan in a confirm
  sheet.
- **Caps from Settings.**

  | Setting | Default | Meaning |
  | --- | --- | --- |
  | `flow.concurrency` | 1 | Default number of nodes in flight; the run can lower it. |
  | `flow.concurrency_max` | 2 | Hard cap. |
  | `flow.budget` | | Weighted tokens per run. |
  | `flow.max_items` | 10 | Nodes dispatched per run. |
  | `flow.lease_s` | 900 | Claim lease length. |
  | `flow.launcher` | | Command template for a fresh local session. Not hard-coded. |

- **Budget.** Spend is the Stats per-item weighted tokens for the run's items since `started_at`.
  At 100 %, the run pauses and raises needs-you. Nothing is killed.
- **Expected cost.** The plan shows the p50-p90 weighted tokens per done item from Stats history
  (last 30 days, the same kind and tag where there is enough data), times the number of nodes.
- **Pause, resume, stop.**
  - Pause: no new dispatches; in-flight nodes go on.
  - Stop: pause, release the claims of queued nodes, and list the in-flight panes with Open
    buttons. Sessions are never killed automatically.
  - Ops: `chaos flow pause|resume|stop <run>`.
- **One run per scope at a time.** A second run on the same scope fails with `conflict`. An item
  can be in only one running run.
- **Cost.** Starting sessions spends the owner's Claude or Codex quota, which is why the defaults
  are 1 and 2 and nothing ever starts by itself.

### Ops

| Command | | What it does |
| --- | --- | --- |
| `chaos flow plan <scope>` | read | Order, targets and expected cost. Same as `flow run` without `--confirm`. |
| `chaos flow run <scope> [--concurrency --budget --max-items --confirm --reason]` | write | Start a run. Owner or master only. |
| `chaos flow pause\|resume\|stop <run> [--reason]` | write | Change a run's state. Owner or master only. |
| `chaos flow status [run] --json` | read | Runs and their node states. |
| `chaos flow retry\|skip <run> <item> [--reason]` | write | Owner or master: re-queue a failed node, or skip it and release its downstream. |
| `chaos flow exec <item> [--agent --device --pane]` | write | Set how an item runs. |

## 5. Run state on the canvas

The node colour comes from `flow_run_items.state` while a run is active, and from `run_state`
otherwise:

| State | Colour token |
| --- | --- |
| queued | `--muted` |
| dispatched, running | `--accent`, pulsing |
| done | `--ok` |
| failed | `--danger` |
| held (a run node held by a failed upstream, or an item held by an undone blocker) | `--warn`, hatched |

Each node shows its pane, its device, the last event line (`chaos events`) and Open. Updates come
from the same server-sent event stream as the board (docs/layout.md). The run header shows the
state, in-flight count over concurrency, budget used over budget, and Pause, Resume and Stop.

## 6. Agent protocol (goes in AGENTS.md)

```sh
chaos next --pane "$OM_PANE" --claim --json       # take the next ready item in the owner's order
chaos item note <id> "what I'm doing / blocked on" --json
chaos item done <id> "<merged PR, run id, file>" --json   # releases the claim; downstream becomes ready
chaos needs --json                                # what the owner still has to decide
```

- **Work one item at a time.** Don't claim a second item until the first is done or released.
- **A missing dependency.** If the work needs something that isn't done:
  1. Propose the link: `chaos link add <dep> blocks <mine> --reason "needs X first: …"`. It is stored
     as proposed.
  2. Note the item.
  3. Release the claim.
  4. Take the next item.

  Don't re-rank or move items to work around the dependency. The owner accepts or rejects the link.
- **Hard rules still apply.** Never clear needs-you. Never add a needs-you flag to dodge a blocker.
  A `forbidden` from `flow.*` means "ask the owner", not "retry".

## 7. Build plan (each step ships on its own)

| Step | Ships | Tests |
| --- | --- | --- |
| a | `links` table, `link add/rm/accept`, `graph`, a `links` block in `show`, the drawer Links section, events on both ends | cycle refusal (blocks, parent, mixed); aliases store one row; gone item drops links; agent → proposed; parity |
| b | `held` run state, `next` (with `--claim`), claim lease columns and expiry, settings `flow.lease_s` | ready via inherited blockers and open children; two concurrent `next --claim` get two items; lease expires on an idle pane; release causes logged |
| c | `/flow` read-only: scope picker, layout, zoom and pan, ghost nodes, narrow list view | layout unit tests; responsive 360-1440 px; keys `f + - r` and arrows |
| d | Canvas editing: drag-to-link, kind menu, delete edge, saved positions (`flow_pos`, `flow pos`), link mode keys | keys-e2e for link mode and delete; positions survive reload; proposed edges dashed, with accept/reject |
| e | `flow_runs`, `flow_run_items`, `item_exec`, `flowTick`, `flow plan/run/pause/resume/stop/retry/skip/exec`, run header, live node states | tick idempotent (run it twice, same result); failure holds downstream only; budget pauses; agents get `forbidden`; no dispatch without `--confirm`; one run per scope |

Step e depends on a launcher. A local `flow.launcher` (cmux new pane plus `claude` with the brief)
is enough for a single device. Cross-device dispatch waits for the handoff and launcher work in
docs/multi-device.md.

## Build notes

- **`held` everywhere a status is listed.** Besides `deriveRunStates`, the new state goes in the STATUS
  legend (icon and label; a test requires both), the Board's status chips (`is:held`, filtered in
  `search-core.js`), and `test/status.test.ts`. Its icon must differ from the item icons (▶ ⏸ ⛔ ⚠ ○ ✓)
  and the pane icons (↻ ⏳ ⏯ ✕ ⌛).
- **Stateless server.** No in-memory scheduler. `flowTick` runs from the pane sync, the importer or an
  op (such as `next --claim`), never from a timer that holds state. Leases live in columns.
- **Claim leases.** `itemClaim` also runs from the importer's pane sync (role `import`). The conflict
  check must let that role renew its own lease.
- **Settings.** `flow.*` go in the `settings.ts` schema; any owner-only toggle is `uiOnly`.
- **Parity.** Every canvas control carries a `data-op` naming a registry op (drag-to-link is
  `link.add`); display-only controls go in `test/ui-only.ts` with a reason.
- **AGENTS.md.** The op table is generated (`chaos docs`), so the agent protocol prose goes in the
  static part above it.

## Questions for the owner

1. Priority: should it only break ties, with manual order across tables winning (as designed here),
   or outrank manual order?
2. Should agents' `blocks` links between items they don't own be proposed (as here), or active
   straight away with an event?
3. On failure, should the run hold only the downstream nodes (as here), or stop the whole run?
4. Layout: start with the in-house layered layout (as here), or vendor dagre from day one?
5. Are the defaults right: concurrency 1 (max 2), at most 10 items per run, 15 min lease?
