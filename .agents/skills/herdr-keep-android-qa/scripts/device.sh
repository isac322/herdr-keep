#!/bin/sh
# Drive the Herdr Keep app on a QA emulator.
#
#   device.sh prepare            once per AVD: set the PIN, enroll a finger, keep the screen on
#   device.sh finger             one fingerprint touch (unlocks the SSH key)
#   device.sh unlock             wake the active display and enter the PIN
#   device.sh launch | restart   open the app, or force-stop and open it
#   device.sh fold | unfold      change posture, wait, unlock again
#   device.sh labels             visible texts and content descriptions
#   device.sh tap '<label>'      tap the node with that text or description
#   device.sh display            SurfaceFlinger ID of the display that is on
#   device.sh shot <file.png>    screenshot of the display that is on
#   device.sh crashes            number of the app's crashes, Java and native, in the crash log
#   device.sh switch-timer --a x,y --b x,y [--rounds n]   see switch-timer.py
#   device.sh adb <args>         any other adb command, on this emulator only
#   device.sh instrumented       connectedDebugAndroidTest; needs an AVD without Herdr Keep
#
# Uses the emulator that emulator.sh started for KEEP_QA_DIR. Without one, ANDROID_SERIAL
# must name an emulator.
set -eu
. "$(dirname "$0")/lib.sh"

if [ -n "$dir" ] && [ -f "$emulator_env" ]; then
  need_dir
  requested=${ANDROID_SERIAL:-}
  load_toolchain
  . "$emulator_env"
  [ "${requested:-$ANDROID_SERIAL}" = "$ANDROID_SERIAL" ] ||
    die "ANDROID_SERIAL is $requested, but this run's emulator is $ANDROID_SERIAL"
fi
serial=${ANDROID_SERIAL:-}
pin=${KEEP_QA_PIN:-1111}
app=${KEEP_QA_APP:-io.github.isac322.keep}

case $serial in
  emulator-*) export ANDROID_SERIAL ;;
  *) die "ANDROID_SERIAL must be an emulator, got '$serial'" ;;
esac

a() { adb -s "$serial" "$@"; }

# uiautomator fails while something animates, so retry a few times.
dump() {
  for _ in 1 2 3 4 5; do
    if a shell 'uiautomator dump /sdcard/keep-qa.xml' 2>/dev/null | grep -q 'dumped to'; then
      a exec-out cat /sdcard/keep-qa.xml
      return
    fi
    sleep 1
  done
  die "uiautomator could not read the screen"
}

# Prints labels, or the center of the first node matching $1 (exact, then substring).
nodes() {
  dump | python3 -c '
import re, sys, xml.etree.ElementTree as ET
nodes = [(n.get("text") or n.get("content-desc") or "", n.get("content-desc") or "", n.get("bounds"))
         for n in ET.fromstring(sys.stdin.buffer.read()).iter("node")]
if len(sys.argv) == 1:
    print("\n".join(text for text, _, _ in nodes if text))
    sys.exit()
want = sys.argv[1]
hits = [n for n in nodes if want in n[:2]] or [n for n in nodes if want in n[0] or want in n[1]]
if not hits:
    sys.exit(f"no node matches {want!r}")
x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", hits[0][2]))
print((x1 + x2) // 2, (y1 + y2) // 2)
' "$@"
}

tap() {
  point=$(nodes "$1")
  # shellcheck disable=SC2086 # two coordinates
  a shell input tap $point
}

touch_finger() {
  a emu finger touch 1 >/dev/null
  sleep 1
  a emu finger remove 1 >/dev/null
}

# Number of enrolled fingers.
enrolled() { a shell dumpsys fingerprint | grep -oE '"count":[0-9]+' | head -1 | cut -d : -f 2; }

display() {
  a shell dumpsys display | python3 -c '
import re, sys
states = dict(re.findall(r"^\s*DisplayDeviceInfo\{\"[^\"]+\": uniqueId=\"local:(\d+)\".*?^\s*mState=(\w+)",
                         sys.stdin.read(), re.S | re.M))
on = [i for i, state in states.items() if state == "ON"]
if len(on) != 1:
    sys.exit(f"expected one display to be on, got {states}")
print(on[0])
'
}

unlock() {
  a shell input keyevent KEYCODE_WAKEUP
  a shell wm dismiss-keyguard
  sleep 1
  # Typing the PIN into an unlocked device would send it to the app.
  if a shell dumpsys window | grep -q 'mDreamingLockscreen=true'; then
    a shell input text "$pin"
    a shell input keyevent KEYCODE_ENTER
    sleep 3
  fi
}

launch() { a shell am start -n "$app/io.github.isac322.keep.MainActivity" >/dev/null; }

case ${1:-} in
  prepare)
    a wait-for-device
    until [ "$(a shell getprop sys.boot_completed | tr -d '\r')" = 1 ]; do sleep 2; done
    a shell svc power stayon true
    [ "$(enrolled)" = 0 ] || die "a finger is already enrolled"
    # Fails when the PIN is already set, which is fine if it is the same one.
    a shell locksettings set-pin "$pin" >/dev/null 2>&1 || true
    a shell am start -a android.settings.FINGERPRINT_ENROLL >/dev/null
    n=0
    until [ "$(enrolled)" != 0 ]; do
      n=$((n + 1))
      [ "$n" -le 30 ] || die "enrollment did not finish; see 'device.sh labels'"
      screen=$(nodes)
      case $screen in
        *'device PIN'*)
          a shell input text "$pin"
          a shell input keyevent KEYCODE_ENTER
          ;;
        *'I AGREE'*) tap 'I AGREE' ;;
        *MORE*) tap MORE ;;
        *) touch_finger ;;
      esac
      sleep 1
    done
    a shell input keyevent KEYCODE_HOME
    echo "PIN $pin and one finger are set"
    ;;
  finger) touch_finger ;;
  unlock) unlock ;;
  launch) launch ;;
  restart)
    a shell am force-stop "$app"
    launch
    ;;
  fold | unfold)
    a emu "$1" >/dev/null
    sleep 4
    unlock
    ;;
  labels) nodes ;;
  tap)
    [ -n "${2:-}" ] || die "usage: device.sh tap '<label>'"
    tap "$2"
    ;;
  display) display ;;
  shot)
    [ -n "${2:-}" ] || die "usage: device.sh shot <file.png>"
    id=$(display)
    a exec-out "screencap -d $id -p 2>/dev/null" > "$2"
    [ "$(head -c 4 "$2" | tail -c 3)" = PNG ] || die "$2 is not a PNG"
    echo "$2"
    ;;
  crashes)
    log=$(a logcat -d -b crash) || die "cannot read the crash log"
    # uiautomator logs its own fatal exceptions here when two dumps overlap.
    printf '%s\n' "$log" | grep -cE "Process: $app[,:]|>>> $app(:[^ ]+)? <<<" || true
    ;;
  switch-timer)
    shift
    id=$(display)
    exec python3 "$(dirname "$0")/switch-timer.py" --display "$id" "$@"
    ;;
  adb)
    shift
    # A leading option could select another device.
    case ${1:-} in
      '' | -*) die "usage: device.sh adb <command> [args]" ;;
    esac
    a "$@"
    ;;
  instrumented)
    [ "$(a get-state)" = device ] || die "$serial is not ready"
    devices=$(adb devices) || die "cannot list devices"
    others=$(printf '%s\n' "$devices" | awk -v s="$serial" 'NR > 1 && NF && $1 != s { print $1 }')
    [ -z "$others" ] || die "disconnect the other devices first: $others"
    packages=$(a shell pm list packages) || die "cannot list packages"
    # Gradle uninstalls the app when it finishes, which deletes its SSH key.
    if printf '%s\n' "$packages" | tr -d '\r' | grep -Fqx "package:io.github.isac322.keep"; then
      die "Herdr Keep is installed on $serial; use a separate AVD"
    fi
    [ -f "$emulator_env" ] || load_toolchain
    cd "$repo/android"
    # A running Gradle daemon may still talk to the adb server of another run.
    ./gradlew --no-daemon :app:connectedDebugAndroidTest
    ;;
  *) usage ;;
esac
