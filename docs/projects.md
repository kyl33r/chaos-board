# Projects and the project scope

The owner runs several projects at once. A **project** is an open goal with key `domain:<id>`. To make one:
`board item add Work "Atlas" --kind goal --key domain:atlas`.

## What belongs to a project

`projects.ts` builds one index, and every page and every read verb uses it:

- **An item:** the domain goal itself, a step of it at any depth (a step of a goal that is a step), or an item
  that carries the project's id as a tag.
- **A pane:** a pane tagged with the id, or a pane that owns or claims an open item in the project.
- **A ledger row:** its `project` names the id or the goal's title. A grant for `all` stays in every scope.
- **A job, run or denied call:** through its item, or through its pane when it has no item.

## The scope

The row under the header shows All, then one pill per project in its colour, with its needs-you count.

| Action | Result |
| --- | --- |
| Click a project | Only that project. Click it again for All. |
| Shift-click (or Ctrl/Cmd-click) | Add or drop that project. |
| `P`, then `0` | All projects. |
| `P`, then `1`-`9` or a first letter | That project. |
| Type `project:a,b` in the filter | Sets the scope. |

The scope lives in the URL as `?p=atlas,beacon`, beside the filter's `?f=`, and in this viewer's saved choice
(`chaos.scope`). A page change, a reload or clearing the filter keeps it. A link with `?p=` wins over the saved
choice.

Every page's filter adapter (`filter/core.js`) applies the `project` field. Jobs and the Approvals Ledger lane
keep their own filters, and the scope narrows them too.

## Colour

A project's colour is its tag's colour when the owner set one (`board tag color atlas '#4aa3ff'`). Otherwise it
is picked from a fixed palette by the id alone, so adding or removing a project never shifts another one's
colour. Rows show a project badge in that colour. No badge shows when the scope is one project.

## Pages

- **Goals:** an All projects block on top, one line per project: the next thing for the owner, needs you,
  blocking, agents moving, runs and tokens today (weighted, last 24 h). A project's name sets the scope.
- **Approvals:** Waiting on you groups by project (`?nview=project`). This is the default while there are
  several projects and the scope is not one of them. Each group folds on its own, and the fold is remembered.
  Next 3 shows the focuses in the scope, each card edged in its project's colour. Grants shows a ledger grant
  only in its project's scope.

## CLI

```sh
board projects                          # one line per project
board mine --filter project:atlas       # any read verb takes project: in --filter
board focus --project atlas,beacon --short
```
