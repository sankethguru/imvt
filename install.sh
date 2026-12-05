#!/usr/bin/env bash
# IMVT installer for Linux.
#
# Creates a Python virtualenv under the install prefix, installs this checkout
# into it with pip, links the `imvt` command onto PATH, installs the SUMO traffic
# simulator when it can (skip with --no-sumo) and optionally a systemd service.
# Run with --help for options.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly SCRIPT_DIR
readonly UNIT_TEMPLATE="$SCRIPT_DIR/packaging/imvt.service"
readonly SYSTEM_UNIT=/etc/systemd/system/imvt.service
readonly USER_UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/imvt.service"
readonly DESKTOP_TEMPLATE="$SCRIPT_DIR/packaging/imvt.desktop"
readonly ICON_PNG="$SCRIPT_DIR/imvt/web/img/icon-512.png"
readonly ICON_SVG="$SCRIPT_DIR/imvt/web/img/icon.svg"

if [[ -t 1 ]]; then
  C_INFO=$'\033[1;34m'
  C_WARN=$'\033[1;33m'
  C_ERR=$'\033[1;31m'
  C_OFF=$'\033[0m'
else
  C_INFO=""
  C_WARN=""
  C_ERR=""
  C_OFF=""
fi

info() { printf '%s==>%s %s\n' "$C_INFO" "$C_OFF" "$*"; }
warn() { printf '%swarning:%s %s\n' "$C_WARN" "$C_OFF" "$*" >&2; }
die() {
  printf '%serror:%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install IMVT into a virtualenv and put the `imvt` command on PATH.

Options:
  --prefix DIR        install location (default: /opt/imvt as root,
                      ~/.local/share/imvt otherwise)
  --bin-dir DIR       directory for the `imvt` link (default: /usr/local/bin
                      as root, ~/.local/bin otherwise)
  --no-sumo           do not install the SUMO traffic simulator. By default it is
                      installed with apt, dnf or pacman when run as root or when
                      sudo works; otherwise the command to run is printed.
  --with-sumo         install SUMO (this is the default; kept for old scripts)
  --service           install and start a systemd unit: a system unit as root,
                      a user unit otherwise
  --listen HOST:PORT  address the service listens on (default: 127.0.0.1:8080)
  --desktop           install the application launcher and icons into the
                      hicolor theme (system-wide as root, per user otherwise)
  --uninstall         remove the service, the command link, the desktop
                      launcher and the prefix
  -h, --help          show this help
EOF
}

IS_ROOT=0
if [[ $EUID -eq 0 ]]; then
  IS_ROOT=1
fi

if ((IS_ROOT)); then
  DEFAULT_PREFIX=/opt/imvt
  DEFAULT_BIN=/usr/local/bin
else
  DEFAULT_PREFIX="$HOME/.local/share/imvt"
  DEFAULT_BIN="$HOME/.local/bin"
fi

PREFIX=$DEFAULT_PREFIX
BIN_DIR=$DEFAULT_BIN
LISTEN=127.0.0.1:8080
WITH_SUMO=1
SERVICE=0
DESKTOP=0
UNINSTALL=0

while (($#)); do
  case $1 in
    --prefix | --bin-dir | --listen)
      (($# >= 2)) || die "$1 needs a value"
      case $1 in
        --prefix) PREFIX=$2 ;;
        --bin-dir) BIN_DIR=$2 ;;
        --listen) LISTEN=$2 ;;
      esac
      shift 2
      ;;
    --with-sumo)
      WITH_SUMO=1
      shift
      ;;
    --no-sumo)
      WITH_SUMO=0
      shift
      ;;
    --service)
      SERVICE=1
      shift
      ;;
    --desktop)
      DESKTOP=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

PREFIX=$(realpath -m -- "$PREFIX")
BIN_DIR=$(realpath -m -- "$BIN_DIR")

# Print the first interpreter on PATH that is Python >= 3.10 with venv and ensurepip.
find_python() {
  local candidate
  for candidate in python3.13 python3.12 python3.11 python3.10 python3; do
    if command -v "$candidate" >/dev/null 2>&1 &&
      "$candidate" -c 'import sys, venv, ensurepip; sys.exit(sys.version_info < (3, 10))' >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

install_sumo() {
  if command -v sumo >/dev/null 2>&1; then
    info "SUMO is already installed"
    return 0
  fi

  local -a cmd
  local -a refresh=()
  if command -v apt-get >/dev/null 2>&1; then
    cmd=(apt-get install -y sumo sumo-tools)
    refresh=(apt-get update)
  elif command -v dnf >/dev/null 2>&1; then
    cmd=(dnf install -y sumo)
  elif command -v pacman >/dev/null 2>&1; then
    cmd=(pacman -S --needed --noconfirm sumo)
  else
    warn "no apt, dnf or pacman found; install SUMO yourself (https://sumo.dlr.de/docs/Installing/index.html)"
    return 0
  fi

  local -a runner=()
  if ((IS_ROOT)); then
    :
  elif command -v sudo >/dev/null 2>&1 && { sudo -n true 2>/dev/null || [[ -t 0 ]]; }; then
    runner=(sudo)
    info "using sudo to install SUMO (you may be asked for your password)"
  else
    warn "SUMO was not installed: this needs root and sudo is not usable here."
    warn "IMVT still works with the analytic engine. To add SUMO later, run: sudo ${cmd[*]}"
    return 0
  fi

  info "installing SUMO"
  if ((${#refresh[@]})); then
    "${runner[@]}" "${refresh[@]}" || warn "package index refresh failed; trying the install anyway"
  fi
  if "${runner[@]}" "${cmd[@]}"; then
    command -v sumo >/dev/null 2>&1 || warn "SUMO packages installed but 'sumo' is not on PATH; set SUMO_HOME"
  else
    warn "SUMO installation failed; IMVT will run with the analytic engine only. Retry: sudo ${cmd[*]}"
  fi
}

install_app() {
  local py=$1
  info "creating virtualenv in $PREFIX/venv"
  mkdir -p -- "$PREFIX"
  "$py" -m venv "$PREFIX/venv"
  info "installing IMVT from $SCRIPT_DIR"
  "$PREFIX/venv/bin/python" -m pip install --quiet --upgrade pip
  "$PREFIX/venv/bin/python" -m pip install --quiet "$SCRIPT_DIR"
}

cache_dir() {
  if ((IS_ROOT)); then
    printf '%s' /var/cache/imvt
  else
    printf '%s' "${XDG_CACHE_HOME:-$HOME/.cache}/imvt"
  fi
}

create_cache_dir() {
  local dir
  dir=$(cache_dir)
  if mkdir -p -- "$dir" 2>/dev/null; then
    info "cache directory for OpenStreetMap responses: $dir (override with IMVT_CACHE_DIR)"
  else
    warn "could not create $dir; IMVT will skip its OpenStreetMap cache"
  fi
}

link_command() {
  local link="$BIN_DIR/imvt"
  if [[ -e $link && ! -L $link ]]; then
    die "$link exists and is not a symlink; remove it or choose --bin-dir"
  fi
  mkdir -p -- "$BIN_DIR"
  ln -sfn -- "$PREFIX/venv/bin/imvt" "$link"
  info "linked $link"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) warn "$BIN_DIR is not on PATH; add it to your shell profile" ;;
  esac
}

install_service() {
  local host port exec_path unit wanted protect_home
  host=${LISTEN%:*}
  port=${LISTEN##*:}
  if [[ $LISTEN != *:* || -z $host || ! $port =~ ^[0-9]+$ ]] || ((10#$port < 1 || 10#$port > 65535)); then
    die "--listen must be HOST:PORT, got '$LISTEN'"
  fi
  [[ -f $UNIT_TEMPLATE ]] || die "missing unit template $UNIT_TEMPLATE"
  exec_path="$PREFIX/venv/bin/imvt"

  if ((IS_ROOT)); then
    unit=$SYSTEM_UNIT
    wanted=multi-user.target
    protect_home=yes
    sed -e "s|@EXEC@|$exec_path|g" \
      -e "s|@HOST@|$host|g" \
      -e "s|@PORT@|$port|g" \
      -e "s|@WANTED_BY@|$wanted|g" \
      -e "s|@PROTECT_HOME@|$protect_home|g" \
      "$UNIT_TEMPLATE" >"$unit"
    chmod 0644 "$unit"
    info "wrote system unit $unit"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl daemon-reload
      systemctl enable --now imvt.service
    else
      warn "systemctl not found; unit written but not enabled"
    fi
  else
    unit=$USER_UNIT
    wanted=default.target
    # The venv lives under $HOME, so the user unit must be able to read it.
    protect_home=read-only
    mkdir -p -- "$(dirname -- "$unit")"
    sed -e "s|@EXEC@|$exec_path|g" \
      -e "s|@HOST@|$host|g" \
      -e "s|@PORT@|$port|g" \
      -e "s|@WANTED_BY@|$wanted|g" \
      -e "s|@PROTECT_HOME@|$protect_home|g" \
      -e '/^DynamicUser=/d' \
      "$UNIT_TEMPLATE" >"$unit"
    chmod 0644 "$unit"
    info "wrote user unit $unit"
    if command -v systemctl >/dev/null 2>&1 &&
      systemctl --user daemon-reload 2>/dev/null &&
      systemctl --user enable --now imvt.service; then
      info "user service enabled and started"
    else
      warn "could not start the user service (no user systemd session?)."
      warn "start it later with: systemctl --user enable --now imvt"
    fi
  fi
}

uninstall() {
  if [[ -f $SYSTEM_UNIT ]]; then
    if ((IS_ROOT)); then
      if command -v systemctl >/dev/null 2>&1; then
        systemctl disable --now imvt.service >/dev/null 2>&1 || true
      fi
      rm -f -- "$SYSTEM_UNIT"
      if command -v systemctl >/dev/null 2>&1; then
        systemctl daemon-reload || true
      fi
      info "removed system unit $SYSTEM_UNIT"
    else
      warn "system unit $SYSTEM_UNIT exists; run with sudo to remove it"
    fi
  fi

  if [[ -f $USER_UNIT ]]; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now imvt.service >/dev/null 2>&1 || true
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    rm -f -- "$USER_UNIT"
    info "removed user unit $USER_UNIT"
  fi

  remove_desktop "${XDG_DATA_HOME:-$HOME/.local/share}"
  remove_desktop /usr/share

  local link="$BIN_DIR/imvt"
  if [[ -L $link && $(readlink -- "$link") == "$PREFIX/venv/bin/imvt" ]]; then
    rm -f -- "$link"
    info "removed $link"
  fi

  if [[ -d $PREFIX/venv ]]; then
    case $PREFIX in
      "" | / | "$HOME") die "refusing to remove prefix '$PREFIX'" ;;
    esac
    rm -rf -- "$PREFIX"
    info "removed $PREFIX"
  else
    info "nothing to remove under $PREFIX"
  fi
}

desktop_data_dir() {
  if ((IS_ROOT)); then
    printf '%s' /usr/share
  else
    printf '%s' "${XDG_DATA_HOME:-$HOME/.local/share}"
  fi
}

refresh_desktop_caches() {
  local data=$1
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f "$data/icons/hicolor" >/dev/null 2>&1 || true
  fi
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q "$data/applications" >/dev/null 2>&1 || true
  fi
}

install_desktop() {
  [[ -f $DESKTOP_TEMPLATE && -f $ICON_PNG && -f $ICON_SVG ]] ||
    die "missing desktop launcher or icon files under $SCRIPT_DIR"
  local data
  data=$(desktop_data_dir)
  install -Dm644 -- "$DESKTOP_TEMPLATE" "$data/applications/imvt.desktop"
  install -Dm644 -- "$ICON_PNG" "$data/icons/hicolor/512x512/apps/imvt.png"
  install -Dm644 -- "$ICON_SVG" "$data/icons/hicolor/scalable/apps/imvt.svg"
  refresh_desktop_caches "$data"
  info "installed desktop launcher and icons under $data"
}

# remove_desktop DATA_DIR: removes the launcher and icons from one hicolor root.
remove_desktop() {
  local data=$1 f removed=0
  for f in "$data/applications/imvt.desktop" \
    "$data/icons/hicolor/512x512/apps/imvt.png" \
    "$data/icons/hicolor/scalable/apps/imvt.svg"; do
    [[ -e $f || -L $f ]] || continue
    if [[ -w $(dirname -- "$f") ]]; then
      rm -f -- "$f"
      removed=1
    else
      warn "cannot remove $f (run with sudo)"
    fi
  done
  if ((removed)); then
    refresh_desktop_caches "$data"
    info "removed desktop launcher and icons from $data"
  fi
}

next_steps() {
  printf '\n%sIMVT is installed.%s\n\n' "$C_INFO" "$C_OFF"
  printf '  imvt version\n'
  printf '  imvt serve --host 127.0.0.1 --port 8080    # then open http://127.0.0.1:8080\n'
  if command -v sumo >/dev/null 2>&1; then
    printf '  SUMO: found\n'
  else
    printf '  SUMO: not installed (optional; re-run without --no-sumo, or install the sumo package)\n'
  fi
  if ((SERVICE)); then
    if ((IS_ROOT)); then
      printf '  service: systemctl status imvt\n'
    else
      printf '  service: systemctl --user status imvt\n'
    fi
  fi
  printf '\nTo uninstall: %s --uninstall\n' "$0"
}

main() {
  if ((UNINSTALL)); then
    uninstall
    exit 0
  fi

  [[ $(uname -s) == Linux ]] || die "install.sh supports Linux only; see README.md for other platforms"

  local py
  py=$(find_python) ||
    die "Python 3.10+ with the venv module is required (Debian/Ubuntu: sudo apt install python3-venv)"
  info "using $("$py" -V) at $py"

  if ((WITH_SUMO)); then
    install_sumo
  fi
  install_app "$py"
  link_command
  create_cache_dir
  if ((SERVICE)); then
    install_service
  fi
  if ((DESKTOP)); then
    install_desktop
  fi
  next_steps
}

main "$@"
