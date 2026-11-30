use crate::core_client::{CoreClient, CorePane, CoreSnapshot, CoreTerminal};
use crate::domain::path::{canonical_existing_path_for_compare, normalize_folder};
use crate::domain::thread::{apply_event, ShelfState, ThreadEvent, TransitionCtx};
use crate::domain::DomainError;
use crate::protocol::domain::{DomainEvent, GitInfoRecord, ThreadRecord};
use crate::protocol::EventBus;
use crate::store::{now_ms, MutationPolicy, Store};
use crate::workers::git_cmd::run_git_async;
use crate::workers::git_pr::GitPrWorker;
use crate::workers::reconciler::{
    normalize_pane_status, reconcile_local_once, unload_local_thread, ReconcileState,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{watch, Notify};
use tokio::time::Duration;
use tracing::Instrument;

pub struct DeadlineEvalCtx {
    pub snap: CoreSnapshot,
    pub settings: Map<String, Value>,
    pub threads: BTreeMap<String, ThreadRecord>,
    pub git_cache: BTreeMap<String, GitInfoRecord>,
}

pub(crate) fn resolve_thread_cwd(
    meta: &ThreadRecord,
    tab_panes: &[&CorePane],
    space_folder: &str,
) -> String {
    meta.snapshot
        .as_ref()
        .map(|s| s.cwd.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            tab_panes
                .iter()
                .find(|p| !p.cwd.is_empty())
                .map(|p| p.cwd.clone())
        })
        .unwrap_or_else(|| space_folder.to_string())
}

pub(crate) fn resolve_thread_workspace_root(
    thread_cwd: &str,
    gi: Option<&GitInfoRecord>,
) -> String {
    if let Some(g) = gi {
        if g.is_git && !g.root.trim().is_empty() {
            return g.root.clone();
        }
    }
    thread_cwd.to_string()
}

fn is_pane_busy(pane: &CorePane, terminals: &BTreeMap<String, CoreTerminal>) -> bool {
    let t = pane.terminal.as_ref().and_then(|a| terminals.get(a));
    let s = normalize_pane_status(Some(pane), t);
    matches!(
        s.as_str(),
        "working" | "pending_approval" | "awaiting_input"
    )
}

pub(crate) fn rule_is_active(rule: &Value) -> bool {
    let mode = rule.get("mode").and_then(|v| v.as_str()).unwrap_or("off");
    if mode == "off" {
        return false;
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

pub(crate) fn resolve_project_cleanup_rule(
    global_rule: &Value,
    settings: &Map<String, Value>,
    candidates: &[&str],
) -> Value {
    let Some(ov_map) = settings
        .get("projectCleanupOverrides")
        .and_then(|v| v.as_object())
    else {
        return global_rule.clone();
    };
    let mut matched: Option<&Value> = None;
    for raw in candidates {
        let norm = normalize_folder(raw);
        if norm.is_empty() {
            continue;
        }
        let prefixed = format!("local::{}", norm);
        if let Some(v) = ov_map
            .get(&prefixed)
            .or_else(|| ov_map.get(&norm))
            .or_else(|| ov_map.get(*raw))
        {
            matched = Some(v);
            break;
        }
    }
    let Some(ov) = matched else {
        return global_rule.clone();
    };
    let ov_mode = ov.get("mode").and_then(|v| v.as_str()).unwrap_or("inherit");
    if ov_mode == "off" {
        return json!({ "mode": "off" });
    }
    if ov_mode == "custom" {
        let mut merged = global_rule.as_object().cloned().unwrap_or_default();
        if let Some(ov_obj) = ov.as_object() {
            for (k, v) in ov_obj {
                merged.insert(k.clone(), v.clone());
            }
        }
        merged.insert("mode".into(), json!("custom"));
        return Value::Object(merged);
    }
    global_rule.clone()
}

fn any_cleanup_rule_active(settings: &Map<String, Value>) -> bool {
    let global_rule = settings
        .get("worktreeCleanup")
        .cloned()
        .unwrap_or(json!({}));
    if rule_is_active(&global_rule) {
        return true;
    }
    if let Some(ov_map) = settings
        .get("projectCleanupOverrides")
        .and_then(|v| v.as_object())
    {
        for ov in ov_map.values() {
            if ov.get("mode").and_then(|v| v.as_str()) == Some("custom") {
                let mut merged = global_rule.as_object().cloned().unwrap_or_default();
                if let Some(ov_obj) = ov.as_object() {
                    for (k, v) in ov_obj {
                        merged.insert(k.clone(), v.clone());
                    }
                }
                merged.insert("mode".into(), json!("custom"));
                if rule_is_active(&Value::Object(merged)) {
                    return true;
                }
            }
        }
    }
    false
}

fn prune_single_prunable_worktree_admin(main_repo: &str, top_path: &str) -> bool {
    if Path::new(top_path).exists() {
        return false;
    }
    let worktrees_admin = Path::new(main_repo).join(".git").join("worktrees");
    let Ok(entries) = std::fs::read_dir(&worktrees_admin) else {
        return false;
    };
    let target_norm = normalize_folder(top_path);
    let target_cmp = canonical_existing_path_for_compare(top_path);
    for ent in entries.flatten() {
        let ent_path = ent.path();
        if !ent_path.is_dir() {
            continue;
        }
        let Ok(raw_gitdir) = std::fs::read_to_string(ent_path.join("gitdir")) else {
            continue;
        };
        let wt_root = raw_gitdir
            .trim()
            .replace('\\', "/")
            .trim_end_matches('/')
            .strip_suffix("/.git")
            .unwrap_or("")
            .to_string();
        if wt_root.is_empty() {
            continue;
        }
        let wt_norm = normalize_folder(&wt_root);
        let wt_cmp = canonical_existing_path_for_compare(&wt_root);
        if (wt_norm == target_norm || (!target_cmp.is_empty() && wt_cmp == target_cmp))
            && std::fs::remove_dir_all(&ent_path).is_ok()
        {
            return true;
        }
    }
    false
}

pub(crate) async fn maybe_remove_worktree(folder: &str, keep_when: &str) -> (bool, &'static str) {
    if folder.trim().is_empty() {
        return (false, "empty-path");
    }
    let folder_path = Path::new(folder);
    let Ok(rev_out) = run_git_async(
        Some(folder_path),
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
        ],
        Duration::from_secs(5),
    )
    .await
    else {
        return (false, "not-git");
    };

    let rev_stdout = String::from_utf8_lossy(&rev_out.stdout);
    let rev_lines: Vec<&str> = rev_stdout
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if rev_lines.len() != 2 {
        return (false, "not-git");
    }
    let top_path = rev_lines[0].replace('\\', "/");
    let common_path = rev_lines[1].replace('\\', "/");
    let top_trimmed = top_path.trim_end_matches('/');
    let common_trimmed = common_path.trim_end_matches('/');
    if common_trimmed == format!("{}/.git", top_trimmed) {
        return (false, "main-checkout");
    }
    let Some(main_repo) = common_trimmed
        .strip_suffix("/.git")
        .filter(|s| !s.is_empty())
        .or_else(|| (!common_trimmed.ends_with("/.git")).then_some(common_trimmed))
    else {
        return (false, "not-git");
    };

    if matches!(
        keep_when,
        "any-local-files" | "uncommitted-changes" | "tracked-changes"
    ) {
        let Ok(st) = run_git_async(
            Some(Path::new(&top_path)),
            &["status", "--porcelain", "-uall"],
            Duration::from_secs(5),
        )
        .await
        else {
            // Fail-closed: if git status fails or times out, never delete a potentially dirty worktree.
            return (false, "status-error");
        };
        let lines: Vec<String> = String::from_utf8_lossy(&st.stdout)
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(str::to_string)
            .collect();
        if (keep_when == "any-local-files" || keep_when == "uncommitted-changes")
            && !lines.is_empty()
        {
            return (false, "dirty-kept");
        }
        if keep_when == "tracked-changes" && lines.iter().any(|l| !l.starts_with("?? ")) {
            return (false, "tracked-dirty-kept");
        }
    }

    #[cfg(not(windows))]
    {
        if run_git_async(
            Some(Path::new(main_repo)),
            &["worktree", "remove", "--force", "--", &top_path],
            Duration::from_secs(10),
        )
        .await
        .is_ok()
        {
            return (true, "removed");
        }
        if prune_single_prunable_worktree_admin(main_repo, &top_path) {
            return (true, "pruned");
        }
        (false, "git-error")
    }
    #[cfg(windows)]
    {
        for attempt in 0..5 {
            if run_git_async(
                Some(Path::new(main_repo)),
                &["worktree", "remove", "--force", "--", &top_path],
                Duration::from_secs(10),
            )
            .await
            .is_ok()
            {
                return (true, "removed");
            }
            if attempt < 4 {
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }
        if prune_single_prunable_worktree_admin(main_repo, &top_path) {
            return (true, "pruned");
        }
        (false, "git-error")
    }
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
    let global_rule = settings.get("worktreeCleanup").cloned().unwrap_or(json!({}));
    if !force && !any_cleanup_rule_active(&settings) {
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

    let action = settings
        .get("settledThreadCleanupAction")
        .and_then(|v| v.as_str())
        .unwrap_or("delete_thread");

    for sp in &snap.spaces {
        if sp.machine.is_some() {
            continue;
        }
        let norm_sp = normalize_folder(&sp.folder);
        for tab in &sp.tabs {
            let Some(meta) = threads.get(&tab.id).cloned() else {
                continue;
            };
            let tab_panes: Vec<_> = snap.panes.iter().filter(|p| p.tab == tab.id).collect();
            let is_busy = tab_panes
                .iter()
                .any(|p| is_pane_busy(p, &snap.terminals));
            if is_busy || meta.pinned_at.is_some() {
                kept += 1;
                continue;
            }

            let folder = resolve_thread_cwd(&meta, &tab_panes, &sp.folder);
            let norm_folder = normalize_folder(&folder);
            let gi = git_cache
                .get(&format!("local::{}", norm_folder))
                .or_else(|| git_cache.get(&format!("local::{}", folder)))
                .or_else(|| git_cache.get(&format!("local::{}", norm_sp)));
            let ws_root = resolve_thread_workspace_root(&folder, gi);
            let pr = gi.and_then(|g| {
                g.branch.as_ref().and_then(|b| {
                    pr_cache
                        .get(&format!("local::{}::{}", normalize_folder(&g.root), b))
                        .or_else(|| pr_cache.get(&format!("local::{}::{}", g.root, b)))
                })
            });

            let eff_rule = if let Some(g) = gi {
                resolve_project_cleanup_rule(&global_rule, &settings, &[&folder, &g.root, &sp.folder])
            } else {
                resolve_project_cleanup_rule(&global_rule, &settings, &[&folder, &sp.folder])
            };
            if !force && !rule_is_active(&eff_rule) {
                continue;
            }
            let keep_when = eff_rule
                .get("worktreeKeepWhen")
                .and_then(|v| v.as_str())
                .or_else(|| global_rule.get("worktreeKeepWhen").and_then(|v| v.as_str()))
                .unwrap_or("uncommitted-changes");

            let inactive_days = (now - meta.last_activity_at.max(meta.updated_at)) as f64 / 86_400_000.0;
            let settled_days = if meta.settled {
                meta.settled_at.map(|sa| (now - sa) as f64 / 86_400_000.0).unwrap_or(-1.0)
            } else {
                -1.0
            };

            let is_settled_or_archived = meta.settled || meta.archived_at.is_some();
            let settled_grace_days = eff_rule
                .get("worktreeSettledAfterDays")
                .and_then(|v| v.as_f64())
                .filter(|&d| d > 0.0);
            let unchanged_grace_ok = settled_grace_days
                .map(|d| settled_days >= d || meta.archived_at.is_some())
                .unwrap_or(true);

            let mut reason: Option<&str> = None;
            if let Some(d) = eff_rule
                .get("worktreeSettledAfterDays")
                .and_then(|v| v.as_f64())
            {
                if meta.settled && settled_days >= d {
                    reason = Some("settled-days");
                }
            }
            if reason.is_none() {
                if let Some(d) = eff_rule.get("worktreeAfterDays").and_then(|v| v.as_f64()) {
                    if inactive_days >= d {
                        reason = Some("inactive-days");
                    }
                }
            }
            if reason.is_none()
                && is_settled_or_archived
                && eff_rule
                    .get("worktreeOnMerge")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                && pr.and_then(|p| p.state.as_deref()) == Some("MERGED")
            {
                reason = Some("pr-merged");
            }
            if reason.is_none()
                && is_settled_or_archived
                && unchanged_grace_ok
                && eff_rule
                    .get("worktreeUnchanged")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                && gi
                    .map(|g| g.is_worktree && g.ahead_count == 0)
                    .unwrap_or(false)
            {
                reason = Some("unchanged");
            }

            let Some(match_reason) = reason else { continue };
            // `CleanupArchive` only archives settled threads. Skip before touching the
            // worktree on disk so an active/snoozed thread matching `worktreeAfterDays`
            // never loses its workspace while staying unarchived.
            if action == "archive_thread" && !is_settled_or_archived {
                kept += 1;
                entries.push(json!({
                    "tabId": tab.id,
                    "title": meta.title,
                    "outcome": "kept",
                    "reason": "not-settled",
                }));
                continue;
            }
            let mut removed_worktree = false;
            if gi.map(|g| g.is_worktree).unwrap_or(false) {
                let (rm_ok, wt_reason) = maybe_remove_worktree(&ws_root, keep_when).await;
                if !rm_ok {
                    kept += 1;
                    entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "kept", "reason": wt_reason }));
                    continue;
                }
                removed_worktree = true;
            } else if action == "worktree_only" {
                continue;
            }

            if action == "delete_thread" {
                let _ = store.delete_thread_with_bus(core_id, &tab.id, true, Some(events));
                let mut seen_terms = HashSet::new();
                for p in snap.panes.iter().filter(|p| p.tab == tab.id) {
                    if let Some(ref addr) = p.terminal {
                        if seen_terms.insert(addr.clone()) {
                            let _ = core_client.kill_terminal(addr).await;
                            let _ = core_client.rm_terminal(addr).await;
                        }
                    }
                }
                removed += 1;
                entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "delete_thread", "reason": match_reason }));
            } else if action == "archive_thread" {
                if meta.archived_at.is_some() {
                    if !removed_worktree {
                        continue;
                    }
                    if !meta.unloaded {
                        let _ =
                            unload_local_thread(store, core_client, events, core_id, &tab.id, true)
                                .await;
                    }
                    removed += 1;
                    entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "worktree_removed", "reason": match_reason }));
                } else {
                    let ctx = TransitionCtx {
                        now_ms: now,
                        working_hysteresis_ms: 2000,
                    };
                    let mut archived_now = false;
                    let _ = store.transition_thread(
                        core_id,
                        &tab.id,
                        MutationPolicy::ExistingOnly,
                        Some(events),
                        |opt| {
                            let st = opt.ok_or_else(|| DomainError::NotFound(tab.id.clone()))?;
                            let out = apply_event(&st, ThreadEvent::CleanupArchive, &ctx)?;
                            archived_now =
                                out.changed && matches!(out.next.shelf, ShelfState::Archived { .. });
                            Ok((out.next, out.changed))
                        },
                    );
                    if archived_now {
                        let _ =
                            unload_local_thread(store, core_client, events, core_id, &tab.id, true)
                                .await;
                        removed += 1;
                        entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "archive_thread", "reason": match_reason }));
                    } else if removed_worktree {
                        if !meta.unloaded {
                            let _ = unload_local_thread(
                                store,
                                core_client,
                                events,
                                core_id,
                                &tab.id,
                                true,
                            )
                            .await;
                        }
                        removed += 1;
                        entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "worktree_removed", "reason": match_reason }));
                    } else {
                        kept += 1;
                        entries.push(json!({ "tabId": tab.id, "title": meta.title, "outcome": "kept", "reason": "archive-skipped" }));
                    }
                }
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
        let auto_settle_days = match settings.get("sidebarAutoSettleAfterDays") {
            Some(Value::Null) => None,
            Some(v) => v.as_i64().filter(|&d| d > 0),
            None => Some(7),
        };
        let hysteresis_ms = settings
            .get("workingHysteresisMs")
            .and_then(|v| v.as_i64())
            .unwrap_or(2000)
            .clamp(0, 60_000);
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
            let norm_sp = normalize_folder(&sp.folder);
            for tab in &sp.tabs {
                let Some(m) = threads.get(&tab.id).cloned() else {
                    continue;
                };
                let tab_panes: Vec<_> = snap.panes.iter().filter(|p| p.tab == tab.id).collect();
                let has_live_term = tab_panes.iter().any(|p| {
                    p.terminal
                        .as_deref()
                        .and_then(|a| snap.terminals.get(a))
                        .is_some_and(|t| t.term_state != "finished")
                });
                let is_busy = tab_panes.iter().any(|p| is_pane_busy(p, &snap.terminals));
                let is_snoozed = m.snoozed_until.is_some() && !m.woke_from_snooze;
                if m.last_status == "working" {
                    if let Some(left_at) = m.working_left_at {
                        push_dl(left_at + hysteresis_ms);
                    }
                }
                let cwd = resolve_thread_cwd(&m, &tab_panes, &sp.folder);
                let norm_cwd = normalize_folder(&cwd);
                let gi = git_cache
                    .get(&format!("local::{}", norm_cwd))
                    .or_else(|| git_cache.get(&format!("local::{}", cwd)))
                    .or_else(|| git_cache.get(&format!("local::{}", norm_sp)));
                let pr = gi.and_then(|g| {
                    g.branch.as_ref().and_then(|b| {
                        pr_cache
                            .get(&format!("local::{}::{}", normalize_folder(&g.root), b))
                            .or_else(|| pr_cache.get(&format!("local::{}::{}", g.root, b)))
                    })
                });
                let tctx = TransitionCtx {
                    now_ms: now,
                    working_hysteresis_ms: hysteresis_ms,
                };

                // 1. Wake snoozed threads
                if let Some(until) = m.snoozed_until {
                    if !m.woke_from_snooze {
                        if until <= now {
                            if let Ok((_, Some(_))) = store.transition_thread(
                                core_id,
                                &tab.id,
                                MutationPolicy::ExistingOnly,
                                Some(events),
                                |opt| {
                                    let st =
                                        opt.ok_or_else(|| DomainError::NotFound(tab.id.clone()))?;
                                    let out = apply_event(&st, ThreadEvent::SnoozeExpired, &tctx)?;
                                    Ok((out.next, out.changed))
                                },
                            ) {
                                woken_count += 1;
                            }
                            continue;
                        } else {
                            push_dl(until);
                        }
                    }
                }

                // 2. Auto-settle on merged/closed PR
                if auto_settle_on_merge
                    && !m.settled
                    && m.pinned_at.is_none()
                    && m.archived_at.is_none()
                    && !is_busy
                    && !is_snoozed
                {
                    if let Some(pr_rec) = pr {
                        if !pr_rec.none {
                            if let Some(st_str) = pr_rec.state.as_deref() {
                                if st_str == "MERGED" || st_str == "CLOSED" {
                                    let reason = if st_str == "MERGED" {
                                        "pr_merged"
                                    } else {
                                        "pr_closed"
                                    }
                                    .to_string();
                                    let _ = store.transition_thread(
                                        core_id,
                                        &tab.id,
                                        MutationPolicy::ExistingOnly,
                                        Some(events),
                                        |opt| {
                                            let st = opt.ok_or_else(|| {
                                                DomainError::NotFound(tab.id.clone())
                                            })?;
                                            let out = apply_event(
                                                &st,
                                                ThreadEvent::AutoSettle { reason },
                                                &tctx,
                                            )?;
                                            Ok((out.next, out.changed))
                                        },
                                    );
                                }
                            }
                        }
                    }
                }

                // 3. Auto-settle after N inactive days
                if let Some(days) = auto_settle_days {
                    if !m.settled
                        && m.pinned_at.is_none()
                        && m.archived_at.is_none()
                        && !is_busy
                        && !is_snoozed
                    {
                        let due = m.last_activity_at + days * 86_400_000;
                        if due <= now {
                            let has_open_pr = keep_prs
                                && pr
                                    .map(|p| !p.none && p.state.as_deref() == Some("OPEN"))
                                    .unwrap_or(false);
                            if !has_open_pr {
                                let _ = store.transition_thread(
                                    core_id,
                                    &tab.id,
                                    MutationPolicy::ExistingOnly,
                                    Some(events),
                                    |opt| {
                                        let st = opt
                                            .ok_or_else(|| DomainError::NotFound(tab.id.clone()))?;
                                        let out = apply_event(
                                            &st,
                                            ThreadEvent::AutoSettle {
                                                reason: "inactive".into(),
                                            },
                                            &tctx,
                                        )?;
                                        Ok((out.next, out.changed))
                                    },
                                );
                            }
                        } else {
                            push_dl(due);
                        }
                    }
                }

                // 4. Headless idle unload
                let has_term_pane = tab_panes.iter().any(|p| p.terminal.is_some());
                let unload_eligible = !m.unloaded
                    && !is_busy
                    && (has_live_term || has_term_pane)
                    && ((m.settled && unload_settled)
                        || (m.snoozed_until.is_some() && !m.woke_from_snooze && unload_snoozed));
                if unload_eligible {
                    let state_ts = if m.settled {
                        m.settled_at.unwrap_or(m.updated_at)
                    } else {
                        m.snoozed_at.unwrap_or(m.updated_at)
                    };
                    let base_ts = state_ts.max(m.last_activity_at);
                    let due = base_ts + grace_ms;
                    if due <= now {
                        if matches!(
                            unload_local_thread(
                                store,
                                core_client,
                                events,
                                core_id,
                                &tab.id,
                                false
                            )
                            .await,
                            Ok(Some(_))
                        ) {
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

#[allow(clippy::too_many_arguments)]
pub fn spawn_background_loop(
    store: Arc<Store>,
    core_client: Arc<CoreClient>,
    git_pr: Arc<GitPrWorker>,
    events: EventBus,
    core_id_fn: Arc<dyn Fn() -> String + Send + Sync>,
    app_home: std::path::PathBuf,
    wake_notify: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let mut core_rx = core_client.subscribe_updates();
        let mut last_pr_poll_ms = now_ms();
        let mut last_cleanup_ms = now_ms();
        let mut trigger: &'static str = "initial";
        let mut next_force_git = false;
        let mut rec_state = ReconcileState::default();

        loop {
            let force_git = std::mem::take(&mut next_force_git);
            if force_git {
                last_pr_poll_ms = now_ms();
            }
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

            let settings = store.get_settings_map().unwrap_or_default();
            let cleanup_active = any_cleanup_rule_active(&settings);
            let now = now_ms();
            if cleanup_active && now - last_cleanup_ms >= 900_000 {
                let _ = run_storage_cleanup(&store, &core_client, &events, &cid, false).await;
                last_cleanup_ms = now_ms();
            }

            let pr_poll_ms = settings
                .get("prPollSeconds")
                .and_then(|v| v.as_i64())
                .unwrap_or(60)
                .clamp(10, 3600)
                * 1000;
            let has_local_git = store
                .list_git_cache()
                .map(|m| m.values().any(|g| g.is_git))
                .unwrap_or(false);
            let pr_due_at = if has_local_git {
                Some(last_pr_poll_ms + pr_poll_ms)
            } else {
                None
            };
            let cleanup_due_at = if cleanup_active {
                Some(last_cleanup_ms + 900_000)
            } else {
                None
            };

            let mut wake_at: Option<i64> = next_dl;
            for cand in [pr_due_at, cleanup_due_at].into_iter().flatten() {
                wake_at = Some(wake_at.map(|cur| cur.min(cand)).unwrap_or(cand));
            }
            let now_after = now_ms();
            let sleep_ms = wake_at
                .map(|dl| (dl - now_after).clamp(100, 3_600_000) as u64)
                .unwrap_or(3_600_000);
            let woke_for_pr = pr_due_at
                .zip(wake_at)
                .map(|(pr_at, wk)| pr_at <= wk)
                .unwrap_or(false);

            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {
                    trigger = "timeout";
                    next_force_git = woke_for_pr && now_ms() >= last_pr_poll_ms + pr_poll_ms;
                }
                _ = wake_notify.notified() => {
                    trigger = "wake";
                    next_force_git = false;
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

    #[test]
    fn rule_is_active_respects_mode_off_and_project_overrides() {
        assert!(!rule_is_active(&json!({
            "mode": "off",
            "worktreeOnMerge": true,
            "worktreeAfterDays": 7,
            "worktreeSettledAfterDays": 1,
            "worktreeUnchanged": true
        })));
        assert!(!rule_is_active(&json!({ "mode": "custom" })));
        assert!(rule_is_active(
            &json!({ "mode": "custom", "worktreeAfterDays": 3 })
        ));

        let mut settings = Map::new();
        settings.insert(
            "worktreeCleanup".into(),
            json!({ "mode": "off", "worktreeAfterDays": 7 }),
        );
        assert!(!any_cleanup_rule_active(&settings));
        settings.insert(
            "projectCleanupOverrides".into(),
            json!({ "local::/tmp/repo": { "mode": "custom", "worktreeAfterDays": 1 } }),
        );
        assert!(any_cleanup_rule_active(&settings));
        let eff =
            resolve_project_cleanup_rule(&settings["worktreeCleanup"], &settings, &["/tmp/repo/"]);
        assert_eq!(eff["mode"], json!("custom"));
        assert_eq!(eff["worktreeAfterDays"], json!(1));
    }

    #[tokio::test]
    async fn evaluate_deadlines_respects_busy_settled_and_finished_terminal_unload() {
        use crate::core_client::{CorePane, CoreSnapshot, CoreSpace, CoreTab, CoreTerminal};
        use crate::protocol::domain::ThreadRecord;

        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let mut patch = Map::new();
        patch.insert("unloadSettledWhenIdle".into(), Value::Bool(true));
        patch.insert("unloadGraceSeconds".into(), json!(10));
        store.update_settings_patch(&patch).expect("settings");

        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let events = EventBus::new(32);
        let now = now_ms();

        let mut terminals = BTreeMap::new();
        terminals.insert(
            "t-busy".into(),
            CoreTerminal {
                address: "t-busy".into(),
                status: "working".into(),
                term_state: "live".into(),
                ..Default::default()
            },
        );
        terminals.insert(
            "t-post".into(),
            CoreTerminal {
                address: "t-post".into(),
                status: "completed".into(),
                term_state: "live".into(),
                ..Default::default()
            },
        );
        terminals.insert(
            "t-fin".into(),
            CoreTerminal {
                address: "t-fin".into(),
                status: "idle".into(),
                term_state: "finished".into(),
                ..Default::default()
            },
        );
        terminals.insert(
            "t-blocked".into(),
            CoreTerminal {
                address: "t-blocked".into(),
                status: "blocked".into(),
                term_state: "live".into(),
                ..Default::default()
            },
        );

        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                terminals,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "demo".into(),
                    folder: "/tmp/demo".into(),
                    tabs: vec![
                        CoreTab {
                            id: "tb-busy".into(),
                            space_id: "sp1".into(),
                            index: 1,
                            ..Default::default()
                        },
                        CoreTab {
                            id: "tb-post".into(),
                            space_id: "sp1".into(),
                            index: 2,
                            ..Default::default()
                        },
                        CoreTab {
                            id: "tb-fin".into(),
                            space_id: "sp1".into(),
                            index: 3,
                            ..Default::default()
                        },
                        CoreTab {
                            id: "tb-blocked".into(),
                            space_id: "sp1".into(),
                            index: 4,
                            ..Default::default()
                        },
                    ],
                    ..Default::default()
                }],
                panes: vec![
                    CorePane {
                        pane: "p-busy".into(),
                        tab: "tb-busy".into(),
                        space: "sp1".into(),
                        terminal: Some("t-busy".into()),
                        ..Default::default()
                    },
                    CorePane {
                        pane: "p-post".into(),
                        tab: "tb-post".into(),
                        space: "sp1".into(),
                        terminal: Some("t-post".into()),
                        ..Default::default()
                    },
                    CorePane {
                        pane: "p-fin".into(),
                        tab: "tb-fin".into(),
                        space: "sp1".into(),
                        terminal: Some("t-fin".into()),
                        ..Default::default()
                    },
                    CorePane {
                        pane: "p-blocked".into(),
                        tab: "tb-blocked".into(),
                        space: "sp1".into(),
                        terminal: Some("t-blocked".into()),
                        ..Default::default()
                    },
                ],
                ..Default::default()
            })
            .await;

        let mk_settled = |id: &str, settled_at: i64, last_activity_at: i64| ThreadRecord {
            id: id.into(),
            space_id: "sp1".into(),
            title: id.into(),
            title_source: "manual".into(),
            created_at: settled_at,
            updated_at: last_activity_at,
            last_activity_at,
            last_status: "idle".into(),
            settled: true,
            settled_at: Some(settled_at),
            settled_reason: Some("manual".into()),
            settled_while_working: true,
            dormant_pane_synced: true,
            ..Default::default()
        };
        let post_activity = now - 2_000;
        store
            .upsert_thread(&mk_settled("tb-busy", now - 60_000, now - 60_000))
            .unwrap();
        store
            .upsert_thread(&mk_settled("tb-post", now - 60_000, post_activity))
            .unwrap();
        store
            .upsert_thread(&mk_settled("tb-fin", now - 20_000, now - 20_000))
            .unwrap();
        store
            .upsert_thread(&mk_settled("tb-blocked", now - 60_000, now - 60_000))
            .unwrap();

        let next_dl =
            evaluate_deadlines_with_ctx(&store, &core_client, &events, "core-test", None).await;

        assert!(
            !store.get_thread("tb-busy").unwrap().unwrap().unloaded,
            "busy settled thread must not unload while working"
        );
        assert!(
            !store.get_thread("tb-blocked").unwrap().unwrap().unloaded,
            "blocked settled thread must not unload while awaiting approval/input"
        );
        assert!(
            !store.get_thread("tb-post").unwrap().unwrap().unloaded,
            "recently finished thread must wait full grace_ms after last_activity_at"
        );
        assert!(
            store.get_thread("tb-fin").unwrap().unwrap().unloaded,
            "idle settled thread with finished terminal pane unloads past grace"
        );
        assert!(
            next_dl.is_some_and(|dl| dl >= post_activity + 10_000),
            "next_deadline respects post_activity + grace_ms (got {:?})",
            next_dl
        );
    }

    #[tokio::test]
    async fn run_storage_cleanup_protects_unsettled_pinned_and_grace_period_worktrees() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};
        use crate::protocol::domain::{GitInfoRecord, ThreadRecord, ThreadSnapshot};

        let dir = TempDir::new().unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let events = EventBus::new(32);
        let now = now_ms();

        let mut patch = Map::new();
        patch.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "custom",
                "worktreeOnDelete": true,
                "worktreeOnMerge": false,
                "worktreeAfterDays": null,
                "worktreeSettledAfterDays": 1,
                "worktreeUnchanged": true,
                "worktreeKeepWhen": "uncommitted-changes"
            }),
        );
        store.update_settings_patch(&patch).unwrap();

        let sp_dir = dir.path().join("repo");
        let wt_unsettled = dir.path().join("wt-unsettled");
        let wt_pinned = dir.path().join("wt-pinned");
        let wt_recent = dir.path().join("wt-recent");
        let wt_old = dir.path().join("wt-old");
        std::fs::create_dir_all(&sp_dir).unwrap();
        let git_in_sp = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&sp_dir)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        git_in_sp(&["init", "-q"]);
        git_in_sp(&["config", "user.email", "t@e.c"]);
        git_in_sp(&["config", "user.name", "T"]);
        git_in_sp(&["config", "commit.gpgsign", "false"]);
        std::fs::write(sp_dir.join("f.txt"), "hi\n").unwrap();
        git_in_sp(&["add", "f.txt"]);
        git_in_sp(&["commit", "-q", "-m", "init"]);
        for (idx, wt) in [&wt_unsettled, &wt_pinned, &wt_recent, &wt_old]
            .iter()
            .enumerate()
        {
            let br = format!("t3/test-{}", idx);
            let wt_str = wt.to_string_lossy().to_string();
            git_in_sp(&["worktree", "add", "-b", &br, &wt_str]);
        }

        let mk_wt_tab = |id: &str, idx: usize| CoreTab {
            id: id.into(),
            space_id: "sp1".into(),
            index: idx,
            ..Default::default()
        };
        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: sp_dir.to_string_lossy().into(),
                    tabs: vec![
                        mk_wt_tab("tb-unsettled", 1),
                        mk_wt_tab("tb-pinned", 2),
                        mk_wt_tab("tb-recent", 3),
                        mk_wt_tab("tb-old", 4),
                    ],
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;

        let mk_rec = |id: &str,
                      cwd: &std::path::Path,
                      settled: bool,
                      settled_at: Option<i64>,
                      pinned_at: Option<i64>| {
            ThreadRecord {
                id: id.into(),
                space_id: "sp1".into(),
                title: id.into(),
                title_source: "manual".into(),
                created_at: now - 3 * 86_400_000,
                updated_at: now,
                last_activity_at: now,
                last_status: "idle".into(),
                settled,
                settled_at,
                settled_reason: settled.then_some("manual".into()),
                pinned_at,
                unloaded: true,
                unloaded_at: settled_at.or(pinned_at),
                dormant_pane_synced: true,
                snapshot: Some(ThreadSnapshot {
                    tab_id: id.into(),
                    agent: "shell".into(),
                    cwd: cwd.to_string_lossy().into(),
                    branch: Some("t3/test".into()),
                    title: id.into(),
                    captured_at: now,
                    ..Default::default()
                }),
                ..Default::default()
            }
        };

        let one_hour_ago = now - 3_600_000;
        let two_days_ago = now - 2 * 86_400_000;
        store
            .upsert_thread(&mk_rec("tb-unsettled", &wt_unsettled, false, None, None))
            .unwrap();
        store
            .upsert_thread(&mk_rec("tb-pinned", &wt_pinned, false, None, Some(now)))
            .unwrap();
        store
            .upsert_thread(&mk_rec(
                "tb-recent",
                &wt_recent,
                true,
                Some(one_hour_ago),
                None,
            ))
            .unwrap();
        store
            .upsert_thread(&mk_rec("tb-old", &wt_old, true, Some(two_days_ago), None))
            .unwrap();

        for cwd in [&wt_unsettled, &wt_pinned, &wt_recent, &wt_old] {
            store
                .upsert_git_cache_if_changed(&GitInfoRecord {
                    cwd: cwd.to_string_lossy().into(),
                    machine: None,
                    checked_at: now,
                    is_git: true,
                    root: cwd.to_string_lossy().into(),
                    common_dir: Some(sp_dir.join(".git").to_string_lossy().into()),
                    branch: Some("t3/test".into()),
                    is_worktree: true,
                    dirty: false,
                    ahead_count: 0,
                    ahead_known: true,
                })
                .unwrap();
        }

        let summary = run_storage_cleanup(&store, &core_client, &events, "core-test", false).await;
        assert_eq!(summary["lastRun"]["counts"]["removed"], json!(1));
        assert!(store.get_thread("tb-unsettled").unwrap().is_some());
        assert!(store.get_thread("tb-pinned").unwrap().is_some());
        assert!(store.get_thread("tb-recent").unwrap().is_some());
        assert!(store.get_thread("tb-old").unwrap().is_none());
        assert!(store.list_deleted_tabs().unwrap().contains("tb-old"));
    }

    #[tokio::test]
    async fn maybe_remove_worktree_targets_single_prunable_admin_without_sweeping_others() {
        let dir = TempDir::new().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&repo)
            .output()
            .unwrap();
        std::process::Command::new("git")
            .args(["config", "user.email", "test@example.com"])
            .current_dir(&repo)
            .output()
            .unwrap();
        std::process::Command::new("git")
            .args(["config", "user.name", "Test"])
            .current_dir(&repo)
            .output()
            .unwrap();
        std::fs::write(repo.join("f.txt"), "hello\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "f.txt"])
            .current_dir(&repo)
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
            .current_dir(&repo)
            .output()
            .unwrap();

        let wt1 = dir.path().join("wt1");
        let wt2 = dir.path().join("wt2");
        for (p, br) in [(&wt1, "b1"), (&wt2, "b2")] {
            let out = std::process::Command::new("git")
                .args(["worktree", "add", "-b", br])
                .arg(p)
                .current_dir(&repo)
                .output()
                .unwrap();
            assert!(out.status.success());
        }
        // Delete wt2 directory out-of-band (creating a prunable admin entry we MUST NOT sweep when cleaning wt1)
        std::fs::remove_dir_all(&wt2).unwrap();
        assert!(repo.join(".git/worktrees/wt2").is_dir());

        let (ok, reason) =
            maybe_remove_worktree(&wt1.to_string_lossy(), "uncommitted-changes").await;
        assert!(ok, "reason={}", reason);
        assert!(!wt1.exists());
        assert!(
            repo.join(".git/worktrees/wt2").is_dir(),
            "unrelated prunable worktree admin entry must NOT be globally pruned"
        );
    }

    #[tokio::test]
    async fn run_storage_cleanup_skips_active_thread_when_action_is_archive_thread() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};
        use crate::protocol::domain::{GitInfoRecord, ThreadRecord, ThreadSnapshot};

        let dir = TempDir::new().unwrap();
        let wt_active = dir.path().join(".keep-worktrees/repo/wt-active");
        let sp_dir = dir.path().join("repo");
        std::fs::create_dir_all(&wt_active).unwrap();
        std::fs::create_dir_all(sp_dir.join(".git")).unwrap();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(16);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let now = now_ms();
        let old_ts = now - 5 * 86_400_000;

        let mut patch = Map::new();
        patch.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "custom",
                "worktreeAfterDays": 1,
                "worktreeKeepWhen": "never"
            }),
        );
        patch.insert("settledThreadCleanupAction".into(), json!("archive_thread"));
        store.update_settings_patch(&patch).unwrap();

        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: sp_dir.to_string_lossy().into(),
                    tabs: vec![CoreTab {
                        id: "tb-active-old".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;

        store
            .upsert_thread(&ThreadRecord {
                id: "tb-active-old".into(),
                space_id: "sp1".into(),
                title: "Active Old".into(),
                title_source: "manual".into(),
                created_at: old_ts,
                updated_at: old_ts,
                last_activity_at: old_ts,
                last_status: "idle".into(),
                settled: false,
                unloaded: true,
                unloaded_at: Some(old_ts),
                dormant_pane_synced: true,
                snapshot: Some(ThreadSnapshot {
                    tab_id: "tb-active-old".into(),
                    agent: "shell".into(),
                    cwd: wt_active.to_string_lossy().into(),
                    title: "Active Old".into(),
                    captured_at: old_ts,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_git_cache_if_changed(&GitInfoRecord {
                cwd: wt_active.to_string_lossy().into(),
                machine: None,
                checked_at: now,
                is_git: true,
                root: wt_active.to_string_lossy().into(),
                common_dir: Some(sp_dir.join(".git").to_string_lossy().into()),
                branch: Some("t3/active".into()),
                is_worktree: true,
                dirty: false,
                ahead_count: 0,
                ahead_known: true,
            })
            .unwrap();

        let summary = run_storage_cleanup(&store, &core_client, &events, "core-test", false).await;
        assert_eq!(summary["lastRun"]["counts"]["removed"], json!(0));
        assert_eq!(summary["lastRun"]["counts"]["kept"], json!(1));
        assert!(
            wt_active.exists(),
            "active thread worktree must NOT be deleted when action=archive_thread skips archiving"
        );
        let ents = summary["lastRun"]["entries"].as_array().unwrap();
        assert_eq!(ents[0]["outcome"], json!("kept"));
        assert_eq!(ents[0]["reason"], json!("not-settled"));
    }

    #[tokio::test]
    async fn run_storage_cleanup_does_not_rearchive_or_recount_already_archived_thread() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};
        use crate::protocol::domain::{GitInfoRecord, ThreadRecord, ThreadSnapshot};

        let dir = TempDir::new().unwrap();
        let sp_dir = dir.path().join("repo");
        std::fs::create_dir_all(sp_dir.join(".git")).unwrap();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(16);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let now = now_ms();
        let old_ts = now - 5 * 86_400_000;

        let mut patch = Map::new();
        patch.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "custom",
                "worktreeSettledAfterDays": 1,
                "worktreeKeepWhen": "never"
            }),
        );
        patch.insert("settledThreadCleanupAction".into(), json!("archive_thread"));
        store.update_settings_patch(&patch).unwrap();

        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: sp_dir.to_string_lossy().into(),
                    tabs: vec![CoreTab {
                        id: "tb-arch-nonwt".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;

        store
            .upsert_thread(&ThreadRecord {
                id: "tb-arch-nonwt".into(),
                space_id: "sp1".into(),
                title: "Archived Non-Worktree".into(),
                title_source: "manual".into(),
                created_at: old_ts,
                updated_at: old_ts,
                last_activity_at: old_ts,
                last_status: "idle".into(),
                settled: true,
                settled_at: Some(old_ts),
                settled_reason: Some("manual".into()),
                archived_at: Some(old_ts),
                unloaded: true,
                unloaded_at: Some(old_ts),
                dormant_pane_synced: true,
                snapshot: Some(ThreadSnapshot {
                    tab_id: "tb-arch-nonwt".into(),
                    agent: "shell".into(),
                    cwd: sp_dir.to_string_lossy().into(),
                    title: "Archived Non-Worktree".into(),
                    captured_at: old_ts,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_git_cache_if_changed(&GitInfoRecord {
                cwd: sp_dir.to_string_lossy().into(),
                machine: None,
                checked_at: now,
                is_git: true,
                root: sp_dir.to_string_lossy().into(),
                common_dir: Some(sp_dir.join(".git").to_string_lossy().into()),
                branch: Some("main".into()),
                is_worktree: false,
                dirty: false,
                ahead_count: 0,
                ahead_known: true,
            })
            .unwrap();

        let summary = run_storage_cleanup(&store, &core_client, &events, "core-test", false).await;
        assert_eq!(summary["lastRun"]["counts"]["removed"], json!(0));
        assert!(summary["lastRun"]["entries"].as_array().unwrap().is_empty());
    }
}
