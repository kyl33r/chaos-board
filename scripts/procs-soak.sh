#!/bin/sh
# A scratch board server for N seconds with this board's host settings copied in (compute.host_ssh,
# compute.host_probe, procs.*), nothing else: a fresh database, so nothing it does can reach cmux or a pane. Then
# its CPU time with every child it ran (ps, lsof, ssh, fleetq) as CPU seconds per hour. No page is open.
# Usage: sh scripts/procs-soak.sh <seconds>   (the settings come from the board `board` points at)
#   WATCH=1  a page is open: GET /api/procs and /api/runs every 10 s, as the Compute page does
#   POLL=0   the process poller off (procs.poll_s 0): the server's cost without it
#   CODE=dir run the server from another checkout (to compare commits)
set -eu
secs=$1
here=${CODE:-$(cd "$(dirname "$0")/.." && pwd)}
d=$(mktemp -d "${TMPDIR:-/tmp}/chaos-soak-XXXXXX")
trap 'rm -rf "$d"' EXIT
set -- env -u CMUX_SOCKET_PATH -u CMUX_SURFACE_ID -u CMUX_WORKSPACE_ID -u OM_PANE CHAOS_DB="$d/board.db" CHAOS_DATA_DIR="$d" CHAOS_CONFIG=/nonexistent CHAOS_NO_NOTIFY=1
for k in compute.host_ssh compute.host_probe procs.poll_s procs.path_items procs.idle_poll_s; do
  v=$(board settings get "$k" --json 2>/dev/null | bun -e 'const j=JSON.parse(await Bun.stdin.text());if(j.ok&&j.value!=null)console.log(JSON.stringify(j.value))') || true
  [ -n "$v" ] && "$@" bun "$here/cli.ts" settings set "$k" "$v" >/dev/null
done
"$@" bun "$here/cli.ts" settings set onboarding.done true >/dev/null
[ -n "${POLL:-}" ] && "$@" bun "$here/cli.ts" settings set procs.poll_s "$POLL" >/dev/null
port=$(bun -e 'const s=Bun.serve({port:0,fetch:()=>new Response()});console.log(s.port);s.stop(true)')
"$@" CHAOS_PORT="$port" /usr/bin/time -p bun "$here/cli.ts" serve >/dev/null 2>"$d/time.txt" &
tp=$!
if [ -n "${WATCH:-}" ]; then
  ( end=$(( $(date +%s) + secs )); while [ "$(date +%s)" -lt "$end" ]; do curl -s -o /dev/null "http://127.0.0.1:$port/api/procs"; curl -s -o /dev/null "http://127.0.0.1:$port/api/runs"; sleep 10; done ) &
fi
sleep "$secs"
pkill -TERM -P "$tp" bun || true
wait "$tp" || true
awk -v s="$secs" '/^user|^sys/ { t += $2 } END { printf "%.1f s CPU in %d s = %.0f s CPU per hour (server and its children)\n", t, s, t * 3600 / s }' "$d/time.txt"
