#!/usr/bin/env bash
# Copy the root CHANGELOG.md into the package so the app can serve it ("What's new" panel).
#
# Usage: scripts/sync-changelog.sh
# CHANGELOG.md is the source of truth; imvt/web/CHANGELOG.md is a generated copy (served at /static/CHANGELOG.md).
# scripts/bump-version.sh runs this, and scripts/check-version.sh (CI) fails when the two differ.
set -euo pipefail

REPO_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO_ROOT"
cp CHANGELOG.md imvt/web/CHANGELOG.md
echo "synced CHANGELOG.md -> imvt/web/CHANGELOG.md"
