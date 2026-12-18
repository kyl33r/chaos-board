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

## One goal: board goal

`board goal <id> --short` counts a goal's steps per phase and lists the open ones:

```
#194 Demo 6 P2: free prep in parallel · 2/20 done
demo6-p2: 2/20 done · open #165 #166 #175 …
```

Steps with no phase tag are counted under `no phase`. `--ids` prints the open step ids. Without either
flag, `board goal <id>` answers in JSON.

## Tests

`test/brief.test.ts` covers each mode through the real CLI on a throwaway board. It also checks that the
default outputs of focus, mine and show are unchanged.
