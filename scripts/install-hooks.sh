#!/usr/bin/env bash
# Install a git pre-push hook that runs scripts/run-tests.sh before every push.
# Bypass a single push with: git push --no-verify
set -euo pipefail

REPO_ROOT=$(git rev-parse --show-toplevel)
cd "$REPO_ROOT"

HOOK=$(git rev-parse --git-path hooks/pre-push)
readonly MARKER="# managed-by: imvt scripts/install-hooks.sh"

if [[ -e $HOOK ]] && ! grep -qF -- "$MARKER" "$HOOK"; then
  echo "refusing to overwrite $HOOK: it was not installed by this script" >&2
  echo "move it aside, or add 'bash scripts/run-tests.sh' to it yourself" >&2
  exit 1
fi

mkdir -p -- "$(dirname -- "$HOOK")"
cat >"$HOOK" <<'EOF'
#!/usr/bin/env bash
# managed-by: imvt scripts/install-hooks.sh
# Runs the test gate before every push. Bypass once with: git push --no-verify
set -euo pipefail
root=$(git rev-parse --show-toplevel)
exec bash "$root/scripts/run-tests.sh"
EOF
chmod 0755 "$HOOK"
echo "installed pre-push hook at $HOOK"
echo "it runs scripts/run-tests.sh; bypass once with: git push --no-verify"
