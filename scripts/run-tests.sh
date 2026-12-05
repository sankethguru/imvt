#!/usr/bin/env bash
# Repo test gate: ruff, pytest and the node tests for the frontend logic.
#
# Usage: scripts/run-tests.sh [--docker] [--install]
#   --docker    also build the image and smoke-test /api/health in a temporary container
#   --install   also run install.sh into a temporary prefix and check `imvt version`
#
# Exits non-zero if any requested step fails. Set NO_COLOR=1 to disable colours.
set -uo pipefail

REPO_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO_ROOT" || exit 1

WITH_DOCKER=0
WITH_INSTALL=0
for arg in "$@"; do
  case $arg in
    --docker) WITH_DOCKER=1 ;;
    --install) WITH_INSTALL=1 ;;
    -h | --help)
      sed -n '2,8p' "$0"
      exit 0
      ;;
    *)
      echo "unknown option: $arg (try --help)" >&2
      exit 2
      ;;
  esac
done

if [[ -t 1 && -z ${NO_COLOR:-} ]]; then
  C_BOLD=$'\033[1m'
  C_PASS=$'\033[1;32m'
  C_FAIL=$'\033[1;31m'
  C_SKIP=$'\033[1;33m'
  C_DIM=$'\033[2m'
  C_OFF=$'\033[0m'
else
  C_BOLD=""
  C_PASS=""
  C_FAIL=""
  C_SKIP=""
  C_DIM=""
  C_OFF=""
fi

if command -v python >/dev/null 2>&1; then
  PY=python
else
  PY=python3
fi

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/imvt-tests.XXXXXX")
DOCKER_NAME=""
RESULTS=()
FAILURES=0

# shellcheck disable=SC2329  # invoked via trap or run_step
cleanup() {
  if [[ -n $DOCKER_NAME ]]; then
    docker rm -f "$DOCKER_NAME" >/dev/null 2>&1 || true
  fi
  if [[ -d $TMP_DIR ]]; then
    rm -rf -- "$TMP_DIR"
  fi
}
trap cleanup EXIT

step() { printf '\n%s==> %s%s\n' "$C_BOLD" "$1" "$C_OFF"; }
pass() {
  RESULTS+=("PASS  $1")
  printf '%sPASS%s  %s\n' "$C_PASS" "$C_OFF" "$1"
}
fail() {
  RESULTS+=("FAIL  $1")
  FAILURES=$((FAILURES + 1))
  printf '%sFAIL%s  %s\n' "$C_FAIL" "$C_OFF" "$1"
}
skip() {
  RESULTS+=("SKIP  $1")
  printf '%sSKIP%s  %s\n' "$C_SKIP" "$C_OFF" "$1"
}

# run_step LABEL COMMAND...  -- output is kept in a log and shown only on failure.
run_step() {
  local label=$1
  shift
  local log
  log=$(mktemp "$TMP_DIR/step.XXXXXX")
  step "$label"
  if "$@" >"$log" 2>&1; then
    pass "$label"
  else
    fail "$label"
    printf '%s--- last output ---%s\n' "$C_DIM" "$C_OFF"
    tail -n 40 "$log" | sed 's/^/    /'
  fi
}

# shellcheck disable=SC2329  # invoked via trap or run_step
ruff_check() {
  if command -v ruff >/dev/null 2>&1; then
    ruff check .
  else
    "$PY" -m ruff check .
  fi
}

# shellcheck disable=SC2329  # invoked via trap or run_step
docker_smoke() {
  local image="imvt:test-$$" port health
  DOCKER_NAME="imvt-test-$$"
  docker info >/dev/null 2>&1 || {
    echo "docker daemon is not reachable"
    return 1
  }
  docker build -t "$image" "$REPO_ROOT" || return 1
  docker run -d --name "$DOCKER_NAME" -p 127.0.0.1::8080 "$image" >/dev/null || return 1
  port=$(docker port "$DOCKER_NAME" 8080/tcp | head -n 1)
  port=${port##*:}
  for ((i = 0; i < 30; i++)); do
    if health=$(curl -fsS "http://127.0.0.1:$port/api/health" 2>/dev/null); then
      echo "$health"
      return 0
    fi
    sleep 1
  done
  echo "health check did not pass within 30 s; container logs:"
  docker logs "$DOCKER_NAME" 2>&1 | tail -n 40
  return 1
}

# shellcheck disable=SC2329  # invoked via trap or run_step
install_smoke() {
  local prefix="$TMP_DIR/prefix" bin="$TMP_DIR/bin"
  bash "$REPO_ROOT/install.sh" --no-sumo --prefix "$prefix" --bin-dir "$bin" || return 1
  "$bin/imvt" version
}

# --- python checks -------------------------------------------------------------
run_step "ruff check ." ruff_check
run_step "pytest -q" "$PY" -m pytest -q

# --- frontend logic (node) -----------------------------------------------------
mapfile -t NODE_TESTS < <(find web-tests -type f \( -name '*.test.js' -o -name '*.test.mjs' \) 2>/dev/null | sort)
if ! command -v node >/dev/null 2>&1; then
  skip "node --test (node not installed)"
elif ((${#NODE_TESTS[@]} == 0)); then
  skip "node --test (no test files in web-tests/)"
else
  run_step "node --test web-tests/" node --test "${NODE_TESTS[@]}"
fi

# --- optional: docker image ----------------------------------------------------
if ((WITH_DOCKER)); then
  if command -v docker >/dev/null 2>&1; then
    run_step "docker build + /api/health" docker_smoke
  else
    fail "docker build + /api/health (docker not installed)"
  fi
fi

# --- optional: installer -------------------------------------------------------
if ((WITH_INSTALL)); then
  run_step "install.sh into temp prefix + imvt version" install_smoke
fi

step "summary"
for line in "${RESULTS[@]}"; do
  printf '  %s\n' "$line"
done

if ((FAILURES)); then
  printf '\n%s%d step(s) failed.%s\n' "$C_FAIL" "$FAILURES" "$C_OFF"
  exit 1
fi
printf '\n%sAll checks passed.%s\n' "$C_PASS" "$C_OFF"
exit 0
