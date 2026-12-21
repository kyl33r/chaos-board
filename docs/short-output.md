# Short output

The board's commands answer in JSON by default. To read state without a JSON dump, use the compact modes
below. They print plain text, and they print no game lines. The default outputs don't change.

Items are written `#n`. Merge requests and pull requests are written `!n`.

## One line per item

```
board item show 165 --short          # also: board show 165 --short
board mine --short
board focus --tag demo6 --short
```

Each line has this shape:

```
#165 queued arena-events | Real-feed arena migration (demo 6) | needs: … | !512
```

The parts are, in order:

1. The id, the state and the owner. The state is the run state of an open item (running, queued, blocked,
   needs, unowned, parked), else its status. The owner is the pane that claimed the item, else its owner
   pane, else `-`.
2. The title, clipped to 60 characters.
3. `needs:` and the one-line ask. This part appears only on a needs-you item.
4. `!n`. This part appears only when the item's link is a merge or pull request.

In `board mine --short`, a pane waiting on the owner is a line of its own: `pane <name> waiting | …`.

## The ids only

`--ids` prints the item ids as a comma list, for scripts. It works on `focus`, `mine`, `show` and `goal`:

```
for id in $(board focus --tag demo6 --ids | tr , ' '); do board brief "$id"; done
```

## One item: board brief

`board brief <id>` prints one screen about one item:

```
#165 Real-feed arena migration (demo 6)
state queued · owner arena-events · table Work · phase demo6-p2
blocked by: #207
last report: 2h ago arena-events: …
needs you: …
MRs: !512 !530
runs: 1 open
goals: #194 Demo 6 P2: free prep in parallel
waiting on you: 21 items in 7 panes (board brief lists them by pane)
```

- The phase is the item's `<tag>-p<N>` tag.
- **Blocked by** lists the item ids that the item's note or its latest report name after "blocked by",
  "blocked on", "waiting on", "waiting for", "waits on", "depends on" or "after". The board has no
  dependency field.
- **MRs** come from the item's link, its reports' links and any merge or pull request URL in its note or
  reports.
- **Runs** come from the run record (docs/runs.md).
- A line with nothing to say is left out. "last report" and "runs" always appear.

`--json` gives the same facts as fields.

## Who is waiting on whom: board brief

`board brief` with no id lists every open needs-you item, grouped by the pane it waits in (the pane that
claimed it, else its owner pane), each with the exact line to type. The owner can clear a whole pane in one
visit. The busiest pane comes first, and items with no pane come last. The machines and the perms review
line follow.

```
waiting on you: 5 items, by pane
  arena-events (2):
    #217 merge 546   then   merge 545
    #172 go demo 6 real set only, cap $200, subscription logins, 6 workers
  release (2):
    #216 unlock the publish keychain on the build machine
    #218 merge 2991 and 2992, then publish 5.88.0
  no pane (1):
    #173 give the exact top-model ids
```

The Focus page shows the same list at the top, and `board goals --json` carries it as `waiting`. An item
leaves the list once it is done or dismissed.

## One goal: board goal

`board goal <id> --short` counts a goal's steps per phase and lists the open ones:

```
#194 Demo 6 P2: free prep in parallel · 2/20 done
now: 15 open of 22 · needs you 2 (release 2) · 0 runs in flight
demo6-p2: 2/20 done · open #165 #166 #175 …
```

The `now:` line is worked out on every read, so it never goes stale the way a note does. It counts the open
steps, the needs-you ones by pane, and the runs in flight (docs/runs.md). For an umbrella goal, it also
counts the items of the goal's phases. An umbrella goal is one with a tag but no phase tag of its own; its
phases' items are those tagged `<its tag>-p<N>`, whether or not they are linked. So #164 (tagged `demo6`)
counts every `demo6-p1` to `demo6-p6` item. The Focus page shows the same line on each open goal, and the
JSON has it as `goal.summary`.

Steps with no phase tag are counted under `no phase`. `--ids` prints the open step ids. Without either
flag, `board goal <id>` answers in JSON.

## Tests

`test/brief.test.ts` covers each mode through the real CLI on a throwaway board. It also checks that the
default outputs of focus, mine and show are unchanged.
