#!/bin/sh
set -eu

cargo fmt --manifest-path server/Cargo.toml -- --check
cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
cargo clippy --manifest-path server/Cargo.toml --features ui-bridge --all-targets -- -D warnings
cargo clippy --manifest-path server/Cargo.toml --release --no-default-features --all-targets -- -D warnings

bun run check:biome
bun check
bun run build
python3 scripts/check_parity.py
python3 -m py_compile scripts/install.py scripts/uninstall.py src/generate_icons.py scripts/check_parity.py
for f in bin/*.sh scripts/verify.sh .agents/skills/herdr-keep-real-gui-qa/scripts/*.sh; do
  sh -n "$f"
done

cargo test --manifest-path server/Cargo.toml --locked
cargo build --manifest-path server/Cargo.toml --locked

HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs
bun test tests/ui
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_e2e_daemon.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_install_fallback.mjs
python3 -m unittest tests/test_install_py.py
