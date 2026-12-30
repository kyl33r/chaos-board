**The Board page paints at once.** Every glance widget's data comes in one answer (`/api/overview`) from server-side
snapshots, rebuilt only when a table they read changes (version triggers, so a write from any process counts) or
their time runs out. Slow reads (fleetq, ssh probes, launchd over ssh, the transcript scan) are served from their last
answer while they rebuild, and the live stream tells the page when one changed, so a strip no longer waits a second
for ssh and the page no longer polls every source. `/api/state` is a snapshot with an ETag (unchanged is a 304), and
scripts and stylesheets are cached by the browser for their build. See docs/performance.md.
