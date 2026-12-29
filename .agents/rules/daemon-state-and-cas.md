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
- Acquire shared `Arc<TabLockRegistry>` (`tab_locks.rs`) across `Hub`, `scheduler`, and `reconciler` (`try_lock` in periodic reconciler ticks so UI RPCs never stall behind background work); keep non-reentrant `*_locked` helpers strictly separate from public lock-acquiring methods.
- Update `CoreSnapshot` synchronously on `update_herdr_app_doc` or `terminal_*` success, and reset `doc_loaded`/`doc_version` cleanly on disconnect.

## 2. Rollback-Free Lifecycle & Domain Isolation
- **Unload**: `doc.get`/`doc.set(keep-dormant)` CAS -> synchronous `CoreSnapshot` update -> SQLite `SessionResidency::Unloaded` -> `terminal.kill` (never kill the terminal before replacing the pane).
- **Resume (`session.resume`)**: re-`stat` transcript on disk and validate `cwd`/`space_id` -> `terminal_run` -> `doc.set` CAS -> single SQLite transaction refreshing `last_activity_at` and clearing `working_left_at`; restore closed tabs with `autoResumeOnUnsettle = false` into `keep-dormant` (`Unloaded`). `SessionCommand::SnoozeExpired` / `Wake` auto-resume is server-owned via `Coordinator`.
- **Busy panes**: decide unload, archive, auto-settle, cleanup and handoff waits with `ActivityKind::is_busy_for_archive` (client: `isBusyActivity`), never a hand-written status list; a plan wait (`plan_ready`) is busy like a question. Settling with a plan-waiting *child* still asks nothing.
- **Delete**: prune `docs.json` + empty spaces and `focused_*` refs -> SQLite `delete_session_with_bus` (tombstone) -> `terminal.kill`.
- **Reattach (`session.reattach_child`)**: moves one terminal, so remove only that child's pane in the `doc.set` CAS and drop the tab + session only when no pane remains; a kept session forgets what came from that pane (`SessionEvent::PaneMovedAway`). herdr-app reuses `adopt:tb:<terminal>` ids, so the tombstone of a tab that was reattached or closed (`delete_closed_session_locked`) stores the `doc_version` and `core_id` of the document without it: a newer document listing the tab, or one from another Core (versions restart at 0 when Core loses its state), reopens it; an older one never recreates the row. The tombstone of a deleted thread (`delete_session_locked`) stores neither, so no document lifts it. Core can change after a snapshot is captured, so decide under the tab lock from the current one: `SessionCoordinator::reopen_tab_locked` to lift a tombstone, `CoreSnapshot::tab_open` before pruning a missing tab.
- Keep pure `SessionAggregate` transitions (`reduce`) and all 22 settings-key validations inside `server/src/domain/{session,project,settings,path}.rs` separated from `protocol/v3.rs`. Execute cross-cutting mutations atomically through `Coordinator` (`server/src/coordinator.rs`).
- Enforce orthogonal `shelf` (`active`/`pinned`/`snoozed`/`settled`/`archived`), `residency` (`live`/`unloaded`), and `wake` (`WakeOrigin::TimerExpired` is preserved across `blocked`/`failed` masks until consumed by `turn_started`, `Working`, `DismissWoke`, or shelf change; `WakeOrigin::Escalated` auto-clears when its trigger clears; never auto-unsettle `settled` without explicit user action or a genuine new turn/resume). Clean missing-tab DB rows only when `connected && doc_loaded && doc_version.unwrap_or(0) > 0` for `>= 2` ticks and `>= 5s`.
- **Closed tab vs lost layout**: a missing tab was closed only if the current layout listed it. `Store::observe_layout` keeps the layout of each session (`sessions.layout_doc`, `layout_core_id`): the Core id plus a number that goes up when the document version goes back. A session moves to a new layout once its tab is listed there and is asleep or has a terminal Core knows. A missing tab of an earlier layout has its session archived (also at version 0), never deleted, and its worktree stays; only a session without a conversation or snapshot is removed. `adopt:tb:<terminal>` names a terminal of one Core, so under another Core's layout the old session gets a new id (`rename_session_locked`) before tabs are reconciled.
- Keep `PRAGMA user_version = 3` (write a `0600` `<db_path>.v2.bak` backup before migrating v2 databases).

## 3. Live Agent vs Shell Identity, Worktrees & Settings Parity
- Distinguish `fg_argv` from `spawn_argv` on `CoreTerminal`, and parse structured `program` objects (`{ key, shell, agent }`) directly (never stringify objects; guard against `kind == "finished"`). Live `shell` on `!dormant.is_unloaded()` clears stale `last_known_agent` (`Some("shell")` after idle hysteresis) and removes stale `keep.*` labels—never guess an agent from history once back at an interactive shell.
- Match live session claims by startup timestamps and line-1 metadata, ignore placeholder tab names (`"1"`, `"tab 1"`, `"keep-dormant"`), and sync `DomainRequest::SessionRename` bidirectionally with `docs.json` using `lastSeenTabName`.
- In `git_pr.rs`, never insert `--` before `base..HEAD` in `git rev-list --count`, compare against remote and local baselines (`main`/`master`), and require `ahead_known && !dirty` before deleting worktrees.
- Keep `SYNCED_SETTINGS_KEYS`, `FLEET_SYNCED_KEYS`, `MACHINE_SCOPED_KEYS`, `MACHINE_AND_FLEET_RESET_KEYS`, `OFF_WORKTREE_CLEANUP_DEFAULTS`, and `merge_custom_rule` (`server/src/domain/settings.rs`, `server/src/hub.rs`, `server/src/store.rs`) aligned 1:1 with `src/keep_core.ts`/`src/keep_types.ts` (`scripts/check_parity.py`) so `global.mode == "off"` never leaks into deletions under `force: true`; never mirror `@peer` settings into local overrides, and diff `@peer` settings against `DEFAULT_SETTINGS`.
- `ui-bridge` compiles in debug builds (`cfg(any(debug_assertions, feature = "ui-bridge"))`), is excluded from `--release` unless `--features ui-bridge`, and activates at runtime only with `--ui-bridge` or `HERDR_KEEP_UI_BRIDGE=1`.
