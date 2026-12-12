#!/usr/bin/env bash
set -euo pipefail

# QA container bootstrap helper
# Subcommands:
#   start-sshd          Start sshd for peer tunnel tests
#   init-repos          Create sample git repos (and a symlink repo) in ~/work/
#   install-keep [...]  Install herdr-keep from /repo (read-only) using QA_KEEPD_BIN
#   preseed-welcome     Mark Herdr first-run welcome finished in shared.json
#   start-x11           Start Xvfb (QA_SCREEN, default 1440x900x24) + openbox
#   start-core          Start herdr-core server
#   start-app           Start herdr-app in background with software Vulkan (lavapipe)
#   wait-ui [timeout]   Wait for keep-sidebar and keep-header to register on ui-bridge
#   ui [...]            Run `herdr-keepd ui ...` against the running session
#   shot [out.png]      Capture screenshot via scrot

find_lavapipe_icd() {
  for p in /usr/share/vulkan/icd.d/lvp_icd*.json /etc/vulkan/icd.d/lvp_icd*.json; do
    if [ -f "$p" ]; then
      echo "$p"
      return 0
    fi
  done
  return 1
}

case "${1:-}" in
  start-sshd)
    mkdir -p /run/sshd
    /usr/sbin/sshd
    ;;
  init-repos)
    mkdir -p "$HOME/work" "$HOME/scratch"
    for name in alpha beta-app; do
      d="$HOME/work/$name"
      if [ ! -d "$d/.git" ]; then
        mkdir -p "$d/src"
        git -C "$d" init -b main >/dev/null
        git -C "$d" config user.name "QA User"
        git -C "$d" config user.email "qa@example.com"
        cat > "$d/README.md" <<EOF
# $name
QA test repository.
EOF
        cat > "$d/src/index.ts" <<'EOF'
export function greet(name: string): string {
  return `hello ${name}`;
}
EOF
        git -C "$d" add .
        git -C "$d" commit -m "init $name" >/dev/null
      fi
    done
    if [ ! -e "$HOME/work/symlink-repo" ]; then
      ln -s "$HOME/work/alpha" "$HOME/work/symlink-repo"
    fi
    ;;
  install-keep)
    shift || true
    for arg in "$@"; do
      if [ "$arg" = "--qa-bridge" ]; then
        export HERDR_KEEP_UI_BRIDGE=1
        break
      fi
    done
    python3 /repo/scripts/install.py --prebuilt-bin "${QA_KEEPD_BIN:-/usr/local/bin/herdr-keepd}" --start-daemon --reset-layout-state "$@"
    ;;
  preseed-welcome)
    mkdir -p "${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
    python3 - <<'PYEOF'
import json, os
from pathlib import Path
p = Path(os.environ.get("HERDR_APP_HOME") or (Path.home() / ".config" / "herdr-app")) / "shared.json"
data = {}
if p.is_file():
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        data = {}
data.setdefault("layout", "keep")
data["frame.welcomed"] = "finished"
p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
PYEOF
    ;;
  start-x11)
    export DISPLAY="${DISPLAY:-:99}"
    screen="${QA_SCREEN:-1440x900x24}"
    if ! pgrep -x Xvfb >/dev/null; then
      Xvfb "$DISPLAY" -screen 0 "$screen" -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
      for _ in $(seq 1 40); do
        if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
          break
        fi
        sleep 0.1
      done
    fi
    if ! pgrep -x openbox >/dev/null; then
      openbox >/tmp/openbox.log 2>&1 &
      sleep 0.5
    fi
    ;;
  start-core)
    hc server start --json
    ;;
  start-app)
    export DISPLAY="${DISPLAY:-:99}"
    if [ -z "${VK_ICD_FILENAMES:-}" ]; then
      ICD="$(find_lavapipe_icd || true)"
      if [ -n "$ICD" ]; then
        export VK_ICD_FILENAMES="$ICD"
        export VK_DRIVER_FILES="$ICD"
      fi
    fi
    export LIBGL_ALWAYS_SOFTWARE=1
    nohup herdr-app >/tmp/herdr-app.log 2>&1 &
    pid=$!
    echo "$pid" > /tmp/herdr-app.pid
    sleep 1.5
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "herdr-app exited prematurely (pid=$pid); tail /tmp/herdr-app.log:" >&2
      tail -n 40 /tmp/herdr-app.log >&2 || true
      exit 1
    fi
    echo "herdr-app running (pid=$pid)"
    ;;
  wait-ui)
    timeout_s="${2:-20}"
    keepd_bin="${QA_KEEPD_BIN:-/usr/local/bin/herdr-keepd}"
    if ! "$keepd_bin" ui --help >/dev/null 2>&1; then
      echo "ERROR: $keepd_bin lacks the 'ui' subcommand (build Linux QA binary with --features ui-bridge)." >&2
      exit 2
    fi
    deadline=$((SECONDS + timeout_s))
    while [ "$SECONDS" -lt "$deadline" ]; do
      if out=$("$keepd_bin" ui instances 2>/dev/null); then
        if python3 - "$out" <<'PYEOF'
import json, sys
data = json.loads(sys.argv[1])
mods = {item.get("mod") for item in (data.get("instances") or [])}
sys.exit(0 if {"keep-sidebar", "keep-header"}.issubset(mods) else 1)
PYEOF
        then
          echo "ui-bridge ready (keep-sidebar + keep-header registered)"
          exit 0
        fi
      fi
      sleep 0.25
    done
    echo "Timed out after ${timeout_s}s waiting for ui-bridge instances" >&2
    "$keepd_bin" ui instances >&2 || true
    tail -n 40 /tmp/herdr-app.log >&2 || true
    exit 1
    ;;
  ui)
    shift || true
    keepd_bin="${QA_KEEPD_BIN:-/usr/local/bin/herdr-keepd}"
    if ! "$keepd_bin" ui --help >/dev/null 2>&1; then
      echo "ERROR: $keepd_bin lacks the 'ui' subcommand (build Linux QA binary with --features ui-bridge)." >&2
      exit 2
    fi
    exec "$keepd_bin" ui "$@"
    ;;
  diff)
    before="${2:-}"
    after="${3:-}"
    if [ -z "$before" ] || [ -z "$after" ]; then
      echo "Usage: $0 diff <before.json> <after.json>" >&2
      exit 2
    fi
    diff -u "$before" "$after" || true
    ;;
  shot)
    out="${2:-/tmp/shot.png}"
    DISPLAY="${DISPLAY:-:99}" scrot -z "$out"
    echo "$out"
    ;;
  *)
    echo "Usage: $0 {start-sshd|init-repos|install-keep|preseed-welcome|start-x11|start-core|start-app|wait-ui|ui|diff|shot}" >&2
    exit 1
    ;;
esac
