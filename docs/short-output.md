# Short output

The board's commands answer in JSON by default. To read state without a JSON dump, use the compact modes
below. They print plain text, and they print no game lines. The default outputs don't change.

Items are written `#n`. Merge requests and pull requests are written `!n`.

## One line per item

```
board item show 12 --short           # also: board show 12 --short
board mine --short
board focus --tag launch --short
```

Each line has this shape:

```
#12 queued alpha | Ship the importer | needs: … | !7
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
for id in $(board focus --tag launch --ids | tr , ' '); do board brief "$id"; done
```

## One item: board brief

`board brief <id>` prints one screen about one item:

```
#12 Ship the importer
state queued · owner alpha · table Work · phase launch-p2
blocked by: #9
last report: 2h ago alpha: …
needs you: …
MRs: !7 !8
runs: 1 open
goals: #4 Launch P2: the importer
waiting on you: 5 items in 3 panes (board brief lists them by pane)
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
  alpha (2):
    #21 merge 41   then   merge 42
    #22 go: run the import on the full set, cap $50
  beta (2):
    #23 unlock the publish keychain on the build machine
    #24 merge 43 and 44, then publish 2.1.0
  no pane (1):
    #25 pick the model for the summaries
```

The Focus page shows the same list at the top, and `board goals --json` carries it as `waiting`. An item
leaves the list once it is done or dismissed.

## One goal: board goal

`board goal <id> --short` counts a goal's steps per phase and lists the open ones:

```
#4 Launch P2: the importer · 2/20 done
now: 15 open of 22 · needs you 2 (beta 2) · 0 runs in flight
launch-p2: 2/20 done · open #12 #13 #15 …
```

The `now:` line is worked out on every read, so it never goes stale the way a note does. It counts the open
steps, the needs-you ones by pane, and the runs in flight (docs/runs.md). For an umbrella goal, it also
counts the items of the goal's phases. An umbrella goal is one with a tag but no phase tag of its own; its
phases' items are those tagged `<its tag>-p<N>`, whether or not they are linked. So a goal tagged `launch`
counts every `launch-p1` to `launch-p6` item. The Focus page shows the same line on each open goal, and the
JSON has it as `goal.summary`.

Steps with no phase tag are counted under `no phase`. `--ids` prints the open step ids. Without either
flag, `board goal <id>` answers in JSON.

## Tests

`test/brief.test.ts` covers each mode through the real CLI on a throwaway board. It also checks that the
default outputs of focus, mine and show are unchanged.
