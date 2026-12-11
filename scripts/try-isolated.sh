#!/usr/bin/env bash
set -euo pipefail

# Launch Herdr with this checkout of herdr-keep inside a 4-layer sandbox
# (herdr-app, herdr-core, herdr-keepd, HOME/XDG) and clean everything on exit.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

NO_BUILD=0
NO_PRESTART_DAEMON=0
KEEP_SANDBOX=0
PREBUILT_BIN=""
APP_BIN=""

usage() {
  cat <<'EOF'
Usage: scripts/try-isolated.sh [options]

Launch an isolated sandbox Herdr window for this herdr-keep checkout.
Never touches your real ~/.config/herdr-app, herdr-core, or herdr-keepd state,
and automatically stops sandbox processes and deletes the temp dir on exit.

Options:
  --no-build               Reuse existing dist/ instead of running bun build
  --no-prestart-daemon     Skip prestarting sandbox herdr-keepd (--no-native install);
                           keep-header may still auto-start an installed daemon from PATH
                           inside the isolated sandbox HOME
  --prebuilt-bin <path>    Use a specific schema-compatible herdr-keepd binary
  --app-bin <path>         Use a specific native herdr-app binary or macOS .app executable
  --keep-sandbox           Preserve temp sandbox dir after exit for inspection
  -h, --help               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --no-prestart-daemon)
      NO_PRESTART_DAEMON=1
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
    --app-bin)
      [[ $# -ge 2 ]] || { echo "ERROR: --app-bin requires a path" >&2; exit 2; }
      APP_BIN="$2"
      shift 2
      ;;
    --app-bin=*)
      APP_BIN="${1#*=}"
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

for cmd in hc python3 git; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: required command '$cmd' not found in PATH." >&2
    exit 1
  fi
done

resolve_cli_bin() {
  python3 - "$1" <<'PY'
import os, shutil, sys
raw = os.path.expanduser(sys.argv[1])
has_sep = (os.sep in raw) or (os.altsep and os.altsep in raw)
resolved = os.path.abspath(raw) if has_sep else (shutil.which(raw) or os.path.abspath(raw))
print(resolved)
PY
}

RESOLVED_APP_BIN=""
if [[ -n "$APP_BIN" ]]; then
  RESOLVED_APP_BIN="$(resolve_cli_bin "$APP_BIN")"
  if [[ ! -x "$RESOLVED_APP_BIN" ]]; then
    echo "ERROR: --app-bin is not executable: $APP_BIN (resolved: $RESOLVED_APP_BIN)" >&2
    exit 1
  fi
elif ! command -v herdr-app >/dev/null 2>&1; then
  echo "ERROR: required command 'herdr-app' not found in PATH." >&2
  exit 1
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
if [[ "$NO_PRESTART_DAEMON" -eq 0 ]]; then
  if [[ -n "$PREBUILT_BIN" ]]; then
    # Resolve explicit path or bare PATH name before validating executable and schema.
    RESOLVED_PREBUILT="$(resolve_cli_bin "$PREBUILT_BIN")"
    if [[ ! -x "$RESOLVED_PREBUILT" ]]; then
      echo "ERROR: --prebuilt-bin is not executable: $PREBUILT_BIN (resolved: $RESOLVED_PREBUILT)" >&2
      exit 1
    fi
    if ! daemon_schema_ok "$RESOLVED_PREBUILT"; then
      echo "ERROR: --prebuilt-bin ($RESOLVED_PREBUILT) failed schema_range check for $REPO_ROOT/protocol/schema_version.json" >&2
      exit 1
    fi
    RESOLVED_DAEMON_BIN="$RESOLVED_PREBUILT"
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
SANDBOX_BIN_DIR="$SANDBOX/bin"
SAMPLE_REPO="$SANDBOX/work/sample-repo"
SANDBOX_SESSION="ks$$"
SANDBOX_APP_ID="herdr-keep-sandbox-$$"
SANDBOX_KEEPD_STATE_DIR="$FAKE_HOME/.local/state/herdr-keepd/default"
CORE_SOCK="$SANDBOX/core.sock"
CORE_STARTED=0
SANDBOX_DAEMON_BIN=""
DAEMON_PID=""
SANDBOX_HERDR_APP=""
APP_PID=""
CLEANED=0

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
    wait "$APP_PID" 2>/dev/null || true
    APP_PID=""
  fi

  if [[ -n "$DAEMON_PID" ]]; then
    if [[ -n "$SANDBOX_DAEMON_BIN" && -x "$SANDBOX_DAEMON_BIN" ]]; then
      HERDR_KEEPD_STATE_DIR="$SANDBOX_KEEPD_STATE_DIR" "$SANDBOX_DAEMON_BIN" stop --session default >/dev/null 2>&1 || true
    fi
    kill_pid_if_alive "$DAEMON_PID"
    wait "$DAEMON_PID" 2>/dev/null || true
    DAEMON_PID=""
  fi

  if [[ "$CORE_STARTED" -eq 1 ]]; then
    HC_SOCKET="$CORE_SOCK" hc server stop >/dev/null 2>&1 || true
    local core_state_dir="$FAKE_HOME/.local/state/herdr-core/$SANDBOX_SESSION"
    if [[ -f "$core_state_dir/core.json" ]]; then
      local core_pid
      core_pid="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("pid") or "")' "$core_state_dir/core.json" 2>/dev/null || true)"
      kill_pid_if_alive "$core_pid"
    fi
    rm -f "$CORE_SOCK" "${CORE_SOCK%.sock}.holder.sock" 2>/dev/null || true
  fi

  if [[ "$KEEP_SANDBOX" -eq 0 ]]; then
    rm -rf "$SANDBOX"
    echo "Sandbox cleaned up: $SANDBOX (session: $SANDBOX_SESSION)"
  else
    echo "Sandbox preserved (--keep-sandbox): $SANDBOX (session: $SANDBOX_SESSION)"
  fi
  return "$rc"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p \
  "$FAKE_HOME/.config" \
  "$FAKE_HOME/.local/share" \
  "$FAKE_HOME/.local/state" \
  "$FAKE_HOME/.cache" \
  "$APP_HOME" \
  "$SANDBOX_BIN_DIR" \
  "$SAMPLE_REPO"

# Suppress zsh's first-run interactive wizard when opening a fresh sandbox terminal.
: > "$FAKE_HOME/.zshrc"

is_native_executable() {
  local bin="$1"
  [[ -f "$bin" && -x "$bin" ]] || return 1
  python3 - "$(uname -s)" "$bin" <<'PY'
import sys
os_name, path = sys.argv[1], sys.argv[2]
with open(path, "rb") as f:
    head = f.read(4)
if os_name == "Darwin":
    macho = {
        b"\xfe\xed\xfa\xce", b"\xce\xfa\xed\xfe",
        b"\xfe\xed\xfa\xcf", b"\xcf\xfa\xed\xfe",
        b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca",
        b"\xca\xfe\xba\xbf", b"\xbf\xba\xfe\xca",
    }
    sys.exit(0 if head in macho else 1)
sys.exit(0 if head == b"\x7fELF" else 1)
PY
}

# Isolate herdr-app binary inside the sandbox BEFORE executing any --version or check command.
prepare_sandbox_herdr_app() {
  local raw_bin real_bin
  raw_bin="${RESOLVED_APP_BIN:-$(command -v herdr-app)}"
  real_bin="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$raw_bin")" || return 1

  local candidate="$real_bin"
  # Parse wrapper scripts (#!) without executing them; validate the target native executable before copying.
  if ! is_native_executable "$candidate"; then
    local wrapped=""
    if python3 -c 'import sys; sys.exit(0 if open(sys.argv[1],"rb").read(2)==b"#!" else 1)' "$candidate" 2>/dev/null; then
      wrapped="$(python3 - "$candidate" <<'PY'
import os, re, shlex, sys
text = open(sys.argv[1], "r", encoding="utf-8", errors="ignore").read()
target = ""
for line in text.splitlines():
    s = line.strip()
    if not s or s.startswith("#"):
        continue
    if re.search(r'(^|[;&|]\s*)exec\b', s):
        try:
            tokens = shlex.split(s)
        except ValueError:
            continue
        if "exec" in tokens:
            idx = tokens.index("exec") + 1
            while idx < len(tokens) and tokens[idx].startswith("-"):
                if tokens[idx] == "-a" and idx + 1 < len(tokens):
                    idx += 2
                else:
                    idx += 1
            if idx < len(tokens) and os.path.isabs(tokens[idx]) and os.path.isfile(tokens[idx]):
                target = os.path.realpath(tokens[idx])
                break
print(target)
PY
)"
    fi
    if [[ -n "$wrapped" ]] && is_native_executable "$wrapped"; then
      candidate="$wrapped"
    else
      echo "ERROR: herdr-app ($real_bin) is not a supported native executable or isolatable exec-wrapper; pass --app-bin /path/to/native/herdr-app." >&2
      return 1
    fi
  fi

  if [[ "$(uname -s)" == "Darwin" && "$candidate" == *.app/Contents/MacOS/* ]]; then
    local app_bundle rel_exe staged_exe
    app_bundle="${candidate%/Contents/MacOS/*}"
    rel_exe="${candidate#${app_bundle}/}"
    if ! { cp -cR "$app_bundle" "$SANDBOX/Herdr.app" 2>/dev/null || cp -R "$app_bundle" "$SANDBOX/Herdr.app"; }; then
      echo "ERROR: failed to copy app bundle $app_bundle into sandbox" >&2
      return 1
    fi
    staged_exe="$SANDBOX/Herdr.app/$rel_exe"
    if ! is_native_executable "$staged_exe"; then
      echo "ERROR: staged app executable is not a native Mach-O binary: $staged_exe" >&2
      return 1
    fi
    ln -sf "$staged_exe" "$SANDBOX_BIN_DIR/herdr-app" || return 1
    SANDBOX_HERDR_APP="$staged_exe"
    return 0
  fi

  cp -f "$candidate" "$SANDBOX_BIN_DIR/herdr-app" || {
    echo "ERROR: failed to copy $candidate into $SANDBOX_BIN_DIR/herdr-app" >&2
    return 1
  }
  chmod +x "$SANDBOX_BIN_DIR/herdr-app" || return 1
  if ! is_native_executable "$SANDBOX_BIN_DIR/herdr-app"; then
    echo "ERROR: staged executable failed native binary validation: $SANDBOX_BIN_DIR/herdr-app" >&2
    return 1
  fi
  SANDBOX_HERDR_APP="$SANDBOX_BIN_DIR/herdr-app"
}

prepare_sandbox_herdr_app

# Create a clean git repo inside the sandbox independent of caller repository selectors, config, templates, or signing.
EMPTY_GIT_TMPL="$SANDBOX/git-empty-template"
mkdir -p "$EMPTY_GIT_TMPL"
(
  cd "$SAMPLE_REPO"
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
        GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX \
        GIT_SUPER_PREFIX GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
  export HOME="$FAKE_HOME"
  export XDG_CONFIG_HOME="$FAKE_HOME/.config"
  export GIT_CONFIG_NOSYSTEM=1
  export GIT_CONFIG_GLOBAL=/dev/null
  export GIT_CONFIG_SYSTEM=/dev/null
  export GIT_TEMPLATE_DIR="$EMPTY_GIT_TMPL"
  git init -q --template="$EMPTY_GIT_TMPL" -b main
  git -c commit.gpgsign=false -c tag.gpgsign=false config user.name "Herdr Keep Sandbox"
  git -c commit.gpgsign=false -c tag.gpgsign=false config user.email "sandbox@example.invalid"
  printf '# Sample Sandbox Repo\n\nSafe to edit or discard.\n' > README.md
  git add README.md
  git -c commit.gpgsign=false -c tag.gpgsign=false commit -q -m "chore: initial sandbox commit"
)

# Isolate herdr-core / herdr-keepd / herdr-app / HOME+XDG while keeping display server vars intact.
unset HC_TERMINAL_ID HC_TERMINAL_SOCKET HC_SOCKET HC_SCOPE \
      HERDR_CORE_SOCK HERDR_KEEPD_STATE_DIR HERDR_KEEPD_PORT \
      HERDR_APP_HOME HERDR_APP_ID HERDR_RELEASES_URL HERDR_KEEP_UI_BRIDGE

export PATH="$SANDBOX_BIN_DIR:$PATH"
hash -r 2>/dev/null || true
if [[ -z "$SANDBOX_HERDR_APP" || ! -x "$SANDBOX_HERDR_APP" || "$(command -v herdr-app)" != "$SANDBOX_BIN_DIR/herdr-app" ]]; then
  echo "ERROR: failed to verify staged sandbox herdr-app executable on PATH" >&2
  exit 1
fi
export HOME="$FAKE_HOME"
export XDG_CONFIG_HOME="$FAKE_HOME/.config"
export XDG_DATA_HOME="$FAKE_HOME/.local/share"
export XDG_STATE_HOME="$FAKE_HOME/.local/state"
export XDG_CACHE_HOME="$FAKE_HOME/.cache"
export HERDR_APP_HOME="$APP_HOME"
export HERDR_APP_ID="$SANDBOX_APP_ID"
export HC_SESSION="$SANDBOX_SESSION"
export HC_SOCKET="$CORE_SOCK"
export HERDR_CORE_SOCK="$CORE_SOCK"
export HERDR_KEEPD_STATE_DIR="$SANDBOX_KEEPD_STATE_DIR"
export HERDR_APP_UPDATE_EXPECTED="sandbox-disabled"

HERDR_VER_OUT="$("$SANDBOX_HERDR_APP" --version 2>/dev/null || true)"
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

# 1. Start isolated herdr-core bound strictly to private HC_SOCKET="$CORE_SOCK".
echo "Starting isolated herdr-core (HC_SESSION=$SANDBOX_SESSION, HC_SOCKET=$CORE_SOCK)..."
CORE_STARTED=1
hc server start >/dev/null
if [[ ! -S "$CORE_SOCK" ]]; then
  echo "ERROR: isolated herdr-core socket missing at $CORE_SOCK" >&2
  exit 1
fi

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
if [[ "$NO_PRESTART_DAEMON" -eq 1 ]]; then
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

# 4. Supervise isolated herdr-keepd as a direct child (--session default under FAKE_HOME -> matches KeepClient).
if [[ "$NO_PRESTART_DAEMON" -eq 0 ]]; then
  if [[ -x "$APP_HOME/bin/herdr-keepd" ]]; then
    SANDBOX_DAEMON_BIN="$APP_HOME/bin/herdr-keepd"
  elif [[ -n "$RESOLVED_DAEMON_BIN" ]]; then
    SANDBOX_DAEMON_BIN="$RESOLVED_DAEMON_BIN"
  fi
  if [[ -n "$SANDBOX_DAEMON_BIN" ]]; then
    echo "Starting isolated herdr-keepd ($SANDBOX_DAEMON_BIN serve --session default)..."
    "$SANDBOX_DAEMON_BIN" serve --session default >/dev/null 2>&1 &
    DAEMON_PID=$!
    WS_JSON="$SANDBOX_KEEPD_STATE_DIR/ws.json"
    DAEMON_READY=0
    for _ in $(seq 1 50); do
      if [[ -f "$WS_JSON" ]] && "$SANDBOX_DAEMON_BIN" status --session default --json 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("running") and (d.get("ws") or {}).get("port") else 1)' 2>/dev/null; then
        DAEMON_READY=1
        break
      fi
      kill -0 "$DAEMON_PID" 2>/dev/null || break
      sleep 0.1
    done
    if [[ "$DAEMON_READY" -ne 1 ]]; then
      echo "ERROR: isolated herdr-keepd did not become ready at $WS_JSON" >&2
      exit 1
    fi
    # Stream status JSON via stdin into python3 -c so ws.json credentials never enter stdout or argv.
    "$SANDBOX_DAEMON_BIN" status --session default --json 2>/dev/null | python3 -c '
import json, sys
d = json.load(sys.stdin)
ws = d.get("ws") or {}
if not d.get("running"):
    raise SystemExit("ERROR: isolated herdr-keepd reported running=False")
print(
    f"herdr-keepd ready: running={bool(d.get('\''running'\''))}, "
    f"version={d.get('\''version'\'')}, pid={d.get('\''pid'\'')}, "
    f"session={d.get('\''session'\'')}, port={ws.get('\''port'\'')}"
)
'
  else
    echo "WARN: herdr-keepd unavailable; continuing without prestarted sandbox daemon." >&2
  fi
fi

cat <<EOF

=== Isolated herdr-keep sandbox ready ===
  SANDBOX              : $SANDBOX
  HERDR_APP_HOME       : $APP_HOME
  HERDR_APP_BIN        : $SANDBOX_HERDR_APP
  HC_SESSION           : $SANDBOX_SESSION
  HC_SOCKET            : $CORE_SOCK
  HERDR_KEEPD_STATE_DIR: $SANDBOX_KEEPD_STATE_DIR
  SAMPLE_REPO          : $SAMPLE_REPO
  Cleanup              : automatic on window close / Ctrl+C
  Force cleanup        : env -u HC_TERMINAL_ID -u HC_TERMINAL_SOCKET -u HC_SCOPE HOME="$FAKE_HOME" XDG_STATE_HOME="$FAKE_HOME/.local/state" HC_SESSION="$SANDBOX_SESSION" HC_SOCKET="$CORE_SOCK" HERDR_KEEPD_STATE_DIR="$SANDBOX_KEEPD_STATE_DIR" sh -c 'if [ -x "\$1" ]; then "\$1" stop --session default >/dev/null 2>&1 || true; fi; hc server stop >/dev/null 2>&1 || true; rm -rf "\$2"' _ "${SANDBOX_DAEMON_BIN:-}" "$SANDBOX"

EOF

set +e
"$SANDBOX_HERDR_APP" &
APP_PID=$!
wait "$APP_PID"
APP_RC=$?
APP_PID=""
set -e
exit "$APP_RC"
