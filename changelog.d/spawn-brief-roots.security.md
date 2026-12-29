**`chaos spawn --brief` reads a brief only from the allowed folders.** A brief outside `spawn.brief_roots` (default:
the board's data folder and the user's cache folder) is refused before any worktree or session is made; a symlink
is followed first, so a link out of a root is refused too (docs/spawn.md).
