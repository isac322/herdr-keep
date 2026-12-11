---
description: "Invariants for herdr-keepd Rust daemon, SQLite WAL state machine, doc.set CAS, live agent vs shell detection, worktree safety, and @peer isolation"
globs:
  - "server/**"
paths:
  - "server/**"
---

# `herdr-keepd` Daemon, CAS & Domain State Rules

## 1. Single-Writer `docs.json` CAS & `TabLockRegistry`

- **`herdr-keepd` is the sole mutator of `herdr-app` dormant/resume/delete layout state** via `CoreClient::update_herdr_app_doc` (`doc.set("herdr-app")` CAS). Never rely on client mods (`pane.split`, `pane.close`) to reconcile or unload panes.
- **Acquire shared `Arc<TabLockRegistry>` (`tab_locks.rs`)** across `Hub`, `scheduler`, and `reconciler` (`try_lock` in periodic reconciler ticks so UI RPCs never stall behind background work).
- **Keep non-reentrant `*_locked` helpers strictly separated** from public lock-acquiring methods to prevent per-tab deadlocks.
- **Update `CoreSnapshot` synchronously** immediately upon `update_herdr_app_doc` or `terminal_*` success, and reset `doc_loaded` / `doc_version` cleanly on disconnect.

## 2. Rollback-Free Lifecycle Ordering

- **Unload**: `doc.get` / `doc.set(keep-dormant)` CAS -> synchronous `CoreSnapshot` update -> SQLite `SessionResidency::Unloaded` -> `terminal.kill`. Never kill the terminal before replacing the pane with `keep-dormant` (headless unload or multi-client races will otherwise drop the tab).
- **Compound Resume (`session.resume`)**:
  1. Run read-only pre-validation (always re-`stat` disk for `transcript_file_exists`, check `cwd` and `space_id`).
  2. Spawn terminal (`terminal_run`) -> `doc.set` CAS -> single SQLite transaction.
  3. Refresh `last_activity_at = now` and clear `working_left_at = None` in the same transaction so resumed sessions do not immediately re-enter idle/unload hysteresis.
  4. When restoring a closed tab with `autoResumeOnUnsettle = false`, re-insert `keep-dormant` and sync `SessionResidency::Unloaded`.
  5. `SessionCommand::SnoozeExpired` / `Wake` auto-resume is server-owned via `Coordinator`.
- **Delete**: `doc.set` removal (pruning empty spaces and `focused_*` references) -> SQLite `delete_session_with_bus` (writing tombstone to prevent delayed ghost resurrection) -> `terminal.kill`, shared across `Hub` and `scheduler`.

## 3. Isolated Domain State Machine (`server/src/domain/` & `server/src/coordinator.rs`)

- Keep pure `SessionAggregate` transitions (`reduce`) and all 22 settings-key validations inside `server/src/domain/{session,project,settings,path}.rs`, strictly separated from wire codecs (`protocol/v3.rs`).
- Execute all cross-cutting session mutations through `Coordinator` (`server/src/coordinator.rs`) so SQLite commit, terminal forest projection, and `session.upserted`/`session.removed` bus emission stay atomic under `TabLockRegistry`.
- Enforce **shelf mutual exclusion** (`active` / `pinned` / `snoozed` / `settled` / `archived`). `SessionResidency::Unloaded` is orthogonal to `shelf` and `wake` (`WakeOrigin::TimerExpired` is preserved across `blocked`/`failed` masks until consumed by `turn_started`, `Working`, `DismissWoke`, or shelf change; `WakeOrigin::Escalated` auto-clears when its trigger clears).
- Never auto-unsettle a `settled` session on wall-clock/reconciler ticks unless triggered by an explicit user unsettle or a genuine new turn/resume.
- **Safe orphan DB cleanup**: Delete missing-tab DB rows only when `snap.connected && snap.doc_loaded && snap.doc_version.unwrap_or(0) > 0`, and require `>= 2` ticks plus `>= 5s` absence.
- Database schema version is `PRAGMA user_version = 3` (migrating v2 databases after writing a `0600` backup `<db_path>.v2.bak`).

## 4. Live Agent vs Shell Identity & Titles

- Keep `fg_argv` and `spawn_argv` distinct on `CoreTerminal`, and parse structured `herdr-core` `program` objects (`{ key, shell, agent }`) directly (never stringify objects, and guard against `kind == "finished"`).
- When `!dormant.is_unloaded()`, a confirmed live `shell` state overrides stale `last_known_agent`, snapshot agent hints, and `keep.agent` labels.
- After confirmed idle shell hysteresis (protecting `SessionStart`), emit `RuntimeTick` with `last_known_agent = Some("shell")` to clear stale agent identity in DB and remove stale `keep.*` labels—never guess an agent from historical session files once back at an interactive shell prompt.
- Persist live session claims separately from manual/OSC tab titles (match with startup timestamps / line-1 metadata so fresh tabs in an existing `cwd` never inherit prior session files or concurrent sessions).
- Ignore automatic tab placeholders (`"1"`, `"tab 1"`, `"keep-dormant"`, etc.) during title tracking, and sync `DomainRequest::SessionRename` bidirectionally with `docs.json` using `lastSeenTabName`.

## 5. Fail-Closed Worktree Safety & `@peer` Isolation

- In `server/src/workers/git_pr.rs`, **never** insert `--` before `base..HEAD` in `git rev-list --count` (exit code 129 breaks commit counting). Compare against remote and local baselines (`main`/`master`, including detached `HEAD`), and refuse automatic worktree deletion unless `ahead_known && !dirty`.
- Keep `OFF_WORKTREE_CLEANUP_DEFAULTS` and `merge_custom_rule` aligned 1:1 with TS/JS (`src/keep_core.ts`) so `global.mode == "off"` never leaks into deletions under `force: true` or per-project overrides.
- Keep `MACHINE_SCOPED_KEYS` (including `projectCleanupOverrides`) synchronized between `server/src/hub.rs` and `src/keep_core.ts`. Never mirror `@peer` settings into local overrides, and always diff `@peer` settings against `DEFAULT_SETTINGS` rather than local machine settings.
