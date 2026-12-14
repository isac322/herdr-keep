#!/bin/sh
# Build the Rust core for Android and generate its Kotlin bindings.
#
# Needs: cargo with the aarch64-linux-android target, cargo-ndk, and
# ANDROID_NDK_HOME. Outputs (gitignored):
#   app/src/main/jniLibs/arm64-v8a/libkeep_mobile_core.so
#   app/src/generated/kotlin/io/github/isac322/keep/core/keep_mobile_core.kt
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
profile=${KEEP_CORE_PROFILE:-release}
target_dir=${CARGO_TARGET_DIR:-$root/core/target}
export CARGO_TARGET_DIR="$target_dir"

cd "$root/core"
if [ "$profile" = release ]; then
    cargo ndk -t arm64-v8a -P 29 -o "$root/app/src/main/jniLibs" build --release --lib
    so="$target_dir/aarch64-linux-android/release/libkeep_mobile_core.so"
else
    cargo ndk -t arm64-v8a -P 29 -o "$root/app/src/main/jniLibs" build --lib
    so="$target_dir/aarch64-linux-android/debug/libkeep_mobile_core.so"
fi

out="$root/app/src/generated/kotlin"
rm -rf "$out"
cargo run --quiet --features bindgen --bin uniffi-bindgen -- \
    generate --library "$so" --language kotlin --no-format --out-dir "$out"
