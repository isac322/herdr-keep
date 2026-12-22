# Shared by the scripts in this directory; source it after `set -eu`.
# shellcheck shell=sh

die() {
  echo "${0##*/}: $*" >&2
  exit 1
}

usage() {
  sed -n '2,/^set -eu/p' "$0" | sed '$d; s/^# \{0,1\}//'
  exit 2
}

repo=$(cd "$(dirname "$0")/../../../.." && pwd)

# These win over ANDROID_ADB_SERVER_PORT, so an inherited one would reach another adb server.
unset ADB_SERVER_SOCKET ANDROID_ADB_SERVER_ADDRESS

# --- Toolchain, shared by all worktrees ---

cache=${KEEP_ANDROID_HOME:-$HOME/.cache/keep-android}

read_pins() {
  . "$repo/android/toolchain.env"
  NDK_VERSION=$(sed -nE 's/^ *ndkVersion = "([0-9.]+)".*/\1/p' "$repo/android/app/build.gradle.kts")
  [ -n "$NDK_VERSION" ] || die "cannot read ndkVersion from android/app/build.gradle.kts"
  # One file per set of versions, so branches with different pins do not disturb each other.
  env_file=$cache/env-$( (cat "$repo/android/toolchain.env"; echo "$NDK_VERSION") | cksum | cut -d ' ' -f 1)
}

load_toolchain() {
  read_pins
  [ -f "$env_file" ] || die "the toolchain is not installed; run $repo/.agents/skills/herdr-keep-android-qa/scripts/setup.sh"
  . "$env_file"
}

# Holds an exclusive lock on $1 through file descriptor 9 until `unlock_fd` or exit.
# Start long-lived processes with 9>&-, or they keep it.
lock_fd() {
  exec 9> "$1"
  python3 -c '
import fcntl, sys
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    print("Waiting for another run...", file=sys.stderr)
    fcntl.flock(9, fcntl.LOCK_EX)
'
}
unlock_fd() { exec 9>&-; }

# --- One QA run ---

dir=${KEEP_QA_DIR:-}
marker=$dir/.keep-android-qa
emulator_env=$dir/emulator.env

# The marker names its own directory, so a copied marker proves nothing.
owned() { [ ! -L "$dir" ] && [ -f "$marker" ] && [ "$(cat "$marker")" = "$dir" ]; }

need_dir() {
  [ -n "$dir" ] || die "set KEEP_QA_DIR to the output of 'stack.sh new'"
  owned || die "$dir was not created by stack.sh"
}

lock_ports() { lock_fd "$HOME/.cache/keep-qa.lock"; }

# Prints the first port from $1 to $2 in steps of $3 for which it and each offset in $4 are
# free, and which no other run has recorded. Call it under lock_ports and record the result.
free_port() {
  recorded=$(cat "$HOME"/.cache/keep-qa.*/sshd_config "$HOME"/.cache/keep-qa.*/emulator.env 2>/dev/null |
    sed -nE 's/^Port ([0-9]+)$/\1/p; s/^export ANDROID_SERIAL=emulator-([0-9]+)$/\1/p' | tr '\n' ' ')
  python3 -c '
import socket, sys
first, last, step = map(int, sys.argv[1:4])
offsets = [0, *map(int, sys.argv[4].split())]
recorded = set(map(int, sys.argv[5].split()))

def free(port):
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            return False
        return True

for port in range(first, last + 1, step):
    if port not in recorded and all(free(port + offset) for offset in offsets):
        print(port)
        sys.exit()
sys.exit("no free port")
' "$1" "$2" "$3" "$4" "$recorded"
}
