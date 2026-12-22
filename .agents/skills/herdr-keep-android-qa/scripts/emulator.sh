#!/bin/sh
# A foldable emulator that belongs to one QA run. Needs setup.sh --emulator.
#
#   emulator.sh up       create the AVD if needed, start it and wait until it has booted
#   emulator.sh status
#   emulator.sh down     stop it; `up` starts the same device again
#
# KEEP_QA_DIR (see stack.sh new) holds the AVD, the log and emulator.env, which records the
# serial. device.sh reads that file. The emulator has its own adb server, which sees no other
# emulator and no phone. `stack.sh destroy` stops the emulator and deletes the AVD.
set -eu
. "$(dirname "$0")/lib.sh"

emulator_pid() {
  pid=$(cat "$dir/emulator.pid" 2>/dev/null) || return 1
  # The PID may have been reused since the last run.
  case $(ps -ww -o command= -p "$pid" 2>/dev/null) in
    *" -avd keepqa -port ${ANDROID_SERIAL#emulator-} "*) echo "$pid" ;;
    *) return 1 ;;
  esac
}

need_dir
[ ! -f "$emulator_env" ] || . "$emulator_env"

case ${1:-} in
  up)
    load_toolchain
    [ -x "$ANDROID_HOME/emulator/emulator" ] && [ -d "$ANDROID_HOME/$(echo "$SYSTEM_IMAGE" | tr ';' '/')" ] ||
      die "the emulator is not installed; run setup.sh --emulator"
    if [ ! -f "$emulator_env" ]; then
      lock_ports
      # An adb server finds emulators up to port 5585 by itself. Ours is above that and reports
      # only to its own server, and ADB_LOCAL_TRANSPORT_MAX_PORT keeps that server from searching.
      port=$(free_port 5586 5680 2 '1 10000')
      cat > "$emulator_env" <<ENV
unset ADB_SERVER_SOCKET ANDROID_ADB_SERVER_ADDRESS
export ANDROID_SERIAL=emulator-$port
export ANDROID_ADB_SERVER_PORT=$((port + 10000))
export ADB_LOCAL_TRANSPORT_MAX_PORT=5554
export ADB_USB=0
export ADB_MDNS=0
ENV
      unlock_fd
      . "$emulator_env"
    fi
    export ANDROID_AVD_HOME="$dir/avd"
    if [ ! -f "$dir/avd/keepqa.ini" ]; then
      mkdir -p "$dir/avd"
      echo no | avdmanager --silent create avd --force -n keepqa -k "$SYSTEM_IMAGE" -d "$AVD_DEVICE" >/dev/null
      # Without hw.keyboard=no the soft keyboard never opens.
      config=$dir/avd/keepqa.avd/config.ini
      grep -vE '^hw\.(ramSize|keyboard) *=' "$config" > "$config.new"
      printf 'hw.ramSize=4096\nhw.keyboard=no\n' >> "$config.new"
      mv "$config.new" "$config"
    fi
    adb start-server 2>/dev/null
    if ! emulator_pid >/dev/null; then
      # In its own session, so that it survives the shell that started it.
      python3 -c '
import subprocess, sys
with open(sys.argv[1], "w") as log:
    child = subprocess.Popen(sys.argv[2:], stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
print(child.pid)
' "$dir/emulator.log" "$ANDROID_HOME/emulator/emulator" -avd keepqa -port "${ANDROID_SERIAL#emulator-}" \
        -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -no-snapshot -no-metrics > "$dir/emulator.pid"
    fi
    deadline=$(($(date +%s) + 420))
    until [ "$(adb -s "$ANDROID_SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do
      emulator_pid >/dev/null || { tail -20 "$dir/emulator.log" >&2; die "the emulator exited"; }
      [ "$(date +%s)" -lt "$deadline" ] || die "no boot after 7 minutes; see $dir/emulator.log"
      sleep 3
    done
    echo "$ANDROID_SERIAL is ready"
    ;;
  status)
    if [ -f "$emulator_env" ] && pid=$(emulator_pid); then
      echo "$ANDROID_SERIAL: running (pid $pid, adb server port $ANDROID_ADB_SERVER_PORT)"
    else
      echo "stopped"
    fi
    ;;
  down)
    [ -f "$emulator_env" ] || exit 0
    load_toolchain
    if pid=$(emulator_pid); then
      adb -s "$ANDROID_SERIAL" emu kill >/dev/null 2>&1 || true
      n=0
      while emulator_pid >/dev/null; do
        n=$((n + 1))
        [ "$n" != 30 ] || kill "$pid"
        [ "$n" -lt 45 ] || die "the emulator (pid $pid) does not stop"
        sleep 1
      done
    fi
    rm -f "$dir/emulator.pid"
    adb kill-server 2>/dev/null || true
    echo "Stopped $ANDROID_SERIAL"
    ;;
  *) usage ;;
esac
