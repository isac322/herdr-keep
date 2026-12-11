---
description: "Invariants for herdr-keepd Rust daemon, SQLite WAL state machine, doc.set CAS, live agent vs shell detection, worktree safety, settings parity, and @peer isolation"
trigger: glob
globs: "server/**"
paths:
  - "server/**"
---

# `herdr-keepd` Daemon, CAS & Domain State Rules

## 1. Single-Writer `docs.json` CAS & `TabLockRegistry`
- `herdr-keepd` is the sole mutator of `herdr-app` dormant/resume/delete layout state via `CoreClient::update_herdr_app_doc` (`doc.set("herdr-app")` CAS); never rely on client mods (`pane.split`, `pane.close`).
- Acquire shared `Arc<TabLockRegistry>` (`tab_locks.rs`) across `Hub`, `scheduler`, and `reconciler` (`try_lock` in reconciler ticks); keep non-reentrant `*_locked` helpers strictly separate from public lock-acquiring methods.
- Update `CoreSnapshot` synchronously on `update_herdr_app_doc` or `terminal_*` success and reset `doc_loaded`/`doc_version` on disconnect.

## 2. Rollback-Free Lifecycle & Domain Isolation
- **Unload**: `doc.get`/`doc.set(keep-dormant)` CAS -> synchronous `CoreSnapshot` update -> SQLite `SessionResidency::Unloaded` -> `terminal.kill`.
- **Resume (`session.resume`)**: re-`stat` transcript on disk and validate `cwd`/`space_id` -> `terminal_run` -> `doc.set` CAS -> single SQLite transaction refreshing `last_activity_at` and clearing `working_left_at`; restore closed tabs with `autoResumeOnUnsettle = false` into `keep-dormant` (`Unloaded`).
- **Delete**: prune `docs.json` + empty spaces -> SQLite `delete_session_with_bus` (tombstone) -> `terminal.kill`. Keep `PRAGMA user_version = 3`.
- Keep pure `SessionAggregate` transitions (`reduce`) and all 22 settings-key validations inside `server/src/domain/{session,project,settings,path}.rs` separated from `protocol/v3.rs`. Execute cross-cutting mutations atomically through `Coordinator` (`server/src/coordinator.rs`).
- Enforce orthogonal `shelf` (`active`/`pinned`/`snoozed`/`settled`/`archived`), `residency` (`live`/`unloaded`), and `wake` (`TimerExpired` preserved across `blocked`/`failed`; never auto-unsettle `settled` without explicit user action or new turn). Clean missing-tab DB rows only when `connected && doc_loaded && doc_version > 0` for `>= 2` ticks and `>= 5s`.

## 3. Live Agent vs Shell Identity, Worktrees & Settings Parity
- Distinguish `fg_argv` from `spawn_argv` on `CoreTerminal`; parse structured `program` objects directly. Live `shell` on a non-unloaded pane clears stale `last_known_agent` (`Some("shell")`) after idle hysteresis; match live claims by startup timestamp + line-1 metadata and ignore placeholder tab names.
- In `git_pr.rs`, never put `--` before `base..HEAD` in `git rev-list --count`, compare against remote and local baselines (`main`/`master`), and require `ahead_known && !dirty` before deleting worktrees.
- Keep `SYNCED_SETTINGS_KEYS`, `FLEET_SYNCED_KEYS`, `MACHINE_SCOPED_KEYS`, `MACHINE_AND_FLEET_RESET_KEYS` (`settings.rs`/`hub.rs`), `store.rs` defaults, and TS `src/keep_core.ts`/`src/keep_types.ts` aligned (`scripts/check_parity.py`); never leak `global.mode == "off"` or `@peer` overrides into local machine overrides.
- `ui-bridge` compiles in debug builds (`cfg(any(debug_assertions, feature = "ui-bridge"))`), is excluded from `--release` unless `--features ui-bridge`, and activates at runtime only with `--ui-bridge` or `HERDR_KEEP_UI_BRIDGE=1`.
