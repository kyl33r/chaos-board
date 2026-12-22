#!/bin/sh
# The GitHub release body for vX.Y.Z: that version's section of CHANGELOG.md, without its heading
# (docs/releasing.md). Prints to stdout; the release itself is made with gh by a person, not here.
#   scripts/release-notes.sh 0.2.0 | gh release create v0.2.0 --verify-tag --title v0.2.0 --notes-file -
set -eu
v=${1:?usage: scripts/release-notes.sh X.Y.Z}
root=$(git rev-parse --show-toplevel)
body=$(awk -v v="$v" '
  index($0, "## [" v "]") == 1 { on = 1; next }
  on && /^## \[/ { exit }
  on && /^\[[^]]+\]: / { exit }
  on { print }
' "$root/CHANGELOG.md" | sed -e '/./,$!d')
[ -n "$body" ] || { echo "release-notes: no section [$v] in CHANGELOG.md" >&2; exit 1; }
printf '%s\n' "$body"
