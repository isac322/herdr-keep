use crate::core_client::{CoreClient, CoreSnapshot};
use crate::protocol::domain::{DomainEvent, GitInfoRecord, ThreadRecord};
use crate::protocol::EventBus;
use crate::store::{now_ms, Store};
use crate::workers::git_pr::GitPrWorker;
use crate::workers::reconciler::{reconcile_local_once, unload_local_thread, ReconcileState};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::Arc;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::{Duration, MissedTickBehavior};
use tracing::Instrument;

pub struct DeadlineEvalCtx {
    pub snap: CoreSnapshot,
    pub settings: Map<String, Value>,
    pub threads: BTreeMap<String, ThreadRecord>,
    pub git_cache: BTreeMap<String, GitInfoRecord>,
}

const GIT_READONLY_FLAGS: [&str; 5] = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "diff.autoRefreshIndex=false",
];

fn rule_is_active(rule: &Value) -> bool {
    let mode = rule.get("mode").and_then(|v| v.as_str()).unwrap_or("off");
    if mode != "off" {
        return true;
    }
    rule.get("worktreeOnMerge")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || rule
            .get("worktreeAfterDays")
            .and_then(|v| v.as_i64())
            .is_some()
        || rule
            .get("worktreeSettledAfterDays")
            .and_then(|v| v.as_i64())
            .is_some()
        || rule
            .get("worktreeUnchanged")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
}

async fn maybe_remove_worktree(folder: &str, keep_when: &str) -> (bool, &'static str) {
    if folder.trim().is_empty() {
        return (false, "empty-path");
    }
    let mut rev_cmd = Command::new("git");
    rev_cmd
        .args(GIT_READONLY_FLAGS)
        .args([
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
        ])
        .current_dir(folder)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    crate::platform::hide_window_async(&mut rev_cmd);
    let rev_res = tokio::time::timeout(Duration::from_secs(5), rev_cmd.output()).await;
    let Ok(Ok(rev_out)) = rev_res else {
        return (false, "not-git");
    };
    if !rev_out.status.success() {
        return (false, "not-git");
    }
    let rev_stdout = String::from_utf8_lossy(&rev_out.stdout);
    let rev_lines: Vec<&str> = rev_stdout
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if rev_lines.len() != 2 {
        return (false, "not-git");
    }
    let top_path = rev_lines[0];
    let common_path = rev_lines[1];
    if common_path == format!("{}/.git", top_path) {
        return (false, "main-checkout");
    }
    let Some(main_repo) = common_path
        .strip_suffix("/.git")
        .filter(|s| !s.is_empty())
        .or_else(|| (!common_path.ends_with("/.git")).then_some(common_path))
    else {
        return (false, "not-git");
    };

    let mut st_cmd = Command::new("git");
    st_cmd
        .args(GIT_READONLY_FLAGS)
        .args(["status", "--porcelain", "-uall"])
        .current_dir(top_path)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    crate::platform::hide_window_async(&mut st_cmd);
    if let Ok(Ok(st)) = tokio::time::timeout(Duration::from_secs(5), st_cmd.output()).await {
        if st.status.success() {
            let lines: Vec<String> = String::from_utf8_lossy(&st.stdout)
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(str::to_string)
                .collect();
            if keep_when == "any-local-files" || keep_when == "uncommitted-changes" {
                if !lines.is_empty() {
                    return (false, "dirty-kept");
                }
            } else if keep_when == "tracked-changes" && lines.iter().any(|l| !l.starts_with("?? "))
            {
                return (false, "tracked-dirty-kept");
            }
        }
    }

    let mut rm_cmd = Command::new("git");
    rm_cmd
        .args(["worktree", "remove", "--force", top_path])
        .current_dir(main_repo)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    crate::platform::hide_window_async(&mut rm_cmd);
    if let Ok(Ok(rm_out)) = tokio::time::timeout(Duration::from_secs(10), rm_cmd.output()).await {
        if rm_out.status.success() {
            return (true, "removed");
        }
    }
    (false, "git-error")
}

pub async fn run_storage_cleanup(
    store: &Store,
    core_client: &CoreClient,
    events: &EventBus,
    core_id: &str,
    force: bool,
) -> Value {
    let span = tracing::info_span!("worker.scheduler.cleanup", force = force);
    async move {
    let settings = store.get_settings_map().unwrap_or_default();
    let rule = settings.get("worktreeCleanup").cloned().unwrap_or(json!({}));
    if !force && !rule_is_active(&rule) {
        return json!({
            "running": false,
            "lastRun": { "finishedAt": now_ms(), "counts": { "removed": 0, "kept": 0, "failed": 0 }, "entries": [] }
        });
    }

    let snap = core_client.snapshot().await;
    let threads = store.list_threads().unwrap_or_default();
    let git_cache = store.list_git_cache().unwrap_or_default();
    let pr_cache = store.list_pr_cache().unwrap_or_default();
    let now = now_ms();

    let mut removed = 0i64;
    let mut kept = 0i64;
    let mut entries = Vec::new();

    let keep_when = rule
        .get("worktreeKeepWhen")
        .and_then(|v| v.as_str())
        .unwrap_or("uncommitted-changes");
    let action = settings
        .get("settledThreadCleanupAction")
        .and_then(|v| v.as_str())
        .unwrap_or("delete_thread");

    for sp in &snap.spaces {
        if sp.machine.is_some() {
            continue;
        }
        for tab in &sp.tabs {
            let Some(mut meta) = threads.get(&tab.id).cloned() else {
                continue;
            };
            let is_busy = snap
                .panes
                .iter()
                .filter(|p| p.tab == tab.id)
                .any(|p| {
                    let s = p
                        .terminal
                        .as_ref()
                        .and_then(|a| snap.terminals.get(a))
                        .map(|t| t.status.as_str())
                        .unwrap_or(p.status.as_str());
                    matches!(s, "working" | "pending_approval" | "awaiting_input")
                });
            if is_busy {
                kept += 1;
                continue;
            }

            let folder = meta
                .snapshot
                .as_ref()
                .map(|s| s.cwd.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| sp.folder.clone());
            let gi = git_cache.get(&format!("local::{}", folder));
            let pr = gi.and_then(|g| {
                g.branch
                    .as_ref()
                    .and_then(|b| pr_cache.get(&format!("local::{}::{}", g.root, b)))
            });

            let inactive_days = (now - meta.last_activity_at.max(meta.updated_at)) as f64 / 86_400_000.0;
            let settled_days = if meta.settled {
                meta.settled_at.map(|sa| (now - sa) as f64 / 86_400_000.0).unwrap_or(-1.0)
            } else {
                -1.0
            };

            let mut reason: Option<&str> = None;
            if let Some(d) = rule.get("worktreeSettledAfterDays").and_then(|v| v.as_f64()) {
                if meta.settled && settled_days >= d {
                    reason = Some("settled-days");
                }
            }
            if reason.is_none() {
                if let Some(d) = rule.get("worktreeAfterDays").and_then(|v| v.as_f64()) {
                    if inactive_days >= d {
                        reason = Some("inactive-days");
                    }
                }
            }
            if reason.is_none()
                && rule.get("worktreeOnMerge").and_then(|v| v.as_bool()).unwrap_or(false)
                && pr.and_then(|p| p.state.as_deref()) == Some("MERGED")
            {
                reason = Some("pr-merged");
            }
            if reason.is_none()
                && rule.get("worktreeUnchanged").and_then(|v| v.as_bool()).unwrap_or(false)
                && gi.map(|g| g.is_worktree && g.ahead_count == 0).unwrap_or(false)
            {
                reason = Some("unchanged");
            }

            let Some(match_reason) = reason else { continue };
            if gi.map(|g| g.is_worktree).unwrap_or(false) {
                let (rm_ok, wt_reason) = maybe_remove_worktree(&folder, keep_when).await;
                if !rm_ok {
                    kept += 1;
                    entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "kept", "reason": wt_reason }));
                    continue;
                }
            } else if action == "worktree_only" {
                continue;
            }

            if action == "archive_thread" || action == "delete_thread" {
                meta.archived_at = Some(now);
                meta.settled = true;
                meta.updated_at = now;
                if let Ok(ev) = store.upsert_thread(&meta) {
                    let _ = events.send(DomainEvent::StatePatch {
                        core_id: core_id.to_string(),
                        machine: None,
                        seq: ev.seq,
                        kind: ev.kind,
                        entity_id: ev.entity_id,
                        payload: ev.payload,
                    });
                }
                let _ = unload_local_thread(store, core_client, events, core_id, &tab.id, true).await;
                removed += 1;
                entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": action, "reason": match_reason }));
            } else {
                removed += 1;
                entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "worktree_removed", "reason": match_reason }));
            }
        }
    }

    let cleanup_val = json!({
        "running": false,
        "lastRun": {
            "finishedAt": now_ms(),
            "counts": { "removed": removed, "kept": kept, "failed": 0 },
            "entries": entries.into_iter().take(30).collect::<Vec<_>>()
        }
    });
    let _ = events.send(DomainEvent::CleanupStatus {
        core_id: core_id.to_string(),
        cleanup: cleanup_val.clone(),
    });
    cleanup_val
    }
    .instrument(span)
    .await
}

pub async fn evaluate_deadlines_with_ctx(
    store: &Store,
    core_client: &CoreClient,
    events: &EventBus,
    core_id: &str,
    shared_ctx: Option<DeadlineEvalCtx>,
) -> Option<i64> {
    let span = tracing::info_span!(
        "worker.scheduler.evaluate_deadlines",
        woken = tracing::field::Empty,
        unloaded = tracing::field::Empty,
        removed_wt = 0_i64
    );
    async move {
        let mut woken_count = 0_i64;
        let mut unloaded_count = 0_i64;
        let now = now_ms();
        let (settings, snap, threads, git_cache) = match shared_ctx {
            Some(ctx) => (ctx.settings, ctx.snap, ctx.threads, ctx.git_cache),
            None => (
                store.get_settings_map().unwrap_or_default(),
                core_client.snapshot().await,
                store.list_threads().unwrap_or_default(),
                store.list_git_cache().unwrap_or_default(),
            ),
        };
        let pr_cache = store.list_pr_cache().unwrap_or_default();

        let grace_ms = settings
            .get("unloadGraceSeconds")
            .and_then(|v| v.as_i64())
            .unwrap_or(10)
            .max(1)
            * 1000;
        let unload_settled = settings
            .get("unloadSettledWhenIdle")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let unload_snoozed = settings
            .get("unloadSnoozedWhenIdle")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let auto_settle_on_merge = settings
            .get("sidebarAutoSettleOnMerge")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let auto_settle_days = settings
            .get("sidebarAutoSettleAfterDays")
            .and_then(|v| v.as_i64())
            .unwrap_or(7);
        let keep_prs = settings
            .get("sidebarAutoSettleKeepPullRequests")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut next_deadline: Option<i64> = None;
        let mut push_dl = |ts: i64| {
            if next_deadline.map(|cur| ts < cur).unwrap_or(true) {
                next_deadline = Some(ts);
            }
        };

        for sp in &snap.spaces {
            if sp.machine.is_some() {
                continue;
            }
            for tab in &sp.tabs {
                let Some(mut m) = threads.get(&tab.id).cloned() else {
                    continue;
                };
                let tab_panes: Vec<_> = snap.panes.iter().filter(|p| p.tab == tab.id).collect();
                let has_live_term = tab_panes.iter().any(|p| p.terminal.is_some());
                let cwd = m
                    .snapshot
                    .as_ref()
                    .map(|s| s.cwd.clone())
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        tab_panes
                            .iter()
                            .find(|p| !p.cwd.is_empty())
                            .map(|p| p.cwd.clone())
                    })
                    .unwrap_or_else(|| sp.folder.clone());
                let gi = git_cache.get(&format!("local::{}", cwd));
                let pr = gi.and_then(|g| {
                    g.branch
                        .as_ref()
                        .and_then(|b| pr_cache.get(&format!("local::{}::{}", g.root, b)))
                });

                // 1. Wake snoozed threads
                if let Some(until) = m.snoozed_until {
                    if !m.woke_from_snooze {
                        if until <= now {
                            m.snoozed_until = None;
                            m.snoozed_at = None;
                            m.woke_from_snooze = true;
                            m.updated_at = now;
                            if let Ok(ev) = store.upsert_thread(&m) {
                                woken_count += 1;
                                let _ = events.send(DomainEvent::StatePatch {
                                    core_id: core_id.to_string(),
                                    machine: None,
                                    seq: ev.seq,
                                    kind: ev.kind,
                                    entity_id: ev.entity_id,
                                    payload: ev.payload,
                                });
                            }
                            continue;
                        } else {
                            push_dl(until);
                        }
                    }
                }

                // 2. Auto-settle on merged/closed PR
                if auto_settle_on_merge && !m.settled && m.archived_at.is_none() {
                    if let Some(pr_rec) = pr {
                        if !pr_rec.none {
                            if let Some(st_str) = pr_rec.state.as_deref() {
                                if st_str == "MERGED" || st_str == "CLOSED" {
                                    m.settled = true;
                                    m.settled_at = Some(now);
                                    m.settled_reason = Some(
                                        if st_str == "MERGED" {
                                            "pr_merged"
                                        } else {
                                            "pr_closed"
                                        }
                                        .into(),
                                    );
                                    m.pinned_at = None;
                                    m.updated_at = now;
                                    if let Ok(ev) = store.upsert_thread(&m) {
                                        let _ = events.send(DomainEvent::StatePatch {
                                            core_id: core_id.to_string(),
                                            machine: None,
                                            seq: ev.seq,
                                            kind: ev.kind,
                                            entity_id: ev.entity_id,
                                            payload: ev.payload,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }

                // 3. Auto-settle after N inactive days
                if auto_settle_days > 0
                    && !m.settled
                    && m.pinned_at.is_none()
                    && m.archived_at.is_none()
                {
                    let due = m.last_activity_at + auto_settle_days * 86_400_000;
                    if due <= now {
                        let has_open_pr = keep_prs
                            && pr
                                .map(|p| !p.none && p.state.as_deref() == Some("OPEN"))
                                .unwrap_or(false);
                        if !has_open_pr {
                            m.settled = true;
                            m.settled_at = Some(now);
                            m.settled_reason = Some("inactive".into());
                            m.updated_at = now;
                            if let Ok(ev) = store.upsert_thread(&m) {
                                let _ = events.send(DomainEvent::StatePatch {
                                    core_id: core_id.to_string(),
                                    machine: None,
                                    seq: ev.seq,
                                    kind: ev.kind,
                                    entity_id: ev.entity_id,
                                    payload: ev.payload,
                                });
                            }
                        }
                    } else {
                        push_dl(due);
                    }
                }

                // 4. Headless idle unload
                let unload_eligible = !m.unloaded
                    && has_live_term
                    && ((m.settled && unload_settled)
                        || (m.snoozed_until.is_some() && !m.woke_from_snooze && unload_snoozed));
                if unload_eligible {
                    let base_ts = m.settled_at.or(m.snoozed_at).unwrap_or(m.updated_at);
                    let due = base_ts + grace_ms;
                    if due <= now {
                        if unload_local_thread(store, core_client, events, core_id, &tab.id, false)
                            .await
                        {
                            unloaded_count += 1;
                        }
                    } else {
                        push_dl(due);
                    }
                }
            }
        }

        tracing::Span::current().record("woken", woken_count);
        tracing::Span::current().record("unloaded", unloaded_count);
        next_deadline
    }
    .instrument(span)
    .await
}

pub fn spawn_background_loop(
    store: Arc<Store>,
    core_client: Arc<CoreClient>,
    git_pr: Arc<GitPrWorker>,
    events: EventBus,
    core_id_fn: Arc<dyn Fn() -> String + Send + Sync>,
    app_home: std::path::PathBuf,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let mut core_rx = core_client.subscribe_updates();
        let mut periodic = tokio::time::interval(Duration::from_secs(60));
        periodic.set_missed_tick_behavior(MissedTickBehavior::Delay);
        periodic.tick().await;
        let mut trigger: &'static str = "initial";
        let mut next_force_git = false;
        let mut rec_state = ReconcileState::default();

        loop {
            let force_git = std::mem::take(&mut next_force_git);
            let cid = core_id_fn();
            let cycle_span = tracing::info_span!(
                "worker.scheduler.cycle",
                trigger = trigger,
                force_git = force_git
            );
            let next_dl = async {
                let outcome = reconcile_local_once(
                    &store,
                    &core_client,
                    &git_pr,
                    &events,
                    &cid,
                    &app_home,
                    force_git,
                    &mut rec_state,
                )
                .await;
                evaluate_deadlines_with_ctx(&store, &core_client, &events, &cid, outcome.shared_ctx)
                    .await
            }
            .instrument(cycle_span)
            .await;

            let sleep_ms = next_dl
                .map(|dl| (dl - now_ms()).clamp(100, 30_000) as u64)
                .unwrap_or(30_000);

            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {
                    trigger = "timeout";
                    next_force_git = false;
                }
                _ = periodic.tick() => {
                    trigger = "periodic";
                    next_force_git = true;
                }
                ev = core_rx.recv() => {
                    trigger = "core_event";
                    next_force_git = false;
                    if ev.is_ok() {
                        tokio::time::sleep(Duration::from_millis(60)).await;
                        while core_rx.try_recv().is_ok() {}
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[tokio::test]
    async fn maybe_remove_worktree_distinguishes_main_dirty_and_clean_worktrees() {
        let dir = TempDir::new().unwrap();
        let main_repo = dir.path().join("main");
        fs::create_dir_all(&main_repo).unwrap();
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&main_repo)
            .output()
            .unwrap();
        std::process::Command::new("git")
            .args(["config", "user.email", "t@e.c"])
            .current_dir(&main_repo)
            .output()
            .unwrap();
        std::process::Command::new("git")
            .args(["config", "user.name", "T"])
            .current_dir(&main_repo)
            .output()
            .unwrap();
        fs::write(main_repo.join("f.txt"), "hi\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "f.txt"])
            .current_dir(&main_repo)
            .output()
            .unwrap();
        std::process::Command::new("git")
            .args([
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--no-gpg-sign",
                "-q",
                "-m",
                "init",
            ])
            .current_dir(&main_repo)
            .output()
            .unwrap();

        assert_eq!(
            maybe_remove_worktree(&main_repo.to_string_lossy(), "uncommitted-changes").await,
            (false, "main-checkout")
        );

        let wt = dir.path().join("wt1");
        std::process::Command::new("git")
            .args(["worktree", "add", "-b", "feat", &wt.to_string_lossy()])
            .current_dir(&main_repo)
            .output()
            .unwrap();
        assert!(wt.exists());
        assert_eq!(
            maybe_remove_worktree(&wt.to_string_lossy(), "uncommitted-changes").await,
            (true, "removed")
        );
        assert!(!wt.exists());
    }
}
