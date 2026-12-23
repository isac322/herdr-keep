#!/bin/sh
# Draw the app without a device, drive it, and save a screenshot after every step.
#
#   preview.sh [options] ['<step>' ...]
#
# Options pick variants; with none from a group, both of that group are drawn:
#   --wide --cover     unfolded and folded
#   --light --dark
#   --en --ko
#   --font <scale>     font scale, default 1.0
#
# Steps, each one quoted argument:
#   'tap <label>'  'hold <label>'  'type <text>'  'back'  'fold'  'unfold'
#   'swipe left|right|up|down [<label to start on>]'  'keyboard on|off'
# A label is a visible text or description, or part of one. '@sb_settings' names a string
# resource, which works in both languages.
#
# Example: preview.sh --cover --dark 'swipe right' 'tap @sb_settings'
#
# Needs setup.sh. Writes android/app/build/preview/<variant>/NN-<step>.png and a .txt with the
# labels on the screen and what the terminal received; each run replaces the last. The threads
# and terminals are fake: no SSH, daemon, agent, fingerprint or real keyboard is involved, and
# "Pinned" or "Archived" only means that the fake daemon said yes. SKILL.md section 1 says what
# needs the emulator instead.
set -eu
. "$(dirname "$0")/lib.sh"

postures= themes= languages= font=1.0
while [ $# -gt 0 ]; do
  case $1 in
    --wide | --cover) postures="$postures ${1#--}" ;;
    --light | --dark) themes="$themes ${1#--}" ;;
    --en | --ko) languages="$languages ${1#--}" ;;
    --font)
      shift
      font=${1:-}
      echo "$font" | grep -qxE '[0-9]+(\.[0-9]+)?' || die "--font needs a number such as 1.3"
      ;;
    -*) usage ;;
    *) break ;;
  esac
  shift
done
variants=
for posture in ${postures:-wide cover}; do
  for theme in ${themes:-light dark}; do
    for language in ${languages:-en ko}; do
      variants="$variants ${posture}_${theme}_${language}_$font"
    done
  done
done

load_toolchain
# As in check.sh: a target directory shared with another branch could mix up the native libraries.
unset CARGO_TARGET_DIR
out=$repo/android/app/build/preview
mkdir -p "$repo/android/app/build"
lock_fd "$repo/android/app/build/preview.lock"
rm -rf "$out"
mkdir "$out"
{
  echo "${variants# }"
  [ $# -eq 0 ] || printf '%s\n' "$@"
} > "$out/request"

# Without this variable the test skips itself, as it must in a normal test run.
export KEEP_PREVIEW_REQUEST="$out/request"
cd "$repo/android"
status=0
./gradlew --console=plain -q :app:testDebugUnitTest --rerun --tests '*.PreviewTest' > "$out/gradle.log" 2>&1 9>&- || status=$?
find "$out" -name '*.png' | sort
if [ "$status" != 0 ]; then
  python3 - "$repo/android/app/build/test-results/testDebugUnitTest/TEST-io.github.isac322.keep.PreviewTest.xml" "$out/request" <<'PY' || tail -40 "$out/gradle.log" >&2
import os, sys, xml.etree.ElementTree as ET
report, request = sys.argv[1:]
# An older report means that the build failed before the test ran.
if not os.path.exists(report) or os.path.getmtime(report) < os.path.getmtime(request):
    sys.exit(1)
failures = [(case.get("name"), f.get("message")) for case in ET.parse(report).iter("testcase") for f in case.iter("failure")]
for name, message in failures:
    print(f"{name}: {message}", file=sys.stderr)
sys.exit(not failures)
PY
  die "failed; see $out/gradle.log"
fi
