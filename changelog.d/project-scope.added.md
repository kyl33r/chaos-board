**One project scope narrows every page.** A project is an open goal with key `domain:<id>`. The row under the
header lists All, then each project in its colour with its needs-you count. A click shows only that project
(click again for All), and Shift-click adds or drops one. `P`, then 0 (All), 1-9 or a project's first letter,
switches from the keyboard. The scope is kept in the URL (`?p=atlas,beacon`) and in the viewer's saved choice, so
it survives page changes, reloads and clearing the filter. The Board, Goals, Approvals (Decide, Review, Ledger
and Grants), Jobs, Resources, Spend and Schedules apply it. Rows carry a project badge in the project's colour
(none when the scope is one project). Goals opens with an All projects block, one line per project: the next
thing, needs you, blocking, agents moving, runs and tokens today. Approvals groups Waiting on you by project,
and each group folds on its own. The filter grammar takes `project:a,b` too, and so does every read verb
(`--project`, `--filter project:x`). `board projects` prints one line per project.
