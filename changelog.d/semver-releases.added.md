**The release script works out the version and copes with several panes releasing at once.** Changes go in
changelog.d fragments instead of one shared section, and `release.sh auto` picks the bump from their kinds.
`--next` and `--dry-run` show what a release would do. A lock stops two releases running together, and a
release reruns once on top of a remote that moved. `--pre rc` and `--promote` cut candidates, and `--from
vX.Y.Z patch` cuts a hotfix with its notes merged back to main. `chaos version next` and `chaos status` show
the next version.
