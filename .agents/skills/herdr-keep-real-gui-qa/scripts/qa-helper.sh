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
    echo $! > /tmp/herdr-app.pid
    sleep 1.5
    ;;
  shot)
    out="${2:-/tmp/shot.png}"
    DISPLAY="${DISPLAY:-:99}" scrot -z "$out"
    echo "$out"
    ;;
  *)
    echo "Usage: $0 {start-sshd|init-repos|install-keep|preseed-welcome|start-x11|start-core|start-app|shot}" >&2
    exit 1
    ;;
esac
