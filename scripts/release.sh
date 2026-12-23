#!/bin/sh
# Cut a release: scripts/release.ts does the work (docs/releasing.md). It never pushes and never reads a
# credential; it prints the lines a person runs.
#   scripts/release.sh auto --host <ssh host> [--fleetq <label>]   the version from the changelog fragments
#   scripts/release.sh --next | --dry-run | --pre rc | --promote | --from vX.Y.Z patch | X.Y.Z
exec bun "$(git rev-parse --show-toplevel)/scripts/release.ts" "$@"
