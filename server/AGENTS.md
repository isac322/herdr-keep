# server/ Daemon Scope
Read `../AGENTS.md`, `../RECIPE.md`, `../docs/PROTOCOL.md`, and `../.agents/rules/daemon-state-and-cas.md` before editing Rust daemon code.
After your final edit, run `cargo test --manifest-path server/Cargo.toml --locked`, 3-profile `cargo clippy` (`-D warnings`), `python3 scripts/check_parity.py`, and `bun run check:biome`.
