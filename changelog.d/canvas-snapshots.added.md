**Every map keeps its history: a snapshot every 30 minutes, and a slider to see it as it was.** The board stores the
ledger's map and each open goal's every `canvas.snapshot_min` minutes when it changed (compressed, content-hashed),
and right before a cleanup apply, a bulk close or a layout reset. History on a map slides back through them, read-only,
marking what changed, appeared or went since. Kept: all for 7 days, then one a day for 90, under 64 MB (settings).
`chaos canvas snapshots <view>`, `chaos canvas at <view> --time 2h --format mermaid|text|json`, `chaos canvas snapshot`.
