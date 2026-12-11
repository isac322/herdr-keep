# herdr-keep Agent Guide

Persistent workspace state daemon (`herdr-keepd`), schema-versioned single-WebSocket SDK (`KeepClient`), themes, and 24 GPUI/QuickJS workspace mods (`keep-*`) for Herdr (`0.1.17+`).

Read [RECIPE.md](RECIPE.md) for layout assembly and installer behavior, and [docs/PROTOCOL.md](docs/PROTOCOL.md) for wire schema versioning (`CLIENT_SCHEMA_VERSION = 3`), Frame-1 negotiation, and v3 Session SSOT protocol rules—do not restate them here.

## Repository Map

- `server/` — Standalone Rust daemon (`herdr-keepd`): SQLite WAL state (`store.rs`), domain state machine (`server/src/domain/`), Per-tab lock registry (`tab_locks.rs`), Herdr Core client (`core_client.rs`), Hub/RPC (`hub.rs`), background workers (`server/src/workers/{reconciler,scheduler,git_pr,fs_api,sessions}.rs`, `server/src/workers/handoff/`), and QA-only UI Bridge (`ui_bridge.rs`, compiled with `--features ui-bridge` on dev builds and excluded from `--release`).
- `src/` — Shared TypeScript QuickJS runtime SDK (`keep_client.ts`, `keep_core.ts`, `keep_file_stage.ts`, `keep_i18n.ts`, `keep_schema_version.ts`, `keep_session_semantics.ts`, `keep_folder_browser.ts`, `keep_ui_sdk.ts` 3-layer UI primitive core, `keep_ui.ts`, `keep_types.ts`, `icons/`, plus QA-only `keep_ui_bridge.ts` installed only with `scripts/install.py --qa-bridge`), compiled to `dist/` via `bun run build`.
- `mods/keep-*` — 24 Herdr layout and popup mods (`main.ts` -> compiled `dist/mods/*/main.js`). Bind interactions strictly through `zed*` SDK adapters from `keep_core.ts` (never raw `.on_click`/`.on_*` handlers or manual `qa*` registration calls). **Never copy `mods/keep-*` manually**; shared SDK modules, `mod.json`, and icons live outside `mods/` and are assembled atomically by `scripts/install.py` after `bun run build`.
- `protocol/` — Schema manifests (`schema_version.json`, `session_semantics.json`, `session_transitions.golden.json`, `v3.schema.json`).
- `layouts/`, `themes/`, `config/` — `layouts/keep.json`, dark/light themes, keybinds (`keys.{macos,linux,windows}.json`), agent program hooks.
- `scripts/` & `tests/` — Transpiler build (`scripts/build.ts`), installer/uninstaller, Rust/Bun/Python verification suites.

## Scoped Rules & Project Skills (Read Before Editing)

- Editing Rust daemon code (`server/**`) -> read [.agents/rules/daemon-state-and-cas.md](.agents/rules/daemon-state-and-cas.md).
- Editing mods, shared SDK, layouts, themes, or mod manifests (`mods/**`, `src/**`, `layouts/**`, `themes/**`, `manifest.json`) -> read [.agents/rules/gpui-quickjs-mods.md](.agents/rules/gpui-quickjs-mods.md).
- Running isolated Docker real-GUI QA -> use `.agents/skills/herdr-keep-real-gui-qa/SKILL.md`.
- Cutting a release -> use `.agents/skills/herdr-keep-release/SKILL.md`.

## Locked Product Behavior Contracts

These UX and behavioral decisions are explicitly settled for `herdr-keep`:

- **Active list sort stability**: Do not promote `unread` or `completed` rows to urgency-1 in the sidebar; clicking an unread thread must not cause list-order jumps. Only `pending_approval`, `awaiting_input`, `woke`, `failed`, and `plan_ready` elevate above the active sort order.
- **Shortcuts & inline rename**: Keep `"alt-,"` (alongside `"alt-shift-,"`) in `config/keys.linux.json` and `config/keys.windows.json` so X11/Shift layouts do not leak `<` into Settings. Inline thread rename triggers via title double-click / `F2` / `alt-shift-r` / context menu, and thread actions open from the right-hand `hdr-more` (`...`) button.
- **Storage cleanup safety**: Expose per-project `projectCleanupOverrides` (`Inherit` / `Off` / `Custom`) in Settings UI, but keep `worktreeKeepWhen: "never"` excluded from 1-click UI pickers (render a warning badge only if set externally via CLI/RPC).
- **Single-pane bare shell exit**: Keep `herdr-app` default behavior (closing the tab when a single bare shell exits, letting daemon orphan cleanup prune the DB row after 5s); reserve `failed` badges for non-zero exits in multi-pane/agent contexts.
- **Non-invasive installer defaults**: Default `scripts/install.py` and Nix Home Manager activation preserve the user's current layout (upgrading `layouts/.state/keep.json` constraints only). Switch to `keep` only when `--activate` is explicitly passed.
- **Single dormant action bar**: When the active tab hosts `keep-dormant`, `keep-banner` suppresses duplicate `settled`/`snoozed` bars while keeping `woke` and system/peer alerts (`disconnected`, `incompatible`, `unauthorized`, `peer_problem`) visible.
- **Ended sub-agents leave no row**: A child terminal that finishes, is killed, or is removed (`hc rm`) drops out of the `keep-subtabs` strip and has no sidebar row or parent-row summary. Only a reporting agent's nonzero, non-killed exit keeps the parent's `Sub: Err` badge, and only until the user views or settles that thread.
- **Settle asks only about busy children**: Settling a parent whose live children are `working`, `pending_approval`, or `awaiting_input` opens the 3-button confirm (Cancel / Leave running / Stop and settle). Idle live children never trigger the confirm and are never killed by settle, unload, archive, or storage cleanup.
- **Option B (Carbon-style) visual & theme contract**: Keep `0px` corners on all structural chrome, panes, buttons, inputs, checkboxes, dialogs, and frameless popups (`rounded(2)` strictly for inline status/metadata pills via `zedPill`; `rounded_full()` only for switches, status dots, and swatches; squircle only for agent/project icons), prefer tonal surface stepping and `2px` bottom focus underlines over `1px` box borders, and derive all UI colors dynamically via `C()` with WCAG AA (`>= 4.5:1`) contrast across Herdr themes (exact tokens, shared primitives, and host boundaries in `.agents/rules/gpui-quickjs-mods.md`).

## Verification & Parity Gate

All code changes must pass syntax/lint checks, full unit/integration tests, zero-leak UI assertions, and 6-file version parity (`herdr-keep-release` documents version bumps and tag releases):

```bash
cargo fmt --manifest-path server/Cargo.toml -- --check
cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
bun run check:biome
bun check
bun run build
python3 -m py_compile scripts/install.py scripts/uninstall.py src/generate_icons.py
for f in bin/*.sh; do sh -n "$f"; done
cargo test --manifest-path server/Cargo.toml --locked
cargo build --manifest-path server/Cargo.toml --locked
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_ui_interactions.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_e2e_daemon.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_install_fallback.mjs
python3 -m unittest tests/test_install_py.py
```
