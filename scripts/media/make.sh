#!/bin/sh
# Regenerates every README image and the demo video from the fictional demo board.
#   scripts/media/make.sh            screenshots, then the video
#   scripts/media/make.sh shots      screenshots only
#   scripts/media/make.sh video      video only
# The video needs reel (REEL = path to its cli.ts, or `reel` on PATH), VHS and ffmpeg.
set -eu
cd "$(dirname "$0")/../.."
what=${1:-all}
if [ "$what" != video ]; then bun scripts/media/capture.ts; fi
if [ "$what" != shots ]; then
  [ -n "${CHAOS_DENYLIST:-}" ] && export REEL_DENYLIST="$CHAOS_DENYLIST"
  if [ -n "${REEL:-}" ]; then bun "$REEL" render media/storyboards/chaos-board.yaml
  else reel render media/storyboards/chaos-board.yaml; fi
fi
