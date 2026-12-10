#!/bin/sh
# Live smoke test of the board's focus path against real cmux: focus the named pane exactly as Send to
# pane and Ask master do (window, workspace, panel, then the identify post-check), print where focus
# landed, then put focus back where it was. It never pastes or types into the pane.
# Usage: scripts/smoke-focus.sh <pane-name>     (uses the board's own DB through the `board` wrapper)
set -e
NAME=${1:?pane name}
DIR=$(cd "$(dirname "$0")/.." && pwd)
SURFACE=$(board panes --json | python3 -c "import json,sys; n=sys.argv[1]; print(next((p['surface'] for p in json.load(sys.stdin)['panes'] if p['name']==n), ''))" "$NAME")
[ -n "$SURFACE" ] || { echo "FAIL: no pane named $NAME"; exit 1; }
BACK=$(cmux identify --json --id-format both | python3 -c "import json,sys; f=json.load(sys.stdin)['focused']; print(f['surface_id'], f['workspace_id'], f['window_id'])")
echo "target: $NAME = $SURFACE; focus before: $BACK"
RESULT=$(cd "$DIR" && bun -e "import { focusSurface } from './jump'; console.log(JSON.stringify(await focusSurface(process.argv[1])))" "$SURFACE")
NOW=$(cmux identify --json --id-format both | python3 -c "import json,sys; print(json.load(sys.stdin)['focused']['surface_id'])") # UUIDs: what the board stores
echo "board: $RESULT"
echo "cmux identify focused: $NOW"
set -- $BACK
cmux focus-window --window "$3" >/dev/null; cmux workspace select --workspace "$2" --window "$3" >/dev/null; cmux focus-panel --panel "$1" --workspace "$2" --window "$3" >/dev/null
if [ "$NOW" = "$SURFACE" ]; then echo "ok   focus landed on $NAME ($SURFACE); restored $1"; else echo "FAIL focus landed on $NOW, not $SURFACE"; exit 1; fi
