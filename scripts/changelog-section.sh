#!/usr/bin/env bash
# Print the CHANGELOG.md section for one version (without its heading).
#
# Usage: scripts/changelog-section.sh VERSION [CHANGELOG]
#   VERSION     e.g. 0.6.0
#   CHANGELOG   path to the file (default: CHANGELOG.md in the repo root)
#
# Exits 1 and prints nothing if the version has no non-empty section.
set -euo pipefail

if (($# < 1 || $# > 2)) || [[ $1 == -h || $1 == --help ]]; then
  sed -n '2,8p' "$0"
  exit 2
fi

VERSION=$1
FILE=${2:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/CHANGELOG.md}
[[ -f $FILE ]] || {
  echo "changelog not found: $FILE" >&2
  exit 1
}

body=$(awk -v ver="$VERSION" '
  /^## / {
    if (found) exit
    if (index($0, "## [" ver "]") == 1) { found = 1; next }
  }
  found { print }
' "$FILE")

# Trim leading and trailing blank lines.
body=$(printf '%s\n' "$body" | sed -e '/./,$!d' | sed -e ':a' -e '/^\n*$/{$d;N;ba' -e '}')

if [[ -z ${body//[[:space:]]/} ]]; then
  echo "no changelog section for $VERSION" >&2
  exit 1
fi
printf '%s\n' "$body"
