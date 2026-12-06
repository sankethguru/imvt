#!/usr/bin/env bash
# Bump the IMVT version and start a dated CHANGELOG entry.
#
# Usage: scripts/bump-version.sh <major|minor|patch>
#
# Updates __version__ in imvt/__init__.py and inserts "## [X.Y.Z] - DATE" under
# "## [Unreleased]" in CHANGELOG.md (anything already listed under Unreleased
# becomes part of the new entry) and refreshes imvt/web/CHANGELOG.md. Does not commit, tag or push.
set -euo pipefail

if (($# != 1)) || [[ $1 == -h || $1 == --help ]]; then
  sed -n '2,9p' "$0"
  exit 2
fi
KIND=$1

REPO_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO_ROOT"
INIT=imvt/__init__.py
LOG=CHANGELOG.md

current=$(sed -n 's/^__version__ = "\([^"]*\)".*/\1/p' "$INIT" | head -n 1)
[[ $current =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || {
  echo "cannot parse __version__ '$current' in $INIT" >&2
  exit 1
}
major=${BASH_REMATCH[1]}
minor=${BASH_REMATCH[2]}
patch=${BASH_REMATCH[3]}

case $KIND in
  major) new="$((major + 1)).0.0" ;;
  minor) new="$major.$((minor + 1)).0" ;;
  patch) new="$major.$minor.$((patch + 1))" ;;
  *)
    echo "unknown bump '$KIND' (use major, minor or patch)" >&2
    exit 2
    ;;
esac

[[ -f $LOG ]] || {
  echo "$LOG not found" >&2
  exit 1
}
grep -q '^## \[Unreleased\]' "$LOG" || {
  echo "$LOG has no '## [Unreleased]' heading" >&2
  exit 1
}
if grep -q "^## \[$new\]" "$LOG"; then
  echo "$LOG already has an entry for $new" >&2
  exit 1
fi

today=$(date +%Y-%m-%d)
tmp=$(mktemp)
trap 'rm -f -- "$tmp"' EXIT
awk -v ver="$new" -v day="$today" '
  { print }
  !done && /^## \[Unreleased\]/ { printf "\n## [%s] - %s\n", ver, day; done = 1 }
' "$LOG" >"$tmp"
cat "$tmp" >"$LOG"

sed -i "s/^__version__ = \"$current\"/__version__ = \"$new\"/" "$INIT"
bash scripts/sync-changelog.sh

echo "version $current -> $new"
echo
echo "Next steps:"
echo "  1. Edit $LOG: describe the $new changes under the new heading (Added, Changed, Fixed)."
echo "     Then run scripts/sync-changelog.sh to refresh the copy the app serves (imvt/web/CHANGELOG.md)."
echo "  2. bash scripts/run-tests.sh"
echo "  3. git add $INIT $LOG imvt/web/CHANGELOG.md && git commit -m \"IMVT v$new\""
echo "  4. Push to main. When CI passes, the release workflow tags v$new and publishes the release."
