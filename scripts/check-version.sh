#!/usr/bin/env bash
# Check that imvt/web/CHANGELOG.md is a copy of CHANGELOG.md, and that __version__ in imvt/__init__.py matches the newest versioned CHANGELOG.md entry.
#
# Usage: scripts/check-version.sh
# The "## [Unreleased]" heading is ignored. Exits non-zero on a mismatch.
set -euo pipefail

REPO_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO_ROOT"

version=$(sed -n 's/^__version__ = "\([^"]*\)".*/\1/p' imvt/__init__.py | head -n 1)
top=$(sed -n 's/^## \[\([0-9][^]]*\)\].*/\1/p' CHANGELOG.md | head -n 1)

if [[ -z $version ]]; then
  echo "could not read __version__ from imvt/__init__.py" >&2
  exit 1
fi
if [[ -z $top ]]; then
  echo "CHANGELOG.md has no '## [x.y.z]' entry" >&2
  exit 1
fi
if [[ $version != "$top" ]]; then
  echo "version mismatch: imvt/__init__.py says $version but the newest CHANGELOG.md entry is $top" >&2
  echo "run scripts/bump-version.sh, or fix whichever file is wrong" >&2
  exit 1
fi
if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "version '$version' is not MAJOR.MINOR.PATCH" >&2
  exit 1
fi
if ! cmp -s CHANGELOG.md imvt/web/CHANGELOG.md; then
  echo "imvt/web/CHANGELOG.md differs from CHANGELOG.md (the app serves the copy)" >&2
  echo "run scripts/sync-changelog.sh and commit the result" >&2
  exit 1
fi
echo "version $version matches the changelog (and imvt/web/CHANGELOG.md is in sync)"
