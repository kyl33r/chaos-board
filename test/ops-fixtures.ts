// Generic op files for the chaos ops tests (docs/ops.md).
export const PIN = `name = "app-pin"
purpose = "Move the app checkout to a pinned tag"
class = "reversible-write"
machines = ["build-1"]
timeout = "10m"
[args.tag]
pattern = '^v\\d+\\.\\d+\\.\\d+$'
help = "a release tag"
[[pre]]
check = ["load-below", "6"]
message = "load under 6"
[[pre]]
check = ["git-clean", "~/app"]
message = "~/app is clean"
[dry_run]
argv = ["git", "-C", "~/app", "log", "--oneline", "-1", "{tag}"]
[apply]
argv = ["git", "-C", "~/app", "checkout", "--detach", "{tag}"]
record = ["git", "-C", "~/app", "rev-parse", "HEAD"]
[verify]
argv = ["git", "-C", "~/app", "describe", "--tags", "--exact-match"]
expect = "{tag}"
[rollback]
argv = ["git", "-C", "~/app", "checkout", "--detach", "{recorded}"]
`;
export const CLEAN = `name = "scratch-clean"
purpose = "Ask the owner to clean scratch folders"
class = "destructive"
machines = ["local"]
timeout = "5m"
[prepare]
argv = ["chaos", "storage", "clean", "request", "build-1", "--candidates", "~/scratch", "--reason", "scratch"]
line = 'chaos storage clean --request \\d+ --apply'
`;
