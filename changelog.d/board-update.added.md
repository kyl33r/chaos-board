**`chaos update` puts a merged change on your own board and checks it.** It fast-forwards the checkout to
origin/main, checks the store schema, restarts the board and smoke-checks every page, script, redirect and
the main APIs, and rolls back by itself if a check fails. The footer, `chaos --version` and `chaos status` show
the build, such as "0.2.0 + 4 commits (9fa1c2e)".
