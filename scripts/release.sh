#!/bin/sh
# Cut a release (docs/releasing.md): scripts/release.sh X.Y.Z --host <ssh host> [--fleetq <label>] [--dir <path on the host>]
#
# The version is always given: there is no default bump. Checks first, and stops at the first that fails:
#   - X.Y.Z is semver, higher than package.json's, and the tag vX.Y.Z is free here and on origin;
#   - on main, a clean tree, origin/main contained in HEAD, package.json equal to the newest tag;
#   - CHANGELOG.md's Unreleased section has entries;
#   - the pre-push guard (private names, merge-request numbers, secrets, emails) passes over the tree and
#     the messages of everything not yet on origin;
#   - the test suite passes on --host (a copy of HEAD over ssh; never this machine's own tree). With
#     --fleetq <label>, the copy still goes over ssh but `bun test` runs as a fleetq job with that label
#     (queued and load-limited like any other job); the label must place it on --host.
# Then it bumps package.json, rolls Unreleased into "## [X.Y.Z] - <today>", commits "release: vX.Y.Z" (no
# trailer lines), tags vX.Y.Z (annotated, with the changelog section), and prints the push line and the
# GitHub release line. It never pushes and never reads a credential: a person runs both printed lines.
set -eu
die() { echo "release: $*" >&2; exit 1; }
v=""; host=""; dir=/tmp/chaos-release; label=""
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host=${2:-}; shift 2 ;;
    --dir) dir=${2:-}; shift 2 ;;
    --fleetq) label=${2:-}; shift 2 ;;
    -*) die "unknown flag $1" ;;
    *) [ -z "$v" ] || die "one version only"; v=$1; shift ;;
  esac
done
[ -n "$v" ] || die "usage: scripts/release.sh X.Y.Z --host <ssh host>  (the version is never a default)"
echo "$v" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || die "$v isn't X.Y.Z"
[ -n "$host" ] || die "--host <ssh host> runs the tests there (not on this machine)"

root=$(git rev-parse --show-toplevel)
cd "$root"
tag="v$v"
cur=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -1)
newest=$(git tag --list 'v[0-9]*' --sort=-v:refname | head -1)

[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || die "release from main (on $(git rev-parse --abbrev-ref HEAD))"
[ -z "$(git status --porcelain)" ] || die "the tree isn't clean: commit or stash first"
git fetch -q origin main --tags || die "couldn't fetch origin"
git merge-base --is-ancestor origin/main HEAD || die "origin/main has commits HEAD lacks: rebase on it first"
[ -z "$newest" ] || [ "$newest" = "v$cur" ] || die "package.json says $cur but the newest tag is $newest"
[ "$(printf '%s\n%s\n' "$cur" "$v" | sort -V | tail -1)" = "$v" ] && [ "$cur" != "$v" ] || die "$v isn't above the current $cur"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && die "tag $tag exists here"
[ -z "$(git ls-remote --tags origin "refs/tags/$tag")" ] || die "tag $tag exists on origin"
url=$(git remote get-url origin | sed -e 's#^git[@]github[.]com:#https://github.com/#' -e 's#^ssh://git[@]github[.]com/#https://github.com/#' -e 's#\.git$##')
echo "$url" | grep -Eq '^https://github[.]com/[^/]+/[^/]+$' || die "origin isn't a GitHub repo ($url): the changelog links need one"
unreleased=$(awk '/^## \[Unreleased\]/ { on = 1; next } on && /^## \[/ { exit } on && /^\[[^]]+\]: / { exit } on && NF' CHANGELOG.md)
[ -n "$unreleased" ] || die "CHANGELOG.md's Unreleased section is empty"

guard() { echo "$1 $2 $3 $4" | sh scripts/hooks/pre-push || die "the pre-push guard refused ($1)"; }
guard refs/heads/main "$(git rev-parse HEAD)" refs/heads/main "$(git rev-parse origin/main)"
echo "release: guard ok; testing $(git rev-parse --short HEAD) on $host:$dir${label:+ through fleetq (label $label)}"
log="${TMPDIR:-/tmp}/chaos-release-test.log"
test_cmd="cd '$dir' && PATH=\$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:\$PATH && git init -q && git add -A && bun test"
if [ -n "$label" ]; then
  git archive HEAD | ssh -o BatchMode=yes "$host" "rm -rf '$dir' && mkdir -p '$dir' && tar -x -C '$dir'" || die "couldn't copy HEAD to $host:$dir"
  job=$(fleetq submit --json --wait --label "$label" --timeout 30m --token "chaos-release-$v-$(git rev-parse --short HEAD)-$$" -- /bin/bash -c "$test_cmd") || true
  id=$(printf '%s' "$job" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p' | head -1)
  ran=$(printf '%s' "$job" | sed -n 's/.*"summary":"\([^"]*\)".*/\1/p' | head -1)
  [ -n "$id" ] && fleetq logs "$id" > "$log" 2>&1
  printf '%s' "$job" | grep -q '"exit_code":0,' || { tail -30 "$log" >&2; die "the tests failed in fleetq job ${id:-?} ($ran; log: $log)"; }
  echo "release: fleetq job $id: $ran"
else
  git archive HEAD | ssh -o BatchMode=yes "$host" "rm -rf '$dir' && mkdir -p '$dir' && tar -x -C '$dir' && $test_cmd" \
    > "$log" 2>&1 || { tail -30 "$log" >&2; die "the tests failed on $host (log: $log)"; }
fi
grep -E '^ *[0-9]+ (pass|fail|skip)' "$log" | tr '\n' ' ' | sed 's/^/release: tests on '"$host"': /'; echo

today=$(date +%Y-%m-%d)
prev=${newest:-}
tmp=$(mktemp)
sed "s/^\( *\"version\": *\"\)[^\"]*\"/\1$v\"/" package.json > "$tmp" && cat "$tmp" > package.json
awk -v v="$v" -v d="$today" -v url="$url" -v prev="$prev" '
  /^## \[Unreleased\]/ { print; print ""; print "## [" v "] - " d; next }
  /^\[Unreleased\]: / { next }
  { print }
  END {
    print "[Unreleased]: " url "/compare/v" v "...HEAD"
    if (prev != "") print "[" v "]: " url "/compare/" prev "...v" v
    else print "[" v "]: " url "/releases/tag/v" v
  }
' CHANGELOG.md > "$tmp" && cat "$tmp" > CHANGELOG.md
rm -f "$tmp"
[ "$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -1)" = "$v" ] || die "couldn't bump package.json"

git add package.json CHANGELOG.md
git commit -q -m "release: $tag"
git tag -a --cleanup=verbatim "$tag" -m "Chaos Board $tag" -m "$(sh scripts/release-notes.sh "$v")"
# The tree was clean before the bump, so a refused tag undoes exactly this script's commit and tag.
if ! echo "refs/tags/$tag $(git rev-parse "$tag") refs/tags/$tag $(printf '%040d' 0)" | sh scripts/hooks/pre-push; then
  git tag -d "$tag" >/dev/null && git reset -q --keep HEAD~1
  die "the pre-push guard refused the release commit or tag; both are undone"
fi

echo "release: $tag ready at $(git rev-parse --short HEAD) (nothing pushed). A person runs:"
echo "  git push --atomic origin main $tag"
echo "  sh scripts/release-notes.sh $v | gh release create $tag --repo ${url#https://github.com/} --verify-tag --title $tag --notes-file -"
