**"Offline" means the board is really unreachable.** A request that fails while the board restarts (`chaos update`)
or drops a connection no longer flips the clock to "offline" or toasts "compute: Load failed" every poll: the page asks
`/api/health` for a few seconds first, says offline only when nothing answers, and reloads its views when the board
is back with a new start time (Resources used to stay "offline" until the next change). An error answer says what it
was instead of "offline".
