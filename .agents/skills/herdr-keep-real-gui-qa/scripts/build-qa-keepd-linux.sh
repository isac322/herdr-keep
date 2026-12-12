#!/usr/bin/env bash
set -euo pipefail

# Build a Linux herdr-keepd QA binary (with --features ui-bridge) into server/target/qa-linux/herdr-keepd.
# Run inside a Linux container or on a Linux host; on macOS, use Docker or a Linux remote builder.
if [ "$(uname -s)" != "Linux" ]; then
  echo "ERROR: build-qa-keepd-linux.sh builds a Linux ELF binary and must run on Linux (detected $(uname -s))." >&2
  echo "Run inside Docker/Linux container, e.g.: docker run --rm -v \"\$PWD:/repo\" -w /repo rust:latest .agents/skills/herdr-keep-real-gui-qa/scripts/build-qa-keepd-linux.sh" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
OUT_DIR="${REPO_ROOT}/server/target/qa-linux"
mkdir -p "${OUT_DIR}"

cargo build \
  --manifest-path "${REPO_ROOT}/server/Cargo.toml" \
  --locked \
  --features ui-bridge \
  --target-dir "${REPO_ROOT}/server/target/qa-build"

cp "${REPO_ROOT}/server/target/qa-build/debug/herdr-keepd" "${OUT_DIR}/herdr-keepd"
chmod +x "${OUT_DIR}/herdr-keepd"
echo "Built QA herdr-keepd (ui-bridge enabled): ${OUT_DIR}/herdr-keepd"
