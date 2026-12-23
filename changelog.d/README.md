# Changelog fragments

Each change adds one file here, so panes working at the same time never edit the same lines:

    changelog.d/<slug>.<kind>.md

`<slug>` is a short name in lower case with dashes (`nav-tab-order`). `<kind>` is one of `added`, `changed`,
`fixed`, `removed`, `security` or `breaking`. The file holds one entry: a bold lead sentence that says what
changed for the person using the board, then the facts.

    **The page tabs can be dragged into any order, and the number keys follow.** The order is saved, …

The release script (`scripts/release.sh`) assembles the fragments into the dated section of CHANGELOG.md,
works out the version from their kinds, and deletes them. See docs/releasing.md.
