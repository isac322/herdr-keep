# herdr-keep Agent Guide

Persistent workspace daemon (`herdr-keepd`), schema-versioned SDK (`KeepClient`), themes, and 26 GPUI/QuickJS workspace mods (`keep-*`) for Herdr (`0.1.17+`).

Read [RECIPE.md](RECIPE.md) for install/layout, [docs/PROTOCOL.md](docs/PROTOCOL.md) for wire schema `3` and v3 Session SSOT, and [docs/UI_FRAMEWORK.md](docs/UI_FRAMEWORK.md) for the 3-layer UI SDK, `tests/ui` cookbook, and live `herdr-keepd ui` bridge.

## Repository Map & Scoped Rules
- `server/` — Rust daemon (`herdr-keepd`): SQLite WAL (`store.rs`), domain (`server/src/domain/`), `TabLockRegistry`, `CoreClient`, `Hub`, workers, opt-in `ui_bridge.rs` (debug/QA builds only; runtime `--ui-bridge` or `HERDR_KEEP_UI_BRIDGE=1`). **Read [.agents/rules/daemon-state-and-cas.md](.agents/rules/daemon-state-and-cas.md) before editing `server/**`.**
- `src/` & `mods/keep-*` — Shared QuickJS SDK (`keep_client.ts`, `keep_core.ts`, `keep_ui_sdk.ts`, `keep_ui.ts`, `keep_i18n.ts`, `keep_types.ts`, QA-only `keep_ui_bridge.ts`) and 26 mods built via `bun run build` and installed atomically by `scripts/install.py` (never raw-copy `mods/keep-*`). **Read [.agents/rules/gpui-quickjs-mods.md](.agents/rules/gpui-quickjs-mods.md) before editing `mods/**`, `src/**`, `layouts/**`, `themes/**`, or `manifest.json`.**
- `protocol/`, `layouts/`, `themes/`, `config/`, `scripts/`, `tests/` — Schema manifests, keybinds (`keys.{macos,linux,windows}.json`), parity checker (`scripts/check_parity.py`), and Rust/Bun/Python suites.
- `android/` — Native Android client ([android/README.md](android/README.md)): Rust core (`android/core`, UniFFI) and Kotlin/Compose app (`android/app`). It speaks daemon schema `3`, compiles in `protocol/agents.json` and bundles `src/icons/`, so changes there affect the APK. **Logic that every platform shares MUST live in `android/core`, never in Kotlin or Swift; see "Shared core" in the Android rule below.** Its version lives only in `android/app/build.gradle.kts` (tags `android-vX.Y.Z`) and is separate from the 6 desktop version locations; neither bumps the other. **Read [docs/ANDROID_PRD.md](docs/ANDROID_PRD.md) (owner decisions) and [.agents/rules/android-invariants.md](.agents/rules/android-invariants.md) before planning or editing `android/**`.**
- `tests/ui/` & QA tiers — In-process GPUI + UI Bridge verification uses `bun test tests/ui` (**read [.agents/rules/ui-testing-and-qa.md](.agents/rules/ui-testing-and-qa.md)**). Choose the right verification tier:
  - **Tier 1 (fast, headless JS/GPUI mock + bridge parity)**: `bun run build && bun test tests/ui`
  - **Tier 2 (local running daemon + UI Bridge CLI)**: `herdr-keepd serve --ui-bridge` (`--features ui-bridge` / debug build) + `herdr-keepd ui {instances,snapshot,query,act,wait,events}`
  - **Tier 3 (full Linux Xvfb real GPUI + visual PNG + xdotool QA)**: follow `.agents/skills/herdr-keep-real-gui-qa/SKILL.md`
- Skills: `.agents/skills/herdr-keep-real-gui-qa/SKILL.md` (Linux Xvfb GUI + UI Bridge QA), `.agents/skills/herdr-keep-release/SKILL.md` (6-file release gate), `.agents/skills/herdr-keep-android-qa/SKILL.md` (preview without a device, emulator + isolated stack), `.agents/skills/herdr-keep-android-release/SKILL.md` (`android-v*` releases).

## Locked Behavior & Parity Contracts
- **Active list sort**: Only `pending_approval`, `awaiting_input`, `woke`, `failed`, and `plan_ready` elevate above active sort (never `unread`/`completed`).
- **Shortcuts & inline rename**: Keep `"alt-,"` alongside `"alt-shift-,"` in Linux/Windows keybinds; inline rename via title double-click / `F2` / `alt-shift-r` / context menu; actions via `hdr-more`.
- **Storage cleanup**: Expose per-project `projectCleanupOverrides` (`Inherit`/`Off`/`Custom`); `worktreeKeepWhen: "never"` (always remove) may appear in pickers only behind a confirmation dialog, never as a 1-click choice.
- **Single-pane bare shell vs ended children**: Keep bare-shell close behavior; ended child terminals leave no row (`Sub: Err` only on nonzero, non-killed exit until viewed/settled); settle asks only when live children are busy.
- **Non-invasive install & single dormant bar**: Preserve user layout unless `--activate` is passed; `keep-banner` suppresses duplicate `settled`/`snoozed` bars over `keep-dormant` while keeping `woke` and system/peer alerts visible.
- **Cross-layer parity**: Keep `KeepSettings` (`src/keep_types.ts`), key lists/defaults (`src/keep_core.ts`, `server/src/domain/settings.rs`, `server/src/hub.rs`, `server/src/store.rs`), `src/keep_i18n.ts` EN/KO keys, and 6-file versions synchronized.
- **Option B (`0px`) & 3-layer UI SDK**: Keep `0px` corners (pills `rounded(2)`, switches/dots `rounded_full()`), dynamic `C()` WCAG AA colors, and `zed*` adapters on every mod control.

## Verification Entrypoint
Always re-run checks after your final edit (fix Biome formatting errors with `bun run format`, never ignore `check:biome` exit code `1`):
- Full gate: `./scripts/verify.sh` (or `bun run verify`)
- Fast targeted checks during iteration:
  - Client/TS/Parity: `bun run check:biome`, `bun check`, `bun run build`, `python3 scripts/check_parity.py`
  - UI & Core suites: `bun test tests/ui`, `HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs`
  - Rust daemon: `cargo test --manifest-path server/Cargo.toml --locked`, `cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings`
- Android: run `.agents/skills/herdr-keep-android-qa/scripts/setup.sh` once, then `.agents/skills/herdr-keep-android-qa/scripts/check.sh` for every check of the CI job. Pinned versions are in `android/toolchain.env`.
  - **See and drive the UI with `.agents/skills/herdr-keep-android-qa/scripts/preview.sh` first** (screenshots in seconds, no emulator), and look at the images after every UI change.
  - It asserts nothing and its daemon and terminal are fake ("Pinned" there proves nothing). SSH, daemon results, notifications, fingerprint, system bars, motion and the release APK need the emulator. A change to wording or color values alone needs only the preview; section 1 of the QA skill decides for everything else.
