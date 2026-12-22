#!/bin/sh
# Install the pinned Android toolchain once for all worktrees.
#
#   setup.sh              what builds and tests need: Rust, SDK, NDK, cargo-ndk, cargo-about
#   setup.sh --emulator   also the emulator and its system image (about 7 GB more)
#
# Safe to repeat and to run from several worktrees at once. Prints the file to source.
# The other scripts source it themselves.
#
# KEEP_ANDROID_HOME (default ~/.cache/keep-android) holds everything. KEEP_ANDROID_SDK uses
# an existing Android SDK instead of its own, as CI does; missing packages are added to it.
set -eu
. "$(dirname "$0")/lib.sh"

emulator=
case ${1:-} in
  '') ;;
  --emulator) emulator=1 ;;
  *) usage ;;
esac

os=$(uname -s)
case $os-$(uname -m) in
  Linux-x86_64) tools=linux; host_env= ;;
  Darwin-arm64) tools=mac_arm64; host_env=AARCH64 ;;
  Darwin-x86_64) tools=mac_x86_64; host_env=X86_64 ;;
  *) die "no Android NDK is published for $os $(uname -m)" ;;
esac
[ -z "$emulator" ] || [ "$tools" = mac_arm64 ] ||
  die "the APK is arm64 only, and Google publishes an arm64 emulator only for Apple silicon"
for tool in curl unzip python3 shasum perl java; do
  command -v "$tool" >/dev/null || die "$tool is not on PATH"
done
java_home=$(java -XshowSettings:properties -version 2>&1 | sed -n 's/^ *java\.home = //p')
[ -z "${JAVA_HOME:-}" ] || java_home=$JAVA_HOME
"$java_home/bin/java" -version 2>&1 | grep -q 'version "21' ||
  die "JDK 21 is required, but $java_home is another version; set JAVA_HOME to a JDK 21"

read_pins
eval "tools_sha1=\$CMDLINE_TOOLS_SHA1_$(echo "$tools" | tr '[:lower:]' '[:upper:]')"
sdk=${KEEP_ANDROID_SDK:-$cache/sdk}
cargo_ndk=$cache/tools/cargo-ndk-$CARGO_NDK_VERSION
cargo_about=$cache/tools/cargo-about-$CARGO_ABOUT_VERSION

mkdir -p "$cache" "$sdk"
lock_fd "$cache/setup.lock"
umask 022
tmp=$(mktemp -d "$cache/setup.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM

say() { echo "setup.sh: $*" >&2; }

# Written first because the installs below need it, but only as a temporary file:
# env_file must not exist until everything in it does.
{
  echo "# Written by setup.sh. Source it."
  echo "export JAVA_HOME='$java_home'"
  echo "export ANDROID_HOME='$sdk'"
  echo "export ANDROID_NDK_HOME='$sdk/ndk/$NDK_VERSION'"
  echo "export RUSTUP_HOME='$cache/rustup'"
  echo "export CARGO_HOME='$cache/cargo'"
  echo "export RUSTUP_TOOLCHAIN='$RUST_VERSION'"
  if [ "$os" = Darwin ]; then
    # Use Apple's linker and SDK even when another one, such as Nix's, comes first on PATH.
    echo "export CARGO_TARGET_${host_env}_APPLE_DARWIN_LINKER=/usr/bin/clang"
    echo "export SDKROOT='$(env -u DEVELOPER_DIR -u SDKROOT /usr/bin/xcrun --sdk macosx --show-sdk-path)'"
  fi
} > "$tmp/env"
path=$java_home/bin:$cache/cargo/bin:$cargo_ndk/bin:$cargo_about/bin
path=$path:$sdk/platform-tools:$sdk/emulator:$sdk/cmdline-tools/latest/bin
echo "export PATH='$path':\"\$PATH\"" >> "$tmp/env"
. "$tmp/env"

if [ ! -x "$CARGO_HOME/bin/rustup" ]; then
  say "installing rustup"
  curl -fsSL https://sh.rustup.rs -o "$tmp/rustup-init.sh"
  env -u RUSTUP_TOOLCHAIN RUSTUP_INIT_SKIP_PATH_CHECK=yes sh "$tmp/rustup-init.sh" -y -q --no-modify-path --profile minimal --default-toolchain none >&2
fi
if ! rustup which cargo-clippy >/dev/null 2>&1 || ! rustup which rustfmt >/dev/null 2>&1 ||
  [ ! -d "$(rustc --print sysroot)/lib/rustlib/aarch64-linux-android/lib" ]; then
  say "installing Rust $RUST_VERSION"
  rustup toolchain install "$RUST_VERSION" --profile minimal --no-self-update \
    --component rustfmt --component clippy --target aarch64-linux-android >&2
fi

if [ ! -x "$sdk/cmdline-tools/latest/bin/sdkmanager" ]; then
  say "installing the Android command-line tools"
  zip=commandlinetools-$tools-${CMDLINE_TOOLS_BUILD}_latest.zip
  curl -fsSL "https://dl.google.com/android/repository/$zip" -o "$tmp/$zip"
  (cd "$tmp" && echo "$tools_sha1  $zip" | shasum -a 1 -c - >/dev/null) || die "$zip has the wrong checksum"
  unzip -q "$tmp/$zip" -d "$tmp"
  mkdir -p "$sdk/cmdline-tools"
  mv "$tmp/cmdline-tools" "$sdk/cmdline-tools/latest"
fi

# One package per call: a single call for all of them has hung.
sdk_package() {
  [ ! -f "$sdk/$(echo "$1" | tr ';' '/')/package.xml" ] || return 0
  say "installing $1"
  yes 2>/dev/null | perl -e 'alarm 1800; exec @ARGV or die' \
    "$sdk/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$sdk" "$1" > "$tmp/sdkmanager.log" 2>&1 ||
    { tail -20 "$tmp/sdkmanager.log" >&2; die "could not install $1"; }
}
sdk_package platform-tools
sdk_package "platforms;$ANDROID_PLATFORM"
sdk_package "build-tools;$ANDROID_BUILD_TOOLS"
sdk_package "ndk;$NDK_VERSION"
if [ -n "$emulator" ]; then
  sdk_package emulator
  sdk_package "$SYSTEM_IMAGE"
fi

# Each version has its own directory, for branches that pin another one.
# 9>&- keeps the lock from a compiler cache daemon that cargo may start.
if [ ! -x "$cargo_ndk/bin/cargo-ndk" ]; then
  say "building cargo-ndk $CARGO_NDK_VERSION"
  CARGO_TARGET_DIR=$tmp/target cargo install --quiet --locked --root "$cargo_ndk" "cargo-ndk@$CARGO_NDK_VERSION" >&2 9>&-
fi
if [ ! -x "$cargo_about/bin/cargo-about" ]; then
  say "building cargo-about $CARGO_ABOUT_VERSION"
  CARGO_TARGET_DIR=$tmp/target cargo install --quiet --locked --root "$cargo_about" "cargo-about@$CARGO_ABOUT_VERSION" --features cli >&2 9>&-
fi

mv "$tmp/env" "$env_file"
if [ -n "${GITHUB_ENV:-}" ]; then
  sed -nE "/^export PATH=/d; s/^export ([A-Z0-9_]+)='?([^']*)'?\$/\1=\2/p" "$env_file" >> "$GITHUB_ENV"
  # GITHUB_PATH puts the last line first.
  echo "$path" >> "$GITHUB_PATH"
fi
echo "$env_file"
