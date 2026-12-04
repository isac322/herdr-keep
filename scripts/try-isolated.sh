#!/usr/bin/env bash
set -euo pipefail

# Launch Herdr with this checkout of herdr-keep inside a 4-layer sandbox
# (herdr-app, herdr-core, herdr-keepd, HOME/XDG) and clean everything on exit.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

NO_BUILD=0
NO_DAEMON=0
KEEP_SANDBOX=0
PREBUILT_BIN=""

usage() {
  cat <<'EOF'
Usage: scripts/try-isolated.sh [options]

Launch an isolated sandbox Herdr window for this herdr-keep checkout.
Never touches your real ~/.config/herdr-app, herdr-core, or herdr-keepd state,
and automatically stops sandbox daemons and deletes the temp dir on exit.

Options:
  --no-build             Reuse existing dist/ instead of running bun build
  --no-daemon            Skip starting sandbox herdr-keepd (--no-native install)
  --prebuilt-bin <path>  Use a specific schema-compatible herdr-keepd binary
  --keep-sandbox         Preserve temp sandbox dir after exit for inspection
  -h, --help             Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --no-daemon)
      NO_DAEMON=1
      shift
      ;;
    --keep-sandbox)
      KEEP_SANDBOX=1
      shift
      ;;
    --prebuilt-bin)
      [[ $# -ge 2 ]] || { echo "ERROR: --prebuilt-bin requires a path" >&2; exit 2; }
      PREBUILT_BIN="$2"
      shift 2
      ;;
    --prebuilt-bin=*)
      PREBUILT_BIN="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

REAL_HOME="${HOME:-}"
REAL_USER="${USER:-$(id -un)}"

# Resolve existing tools/daemons from the user's real environment before switching HOME.
EXTRA_PATHS=()
if [[ -n "$REAL_HOME" ]]; then
  EXTRA_PATHS+=(
    "$REAL_HOME/.local/libexec/herdr-keepd"
    "$REAL_HOME/.nix-profile/bin"
    "$REAL_HOME/.local/bin"
    "$REAL_HOME/.config/herdr-app/bin"
    "$REAL_HOME/.bun/bin"
  )
fi
EXTRA_PATHS+=(
  "/etc/profiles/per-user/$REAL_USER/bin"
  "/run/current-system/sw/bin"
  "/opt/homebrew/bin"
  "/usr/local/bin"
)
for p in "${EXTRA_PATHS[@]}"; do
  if [[ -d "$p" && ":$PATH:" != *":$p:"* ]]; then
    PATH="$PATH:$p"
  fi
done
export PATH

# Preserve X11 auth when XAUTHORITY is unset before overriding HOME.
if [[ -z "${XAUTHORITY:-}" && -n "$REAL_HOME" && -f "$REAL_HOME/.Xauthority" ]]; then
  export XAUTHORITY="$REAL_HOME/.Xauthority"
fi

for cmd in herdr-app hc python3 git; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: required command '$cmd' not found in PATH." >&2
    exit 1
  fi
done

HERDR_VER_OUT="$(herdr-app --version 2>/dev/null || true)"
HERDR_VER="$(echo "$HERDR_VER_OUT" | sed -n 's/.*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n1)"
echo "herdr-app: ${HERDR_VER_OUT:-unknown}"
if [[ -n "$HERDR_VER" ]]; then
  if ! python3 -c '
import sys
v = tuple(int(x) for x in sys.argv[1].split(".")[:3])
sys.exit(0 if v >= (0, 1, 19) else 1)
' "$HERDR_VER"; then
    echo "WARN: herdr-app $HERDR_VER < 0.1.19; Settings > Look layout options require 0.1.19+." >&2
  fi
fi

# Build client JS bundle using REAL_HOME so bun/npm caches still work.
if [[ "$NO_BUILD" -eq 0 ]]; then
  run_bun_build() {
    if command -v bun >/dev/null 2>&1; then
      (
        cd "$REPO_ROOT"
        if [[ ! -d node_modules ]]; then
          bun install --frozen-lockfile
        fi
        bun run build
      )
    elif command -v nix >/dev/null 2>&1; then
      (
        cd "$REPO_ROOT"
        nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#bun -c \
          sh -c '([ -d node_modules ] || bun install --frozen-lockfile) && bun run build'
      )
    else
      echo "ERROR: 'bun' not found in PATH (and 'nix' unavailable). Install bun or pass --no-build with prebuilt dist/." >&2
      exit 1
    fi
  }
  echo "Building client bundle..."
  run_bun_build
else
  if [[ ! -f "$REPO_ROOT/dist/src/keep_core.js" ]]; then
    echo "ERROR: --no-build set, but $REPO_ROOT/dist/src/keep_core.js is missing." >&2
    exit 1
  fi
fi

daemon_schema_ok() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  local out
  out="$("$bin" version --json 2>/dev/null || true)"
  [[ -n "$out" ]] || return 1
  python3 - "$REPO_ROOT/protocol/schema_version.json" "$out" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1], encoding="utf-8"))
need = int(cfg["client"]["schema_version"])
ver = json.loads(sys.argv[2])
sr = ver.get("schema_range") or {}
smin = int(sr.get("min", 0))
smax = int(sr.get("max", 0))
sys.exit(0 if smin <= need <= smax else 1)
PY
}

RESOLVED_DAEMON_BIN=""
if [[ "$NO_DAEMON" -eq 0 ]]; then
  if [[ -n "$PREBUILT_BIN" ]]; then
    if [[ ! -x "$PREBUILT_BIN" ]]; then
      echo "ERROR: --prebuilt-bin is not executable: $PREBUILT_BIN" >&2
      exit 1
    fi
    if ! daemon_schema_ok "$PREBUILT_BIN"; then
      echo "ERROR: --prebuilt-bin ($PREBUILT_BIN) failed schema_range check for $REPO_ROOT/protocol/schema_version.json" >&2
      exit 1
    fi
    RESOLVED_DAEMON_BIN="$(cd "$(dirname "$PREBUILT_BIN")" && pwd)/$(basename "$PREBUILT_BIN")"
  else
    CANDIDATES=(
      "$REPO_ROOT/server/target/debug/herdr-keepd"
      "$REPO_ROOT/server/target/release/herdr-keepd"
    )
    if PATH_KEEPD="$(command -v herdr-keepd 2>/dev/null || true)"; then
      [[ -n "$PATH_KEEPD" ]] && CANDIDATES+=("$PATH_KEEPD")
    fi
    for cand in "${CANDIDATES[@]}"; do
      if daemon_schema_ok "$cand"; then
        RESOLVED_DAEMON_BIN="$cand"
        break
      fi
    done
  fi
  if [[ -n "$RESOLVED_DAEMON_BIN" ]]; then
    echo "Using compatible herdr-keepd: $RESOLVED_DAEMON_BIN"
  else
    echo "No local schema-compatible herdr-keepd found; installer will try release download into sandbox."
  fi
fi

# Keep SANDBOX/HOME/session short so Unix domain sockets stay well below sun_path limits (104B macOS / 108B Linux).
SANDBOX="$(mktemp -d /tmp/hk.XXXXXX)"
FAKE_HOME="$SANDBOX/h"
APP_HOME="$SANDBOX/app"
SAMPLE_REPO="$SANDBOX/work/sample-repo"
SANDBOX_SESSION="ks$$"
SANDBOX_APP_ID="herdr-keep-sandbox-$$"
CORE_SOCK=""
SANDBOX_DAEMON_BIN=""
APP_PID=""
CLEANED=0

mkdir -p \
  "$FAKE_HOME/.config" \
  "$FAKE_HOME/.local/share" \
  "$FAKE_HOME/.local/state" \
  "$FAKE_HOME/.cache" \
  "$APP_HOME" \
  "$SAMPLE_REPO"

# Suppress zsh's first-run interactive wizard when opening a fresh sandbox terminal.
: > "$FAKE_HOME/.zshrc"

# Create a clean git repo inside the sandbox so New Project / Files can be exercised immediately.
(
  cd "$SAMPLE_REPO"
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git init -q -b main
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git config user.name "Herdr Keep Sandbox"
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git config user.email "sandbox@example.invalid"
  printf '# Sample Sandbox Repo\n\nSafe to edit or discard.\n' > README.md
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git add README.md
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git commit -q -m "chore: initial sandbox commit"
)

# Isolate herdr-core / herdr-keepd / herdr-app / HOME+XDG while keeping display server vars intact.
unset HC_TERMINAL_ID HC_TERMINAL_SOCKET HC_SOCKET HC_SCOPE \
      HERDR_CORE_SOCK HERDR_KEEPD_STATE_DIR HERDR_KEEPD_PORT \
      HERDR_APP_HOME HERDR_APP_ID

export HOME="$FAKE_HOME"
export XDG_CONFIG_HOME="$FAKE_HOME/.config"
export XDG_DATA_HOME="$FAKE_HOME/.local/share"
export XDG_STATE_HOME="$FAKE_HOME/.local/state"
export XDG_CACHE_HOME="$FAKE_HOME/.cache"
export HERDR_APP_HOME="$APP_HOME"
export HERDR_APP_ID="$SANDBOX_APP_ID"
export HC_SESSION="$SANDBOX_SESSION"

kill_pid_if_alive() {
  local pid="$1"
  [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      kill -0 "$pid" 2>/dev/null || return 0
      sleep 0.1
    done
    kill -9 "$pid" 2>/dev/null || true
  fi
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [[ "$CLEANED" -eq 1 ]]; then
    return "$rc"
  fi
  CLEANED=1
  set +e

  if [[ -n "$APP_PID" ]]; then
    kill_pid_if_alive "$APP_PID"
  fi

  if [[ -n "$SANDBOX_DAEMON_BIN" && -x "$SANDBOX_DAEMON_BIN" ]]; then
    "$SANDBOX_DAEMON_BIN" stop --session default >/dev/null 2>&1 || true
  fi
  local daemon_pid_file="$FAKE_HOME/.local/state/herdr-keepd/default/daemon.pid"
  if [[ -f "$daemon_pid_file" ]]; then
    kill_pid_if_alive "$(tr -d '[:space:]' < "$daemon_pid_file" 2>/dev/null || true)"
  fi

  hc server stop >/dev/null 2>&1 || true
  local core_state_dir="$FAKE_HOME/.local/state/herdr-core/$SANDBOX_SESSION"
  if [[ -f "$core_state_dir/core.json" ]]; then
    local core_pid
    core_pid="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("pid") or "")' "$core_state_dir/core.json" 2>/dev/null || true)"
    kill_pid_if_alive "$core_pid"
  fi
  if [[ -n "${XDG_RUNTIME_DIR:-}" ]]; then
    rm -f "$XDG_RUNTIME_DIR/herdr-core/${SANDBOX_SESSION}.sock" 2>/dev/null || true
  fi
  rm -f "$core_state_dir/${SANDBOX_SESSION}.sock" 2>/dev/null || true

  if [[ "$KEEP_SANDBOX" -eq 0 ]]; then
    rm -rf "$SANDBOX"
    echo "Sandbox cleaned up: $SANDBOX (session: $SANDBOX_SESSION)"
  else
    echo "Sandbox preserved (--keep-sandbox): $SANDBOX (session: $SANDBOX_SESSION)"
  fi
  return "$rc"
}

trap cleanup EXIT INT TERM

# 1. Start isolated herdr-core and confirm socket + zero pre-existing terminals.
echo "Starting isolated herdr-core (HC_SESSION=$SANDBOX_SESSION)..."
hc server start >/dev/null
if [[ -n "${XDG_RUNTIME_DIR:-}" && -S "$XDG_RUNTIME_DIR/herdr-core/${SANDBOX_SESSION}.sock" ]]; then
  CORE_SOCK="$XDG_RUNTIME_DIR/herdr-core/${SANDBOX_SESSION}.sock"
elif [[ -S "$FAKE_HOME/.local/state/herdr-core/${SANDBOX_SESSION}/${SANDBOX_SESSION}.sock" ]]; then
  CORE_SOCK="$FAKE_HOME/.local/state/herdr-core/${SANDBOX_SESSION}/${SANDBOX_SESSION}.sock"
else
  echo "ERROR: could not locate isolated herdr-core socket for session $SANDBOX_SESSION" >&2
  exit 1
fi
export HERDR_CORE_SOCK="$CORE_SOCK"

LIVE_COUNT="$(hc ls --json | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d.get("terminals", [])))')"
if [[ "$LIVE_COUNT" -ne 0 ]]; then
  echo "ERROR: isolation check failed; expected 0 terminals in sandbox herdr-core, found $LIVE_COUNT" >&2
  exit 1
fi

# 2. Pre-seed sandbox shared.json and install herdr-keep into APP_HOME.
printf '{"layout":"keep","frame.welcomed":"finished"}\n' > "$APP_HOME/shared.json"

INSTALL_ARGS=(
  --app-home "$APP_HOME"
  --no-restart-daemon
  --gemini-hooks=off
  --git-hooks=off
  --reset-layout-state
)
if [[ "$NO_DAEMON" -eq 1 ]]; then
  INSTALL_ARGS+=(--no-native)
elif [[ -n "$RESOLVED_DAEMON_BIN" ]]; then
  INSTALL_ARGS+=(--prebuilt-bin "$RESOLVED_DAEMON_BIN")
fi

python3 "$REPO_ROOT/scripts/install.py" "${INSTALL_ARGS[@]}"

# 3. Verify keep layout, preview, and all mods exist in APP_HOME before launching UI.
python3 - "$REPO_ROOT/manifest.json" "$APP_HOME" <<'PY'
import json, pathlib, sys
manifest = json.load(open(sys.argv[1], encoding="utf-8"))
app_home = pathlib.Path(sys.argv[2])
layout_name = manifest.get("layout", "keep")
layout_file = app_home / "layouts" / f"{layout_name}.json"
assert layout_file.is_file(), f"Missing installed layout: {layout_file}"
layout_data = json.loads(layout_file.read_text(encoding="utf-8"))
preview = layout_data.get("preview")
if preview:
    preview_file = app_home / preview
    assert preview_file.is_file(), f"Missing installed preview asset: {preview_file}"
missing = [m["name"] for m in manifest.get("mods", []) if not (app_home / "mods" / m["name"] / "main.js").is_file()]
assert not missing, f"Missing installed mods: {missing}"
print(f"Verified sandbox install: layout={layout_name}, preview={preview}, mods={len(manifest.get('mods', []))}")
PY

# 4. Start isolated herdr-keepd (--session default under FAKE_HOME -> matches KeepClient defaultWsJsonPath).
if [[ "$NO_DAEMON" -eq 0 ]]; then
  if [[ -x "$APP_HOME/bin/herdr-keepd" ]]; then
    SANDBOX_DAEMON_BIN="$APP_HOME/bin/herdr-keepd"
  elif [[ -n "$RESOLVED_DAEMON_BIN" ]]; then
    SANDBOX_DAEMON_BIN="$RESOLVED_DAEMON_BIN"
  fi
  if [[ -n "$SANDBOX_DAEMON_BIN" ]]; then
    echo "Starting isolated herdr-keepd ($SANDBOX_DAEMON_BIN --session default)..."
    "$SANDBOX_DAEMON_BIN" serve --daemon --session default
    WS_JSON="$FAKE_HOME/.local/state/herdr-keepd/default/ws.json"
    for _ in $(seq 1 50); do
      [[ -f "$WS_JSON" ]] && break
      sleep 0.1
    done
    if [[ ! -f "$WS_JSON" ]]; then
      echo "ERROR: isolated herdr-keepd did not create $WS_JSON" >&2
      exit 1
    fi
    "$SANDBOX_DAEMON_BIN" status --session default --json
  else
    echo "WARN: herdr-keepd unavailable; continuing without sandbox daemon." >&2
  fi
fi

cat <<EOF

=== Isolated herdr-keep sandbox ready ===
  SANDBOX       : $SANDBOX
  HERDR_APP_HOME: $APP_HOME
  HC_SESSION    : $SANDBOX_SESSION
  HERDR_CORE_SOCK: $CORE_SOCK
  SAMPLE_REPO   : $SAMPLE_REPO
  Cleanup       : automatic on window close / Ctrl+C
  Force cleanup : kill \$(cat "$FAKE_HOME/.local/state/herdr-keepd/default/daemon.pid" 2>/dev/null) 2>/dev/null; HOME="$FAKE_HOME" XDG_STATE_HOME="$FAKE_HOME/.local/state" HC_SESSION="$SANDBOX_SESSION" hc server stop 2>/dev/null; rm -rf "$SANDBOX"

EOF

set +e
herdr-app &
APP_PID=$!
wait "$APP_PID"
APP_RC=$?
APP_PID=""
set -e
exit "$APP_RC"
