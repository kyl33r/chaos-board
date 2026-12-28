# Views from the CLI

An agent, or you at a terminal, can point the board at one thing: a page, a project, a filter, a row, a lane,
a ledger row, an attachment. Two commands share one description of a view.

| Command | What it does |
| --- | --- |
| `chaos link <page> [flags]` | Prints the exact deep link. Writes nothing. |
| `chaos view <page> [flags] [--tab newest\|all]` | Sends the same view to your open board tabs. |
| `chaos view --clear` | Drops the highlight and banner a push left. |
| `chaos view log` | The journal: every push, who sent it, what, when, to which tabs. |

## Flags

| Flag | In the URL | What the tab does |
| --- | --- | --- |
| `<page>` | the path | Opens the page: approvals, goals, board, schedules, resources, jobs, spend, secrets, settings, map. Default: board. |
| `--project alpha,beta` | `?p=` | Sets the project scope. |
| `--filter "is:running"` | `?f=` | Sets the filter, in the filter bar's grammar. |
| `--item 12` | `?item=12` | Scrolls to item 12's row and outlines it. |
| `--lane review` | `#review` | Scrolls to an Approvals lane: decide, review, ledger, grants. |
| `--d 57` | `?d=57#ledger` | Opens ledger row D57 in the Ledger lane. |
| `--media 3fa9c1` | `?media=` | Opens that attachment in the lightbox (its sha256 or the first 6+ characters, from `chaos media list`). |
| `--target "Approvals > Review"` | `?jump=` | Anything the jump palette (Ctrl+J) lists on that page. The part before `>` picks the page; the palette resolves the rest in the tab, exact label first, then its best fuzzy match among the page's own entries (never another page). |

A flag that names nothing is refused with the fix, and so are two flags that name different pages
(`--lane review` with `board`). A pasted link and a pushed view land in the same place: the page applies both
with one function (`public/view.js`).

```sh
chaos link --target "Approvals > Review"
# http://127.0.0.1:4790/approvals?jump=Review
chaos view approvals --lane decide --item 294
# view 7 sent to the newest open tab: Approvals › Decide · item #294. ...
```

## Consent: Follow agent views

A push never moves a tab on its own. Each tab has **Follow agent views**, off by default, kept per tab for as
long as the tab is open.

- **Off.** The tab shows a banner, "pane-alpha suggests: Approvals › Decide · item #294", with **Go**,
  **Follow in this tab** and a close button. Nothing moves until you press Go.
- **On.** The tab switches page, sets the scope and filter, and outlines the row. A chip in the corner says
  "Following agent views" with **Stop**.

`--tab newest` (the default) reaches only the tab you used last; `--tab all` reaches every open tab.

## What a push writes

One row in `view_pushes`: when, who (the pane, or "owner"), which tabs, the view and its link. `chaos view log`
reads it. A push changes no board data: no item, setting or event. The live stream (`/api/events`) sends each
push once, as a `view` event, and skips pushes older than 30 seconds that it missed while the server was down.
A tab whose stream connects within 10 seconds of a push gets the latest one (not if a clear followed it), and
takes it only if it was pushed while that page was loading: reloading a tab does not replay an old view.

## The jump registry

`--target` uses the same registry as the jump palette: a page registers its targets with
`Jump.register(page, () => [...])` (`public/jump.js`), so a view can name anything the palette shows on that
page, including dynamic rows such as goals and ledger rows.
