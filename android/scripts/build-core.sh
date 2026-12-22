#!/bin/sh
# Build the Rust core for Android, generate its Kotlin bindings (configured by
# core/uniffi.toml) and collect the license notices of the crates in it.
#
# Needs: cargo with the aarch64-linux-android target, cargo-ndk, cargo-about
# (`cargo install --locked cargo-about --features cli`), and ANDROID_NDK_HOME.
# Outputs (gitignored):
#   app/src/main/jniLibs/arm64-v8a/libkeep_mobile_core.so
#   app/src/generated/kotlin/io/github/isac322/keep/core/keep_mobile_core.kt
#   app/src/generated/assets/licenses/rust-crates.txt
set -eu

for tool in cargo-ndk cargo-about; do
    if ! command -v "$tool" >/dev/null; then
        echo "build-core.sh: $tool is not installed (see the top of this script)" >&2
        exit 1
    fi
done

root=$(cd "$(dirname "$0")/.." && pwd)
profile=${KEEP_CORE_PROFILE:-release}
target_dir=${CARGO_TARGET_DIR:-$root/core/target}
export CARGO_TARGET_DIR="$target_dir"

# uniffi-bindgen finds uniffi.toml, and cargo-about finds about.toml, through this directory.
cd "$root/core"
if [ "$profile" = release ]; then
    cargo ndk -t arm64-v8a -P 29 -o "$root/app/src/main/jniLibs" build --locked --release --lib
    so="$target_dir/aarch64-linux-android/release/libkeep_mobile_core.so"
else
    cargo ndk -t arm64-v8a -P 29 -o "$root/app/src/main/jniLibs" build --locked --lib
    so="$target_dir/aarch64-linux-android/debug/libkeep_mobile_core.so"
fi

out="$root/app/src/generated"
rm -rf "$out"
cargo run --locked --quiet --features bindgen --bin uniffi-bindgen -- \
    generate --library "$so" --language kotlin --no-format --out-dir "$out/kotlin"
mkdir -p "$out/assets/licenses"
cargo about generate --locked --fail -o "$out/assets/licenses/rust-crates.txt" about.hbs
