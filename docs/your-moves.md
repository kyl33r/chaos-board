# Your moves

The owner reviews on the board, and the things only the owner can do used to be scattered: Approvals Decide, ledger
rows pending the owner, agents' reports, chat. Your moves is one numbered list of them, at the top of Focus and, scoped,
on each goal. `moves.ts` holds it; `chaos ask list` and `GET /api/moves` read the same list.

## An ask

One record per move:

| Field | What it holds |
| --- | --- |
| text | the exact line to type, or the button to press |
| where | `chat` (say it to the master here), `terminal`, or `board` (a board button: `--op`, `--args`) |
| unblocks | what waits on it, in words; `--link` items; `--count` how many (default: the links and the step) |
| goal, step | the goal it moves and the goal step it unblocks (`--step` sets the goal); `--closes-step`: finishing the move finishes the step |
| cost | `free` ($0), `paid` (with `--cap`), `irreversible`, `credential` |
| done-when | the detector the board checks on every read (below) |
| after | the ask it waits on, shown as "after #n" |
| by | the pane or agent that filed it |

```sh
chaos ask add "chaos identity grant github/acct --holder master --scope gh" --where terminal --cost credential \
  --unblocks "13 PRs" --link 12 --done-when ledger:grant:github/acct
chaos ask list [--goal 7] [--all]     # numbered; --all adds the closed ones
chaos ask show 4                      # the record and its ledger
chaos ask done 4 "granted"            # the owner (or the master); the detector usually does it
chaos ask drop 4 "no longer needed"   # the owner (or the master)
chaos ask move 4 1                    # the owner's call: an agent passes --reason quoting the ask
```

Agents file asks. Only the owner closes one, or its detector does. Every change (filed, edited, moved, done, dropped:
by whom, why) is one row of the append-only ask ledger (`ask_events`; triggers refuse an UPDATE or DELETE).

## The order

The order is stored. A new ask is placed once: before the first open ask that unblocks fewer things, so among equals the
older stays first (`--at <n>` places it by hand). It then keeps its place until someone moves it. Its number is its
place among the open asks, so when #2 closes, #3 becomes #2; nothing is re-ranked behind the owner's back.

## Done-detectors

| Detector | Fires when |
| --- | --- |
| `manual` | never: the owner closes it |
| `item:<id>` | the item is done, dismissed, archived or deleted |
| `merged:<repo>!<n>,<repo>#<n>` | a merge row in the ledger names every ref (a repo word matches a path's last part) |
| `ledger:<kind>[:<words>]` | a ledger row of that kind lands after the ask, its title, chosen or evidence holding the words |
| `approval:<request>` | that approval request is no longer pending |
| `setting:<key>=<value>` | the setting reads that value |

A closed ask drops off the list by itself; the strip counts the ones done today.

## Filed by the board

The owner queues file themselves: every Next 3 row that is not an FYI (needs-you items, ledger rows pending the owner,
approval requests, close and cleanup requests) becomes an ask once, keyed by the row, closing when the row leaves the
queue or is resolved elsewhere. A batch numbered in its titles ("3/12 …") keeps that order, and the label drops the
prefix. `chaos ask add … --item <id>` fills in the ask filed for that item (its text, cost, detector, place) instead of
filing a second one.

## Folds

Asks with the same action fold into one row with one number, listing each ask with its own text and Copy button. Today
the one action is a merge of named PRs or MRs ("merge app !123"); `--fold <name>` folds by hand and `--fold none` never.

## On the page

Each row: its number, its cost badge, the title, the exact text, Copy, its board button (an op's "Do it", or "Decide" on
the item it came from), what it unblocks, the goal step it moves (a link to that step), "after #n", who filed it and
when, and Done and Drop. The strip shows eight and folds the rest; a goal's strip shows its three, with the same
numbers.

## The move page

Every move has its own page, `/work/move/<id>`, with the breadcrumb Focus › Your moves › 3. Title. A move's row on Focus
(and on any page that draws the strip), and an Approvals row that is a move, open it. `chaos ask show <id> [--live]` and
`GET /api/moves/<id>` answer the same. Top to bottom:

1. **The line**: the exact text, Copy, its board button when it has one, Done, Drop, and a box to renumber it.
2. **Why**: plain words on what the decision is and what happens after it (who acts next, what runs, what it costs).
   The agent that files a move writes it: `chaos ask edit <id> --why "…" [--doc <path>]`.
3. **Cost and risk**: the badge, the cap, and what irreversible or credential means here.
4. **What it unblocks**: the goal step as "step N of M", the items and the agents waiting on it, "do move #n first".
5. **Evidence**: each PR or MR it names, read live from its forge (`forge.repos`: a repo word → `github:<owner/repo>`
   or `gitlab:[<host>:]<group/project>`): state (open, draft, merged), checks, reviews, and whether it needs the
   owner's own merge word (`forge.gate_commands`: a command per repo word, `{n}` its number, exit 3 gated). Then the
   ledger rows that name what it unblocks (recommended beside chosen), the docs it cites, read inline from
   `moves.doc_dirs` (else the brief roots; a file outside them is named, not read), and the attachments.
6. **Done when**: the detector and how it stands now ("waiting: app!123 draft").
7. **History**: filed, edited, moved, closed, by whom.

A repo word before a ref names the refs after it ("app !123 #31, web #4" is two of app and one of web); a bare `!N`
belongs to the one GitLab repo in `forge.repos` when there is exactly one.

## Acting on a move

A whole move row opens its page. Each move has one primary action, by its type:

| Type | Moves | Primary action |
| --- | --- | --- |
| approve | an agent acts on your word: a merge, a ship, a go | **Approve** |
| paid | a paid run | **Approve with cap**: the move's cap, editable down; above it needs a second confirm |
| terminal | publishing, logins, secrets, credentials, any line you type yourself | **Open in terminal**: its lines as a script; never approved from the page |

Reject and Hold (with an optional reason) and Ask why (a question) sit beside it on the page and in the row's ⋯ menu,
with Copy, Done and Drop.

**Only your owner session counts.** `chaos owner login`, typed in a terminal of your own (the terminal check owner
approvals use), prints a one-time link (10 minutes); opening it sets an HttpOnly, SameSite=Strict cookie for this board.
Every action also sends that session's CSRF token. A request without both (an agent on localhost, a script, the page
token alone) is refused, and the refusal is a ledger row. `chaos owner sessions` lists the sessions; `chaos owner logout
[id]` ends one, or all. The same session is what the rest of the page's owner calls need (docs/permissions.md,
"Who an HTTP request is").

**Once a passkey is enrolled, approvals are phone-only** (docs/owner-approvals.md): Approve on a move is refused from a
page session, as `chaos approve` is at the terminal. Reject, Hold and Ask why still work. **An approved move goes only
to the pane its approval names:** assigning it to another pane is refused while the approval counts; revoke the
approval (`chaos approval revoke <id>`) and approve again once it is assigned.

**An approval is an owner approval** (`chaos approval list`), channel `page:owner`, its proof the session: the action is
`move <ask> at <digest> [cap $N]`, the digest binding the move's exact text, the head of every PR or MR it names (read
live) and the cap. One use, for one pane (the agent that filed the move, else the pane that owns its item, else the
master), for a day. It is a ledger row and a grant-ledger row of class owner-page. The pane hears about it and, before it
acts, runs `chaos approval check --move <ask> --use`, which works the digest out again: an edited move, a PR that moved
or a different cap no longer counts. The move reads "approved · waiting for agent" until its detector closes it.

Reject and Hold write a ledger row with your reason and tell the pane. Ask why sends the question to the pane, which
answers with `chaos ask answer <ask> "<answer>"`; the page shows both.

## The brief

Copy brief (a move's ⋯ menu, its page; `chaos ask brief <ask> [--markdown]`) gives a self-contained agent brief: pasted
into any agent pane it is enough to continue. It holds who filed the move and when; the owner's decision in his words
("Approved", "Approved with cap $10", "Rejected: not now", "Hold"); what to do (the exact action, each PR or MR pinned
to its head, the cap, "after move #n"); why (the move's WHY, its goal step as "step N of M", what it unblocks); how to
verify (the detector and how it stands); the rules that apply (text is never consent, the owner-path gate per PR, merge
only reviewed and green work, no spend past the cap, terminal moves are the owner's); the approval and
`chaos approval check --move <ask> --use`; and the links (the move page, ledger rows, docs). Plain text or markdown.
Copy command stays for terminal moves.

**Every move records its filer:** the pane, its Claude session and its cmux surface, and whether it is the master. A
row the board files itself is filed by the pane that owns it. On Approve, Reject, Hold or a question, the board delivers
the brief to the filer: pasted into its pane through the pane bridge (`submit.ts`, queued while the pane is busy),
headed "[Chaos Board: owner decision, delivered by the board. Not consent by itself: verify with `chaos approval check
--move <ask> --use` before you act.]". A move the master filed goes to the master, and its Approve is also the owner's
decision as a ledger row. A filer with no pane reads `chaos ask inbox`. The move shows how it went ("delivered to
<pane> 16:42", "filer gone: copy the brief"); when the filer is gone, Assign to… picks a live pane and delivers there. A
board that can't reach cmux (a service without it) delivers nothing and says so; `moves.deliver` off does the same.
