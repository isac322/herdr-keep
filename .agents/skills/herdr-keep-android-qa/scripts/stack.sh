#!/bin/sh
# Isolated sshd + herdr-core + herdr-keepd for Android QA.
#
#   stack.sh new                 create a unique directory for this run and print it
#   stack.sh up                  start everything on 127.0.0.1:$KEEP_QA_PORT
#   stack.sh authorize '<key>'   let a public key log in
#   stack.sh run <cmd> [args]    run hc, herdr-keepd, ... inside the QA stack
#   stack.sh fingerprint         host key fingerprint the app must show
#   stack.sh new-host-key        replace the host key; run down first and up after
#   stack.sh status | down
#   stack.sh destroy             down, then delete KEEP_QA_DIR
#
# Every login and every `run` gets an empty environment with a private HOME,
# so your own sessions, SSH keys, git config and agent logins are never used.
# Set KEEP_QA_DIR to the output of `new`; it holds everything. Only a directory
# carrying this script's marker is ever used or deleted.
# KEEP_QA_HC and KEEP_QA_KEEPD select binaries other than those on PATH.
set -eu

dir=${KEEP_QA_DIR:-}
port=${KEEP_QA_PORT:-42222}
run=$dir/run
marker=$dir/.keep-android-qa

die() {
  echo "stack.sh: $*" >&2
  exit 1
}

# The marker names its own directory, so a copied marker proves nothing.
owned() { [ ! -L "$dir" ] && [ -f "$marker" ] && [ "$(cat "$marker")" = "$dir" ]; }

need_dir() {
  [ -n "$dir" ] || die "set KEEP_QA_DIR to the output of 'stack.sh new'"
  owned || die "$dir was not created by stack.sh"
}

need_stack() {
  need_dir
  [ -x "$run" ] || die "no stack in $dir; run 'stack.sh up' first"
}

check_dir() {
  need_dir
  # macOS limits Unix socket paths to 104 bytes.
  [ "${#dir}" -le 80 ] || die "KEEP_QA_DIR is too long for a Unix socket path"
  case $dir in
    /*) ;;
    *) die "KEEP_QA_DIR must be absolute" ;;
  esac
  case $dir in
    *[!A-Za-z0-9/._-]*) die "KEEP_QA_DIR may only contain A-Z a-z 0-9 / . _ -" ;;
  esac
}

write_stack() {
  check_dir
  hc=${KEEP_QA_HC:-$(command -v hc)} || die "hc is not on PATH"
  keepd=${KEEP_QA_KEEPD:-$(command -v herdr-keepd)} || die "herdr-keepd is not on PATH"

  umask 077
  mkdir -p "$dir/bin" "$dir/home/.ssh" "$dir/keepd" "$dir/app" "$dir/tmp"
  ln -sf "$hc" "$dir/bin/hc"
  ln -sf "$keepd" "$dir/bin/herdr-keepd"
  touch "$dir/home/.ssh/authorized_keys"
  [ -f "$dir/host_key" ] || ssh-keygen -q -t ed25519 -N '' -C keep-qa-host -f "$dir/host_key"

  # SSH_CONNECTION makes hc start its server directly, not through launchd.
  cat > "$run" <<RUN
#!/bin/sh
cd '$dir/home'
exec /usr/bin/env -i HOME='$dir/home' TMPDIR='$dir/tmp' SHELL=/bin/sh \\
  USER='$(id -un)' LOGNAME='$(id -un)' LANG=en_US.UTF-8 TERM=xterm-256color \\
  PATH='$dir/bin:/usr/bin:/bin:/usr/sbin:/sbin' \\
  HC_SESSION=keepqa HC_SOCKET='$dir/core.sock' \\
  HERDR_KEEPD_STATE_DIR='$dir/keepd' HERDR_APP_HOME='$dir/app' \\
  SSH_CONNECTION='127.0.0.1 1 127.0.0.1 $port' "\$@"
RUN
  cat > "$dir/dispatch" <<DISPATCH
#!/bin/sh
exec '$run' /bin/sh -c "\${SSH_ORIGINAL_COMMAND:-exec /bin/sh}"
DISPATCH
  chmod 700 "$run" "$dir/dispatch"

  cat > "$dir/sshd_config" <<CONFIG
Port $port
ListenAddress 127.0.0.1
HostKey $dir/host_key
AuthorizedKeysFile $dir/home/.ssh/authorized_keys
PidFile $dir/sshd.pid
AllowUsers $(id -un)
ForceCommand $dir/dispatch
UsePAM no
PasswordAuthentication no
KbdInteractiveAuthentication no
StrictModes no
AllowTcpForwarding no
AllowAgentForwarding no
X11Forwarding no
LogLevel VERBOSE
CONFIG
}

sshd_pid() {
  pid=$(cat "$dir/sshd.pid" 2>/dev/null) || return 1
  # The PID may have been reused since the last run.
  case $(ps -o command= -p "$pid" 2>/dev/null) in
    *sshd*"$dir/sshd_config"*) echo "$pid" ;;
    *) return 1 ;;
  esac
}

stop_stack() {
  if pid=$(sshd_pid); then kill "$pid"; fi
  "$run" herdr-keepd stop || true
  "$run" hc server stop || true
}

case ${1:-} in
  new)
    mkdir -p "$HOME/.cache"
    dir=$(mktemp -d "$HOME/.cache/keep-qa.XXXXXX")
    marker=$dir/.keep-android-qa
    printf '%s\n' "$dir" > "$marker"
    check_dir
    echo "$dir"
    ;;
  up)
    write_stack
    "$run" hc server start
    "$run" herdr-keepd serve --daemon
    if ! sshd_pid >/dev/null; then
      sshd=$(command -v sshd || echo /usr/sbin/sshd)
      "$sshd" -t -f "$dir/sshd_config"
      "$sshd" -f "$dir/sshd_config" -E "$dir/sshd.log"
    fi
    echo "Ready. In the app: host 10.0.2.2, port $port, user $(id -un)."
    ;;
  authorize)
    need_stack
    [ -n "${2:-}" ] || die "usage: stack.sh authorize '<public key line>'"
    grep -Fqx -- "$2" "$dir/home/.ssh/authorized_keys" ||
      printf '%s\n' "$2" >> "$dir/home/.ssh/authorized_keys"
    ;;
  fingerprint)
    need_stack
    ssh-keygen -lf "$dir/host_key.pub"
    ;;
  run)
    need_stack
    shift
    exec "$run" "$@"
    ;;
  status)
    need_stack
    if pid=$(sshd_pid); then echo "sshd: running (pid $pid, port $port)"; else echo "sshd: stopped"; fi
    # The status includes the daemon's WebSocket token; keep it out of logs.
    "$run" herdr-keepd status --json | grep -v '"token"'
    ;;
  new-host-key)
    need_stack
    if sshd_pid >/dev/null; then die "run 'stack.sh down' first"; fi
    rm -f "$dir/host_key" "$dir/host_key.pub"
    ;;
  down)
    need_stack
    stop_stack
    echo "Stopped. 'stack.sh destroy' deletes $dir."
    ;;
  destroy)
    need_dir
    if [ -x "$run" ]; then
      stop_stack
      sleep 1
      if sshd_pid >/dev/null || "$run" herdr-keepd status --json | grep -q '"running": true' || [ -S "$dir/core.sock" ]; then
        die "something is still running; $dir was kept"
      fi
    fi
    rm -rf "$dir"
    echo "Deleted $dir"
    ;;
  *)
    sed -n '2,/^set -eu/p' "$0" | sed '$d; s/^# \{0,1\}//'
    exit 2
    ;;
esac
