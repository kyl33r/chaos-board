**Every ledger row says what was recommended and what was chosen.** `chaos decide` (and `decide start`,
`finish`, `supersede`, `import`, the API) refuses a row applied or pending the owner without `--chosen`, and a
decision kind (decision, design, policy, rule, settings, spend, release, identity, recommendation) without
`--recommended`; an action row without one records `only path` and says so. Rows written before the rule show
`not recorded` (an action row: `action` and its evidence) instead of a blank column, never wear "differs from
recommended", and the Review lane gains a **missing fields** filter (`chaos decide review --missing`).
`chaos decide backfill-fields --dry-run|--apply` (the owner or the master) adds a supersede row with chosen read
from each such row's title and evidence. See docs/decisions.md, "Fields".
