#!/bin/sh
# Run every check of the Android CI job on this worktree. CI runs this script too.
#
#   check.sh
#
# Needs setup.sh, but no device. Test and lint reports are in android/app/build/reports.
set -eu
. "$(dirname "$0")/lib.sh"
[ $# -eq 0 ] || usage

load_toolchain
# A target directory shared with another branch could mix up the two native libraries.
unset CARGO_TARGET_DIR
cd "$repo/android"

step() { printf '\n==> %s\n' "$*"; "$@"; }

for script in scripts/*.sh "$repo"/.agents/skills/herdr-keep-android-qa/scripts/*.sh; do
  sh -n "$script"
done
step cargo fmt --manifest-path core/Cargo.toml -- --check
step cargo clippy --manifest-path core/Cargo.toml --locked --all-targets --all-features -- -D warnings
step cargo test --manifest-path core/Cargo.toml --locked
# The release APK is built because only release builds run R8. It is unsigned without signing inputs.
step ./gradlew --console=plain :app:testDebugUnitTest :app:lintRelease :app:assembleRelease
