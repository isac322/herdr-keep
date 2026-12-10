use crate::core_client::{CoreClient, CorePane, CoreSnapshot, CoreTerminal, CoreUpdate};
use crate::domain::path::{
    canonical_existing_path_for_compare, canonical_folder_key, normalize_folder,
};
pub(crate) use crate::domain::settings::{
    any_cleanup_rule_active, main_repo_root_from_common_dir, normalized_global_cleanup_rule,
    resolve_project_cleanup_rule, rule_is_active,
};
use crate::domain::terminal_tree::{
    descendant_tabs_in_snapshot, has_live_descendants_in_snapshot, EffectiveThreadView,
    LiveTerminalForest,
};
use crate::domain::thread::{
    apply_event, ShelfState, SnoozeWakePolicy, ThreadEvent, ThreadState, TransitionCtx,
};
use crate::domain::DomainError;
use crate::protocol::domain::{DomainEvent, GitInfoRecord, ThreadRecord};
use crate::protocol::EventBus;
use crate::store::{now_ms, MutationPolicy, Store};
use crate::tab_locks::TabLockRegistry;
use crate::workers::git_cmd::run_git_async;
use crate::workers::git_pr::GitPrWorker;
use crate::workers::git_pr::PUSH_REFLOG_MAX_AGE_MS;
use crate::workers::pending_prs::{
    parse_worktree_heads, pick_push_tab, summarize_pending, ObservedPush, PushRecord,
    PushTabCandidate, TabPendingSummary, PUSH_LABEL_PREFIX,
};
use crate::workers::reconciler::{
    delete_local_thread_locked, flush_deferred_orphan_cleanups_batch, normalize_pane_status,
    reconcile_local_with_forest, resume_local_thread_locked, unload_local_thread_locked,
    CompoundResumeSpec, OrphanFlushOutcome, ReconcileState, ORPHAN_CLEANUP_BATCH_LIMIT,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{watch, Notify};
use tokio::time::Duration;
use tracing::Instrument;

pub struct DeadlineEvalCtx {
    pub snap: Arc<CoreSnapshot>,
    pub settings: Map<String, Value>,
    pub threads: BTreeMap<String, ThreadRecord>,
    pub evaluated_at_ms: i64,
}

fn auto_settle_on_merge_setting(settings: &Map<String, Value>) -> bool {
    settings
        .get("sidebarAutoSettleOnMerge")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

fn keep_open_prs_setting(settings: &Map<String, Value>) -> bool {
    settings
        .get("sidebarAutoSettleKeepPullRequests")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// Settling from tracked PRs feeds both the merge settle and the "keep threads with an open PR" inactivity
/// guard. Tracking itself always runs: the sidebar, header and details show each thread's PRs either way.
fn pending_prs_needed(settings: &Map<String, Value>) -> bool {
    auto_settle_on_merge_setting(settings) || keep_open_prs_setting(settings)
}

fn pr_settle_reason_of(p: &TabPendingSummary) -> Option<&'static str> {
    p.ready.then_some(if p.any_merged {
        "pr_merged"
    } else {
        "pr_closed"
    })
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

/// A push not judged this long after it was read (core away, git failing) is dropped rather than credited to
/// whoever sits in the checkout by then.
const PUSH_JUDGE_WINDOW_MS: i64 = 30_000;
/// A push command still open after this long is a missed end event, not a push that is still running.
const PUSH_COMMAND_MAX_MS: i64 = 10 * 60 * 1000;
/// How far a `pre-push` hook label may precede (slow push) or follow (clock skew) the reflog entry it matches.
/// Kept short: a label from a rejected push must not hide a later successful push of the same commit.
const HOOK_CLAIM_BEFORE_MS: i64 = 2 * 60 * 1000;
const HOOK_CLAIM_AFTER_MS: i64 = 60_000;

async fn git_common_dir(cwd: &str) -> Option<String> {
    let out = run_git_async(
        Some(Path::new(cwd)),
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        Duration::from_secs(5),
    )
    .await
    .ok()
    .filter(|o| o.status.success())?;
    Some(canonical_existing_path_for_compare(
        String::from_utf8_lossy(&out.stdout).trim(),
    ))
}

/// Ties pushes seen in remote-tracking reflogs to the tab that made them and records them as pending PRs.
/// Pushes a managed tab's `pre-push` hook claimed (exactly, by terminal) are skipped, whether its label is
/// already ingested or still on the terminal. Pushes that could not be judged yet are retried briefly.
async fn attribute_observed_pushes(
    store: &Store,
    core_client: &CoreClient,
    git_pr: &GitPrWorker,
    tab_locks: &TabLockRegistry,
    events: Option<&EventBus>,
    core_id: &str,
) {
    let now = now_ms();
    let pushes: Vec<ObservedPush> = git_pr
        .take_observed_pushes()
        .into_iter()
        .filter(|p| {
            p.at >= now - PUSH_REFLOG_MAX_AGE_MS
                && (p.owner.is_some() || now - p.observed_at <= PUSH_JUDGE_WINDOW_MS)
        })
        .collect();
    if pushes.is_empty() {
        return;
    }
    let snap = core_client.snapshot().await;
    if !snap.connected {
        git_pr.requeue_observed_pushes(
            pushes
                .into_iter()
                .map(|p| ObservedPush {
                    deferred: true,
                    ..p
                })
                .collect(),
        );
        return;
    }
    let threads = store.list_threads().unwrap_or_default();
    let recorded = store.list_pending_prs().unwrap_or_default();
    // Per tab, its panes with a live terminal: (directory, busy since, push-command window). A pane without a
    // running terminal (dormant) cannot have pushed. A busy pane whose start the core did not report gives no
    // busy evidence: it cannot be shown to have been working when the push happened.
    type PaneEvidence = (String, Option<i64>, Option<(i64, i64)>);
    let mut tabs: Vec<(String, i64, Vec<PaneEvidence>)> = Vec::new();
    let mut managed_terms = Vec::new();
    for sp in snap.spaces.iter().filter(|sp| sp.machine.is_none()) {
        for tab in &sp.tabs {
            let Some(thread) = threads.get(&tab.id) else {
                continue;
            };
            let mut panes = Vec::new();
            for p in snap.panes.iter().filter(|p| p.tab == tab.id) {
                let Some(addr) = p.terminal.as_deref() else {
                    continue;
                };
                managed_terms.push(addr);
                let Some(term) = snap
                    .terminals
                    .get(addr)
                    .filter(|t| t.term_state != "finished")
                else {
                    continue;
                };
                // The terminal's live directory (its foreground program's), else the layout's pane folder.
                let cwd = canonical_existing_path_for_compare(if term.cwd.is_empty() {
                    &p.cwd
                } else {
                    &term.cwd
                });
                if cwd.is_empty() {
                    continue;
                }
                let window = core_client.last_push_command(addr).map(|(start, end)| {
                    (
                        start,
                        end.unwrap_or_else(|| now.min(start + PUSH_COMMAND_MAX_MS)),
                    )
                });
                let busy_since = is_pane_busy(p, &snap.terminals)
                    .then_some(term.working_since)
                    .flatten();
                panes.push((cwd, busy_since, window));
            }
            if !panes.is_empty() {
                tabs.push((tab.id.clone(), thread.created_at, panes));
            }
        }
    }
    // Hook labels a managed tab has yet to ingest; an unattached terminal's stale label never counts.
    let hook_claims: Vec<PushRecord> = managed_terms
        .iter()
        .filter_map(|a| snap.terminals.get(*a))
        .flat_map(|t| &t.labels)
        .filter(|(k, _)| k.starts_with(PUSH_LABEL_PREFIX))
        .filter_map(|(_, v)| serde_json::from_str::<PushRecord>(v).ok())
        .collect();
    let mut worktrees: BTreeMap<String, Option<Vec<(String, String)>>> = BTreeMap::new();
    let mut cwd_repos: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut retry = Vec::new();
    for mut push in pushes {
        // Already recorded by the `pre-push` hook: a saved row or a label still waiting to be ingested, from
        // around this push. An older claim (a rejected push) does not hide this one from another tab.
        let near =
            |at: i64| at >= push.at - HOOK_CLAIM_BEFORE_MS && at <= push.at + HOOK_CLAIM_AFTER_MS;
        let already = recorded.iter().any(|r| {
            r.repo == push.repo
                && r.branch == push.branch
                && r.shas.contains(&push.sha)
                && near(r.last_pushed_at)
        }) || hook_claims.iter().any(|r| {
            r.repo == push.repo && r.branch == push.branch && r.sha == push.sha && near(r.at)
        });
        if already {
            continue;
        }
        let tab_id = match push.owner.clone() {
            Some(owner) => owner,
            None => {
                if !worktrees.contains_key(&push.common_dir) {
                    let git_dir = format!("--git-dir={}", push.common_dir);
                    let heads = run_git_async(
                        Some(Path::new(&push.common_dir)),
                        &[&git_dir, "worktree", "list", "--porcelain"],
                        Duration::from_secs(5),
                    )
                    .await
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| {
                        parse_worktree_heads(&String::from_utf8_lossy(&o.stdout))
                            .into_iter()
                            .map(|(path, head)| (canonical_existing_path_for_compare(&path), head))
                            .collect()
                    });
                    worktrees.insert(push.common_dir.clone(), heads);
                }
                let Some(heads) = worktrees[&push.common_dir].clone() else {
                    push.deferred = true;
                    retry.push(push);
                    continue;
                };
                // Only panes in this repository count, and only their own busy/push signals: an independent
                // repository nested inside a checkout is not one of its worktrees, and a push command in another
                // repository says nothing about this push.
                let repo = canonical_existing_path_for_compare(&push.common_dir);
                let mut in_repo = Vec::new();
                for (tab_id, created_at, panes) in &tabs {
                    let mut cand = PushTabCandidate {
                        tab_id: tab_id.clone(),
                        created_at: *created_at,
                        cwds: Vec::new(),
                        busy: false,
                        push_command: None,
                    };
                    for (cwd, busy_since, window) in panes {
                        if !cwd_repos.contains_key(cwd) {
                            cwd_repos.insert(cwd.clone(), git_common_dir(cwd).await);
                        }
                        if cwd_repos[cwd].as_deref() != Some(repo.as_str()) {
                            continue;
                        }
                        cand.cwds.push(cwd.clone());
                        // Only an agent already working when the push happened (reflog time is floored to the
                        // second) can have made it; one that started afterwards did not.
                        cand.busy |= busy_since.is_some_and(|s| s <= push.at + 1_000);
                        cand.push_command = cand.push_command.max(*window);
                    }
                    if !cand.cwds.is_empty() {
                        in_repo.push(cand);
                    }
                }
                // A deferred push (core away, git failing) needs evidence from the time; sitting in the
                // checkout now is not enough. Neither may a lone tab take a commit a hook claim already names (a
                // slow push can outlast the claim window); another tab needs a push command or a busy agent.
                // Ambiguous: credit nobody rather than settle an unrelated tab.
                let claimed = recorded.iter().any(|r| {
                    r.repo == push.repo && r.branch == push.branch && r.shas.contains(&push.sha)
                });
                let lone_wins = !claimed && !push.deferred;
                let Some(tab_id) = pick_push_tab(&push.sha, push.at, &heads, &in_repo, lone_wins)
                else {
                    continue;
                };
                tab_id
            }
        };
        let Some(_guard) = tab_locks.try_lock(&tab_id) else {
            push.owner = Some(tab_id);
            retry.push(push);
            continue;
        };
        if let Err(e) = store.record_pending_push(
            &tab_id,
            &push.repo,
            &push.branch,
            &push.sha,
            push.at,
            core_id,
            events,
        ) {
            tracing::warn!(error = %e, tab_id, "failed to record observed push");
        }
    }
    git_pr.requeue_observed_pushes(retry);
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
    tab_locks: &TabLockRegistry,
    force: bool,
) -> Value {
    let span = tracing::info_span!("worker.scheduler.cleanup", force = force);
    async move {
    let settings = store.get_settings_map().unwrap_or_default();
    let global_rule = normalized_global_cleanup_rule(&settings);
    // F-21: `force: true` only bypasses the 15-minute scheduler interval — never `mode: "off"`.
    if !any_cleanup_rule_active(&settings) {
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

    let descendant_tabs = descendant_tabs_in_snapshot(&snap);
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
            let has_busy_pane = tab_panes.iter().any(|p| is_pane_busy(p, &snap.terminals));
            if has_busy_pane || meta.pinned_at.is_some() || descendant_tabs.live.contains(&tab.id) {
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
            let main_root = gi.and_then(|g| {
                main_repo_root_from_common_dir(&g.root, g.common_dir.as_deref())
            });
            let pr = gi.and_then(|g| {
                g.branch.as_ref().and_then(|b| {
                    pr_cache
                        .get(&format!("local::{}::{}", normalize_folder(&g.root), b))
                        .or_else(|| pr_cache.get(&format!("local::{}::{}", g.root, b)))
                })
            });

            let eff_rule = match (gi, main_root.as_deref()) {
                (Some(g), Some(mr)) => resolve_project_cleanup_rule(
                    &global_rule,
                    &settings,
                    &[&folder, &g.root, mr, &sp.folder],
                ),
                (Some(g), None) => resolve_project_cleanup_rule(
                    &global_rule,
                    &settings,
                    &[&folder, &g.root, &sp.folder],
                ),
                (None, _) => {
                    resolve_project_cleanup_rule(&global_rule, &settings, &[&folder, &sp.folder])
                }
            };
            if !rule_is_active(&eff_rule) {
                continue;
            }
            let keep_when = eff_rule
                .get("worktreeKeepWhen")
                .and_then(|v| v.as_str())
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
                    .map(|g| g.is_worktree && g.ahead_known && g.ahead_count == 0 && !g.dirty)
                    .unwrap_or(false)
            {
                reason = Some("unchanged");
            }

            let Some(match_reason) = reason else { continue };
            let tab_guard = tab_locks.lock(&tab.id).await;
            let Some(cur_meta) = store.get_thread(&tab.id).ok().flatten() else {
                continue;
            };
            if cur_meta.pinned_at.is_some()
                || has_live_descendants_in_snapshot(&*core_client.snapshot().await, &tab.id)
            {
                kept += 1;
                continue;
            }
            let cur_settled_or_archived = cur_meta.settled || cur_meta.archived_at.is_some();

            // `CleanupArchive` only archives settled threads. Skip before touching the
            // worktree on disk so an active/snoozed thread matching `worktreeAfterDays`
            // never loses its workspace while staying unarchived.
            if action == "archive_thread" && !cur_settled_or_archived {
                kept += 1;
                entries.push(json!({
                    "tabId": tab.id,
                    "title": cur_meta.title,
                    "outcome": "kept",
                    "reason": "not-settled",
                }));
                continue;
            }
            let mut removed_worktree = false;
            if gi.map(|g| g.is_worktree).unwrap_or(false) {
                match tokio::fs::try_exists(&ws_root).await {
                    Ok(true) => {
                        let (rm_ok, wt_reason) = maybe_remove_worktree(&ws_root, keep_when).await;
                        if !rm_ok {
                            kept += 1;
                            entries.push(json!({ "tabId": tab.id, "title": cur_meta.title, "outcome": "kept", "reason": wt_reason }));
                            continue;
                        }
                        removed_worktree = true;
                    }
                    Ok(false) => {
                        if action == "worktree_only" {
                            continue;
                        }
                    }
                    Err(_) => {
                        kept += 1;
                        entries.push(json!({
                            "tabId": tab.id,
                            "title": cur_meta.title,
                            "outcome": "kept",
                            "reason": "workspace-inaccessible",
                        }));
                        continue;
                    }
                }
            } else if action == "worktree_only" {
                continue;
            }

            if action == "delete_thread" {
                if delete_local_thread_locked(
                    &tab_guard,
                    store,
                    core_client,
                    events,
                    core_id,
                    &tab.id,
                    true,
                )
                .await
                .is_ok()
                {
                    removed += 1;
                    entries.push(json!({ "tabId": tab.id, "title": cur_meta.title, "outcome": "delete_thread", "reason": match_reason }));
                }
            } else if action == "archive_thread" {
                if cur_meta.archived_at.is_some() {
                    if !removed_worktree {
                        continue;
                    }
                    if !cur_meta.unloaded {
                        let _ = unload_local_thread_locked(
                            &tab_guard,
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
                    entries.push(json!({ "tabId": tab.id, "title": cur_meta.title, "outcome": "worktree_removed", "reason": match_reason }));
                } else {
                    let ctx = TransitionCtx {
                        now_ms: now,
                        working_hysteresis_ms: 2000,
                        snooze_wake_policy: SnoozeWakePolicy::default(),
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
                        let _ = unload_local_thread_locked(
                            &tab_guard,
                            store,
                            core_client,
                            events,
                            core_id,
                            &tab.id,
                            true,
                        )
                        .await;
                        removed += 1;
                        entries.push(json!({ "tabId": tab.id, "title": cur_meta.title, "outcome": "archive_thread", "reason": match_reason }));
                    } else if removed_worktree {
                        if !cur_meta.unloaded {
                            let _ = unload_local_thread_locked(
                                &tab_guard,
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
                        entries.push(json!({ "tabId": tab.id, "title": cur_meta.title, "outcome": "worktree_removed", "reason": match_reason }));
                    } else {
                        kept += 1;
                        entries.push(json!({ "tabId": tab.id, "title": cur_meta.title, "outcome": "kept", "reason": "archive-skipped" }));
                    }
                }
            } else {
                removed += 1;
                entries.push(json!({ "tabId": tab.id, "title": cur_meta.title, "outcome": "worktree_removed", "reason": match_reason }));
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

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub async fn evaluate_deadlines_with_ctx(
    store: &Store,
    core_client: &CoreClient,
    events: &EventBus,
    core_id: &str,
    app_home: &Path,
    tab_locks: &TabLockRegistry,
    forest: &tokio::sync::RwLock<LiveTerminalForest>,
    shared_ctx: Option<DeadlineEvalCtx>,
) -> Option<i64> {
    let evaluated_at_ms = shared_ctx.as_ref().map(|c| c.evaluated_at_ms);
    evaluate_deadlines_inner(
        store,
        core_client,
        events,
        core_id,
        app_home,
        tab_locks,
        forest,
        shared_ctx,
        evaluated_at_ms,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn evaluate_deadlines_inner(
    store: &Store,
    core_client: &CoreClient,
    events: &EventBus,
    core_id: &str,
    app_home: &Path,
    tab_locks: &TabLockRegistry,
    forest: &tokio::sync::RwLock<LiveTerminalForest>,
    shared_ctx: Option<DeadlineEvalCtx>,
    reconcile_evaluated_at_ms: Option<i64>,
    mut last_live_views: Option<&mut BTreeMap<String, EffectiveThreadView>>,
) -> Option<i64> {
    let span = tracing::info_span!(
        "worker.scheduler.evaluate_deadlines",
        woken = tracing::field::Empty,
        unloaded = tracing::field::Empty,
        removed_wt = 0_i64
    );
    async move {
        let start_write_epoch = store.write_epoch();
        let mut woken_count = 0_i64;
        let mut unloaded_count = 0_i64;
        let now = now_ms();
        let (settings, snap, threads, shared_evaluated_at) = match shared_ctx {
            Some(ctx) => (
                ctx.settings,
                ctx.snap,
                ctx.threads,
                reconcile_evaluated_at_ms.or(Some(ctx.evaluated_at_ms)),
            ),
            None => (
                store.get_settings_map().unwrap_or_default(),
                core_client.snapshot().await,
                store.list_threads().unwrap_or_default(),
                reconcile_evaluated_at_ms,
            ),
        };
        let pending_prs = if pending_prs_needed(&settings) {
            summarize_pending(&store.list_pending_prs().unwrap_or_default(), now)
        } else {
            BTreeMap::new()
        };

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
        let auto_resume_on_unsettle = settings
            .get("autoResumeOnUnsettle")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let auto_settle_on_merge = auto_settle_on_merge_setting(&settings);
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
        let snooze_wake_policy =
            SnoozeWakePolicy::from_wire(settings.get("snoozeWakePolicy").and_then(|v| v.as_str()));
        let keep_prs = keep_open_prs_setting(&settings);

        let mut next_deadline: Option<i64> = None;
        let mut push_dl = |ts: i64| {
            if next_deadline.map(|cur| ts < cur).unwrap_or(true) {
                next_deadline = Some(ts);
            }
        };

        let descendant_tabs = descendant_tabs_in_snapshot(&snap);
        for sp in &snap.spaces {
            if sp.machine.is_some() {
                continue;
            }
            for tab in &sp.tabs {
                let Some(m) = threads.get(&tab.id).cloned() else {
                    continue;
                };
                let tab_panes: Vec<_> = snap.panes.iter().filter(|p| p.tab == tab.id).collect();
                let has_term_pane = tab_panes.iter().any(|p| p.terminal.is_some());
                let has_busy_pane = tab_panes.iter().any(|p| is_pane_busy(p, &snap.terminals));
                let has_live_children = descendant_tabs.live.contains(&tab.id);
                let is_busy = has_busy_pane || descendant_tabs.active.contains(&tab.id);
                let is_snoozed = m.snoozed_until.is_some() && !m.woke_from_snooze;
                if m.last_status == "working" && m.archived_at.is_none() && has_term_pane {
                    if let Some(left_at) = m.working_left_at {
                        let due = left_at + hysteresis_ms;
                        if due > now {
                            push_dl(due);
                        } else if shared_evaluated_at.is_some_and(|r| due > r) && !is_busy {
                            push_dl(now + 50);
                        }
                    }
                }
                let pending = pending_prs.get(&tab.id);
                let tctx = TransitionCtx {
                    now_ms: now,
                    working_hysteresis_ms: hysteresis_ms,
                    snooze_wake_policy,
                };

                let wake_due = m
                    .snoozed_until
                    .filter(|&u| !m.woke_from_snooze && u <= now)
                    .is_some();
                if let Some(until) = m.snoozed_until {
                    if !m.woke_from_snooze && until > now {
                        push_dl(until);
                    }
                }
                // Settle only on PRs this thread pushed itself, and only once it is idle: a busy thread keeps
                // its pending list and settles on the first tick after it goes idle.
                let pr_settle_reason = if auto_settle_on_merge && !is_busy {
                    pending.and_then(pr_settle_reason_of)
                } else {
                    None
                };
                let mut days_settle_due = false;
                if pr_settle_reason.is_none()
                    && !m.settled
                    && m.pinned_at.is_none()
                    && m.archived_at.is_none()
                    && !is_busy
                    && !is_snoozed
                {
                    if let Some(days) = auto_settle_days {
                        let due = m.last_activity_at + days * 86_400_000;
                        if due <= now {
                            let has_open_pr = keep_prs && pending.is_some_and(|p| p.open);
                            days_settle_due = !has_open_pr;
                        } else {
                            push_dl(due);
                        }
                    }
                }
                let can_unload = !has_busy_pane && !has_live_children && has_term_pane;
                let unload_eligible_pre = !m.unloaded
                    && can_unload
                    && ((m.settled && unload_settled)
                        || (m.snoozed_until.is_some() && !m.woke_from_snooze && unload_snoozed));
                let unload_due = if unload_eligible_pre {
                    let state_ts = if m.settled {
                        m.settled_at.unwrap_or(m.updated_at)
                    } else {
                        m.snoozed_at.unwrap_or(m.updated_at)
                    };
                    let due = state_ts.max(m.last_activity_at) + grace_ms;
                    if due <= now {
                        true
                    } else {
                        push_dl(due);
                        false
                    }
                } else {
                    false
                };

                if !wake_due && pr_settle_reason.is_none() && !days_settle_due && !unload_due {
                    continue;
                }

                // Serialize steps 1-4 per tab cleanly under one TabLockGuard.
                let tab_guard = tab_locks.lock(&tab.id).await;
                let Some(mut cur_m) = store.get_thread(&tab.id).ok().flatten() else {
                    continue;
                };
                // The pre-lock summary can predate a push the reconciler recorded since (ingest takes this
                // lock) or a PR the poller saw reopen (its writes take it too), so decide on PRs only from the
                // tab's rows re-read under the lock: a PR settle needs them all still finished, and an inactive
                // settle that keeps threads with an open PR needs none open.
                let can_auto_settle = (pr_settle_reason.is_some() || days_settle_due)
                    && !forest.read().await.has_pending_child_failure(&tab.id);
                let tab_summary = if can_auto_settle && (pr_settle_reason.is_some() || keep_prs) {
                    let rows: Vec<_> = store
                        .list_pending_prs()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|r| r.tab_id == tab.id)
                        .collect();
                    summarize_pending(&rows, now).remove(&tab.id)
                } else {
                    None
                };
                let pr_settle_reason = if pr_settle_reason.is_some() {
                    tab_summary.as_ref().and_then(pr_settle_reason_of)
                } else {
                    None
                };
                let days_settle_due = can_auto_settle
                    && days_settle_due
                    && !(keep_prs && tab_summary.as_ref().is_some_and(|p| p.open));

                // 1. Wake snoozed threads (+ atomic CompoundResume on F-05 if unloaded & autoResumeOnUnsettle).
                if let Some(until) = cur_m.snoozed_until {
                    if !cur_m.woke_from_snooze && until <= now {
                        if cur_m.unloaded && auto_resume_on_unsettle {
                            if resume_local_thread_locked(
                                &tab_guard,
                                store,
                                core_client,
                                events,
                                core_id,
                                app_home,
                                &tab.id,
                                CompoundResumeSpec {
                                    snooze_expired: true,
                                    resume_if_unloaded: Some(true),
                                    ..Default::default()
                                },
                            )
                            .await
                            .is_ok()
                            {
                                woken_count += 1;
                                continue;
                            }
                        } else if let Ok((_, Some(_))) = store.transition_thread(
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
                            continue;
                        }
                    }
                }

                // 2 & 3. Auto-settle (pending PRs finished or inactive days).
                let settle_reason = pr_settle_reason
                    .map(str::to_string)
                    .or_else(|| days_settle_due.then(|| "inactive".to_string()));
                let stale_before = now - crate::workers::pending_prs::UNRESOLVED_GRACE_MS;
                let mut settled_by_prs = false;
                if let Some(reason) = settle_reason {
                    let settleable = !cur_m.settled
                        && cur_m.pinned_at.is_none()
                        && cur_m.archived_at.is_none()
                        && !(cur_m.snoozed_until.is_some() && !cur_m.woke_from_snooze);
                    if settleable {
                        let settle = |opt: Option<ThreadState>| {
                            let st = opt.ok_or_else(|| DomainError::NotFound(tab.id.clone()))?;
                            let out = apply_event(&st, ThreadEvent::AutoSettle { reason }, &tctx)?;
                            Ok((out.next, out.changed))
                        };
                        // A PR settle consumes its PRs, marked as its cause, in the settle's own transaction.
                        let settled = if pr_settle_reason.is_some() {
                            store.settle_thread_from_prs(
                                core_id,
                                &tab.id,
                                stale_before,
                                Some(events),
                                settle,
                            )
                        } else {
                            store.transition_thread(
                                core_id,
                                &tab.id,
                                MutationPolicy::ExistingOnly,
                                Some(events),
                                settle,
                            )
                        };
                        if let Ok((updated_rec, Some(_))) = settled {
                            cur_m = updated_rec;
                            settled_by_prs = pr_settle_reason.is_some();
                        }
                    }
                }
                // Finished PRs are consumed once: whether they settled the thread (consumed above) or the user
                // had already pinned/settled/snoozed it, they never settle it again, so a later unsettle/resume
                // is never undone. They stay listed so the thread still shows what it shipped.
                if pr_settle_reason.is_some() && !settled_by_prs {
                    let _ = store.consume_finished_pending_prs(
                        &tab.id,
                        stale_before,
                        core_id,
                        Some(events),
                    );
                }

                // 4. Headless idle unload
                let unload_eligible_now = !cur_m.unloaded
                    && can_unload
                    && ((cur_m.settled && unload_settled)
                        || (cur_m.snoozed_until.is_some()
                            && !cur_m.woke_from_snooze
                            && unload_snoozed));
                if unload_eligible_now {
                    let state_ts = if cur_m.settled {
                        cur_m.settled_at.unwrap_or(cur_m.updated_at)
                    } else {
                        cur_m.snoozed_at.unwrap_or(cur_m.updated_at)
                    };
                    let base_ts = state_ts.max(cur_m.last_activity_at);
                    let due = base_ts + grace_ms;
                    if due <= now {
                        if matches!(
                            unload_local_thread_locked(
                                &tab_guard,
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

        if woken_count > 0 || unloaded_count > 0 || store.write_epoch() != start_write_epoch {
            let fresh_snap = core_client.snapshot().await;
            let fresh_now = now_ms();
            if let Ok(tables) = store.cached_tables_for_snapshot() {
                let next_live_views = {
                    let mut f = forest.write().await;
                    f.rebuild(
                        &fresh_snap,
                        &tables.threads,
                        &tables.projects,
                        &tables.git_cache,
                        fresh_now,
                    );
                    crate::workers::reconciler::sync_and_prune_shelved_child_baselines(
                        &mut f, store, tab_locks,
                    );
                    f.build_all_views(&tables.threads, &tables.settings, fresh_now)
                };
                let changed = match last_live_views.as_deref() {
                    Some(prev) => *prev != next_live_views,
                    None => true,
                };
                if changed {
                    if let Some(prev) = last_live_views.take() {
                        *prev = next_live_views.clone();
                    }
                    let _ = events.send(DomainEvent::LiveUpdated {
                        core_id: core_id.to_string(),
                        machine: None,
                        threads: next_live_views,
                    });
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

/// Polls GitHub only for PRs that threads pushed themselves (`thread_pending_prs`), every `prPollSeconds`.
/// With no tracked pushes this is a single `SELECT ... LIMIT 1` per interval and no `gh` calls. A status change
/// wakes the scheduler, which settles threads whose tracked PRs all finished.
fn spawn_pending_pr_poller(
    store: Arc<Store>,
    tab_locks: Arc<TabLockRegistry>,
    events: EventBus,
    core_id_fn: Arc<dyn Fn() -> String + Send + Sync>,
    wake_notify: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let mut closed_pr_checked_at: std::collections::HashMap<(String, String), i64> =
            std::collections::HashMap::new();
        loop {
            let settings = store.get_settings_map().unwrap_or_default();
            let poll_ms = pr_poll_interval_ms(&settings);
            if store.has_pending_prs().unwrap_or(false) {
                crate::workers::pending_prs::refresh_pending_prs_throttled(
                    &store,
                    &tab_locks,
                    &core_id_fn(),
                    Some(&events),
                    &wake_notify,
                    &mut closed_pr_checked_at,
                    crate::workers::pending_prs::CLOSED_PR_RECHECK_INTERVAL_MS,
                )
                .await;
            }
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(poll_ms as u64)) => {}
            }
        }
    });
}

async fn run_periodic_store_maintenance(
    store: &Arc<Store>,
    core_client: &CoreClient,
    git_pr: &GitPrWorker,
) {
    let snap = core_client.snapshot().await;
    let projects = store.list_projects().unwrap_or_default();
    let threads = store.list_threads().unwrap_or_default();
    let mut raw_folders = Vec::new();
    let mut push_raw = |raw: &str| {
        let tr = raw.trim();
        if !tr.is_empty() {
            raw_folders.push(tr.to_string());
        }
    };
    for p in projects.values() {
        push_raw(&p.folder);
    }
    for sp in snap.spaces.iter().filter(|s| s.machine.is_none()) {
        push_raw(&sp.folder);
    }
    for tr in threads.values() {
        if let Some(ref s) = tr.snapshot {
            push_raw(&s.cwd);
        }
    }
    for t in snap.terminals.values() {
        push_raw(&t.cwd);
    }

    let now = now_ms();
    let store_clone = Arc::clone(store);
    if let Ok((active_folders, active_common_dirs)) = tokio::task::spawn_blocking(move || {
        let mut active_folders = HashSet::new();
        for tr in raw_folders {
            active_folders.insert(tr.clone());
            active_folders.insert(normalize_folder(&tr));
            if let Some(canon) = canonical_folder_key(&tr) {
                active_folders.insert(canon);
            }
        }
        let _ = store_clone.prune_stale_caches(&active_folders, now);
        let _ = store_clone.checkpoint_and_vacuum(true);
        let active_common_dirs: HashSet<String> = store_clone
            .list_git_cache()
            .unwrap_or_default()
            .values()
            .filter(|g| g.is_git)
            .filter_map(|g| g.common_dir.clone())
            .collect();
        (active_folders, active_common_dirs)
    })
    .await
    {
        git_pr
            .prune_inactive_watches(&active_common_dirs, &active_folders, now)
            .await;
    }
}

fn spawn_store_maintenance_loop(
    store: Arc<Store>,
    core_client: Arc<CoreClient>,
    git_pr: Arc<GitPrWorker>,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        // Run first stale-cache/WAL maintenance ~30s after startup, then every 15m independently
        // of the reconciliation/deadline loop so slow mounts never block deadline execution.
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    return;
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(30)) => {}
        }
        loop {
            if *shutdown.borrow() {
                break;
            }
            run_periodic_store_maintenance(&store, &core_client, &git_pr).await;
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_secs(900)) => {}
            }
        }
    });
}

async fn wait_for_orphan_control_trigger(
    ctrl_rx: &mut tokio::sync::broadcast::Receiver<CoreUpdate>,
) -> bool {
    loop {
        match ctrl_rx.recv().await {
            Ok(
                CoreUpdate::DocChanged | CoreUpdate::DocWriteCompleted { .. } | CoreUpdate::Synced,
            )
            | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return true,
            Ok(_) => continue,
            Err(tokio::sync::broadcast::error::RecvError::Closed) => return false,
        }
    }
}

fn spawn_orphan_cleanup_loop(
    store: Arc<Store>,
    core_client: Arc<CoreClient>,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let notify = core_client.orphan_cleanup_notifier();
        let mut ctrl_rx = core_client.subscribe_control_updates();
        let mut ctrl_open = true;
        loop {
            if *shutdown.borrow() {
                break;
            }
            let outcome = if !store.has_deferred_orphan_cleanups() {
                OrphanFlushOutcome::Idle
            } else if !core_client.snapshot().await.connected {
                OrphanFlushOutcome::PendingWait
            } else {
                flush_deferred_orphan_cleanups_batch(
                    &store,
                    &core_client,
                    ORPHAN_CLEANUP_BATCH_LIMIT,
                )
                .await
            };
            match outcome {
                OrphanFlushOutcome::MoreReady => {
                    tokio::select! {
                        _ = shutdown.changed() => {
                            if *shutdown.borrow() {
                                break;
                            }
                        }
                        _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                    }
                }
                OrphanFlushOutcome::PendingWait => {
                    if ctrl_open {
                        tokio::select! {
                            _ = shutdown.changed() => {
                                if *shutdown.borrow() {
                                    break;
                                }
                            }
                            _ = notify.notified() => {}
                            ok = wait_for_orphan_control_trigger(&mut ctrl_rx) => {
                                if !ok {
                                    ctrl_open = false;
                                }
                            }
                            _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                        }
                    } else {
                        tokio::select! {
                            _ = shutdown.changed() => {
                                if *shutdown.borrow() {
                                    break;
                                }
                            }
                            _ = notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                        }
                    }
                }
                OrphanFlushOutcome::Idle => {
                    tokio::select! {
                        _ = shutdown.changed() => {
                            if *shutdown.borrow() {
                                break;
                            }
                        }
                        _ = notify.notified() => {}
                    }
                }
            }
        }
    });
}

fn pr_poll_interval_ms(settings: &Map<String, Value>) -> i64 {
    settings
        .get("prPollSeconds")
        .and_then(|v| v.as_i64())
        .unwrap_or(60)
        .clamp(5, 3600)
        * 1000
}

/// Evaluates whether the periodic forced git/PR sweep is due regardless of which `select!`
/// branch woke the scheduler loop.
fn should_force_git_poll(
    has_local_git: bool,
    now: i64,
    last_pr_poll_ms: i64,
    pr_poll_ms: i64,
) -> bool {
    has_local_git && now.saturating_sub(last_pr_poll_ms) >= pr_poll_ms
}

fn update_past_due_backoff(
    consecutive_past_due: &mut u32,
    wake_at: Option<i64>,
    now_after: i64,
) -> u64 {
    if wake_at.is_some_and(|dl| dl <= now_after) {
        *consecutive_past_due = consecutive_past_due.saturating_add(1);
        if *consecutive_past_due == 4 || (*consecutive_past_due).is_multiple_of(100) {
            tracing::warn!(
                consecutive_past_due = *consecutive_past_due,
                ?wake_at,
                now_after,
                "scheduler encountered repeated past-due wakeup deadline; backing off"
            );
        }
    } else {
        *consecutive_past_due = 0;
    }
    let min_sleep_ms: i64 = if *consecutive_past_due >= 4 {
        500
    } else if *consecutive_past_due >= 2 {
        250
    } else {
        100
    };
    wake_at
        .map(|dl| (dl - now_after).clamp(min_sleep_ms, 3_600_000) as u64)
        .unwrap_or(3_600_000)
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_background_loop(
    store: Arc<Store>,
    core_client: Arc<CoreClient>,
    git_pr: Arc<GitPrWorker>,
    events: EventBus,
    core_id_fn: Arc<dyn Fn() -> String + Send + Sync>,
    app_home: PathBuf,
    tab_locks: Arc<TabLockRegistry>,
    wake_notify: Arc<Notify>,
    forest: Arc<tokio::sync::RwLock<LiveTerminalForest>>,
    mut shutdown: watch::Receiver<bool>,
) {
    spawn_pending_pr_poller(
        Arc::clone(&store),
        Arc::clone(&tab_locks),
        events.clone(),
        Arc::clone(&core_id_fn),
        Arc::clone(&wake_notify),
        shutdown.clone(),
    );
    spawn_store_maintenance_loop(
        Arc::clone(&store),
        Arc::clone(&core_client),
        Arc::clone(&git_pr),
        shutdown.clone(),
    );
    super::auto_fetch::spawn_auto_fetch_loop(
        Arc::clone(&store),
        Arc::clone(&core_client),
        shutdown.clone(),
    );
    spawn_orphan_cleanup_loop(
        Arc::clone(&store),
        Arc::clone(&core_client),
        shutdown.clone(),
    );
    tokio::spawn(async move {
        let mut core_rx = core_client.subscribe_updates();
        let mut last_pr_poll_ms = now_ms();
        let mut last_cleanup_ms = now_ms();
        let mut trigger: &'static str = "initial";
        let mut rec_state = ReconcileState::default();
        let mut consecutive_past_due: u32 = 0;

        loop {
            let force_git = {
                let settings = store.get_settings_map().unwrap_or_default();
                let pr_poll_ms = pr_poll_interval_ms(&settings);
                let has_local_git = store.has_any_git_repo().unwrap_or(false);
                should_force_git_poll(has_local_git, now_ms(), last_pr_poll_ms, pr_poll_ms)
            };
            let cid = core_id_fn();
            let cycle_span = tracing::info_span!(
                "worker.scheduler.cycle",
                trigger = trigger,
                force_git = force_git
            );
            let (shell_due, missing_due, live_claim_due, title_settle_due, next_dl) = async {
                let outcome = reconcile_local_with_forest(
                    &store,
                    &core_client,
                    &git_pr,
                    &events,
                    &cid,
                    &app_home,
                    force_git,
                    &tab_locks,
                    &mut rec_state,
                    &forest,
                )
                .await;
                let s_due = outcome.shell_cleanup_due_at;
                let m_due = outcome.missing_prune_due_at;
                let lc_due = outcome.live_claim_due_at;
                let ts_due = outcome.title_settle_due_at;
                // After the reconcile ingested `pre-push` hook labels, so hook-recorded pushes are skipped.
                attribute_observed_pushes(
                    &store,
                    &core_client,
                    &git_pr,
                    &tab_locks,
                    Some(&events),
                    &cid,
                )
                .await;
                let dl = evaluate_deadlines_inner(
                    &store,
                    &core_client,
                    &events,
                    &cid,
                    &app_home,
                    &tab_locks,
                    &forest,
                    outcome.shared_ctx,
                    Some(outcome.evaluated_at_ms),
                    Some(&mut rec_state.last_live_views),
                )
                .await;
                (s_due, m_due, lc_due, ts_due, dl)
            }
            .instrument(cycle_span)
            .await;
            if force_git {
                last_pr_poll_ms = now_ms();
            }

            let settings = store.get_settings_map().unwrap_or_default();
            let cleanup_active = any_cleanup_rule_active(&settings);
            let now = now_ms();
            if cleanup_active && now - last_cleanup_ms >= 900_000 {
                let _ = run_storage_cleanup(&store, &core_client, &events, &cid, &tab_locks, false)
                    .await;
                last_cleanup_ms = now_ms();
            }

            let pr_poll_ms = pr_poll_interval_ms(&settings);
            let has_local_git = store.has_any_git_repo().unwrap_or(false);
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
            for cand in [
                pr_due_at,
                cleanup_due_at,
                shell_due,
                missing_due,
                live_claim_due,
                title_settle_due,
            ]
            .into_iter()
            .flatten()
            {
                wake_at = Some(wake_at.map(|cur| cur.min(cand)).unwrap_or(cand));
            }
            let sleep_ms = update_past_due_backoff(&mut consecutive_past_due, wake_at, now_ms());

            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {
                    trigger = "timeout";
                }
                _ = wake_notify.notified() => {
                    trigger = "wake";
                }
                _ = git_pr.push_notify.notified() => {
                    trigger = "git_push";
                }
                ev = core_rx.recv() => {
                    trigger = "core_event";
                    match ev {
                        Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            tokio::select! {
                                _ = shutdown.changed() => {
                                    if *shutdown.borrow() {
                                        break;
                                    }
                                }
                                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                            }
                            while core_rx.try_recv().is_ok() {}
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {}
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
        use crate::protocol::domain::ThreadRecord;

        let dir = TempDir::new().unwrap();
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let mut patch = Map::new();
        patch.insert("unloadSettledWhenIdle".into(), Value::Bool(true));
        patch.insert("unloadGraceSeconds".into(), json!(10));
        store.update_settings_patch(&patch).expect("settings");

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "demo",
                    "folder": "/tmp/demo",
                    "tabs": [
                        { "id": "tb-busy", "name": "busy", "root": { "id": "p-busy", "type": "block", "content": { "terminal": "t-busy" } } },
                        { "id": "tb-post", "name": "post", "root": { "id": "p-post", "type": "block", "content": { "terminal": "t-post" } } },
                        { "id": "tb-fin", "name": "fin", "root": { "id": "p-fin", "type": "block", "content": { "terminal": "t-fin" } } },
                        { "id": "tb-blocked", "name": "blk", "root": { "id": "p-blocked", "type": "block", "content": { "terminal": "t-blocked" } } }
                    ]
                }]
            }),
            vec![
                json!({ "address": "t-busy", "status": "working", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-post", "status": "completed", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-fin", "status": null, "term_state": "finished", "cwd": "/tmp/demo" }),
                json!({ "address": "t-blocked", "status": "blocked", "term_state": "live", "cwd": "/tmp/demo" }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::new();
        let now = now_ms();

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

        let next_dl = evaluate_deadlines_with_ctx(
            &store,
            &core_client,
            &events,
            "core-test",
            dir.path(),
            &tab_locks,
            &Default::default(),
            None,
        )
        .await;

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
        assert_eq!(
            mock.state.lock().unwrap().doc["spaces"][0]["tabs"][2]["root"]["children"][0]
                ["content"]["mod"],
            "keep-dormant"
        );
        assert!(
            next_dl.is_some_and(|dl| dl >= post_activity + 10_000),
            "next_deadline respects post_activity + grace_ms (got {:?})",
            next_dl
        );
    }

    #[tokio::test]
    async fn auto_settle_defers_unload_until_idle_child_finishes() {
        use crate::protocol::domain::ThreadRecord;

        let dir = TempDir::new().unwrap();
        let store = Store::open_in_memory().unwrap();
        store
            .update_settings_patch(&Map::from_iter([
                ("unloadSettledWhenIdle".into(), json!(true)),
                ("unloadGraceSeconds".into(), json!(10)),
                ("sidebarAutoSettleAfterDays".into(), json!(1)),
            ]))
            .unwrap();
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp/demo", "tabs": [
                { "id": "tb", "name": "Parent", "root": { "id": "p", "type": "block", "content": { "terminal": "lead" } } }
            ] }] }),
            vec![
                json!({ "address": "lead", "status": "idle", "state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "child", "parent": "lead", "status": "idle", "state": "live", "cwd": "/tmp/demo" }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::new();
        let forest = Default::default();
        let last_activity_at = now_ms() - 2 * 86_400_000;
        store
            .upsert_thread(&ThreadRecord {
                id: "tb".into(),
                space_id: "sp1".into(),
                title: "Parent".into(),
                created_at: last_activity_at,
                updated_at: last_activity_at,
                last_activity_at,
                last_status: "idle".into(),
                ..Default::default()
            })
            .unwrap();

        let tick = || {
            evaluate_deadlines_with_ctx(
                &store,
                &core_client,
                &events,
                "core-test",
                dir.path(),
                &tab_locks,
                &forest,
                None,
            )
        };
        tick().await;
        let mut settled = store.get_thread("tb").unwrap().unwrap();
        assert_eq!(settled.settled_reason.as_deref(), Some("inactive"));
        assert!(!settled.unloaded);

        // Move the settle timestamp past the grace period without sleeping.
        settled.settled_at = Some(now_ms() - 20_000);
        store.upsert_thread(&settled).unwrap();
        tick().await;
        assert!(!store.get_thread("tb").unwrap().unwrap().unloaded);
        {
            let st = mock.state.lock().unwrap();
            assert_eq!(st.terminals["child"]["state"], "live");
            assert!(!st.calls.iter().any(|(method, _)| method == "terminal.kill"));
        }

        mock.state
            .lock()
            .unwrap()
            .terminals
            .get_mut("child")
            .unwrap()["state"] = json!("finished");
        core_client.refresh_all().await.unwrap();
        tick().await;
        assert!(store.get_thread("tb").unwrap().unwrap().unloaded);
    }

    #[tokio::test]
    async fn run_storage_cleanup_protects_unsettled_pinned_and_grace_period_worktrees() {
        use crate::protocol::domain::{GitInfoRecord, ThreadRecord, ThreadSnapshot};

        let dir = TempDir::new().unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::new();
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
            let mut full_args = vec!["-c", "commit.gpgsign=false"];
            full_args.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full_args)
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

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": sp_dir.to_string_lossy(),
                    "tabs": [
                        { "id": "tb-unsettled", "name": "1", "root": { "id": "p1", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-unsettled" } } } },
                        { "id": "tb-pinned", "name": "2", "root": { "id": "p2", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-pinned" } } } },
                        { "id": "tb-recent", "name": "3", "root": { "id": "p3", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-recent" } } } },
                        { "id": "tb-old", "name": "4", "root": { "id": "p4", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-old" } } } }
                    ]
                }]
            }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();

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
                    canonical_cwd: None,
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
                    ..Default::default()
                })
                .unwrap();
        }

        let summary = run_storage_cleanup(
            &store,
            &core_client,
            &events,
            "core-test",
            &tab_locks,
            false,
        )
        .await;
        assert_eq!(summary["lastRun"]["counts"]["removed"], json!(1));
        assert!(store.get_thread("tb-unsettled").unwrap().is_some());
        assert!(store.get_thread("tb-pinned").unwrap().is_some());
        assert!(store.get_thread("tb-recent").unwrap().is_some());
        assert!(store.get_thread("tb-old").unwrap().is_none());
        assert!(store.list_deleted_tabs().unwrap().contains("tb-old"));
        assert_eq!(
            mock.state.lock().unwrap().doc["spaces"][0]["tabs"]
                .as_array()
                .unwrap()
                .len(),
            3,
            "tb-old must also be removed atomically from docs.json"
        );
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
                canonical_cwd: None,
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
                ..Default::default()
            })
            .unwrap();

        let tab_locks = TabLockRegistry::new();
        let summary = run_storage_cleanup(
            &store,
            &core_client,
            &events,
            "core-test",
            &tab_locks,
            false,
        )
        .await;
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
        let tab_locks = TabLockRegistry::new();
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
                canonical_cwd: None,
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
                ..Default::default()
            })
            .unwrap();

        let summary = run_storage_cleanup(
            &store,
            &core_client,
            &events,
            "core-test",
            &tab_locks,
            false,
        )
        .await;
        assert_eq!(summary["lastRun"]["counts"]["removed"], json!(0));
        assert!(summary["lastRun"]["entries"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn f05_snooze_expired_unloaded_thread_auto_resumes_and_preserves_woke_from_snooze() {
        use crate::protocol::domain::{ThreadRecord, ThreadSnapshot};

        let dir = TempDir::new().unwrap();
        let repo_dir = dir.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::new();
        let mut patch = Map::new();
        patch.insert("autoResumeOnUnsettle".into(), json!(true));
        store.update_settings_patch(&patch).unwrap();

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo_dir.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-snz",
                        "name": "Snoozed",
                        "settled": false,
                        "root": {
                            "id": "p-snz",
                            "type": "block",
                            "content": {
                                "mod": "keep-dormant",
                                "props": {
                                    "tabId": "tb-snz",
                                    "snapshot": { "agent": "shell", "cwd": repo_dir.to_string_lossy() }
                                }
                            }
                        }
                    }]
                }]
            }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();

        let now = now_ms();
        store
            .upsert_thread(&ThreadRecord {
                id: "tb-snz".into(),
                space_id: "sp1".into(),
                title: "Snoozed".into(),
                created_at: now - 10_000,
                updated_at: now - 5_000,
                last_activity_at: now - 5_000,
                snoozed_at: Some(now - 5_000),
                snoozed_until: Some(now - 500),
                woke_from_snooze: false,
                unloaded: true,
                unloaded_at: Some(now - 4_000),
                dormant_pane_synced: true,
                snapshot: Some(ThreadSnapshot {
                    tab_id: "tb-snz".into(),
                    agent: "shell".into(),
                    cwd: repo_dir.to_string_lossy().into(),
                    title: "Snoozed".into(),
                    captured_at: now - 4_000,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();

        evaluate_deadlines_with_ctx(
            &store,
            &core_client,
            &events,
            "core-test",
            dir.path(),
            &tab_locks,
            &Default::default(),
            None,
        )
        .await;

        let rec = store.get_thread("tb-snz").unwrap().unwrap();
        assert!(!rec.unloaded);
        assert!(rec.woke_from_snooze);
        assert!(rec.snoozed_until.is_none());
        let st = mock.state.lock().unwrap();
        assert!(
            st.doc["spaces"][0]["tabs"][0]["root"]["children"][0]["content"]["terminal"]
                .is_string()
        );
    }

    #[tokio::test]
    async fn f20_f21_unchanged_safety_force_respects_mode_off_and_override_isolation() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};
        use crate::protocol::domain::{GitInfoRecord, ThreadRecord, ThreadSnapshot};

        let dir = TempDir::new().unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::new();
        let now = now_ms();
        let old = now - 5 * 86_400_000;

        let sp_dir = dir.path().join("repo");
        let wt_dirty_main = dir.path().join("wt-override-dirty");
        std::fs::create_dir_all(&sp_dir).unwrap();
        let git_in_sp = |args: &[&str]| {
            let mut full_args = vec!["-c", "commit.gpgsign=false"];
            full_args.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full_args)
                .current_dir(&sp_dir)
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", args);
        };
        git_in_sp(&["init", "-q"]);
        git_in_sp(&["config", "user.email", "t@e.c"]);
        git_in_sp(&["config", "user.name", "T"]);
        std::fs::write(sp_dir.join("a.txt"), "1\n").unwrap();
        git_in_sp(&["add", "."]);
        git_in_sp(&["commit", "-q", "-m", "init"]);
        git_in_sp(&[
            "worktree",
            "add",
            "-b",
            "br-ov",
            wt_dirty_main.to_str().unwrap(),
        ]);
        std::fs::write(wt_dirty_main.join("dirty.txt"), "unsaved\n").unwrap();

        // F-21: Global mode is "off" even with stale thresholds + "never": force=true MUST NOT delete!
        let mut p1 = Map::new();
        p1.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "off",
                "worktreeSettledAfterDays": 0,
                "worktreeKeepWhen": "never"
            }),
        );
        store.update_settings_patch(&p1).unwrap();

        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: sp_dir.to_string_lossy().into(),
                    tabs: vec![
                        CoreTab {
                            id: "tb-unknown".into(),
                            space_id: "sp1".into(),
                            index: 1,
                            ..Default::default()
                        },
                        CoreTab {
                            id: "tb-ahead".into(),
                            space_id: "sp1".into(),
                            index: 2,
                            ..Default::default()
                        },
                        CoreTab {
                            id: "tb-dirty".into(),
                            space_id: "sp1".into(),
                            index: 3,
                            ..Default::default()
                        },
                    ],
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;

        for (idx, (tid, ahead_known, ahead_count, dirty)) in [
            ("tb-unknown", false, 0, false),
            ("tb-ahead", true, 2, false),
            ("tb-dirty", true, 0, true),
        ]
        .iter()
        .enumerate()
        {
            let cwd_p = if idx == 2 {
                wt_dirty_main.clone()
            } else {
                dir.path().join(format!("wt-{}", idx))
            };
            std::fs::create_dir_all(&cwd_p).unwrap();
            store
                .upsert_thread(&ThreadRecord {
                    id: (*tid).into(),
                    space_id: "sp1".into(),
                    title: (*tid).into(),
                    created_at: old,
                    updated_at: old,
                    last_activity_at: old,
                    settled: true,
                    settled_at: Some(old),
                    unloaded: true,
                    unloaded_at: Some(old),
                    snapshot: Some(ThreadSnapshot {
                        tab_id: (*tid).into(),
                        agent: "shell".into(),
                        cwd: cwd_p.to_string_lossy().into(),
                        captured_at: old,
                        ..Default::default()
                    }),
                    ..Default::default()
                })
                .unwrap();
            store
                .upsert_git_cache_if_changed(&GitInfoRecord {
                    cwd: cwd_p.to_string_lossy().into(),
                    canonical_cwd: None,
                    machine: None,
                    checked_at: now,
                    is_git: true,
                    root: cwd_p.to_string_lossy().into(),
                    common_dir: Some(sp_dir.join(".git").to_string_lossy().into()),
                    branch: Some("br-ov".into()),
                    is_worktree: true,
                    dirty: *dirty,
                    ahead_count: *ahead_count,
                    ahead_known: *ahead_known,
                    ..Default::default()
                })
                .unwrap();
        }

        let off_sum =
            run_storage_cleanup(&store, &core_client, &events, "core-test", &tab_locks, true).await;
        assert_eq!(off_sum["lastRun"]["counts"]["removed"], json!(0));
        assert!(store.get_thread("tb-dirty").unwrap().is_some());

        // F-21 override isolation + F-20 unchanged checks: custom project override without worktreeKeepWhen
        // MUST default to "uncommitted-changes" (not global "never"!), AND F-20 skips unknown/ahead/dirty.
        let mut p2 = Map::new();
        p2.insert(
            "projectCleanupOverrides".into(),
            json!({
                sp_dir.to_string_lossy().to_string(): {
                    "mode": "custom",
                    "worktreeSettledAfterDays": 0,
                    "worktreeUnchanged": true
                }
            }),
        );
        store.update_settings_patch(&p2).unwrap();

        let ov_sum =
            run_storage_cleanup(&store, &core_client, &events, "core-test", &tab_locks, true).await;
        assert_eq!(ov_sum["lastRun"]["counts"]["removed"], json!(0));
        assert!(wt_dirty_main.exists());
        assert!(store.get_thread("tb-unknown").unwrap().is_some());
        assert!(store.get_thread("tb-ahead").unwrap().is_some());
        assert!(store.get_thread("tb-dirty").unwrap().is_some());
    }

    #[tokio::test]
    async fn pending_prs_settle_only_own_finished_prs_when_idle_and_unsettle_sticks() {
        use crate::protocol::domain::{GitInfoRecord, PrInfoRecord, ThreadRecord};
        use crate::workers::pending_prs::ingest_push_labels;

        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
        let mut patch = Map::new();
        patch.insert("unloadSettledWhenIdle".into(), Value::Bool(false));
        store.update_settings_patch(&patch).expect("settings");

        let tab = |id: &str, term: &str| json!({ "id": id, "name": id, "root": { "id": format!("p-{id}"), "type": "block", "content": { "terminal": term } } });
        let push_label = json!({
            "repo": "github.com/o/r", "branch": "feat-own", "sha": "sha-own", "at": 1_000
        })
        .to_string();
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp/demo", "tabs": [
                tab("tb-guess", "t-guess"), tab("tb-own", "t-own"), tab("tb-busy", "t-busy"), tab("tb-mixed", "t-mixed")
            ] }] }),
            vec![
                json!({ "address": "t-guess", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-own", "status": "idle", "term_state": "live", "cwd": "/tmp/demo",
                        "labels": { "keep.push.1-1-0": push_label, "keep.agent": "claude" } }),
                json!({ "address": "t-busy", "status": "working", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-mixed", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-agent-fail", "parent": "t-own", "state": "finished", "exit_code": 1,
                        "program": { "key": "claude", "agent": true } }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::new();
        let now = now_ms();
        let active = |id: &str| ThreadRecord {
            id: id.into(),
            space_id: "sp1".into(),
            title: id.into(),
            title_source: "manual".into(),
            created_at: now,
            updated_at: now,
            last_activity_at: now,
            last_status: "idle".into(),
            dormant_pane_synced: true,
            ..Default::default()
        };
        for id in ["tb-guess", "tb-own", "tb-busy", "tb-mixed"] {
            store.upsert_thread(&active(id)).unwrap();
        }

        // Reported bug: the folder's branch already has a merged PR the thread never pushed. Must not settle.
        store
            .upsert_git_cache_if_changed(&GitInfoRecord {
                cwd: "/tmp/demo".into(),
                machine: None,
                canonical_cwd: None,
                checked_at: now,
                is_git: true,
                root: "/tmp/demo".into(),
                common_dir: Some("/tmp/demo/.git".into()),
                branch: Some("feat-old".into()),
                is_worktree: false,
                dirty: false,
                ahead_count: 0,
                ahead_known: true,
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_pr_cache(&PrInfoRecord {
                root: "/tmp/demo".into(),
                branch: "feat-old".into(),
                machine: None,
                checked_at: now,
                none: false,
                number: Some(1383),
                title: Some("old".into()),
                url: None,
                state: Some("MERGED".into()),
                is_draft: Some(false),
                head_ref_name: Some("feat-old".into()),
                base_ref_name: Some("main".into()),
                additions: None,
                deletions: None,
            })
            .unwrap();

        // Push labels from the hook become pending rows and are removed from the terminal.
        let snap = core_client.snapshot().await;
        let own_panes: Vec<&CorePane> = snap.panes.iter().filter(|p| p.tab == "tb-own").collect();
        assert_eq!(
            ingest_push_labels(
                &store,
                &core_client,
                &snap,
                "tb-own",
                &own_panes,
                None,
                "core-test"
            )
            .await,
            1
        );
        let labels = mock.state.lock().unwrap().terminals["t-own"]["labels"].clone();
        assert!(labels.get("keep.push.1-1-0").is_none(), "{labels}");
        assert_eq!(labels["keep.agent"], "claude");

        let resolve = |tab: &str, branch: &str, number: i64, state: &str| {
            store
                .record_pending_push(tab, "github.com/o/r", branch, "s", now, "", None)
                .unwrap();
            let row = store
                .list_pending_prs()
                .unwrap()
                .into_iter()
                .find(|r| r.tab_id == tab && r.branch == branch)
                .unwrap();
            assert!(store
                .update_pending_pr_lookup(
                    &row,
                    &crate::store::PrLookup {
                        number,
                        state: state.into(),
                        ..Default::default()
                    },
                    now,
                    "",
                    None,
                )
                .unwrap());
        };
        let own = store.list_pending_prs().unwrap();
        assert_eq!(own.len(), 1);
        assert!(store
            .update_pending_pr_lookup(
                &own[0],
                &crate::store::PrLookup {
                    number: 7,
                    state: "MERGED".into(),
                    title: "own work".into(),
                    ..Default::default()
                },
                now,
                "",
                None,
            )
            .unwrap());
        resolve("tb-busy", "feat-busy", 8, "MERGED");
        resolve("tb-mixed", "feat-a", 9, "MERGED");
        resolve("tb-mixed", "feat-b", 10, "OPEN");
        let mut pending_forest = LiveTerminalForest::default();
        pending_forest.rebuild(
            &snap,
            &store.list_threads().unwrap(),
            &BTreeMap::new(),
            &BTreeMap::new(),
            now,
        );
        let forest = tokio::sync::RwLock::new(pending_forest);

        let eval = || {
            evaluate_deadlines_with_ctx(
                &store,
                &core_client,
                &events,
                "core-test",
                dir.path(),
                &tab_locks,
                &forest,
                None,
            )
        };
        let pending_of = |tab: &str| {
            store
                .list_pending_prs()
                .unwrap()
                .into_iter()
                .filter(|r| r.tab_id == tab && !r.is_consumed())
                .count()
        };
        eval().await;
        assert!(!store.get_thread("tb-own").unwrap().unwrap().settled);
        assert_eq!(
            pending_of("tb-own"),
            1,
            "pending child failure defers PR settlement"
        );
        assert!(forest.write().await.clear_recent_failed("tb-own"));
        eval().await;

        assert!(!store.get_thread("tb-guess").unwrap().unwrap().settled);
        let own_t = store.get_thread("tb-own").unwrap().unwrap();
        assert!(own_t.settled);
        assert_eq!(own_t.settled_reason.as_deref(), Some("pr_merged"));
        assert_eq!(
            pending_of("tb-own"),
            0,
            "settling consumes the pending list"
        );
        // The consumed PR stays on the thread record, so the settled row still shows what it shipped.
        let own_prs = store
            .get_thread("tb-own")
            .unwrap()
            .unwrap()
            .tracked_prs
            .unwrap();
        assert_eq!(own_prs.len(), 1);
        assert_eq!(
            (
                own_prs[0].number,
                own_prs[0].state.as_deref(),
                own_prs[0].title.as_str()
            ),
            (Some(7), Some("MERGED"), "own work")
        );
        assert!(!store.get_thread("tb-busy").unwrap().unwrap().settled);
        assert_eq!(pending_of("tb-busy"), 1, "busy thread keeps its list");
        assert!(!store.get_thread("tb-mixed").unwrap().unwrap().settled);
        assert_eq!(pending_of("tb-mixed"), 2);

        // User unsettles: nothing re-settles it on later ticks.
        store.upsert_thread(&active("tb-own")).unwrap();
        eval().await;
        assert!(!store.get_thread("tb-own").unwrap().unwrap().settled);

        // The busy thread settles on the first tick after it goes idle.
        mock.state
            .lock()
            .unwrap()
            .terminals
            .get_mut("t-busy")
            .unwrap()["status"] = json!("idle");
        core_client.refresh_all().await.unwrap();
        eval().await;
        let busy_t = store.get_thread("tb-busy").unwrap().unwrap();
        assert!(busy_t.settled);
        assert_eq!(pending_of("tb-busy"), 0);
    }

    #[tokio::test]
    async fn keep_open_prs_guards_inactive_settle_with_merge_settle_off() {
        use crate::protocol::domain::ThreadRecord;

        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
        let mut patch = Map::new();
        patch.insert("unloadSettledWhenIdle".into(), Value::Bool(false));
        patch.insert("sidebarAutoSettleOnMerge".into(), Value::Bool(false));
        patch.insert(
            "sidebarAutoSettleKeepPullRequests".into(),
            Value::Bool(true),
        );
        patch.insert("sidebarAutoSettleAfterDays".into(), json!(1));
        store.update_settings_patch(&patch).expect("settings");

        let tab = |id: &str, term: &str| json!({ "id": id, "name": id, "root": { "id": format!("p-{id}"), "type": "block", "content": { "terminal": term } } });
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp/demo", "tabs": [
                tab("tb-open", "t-open"), tab("tb-plain", "t-plain"), tab("tb-done", "t-done")
            ] }] }),
            vec![
                json!({ "address": "t-open", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-plain", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-done", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let now = now_ms();
        let thread = |id: &str, last_activity_at: i64| ThreadRecord {
            id: id.into(),
            space_id: "sp1".into(),
            title: id.into(),
            title_source: "manual".into(),
            created_at: last_activity_at,
            updated_at: last_activity_at,
            last_activity_at,
            last_status: "idle".into(),
            dormant_pane_synced: true,
            ..Default::default()
        };
        let two_days_ago = now - 2 * 86_400_000;
        store
            .upsert_thread(&thread("tb-open", two_days_ago))
            .unwrap();
        store
            .upsert_thread(&thread("tb-plain", two_days_ago))
            .unwrap();
        store.upsert_thread(&thread("tb-done", now)).unwrap();
        for (tab, number, state) in [("tb-open", 1, "OPEN"), ("tb-done", 2, "MERGED")] {
            store
                .record_pending_push(tab, "github.com/o/r", "b", "s", now, "", None)
                .unwrap();
            let row = store
                .list_pending_prs()
                .unwrap()
                .into_iter()
                .find(|r| r.tab_id == tab)
                .unwrap();
            store
                .update_pending_pr_lookup(
                    &row,
                    &crate::store::PrLookup {
                        number,
                        state: state.into(),
                        ..Default::default()
                    },
                    now,
                    "",
                    None,
                )
                .unwrap();
        }

        evaluate_deadlines_with_ctx(
            &store,
            &core_client,
            &EventBus::new(32),
            "core-test",
            dir.path(),
            &TabLockRegistry::new(),
            &Default::default(),
            None,
        )
        .await;

        assert!(
            !store.get_thread("tb-open").unwrap().unwrap().settled,
            "an open tracked PR keeps an inactive thread even with merge settle off"
        );
        let plain = store.get_thread("tb-plain").unwrap().unwrap();
        assert!(plain.settled);
        assert_eq!(plain.settled_reason.as_deref(), Some("inactive"));
        assert!(
            !store.get_thread("tb-done").unwrap().unwrap().settled,
            "merge settle is off"
        );
    }

    #[test]
    fn pending_push_rows_require_thread_reset_after_finish_and_cascade() {
        use crate::protocol::domain::ThreadRecord;
        let store = Store::open_in_memory().unwrap();
        assert!(!store
            .record_pending_push("tb-x", "github.com/o/r", "b", "s1", 10, "", None)
            .unwrap());
        store
            .upsert_thread(&ThreadRecord {
                id: "tb-x".into(),
                title: "x".into(),
                last_status: "idle".into(),
                dormant_pane_synced: true,
                ..Default::default()
            })
            .unwrap();
        assert!(store
            .record_pending_push("tb-x", "github.com/o/r", "b", "s1", 10, "", None)
            .unwrap());
        assert!(store
            .record_pending_push("tb-x", "github.com/o/r", "b", "s2", 20, "", None)
            .unwrap());
        let rows = store.list_pending_prs().unwrap();
        assert_eq!(rows[0].shas, vec!["s1", "s2"]);
        assert_eq!((rows[0].first_pushed_at, rows[0].last_pushed_at), (10, 20));

        let merged_1 = crate::store::PrLookup {
            number: 1,
            state: "MERGED".into(),
            ..Default::default()
        };
        // Lookup that raced with a newer push is discarded.
        let mut stale = rows[0].clone();
        stale.last_pushed_at = 10;
        assert!(!store
            .update_pending_pr_lookup(&stale, &merged_1, 30, "", None)
            .unwrap());
        assert!(store
            .update_pending_pr_lookup(&rows[0], &merged_1, 30, "", None)
            .unwrap());

        // Pushing again after the PR finished starts a new tracking cycle.
        store
            .record_pending_push("tb-x", "github.com/o/r", "b", "s3", 40, "", None)
            .unwrap();
        let rows = store.list_pending_prs().unwrap();
        assert_eq!(rows[0].shas, vec!["s3"]);
        assert_eq!(rows[0].pr_number, None);
        assert_eq!(rows[0].first_pushed_at, 40);

        // A fresh push survives clearing finished rows; deleting the thread drops everything.
        assert_eq!(
            store
                .consume_finished_pending_prs("tb-x", 0, "", None)
                .unwrap(),
            0
        );
        store.delete_thread("tb-x").unwrap();
        assert!(store.list_pending_prs().unwrap().is_empty());
    }

    #[tokio::test]
    async fn reflog_push_goes_to_the_worktree_tab_unless_the_hook_already_named_another() {
        use crate::protocol::domain::ThreadRecord;

        let dir = TempDir::new().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .env("GIT_AUTHOR_NAME", "QA")
                .env("GIT_AUTHOR_EMAIL", "qa@example.com")
                .env("GIT_COMMITTER_NAME", "QA")
                .env("GIT_COMMITTER_EMAIL", "qa@example.com")
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q", "-b", "feat"]);
        git(&[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "x",
        ]);
        let sha = git(&["rev-parse", "HEAD"]);
        let repo_dir = repo.to_string_lossy().to_string();
        let elsewhere = dir.path().join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();

        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
        let tab = |id: &str, term: &str| json!({ "id": id, "name": id, "root": { "id": format!("p-{id}"), "type": "block", "content": { "terminal": term } } });
        // A claim from moments before the push, as the hook stamps it while git is still pushing.
        let hook_label = json!({ "repo": "github.com/o/r", "branch": "feat", "sha": sha, "at": now_ms() - 2_000 })
            .to_string();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": repo_dir, "tabs": [
                tab("tb-wt", "t-wt"), tab("tb-hook", "t-hook")
            ] }] }),
            vec![
                json!({ "address": "t-wt", "status": "idle", "term_state": "live", "cwd": repo_dir }),
                json!({ "address": "t-hook", "status": "idle", "term_state": "live",
                        "cwd": elsewhere.to_string_lossy(), "labels": { "keep.push.1-1-0": hook_label } }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let now = now_ms();
        for id in ["tb-wt", "tb-hook"] {
            store
                .upsert_thread(&ThreadRecord {
                    id: id.into(),
                    space_id: "sp1".into(),
                    title: id.into(),
                    created_at: now - 60_000,
                    updated_at: now,
                    last_activity_at: now,
                    last_status: "idle".into(),
                    dormant_pane_synced: true,
                    ..Default::default()
                })
                .unwrap();
        }
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            EventBus::new(16),
            Arc::new(|| "core-local".into()),
        );
        let push = |branch: &str| ObservedPush {
            common_dir: repo.join(".git").to_string_lossy().to_string(),
            repo: "github.com/o/r".into(),
            branch: branch.into(),
            sha: sha.clone(),
            at: now,
            observed_at: now,
            owner: None,
            deferred: false,
        };
        let tab_locks = TabLockRegistry::new();

        // The hook's label for this push is still on tb-hook's terminal (not ingested yet): the lone tab in
        // the pushed worktree must not be credited as well.
        git_pr.requeue_observed_pushes(vec![push("feat")]);
        attribute_observed_pushes(&store, &core_client, &git_pr, &tab_locks, None, "").await;
        assert!(store.list_pending_prs().unwrap().is_empty());

        // Without a hook record, the push goes to the tab working in the worktree at the pushed commit.
        git_pr.requeue_observed_pushes(vec![push("feat-2")]);
        attribute_observed_pushes(&store, &core_client, &git_pr, &tab_locks, None, "").await;
        let rows = store.list_pending_prs().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].tab_id.as_str(), rows[0].branch.as_str()),
            ("tb-wt", "feat-2")
        );

        // A slow push: the hook's saved claim for tb-hook is older than the claim window. The lone tab at the
        // pushed commit still does not take it without a push command or busy agent of its own.
        store
            .record_pending_push(
                "tb-hook",
                "github.com/o/r",
                "feat-3",
                &sha,
                now - 10 * 60_000,
                "",
                None,
            )
            .unwrap();
        git_pr.requeue_observed_pushes(vec![push("feat-3")]);
        attribute_observed_pushes(&store, &core_client, &git_pr, &tab_locks, None, "").await;
        let tabs: Vec<String> = store
            .list_pending_prs()
            .unwrap()
            .into_iter()
            .filter(|r| r.branch == "feat-3")
            .map(|r| r.tab_id)
            .collect();
        assert_eq!(tabs, vec!["tb-hook".to_string()]);
    }

    #[tokio::test]
    async fn snooze_expired_publishes_live_updated_and_noop_cycle_publishes_none() {
        use crate::protocol::domain::ThreadRecord;

        let dir = TempDir::new().unwrap();
        let repo_dir = dir.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::new();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo_dir.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-snz-live",
                        "name": "Live Snoozed",
                        "settled": false,
                        "root": { "id": "p-live", "type": "block", "content": { "terminal": "t-live" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-live",
                "status": "idle",
                "state": "live",
                "cwd": repo_dir.to_string_lossy(),
            })],
        );
        core_client.refresh_all().await.unwrap();

        let now = now_ms();
        store
            .upsert_thread(&ThreadRecord {
                id: "tb-snz-live".into(),
                space_id: "sp1".into(),
                title: "Live Snoozed".into(),
                created_at: now - 10_000,
                updated_at: now - 5_000,
                last_activity_at: now - 5_000,
                snoozed_at: Some(now - 5_000),
                snoozed_until: Some(now - 100),
                woke_from_snooze: false,
                ..Default::default()
            })
            .unwrap();

        let forest = tokio::sync::RwLock::new(LiveTerminalForest::default());
        let mut last_views = BTreeMap::new();
        let mut rx = events.subscribe();

        evaluate_deadlines_inner(
            &store,
            &core_client,
            &events,
            "core-test",
            dir.path(),
            &tab_locks,
            &forest,
            None,
            None,
            Some(&mut last_views),
        )
        .await;

        let mut woke_views = Vec::new();
        while let Ok(env) = rx.try_recv() {
            if let DomainEvent::LiveUpdated { ref threads, .. } = env.event {
                woke_views.push(threads.clone());
            }
        }
        assert_eq!(
            woke_views.len(),
            1,
            "SnoozeExpired must publish LiveUpdated"
        );
        let v = woke_views[0]
            .get("tb-snz-live")
            .expect("view for tb-snz-live");
        assert_eq!(v.effective_shelf, "active");
        assert_eq!(v.attention_reason.as_deref(), Some("woke"));
        assert_eq!(last_views.get("tb-snz-live"), Some(v));

        // Second cycle with no deadline mutations must emit 0 LiveUpdated events.
        evaluate_deadlines_inner(
            &store,
            &core_client,
            &events,
            "core-test",
            dir.path(),
            &tab_locks,
            &forest,
            None,
            None,
            Some(&mut last_views),
        )
        .await;
        let mut noop_live = 0usize;
        while let Ok(env) = rx.try_recv() {
            if matches!(env.event, DomainEvent::LiveUpdated { .. }) {
                noop_live += 1;
            }
        }
        assert_eq!(
            noop_live, 0,
            "no-op deadline cycle must not emit LiveUpdated"
        );
    }

    #[tokio::test]
    async fn run_storage_cleanup_handles_already_deleted_worktree_dirs() {
        use crate::protocol::domain::{GitInfoRecord, ThreadRecord, ThreadSnapshot};

        let dir = tempfile::tempdir().unwrap();
        let gone_wt_del = dir.path().join("gone-wt-del");
        let gone_wt_arch = dir.path().join("gone-wt-arch");
        let gone_wt_only = dir.path().join("gone-wt-only");
        // Intentionally never created on disk (simulates externally removed worktrees).

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": dir.path().to_string_lossy(),
                    "tabs": [
                        {
                            "id": "tb-del",
                            "name": "Deleted WT Delete",
                            "root": { "id": "p1", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-del" } } }
                        },
                        {
                            "id": "tb-arch",
                            "name": "Deleted WT Archive",
                            "root": { "id": "p2", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-arch" } } }
                        },
                        {
                            "id": "tb-only",
                            "name": "Deleted WT Only",
                            "root": { "id": "p3", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-only" } } }
                        }
                    ]
                }]
            }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::default();
        let now = now_ms();
        let old_ts = now - 5 * 86_400_000;

        for (tid, wt_path) in [
            ("tb-del", &gone_wt_del),
            ("tb-arch", &gone_wt_arch),
            ("tb-only", &gone_wt_only),
        ] {
            let wt_str = wt_path.to_string_lossy().into_owned();
            store
                .upsert_thread(&ThreadRecord {
                    id: tid.into(),
                    space_id: "sp1".into(),
                    title: tid.into(),
                    settled: true,
                    settled_at: Some(old_ts),
                    unloaded: true,
                    unloaded_at: Some(old_ts),
                    created_at: old_ts,
                    updated_at: old_ts,
                    last_activity_at: old_ts,
                    snapshot: Some(ThreadSnapshot {
                        tab_id: tid.into(),
                        agent: "claude".into(),
                        cwd: wt_str.clone(),
                        ..Default::default()
                    }),
                    ..Default::default()
                })
                .unwrap();
            store
                .upsert_git_cache_if_changed_with_bus(
                    "core-test",
                    &GitInfoRecord {
                        cwd: wt_str.clone(),
                        checked_at: now,
                        is_git: true,
                        is_worktree: true,
                        root: wt_str,
                        common_dir: Some(
                            dir.path().join("main/.git").to_string_lossy().into_owned(),
                        ),
                        ..Default::default()
                    },
                    None,
                )
                .unwrap();
        }

        let rule_settings = |action: &str| {
            let mut m = serde_json::Map::new();
            m.insert(
                "worktreeCleanup".into(),
                json!({
                    "mode": "custom",
                    "worktreeSettledAfterDays": 1,
                    "worktreeKeepWhen": "uncommitted-changes"
                }),
            );
            m.insert("settledThreadCleanupAction".into(), json!(action));
            m
        };

        // 1. worktree_only safely skips when worktree directory is already gone.
        store
            .update_settings_patch(&rule_settings("worktree_only"))
            .unwrap();
        let res_only = run_storage_cleanup(
            &store,
            &core_client,
            &events,
            "core-test",
            &tab_locks,
            false,
        )
        .await;
        assert_eq!(res_only["lastRun"]["counts"]["removed"], json!(0));
        assert!(store.get_thread("tb-only").unwrap().is_some());

        // 2. archive_thread archives tb-arch instead of getting stuck on missing worktree dir.
        store
            .update_settings_patch(&rule_settings("archive_thread"))
            .unwrap();
        let res_arch = run_storage_cleanup(
            &store,
            &core_client,
            &events,
            "core-test",
            &tab_locks,
            false,
        )
        .await;
        assert!(res_arch["lastRun"]["counts"]["removed"].as_i64().unwrap() >= 1);
        assert!(store
            .get_thread("tb-arch")
            .unwrap()
            .unwrap()
            .archived_at
            .is_some());

        // 3. delete_thread deletes tb-del even though its worktree directory was already gone.
        store
            .update_settings_patch(&rule_settings("delete_thread"))
            .unwrap();
        let res_del = run_storage_cleanup(
            &store,
            &core_client,
            &events,
            "core-test",
            &tab_locks,
            false,
        )
        .await;
        assert!(res_del["lastRun"]["counts"]["removed"].as_i64().unwrap() >= 1);
        assert!(store.get_thread("tb-del").unwrap().is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_storage_cleanup_preserves_thread_when_workspace_inaccessible() {
        use crate::protocol::domain::{GitInfoRecord, ThreadRecord, ThreadSnapshot};
        use std::os::unix::fs::PermissionsExt;

        struct RestorePerms(PathBuf, u32);
        impl Drop for RestorePerms {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let parent_dir = dir.path().join("locked-parent");
        let wt_dir = parent_dir.join("dirty-wt");
        std::fs::create_dir_all(&wt_dir).unwrap();
        std::fs::write(wt_dir.join("uncommitted.txt"), "keep me\n").unwrap();

        let _restore = RestorePerms(parent_dir.clone(), 0o755);
        std::fs::set_permissions(&parent_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        if !matches!(
            tokio::fs::try_exists(&wt_dir).await,
            Err(ref e) if e.kind() == std::io::ErrorKind::PermissionDenied
        ) {
            // Root / CAP_DAC_OVERRIDE bypasses 0o000; skip cleanly when OS allows stat anyway.
            return;
        }

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": dir.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb-locked",
                        "name": "Locked WT",
                        "root": { "id": "p1", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb-locked" } } }
                    }]
                }]
            }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(32);
        let tab_locks = TabLockRegistry::default();
        let now = now_ms();
        let old_ts = now - 5 * 86_400_000;
        let wt_str = wt_dir.to_string_lossy().into_owned();
        store
            .upsert_thread(&ThreadRecord {
                id: "tb-locked".into(),
                space_id: "sp1".into(),
                title: "Locked WT".into(),
                settled: true,
                settled_at: Some(old_ts),
                unloaded: true,
                unloaded_at: Some(old_ts),
                created_at: old_ts,
                updated_at: old_ts,
                last_activity_at: old_ts,
                snapshot: Some(ThreadSnapshot {
                    tab_id: "tb-locked".into(),
                    agent: "claude".into(),
                    cwd: wt_str.clone(),
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_git_cache_if_changed_with_bus(
                "core-test",
                &GitInfoRecord {
                    cwd: wt_str.clone(),
                    checked_at: now,
                    is_git: true,
                    is_worktree: true,
                    root: wt_str,
                    common_dir: Some(dir.path().join("main/.git").to_string_lossy().into_owned()),
                    dirty: true,
                    ..Default::default()
                },
                None,
            )
            .unwrap();

        let mut settings = serde_json::Map::new();
        settings.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "custom",
                "worktreeSettledAfterDays": 1,
                "worktreeKeepWhen": "uncommitted-changes"
            }),
        );
        settings.insert("settledThreadCleanupAction".into(), json!("delete_thread"));
        store.update_settings_patch(&settings).unwrap();

        let res = run_storage_cleanup(
            &store,
            &core_client,
            &events,
            "core-test",
            &tab_locks,
            false,
        )
        .await;
        assert_eq!(res["lastRun"]["counts"]["removed"], json!(0));
        assert!(
            res["lastRun"]["counts"]["kept"].as_i64().unwrap() >= 1,
            "inaccessible worktree must be kept: {res}"
        );
        let entry = res["lastRun"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["tabId"] == "tb-locked")
            .unwrap();
        assert_eq!(entry["outcome"], json!("kept"));
        assert_eq!(entry["reason"], json!("workspace-inaccessible"));
        assert!(
            store.get_thread("tb-locked").unwrap().is_some(),
            "thread must not be deleted when workspace accessibility cannot be verified"
        );
    }

    fn init_clean_git_repo_for_scheduler_test(repo_dir: &Path) {
        fs::create_dir_all(repo_dir).unwrap();
        let run_git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(repo_dir)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.email", "test@example.com"]);
        run_git(&["config", "user.name", "Test User"]);
        fs::write(repo_dir.join("README.md"), "init\n").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--no-gpg-sign",
            "-q",
            "-m",
            "initial commit",
        ]);
    }

    struct ShutdownOnDrop(watch::Sender<bool>);
    impl Drop for ShutdownOnDrop {
        fn drop(&mut self) {
            let _ = self.0.send(true);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn spawn_background_loop_core_event_burst_does_not_starve_git_poll() {
        let dir = TempDir::new().unwrap();
        let base_dir = PathBuf::from(crate::domain::path::clean_display_path(
            &fs::canonicalize(dir.path()).unwrap(),
        ));
        let repo_dir = base_dir.join("repo-core-starve");
        init_clean_git_repo_for_scheduler_test(&repo_dir);
        let repo_str = crate::domain::path::clean_display_path(&repo_dir);
        let cache_key = format!("local::{}", repo_str);

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-starve-1",
                    "name": "repo-core-starve",
                    "folder": repo_str,
                    "tabs": [{
                        "id": "tb-starve-1",
                        "name": "Starve Test",
                        "root": { "id": "p-starve-1", "type": "block", "content": { "terminal": "t-starve-1" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-starve-1",
                "status": "idle",
                "state": "live",
                "cwd": repo_str,
            })],
        );
        core_client.refresh_all().await.unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut settings = Map::new();
        settings.insert("prPollSeconds".into(), json!(60));
        store.update_settings_patch(&settings).unwrap();

        let events = EventBus::new(64);
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-test".into()),
        ));
        let tab_locks = Arc::new(TabLockRegistry::default());
        let wake_notify = Arc::new(Notify::new());
        let forest = Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default()));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx);

        let loop_started_ms = now_ms();
        spawn_background_loop(
            Arc::clone(&store),
            Arc::clone(&core_client),
            Arc::clone(&git_pr),
            events,
            Arc::new(|| "core-test".into()),
            dir.path().to_path_buf(),
            tab_locks,
            wake_notify,
            forest,
            shutdown_rx,
        );

        let initial_checked_at = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let cache = store.list_git_cache().unwrap();
                if let Some(rec) = cache.get(&cache_key).filter(|g| g.is_git).cloned() {
                    assert!(!rec.dirty, "initial repo state must be clean");
                    assert_eq!(
                        cache.len(),
                        1,
                        "normalized repo path must produce a single git_cache entry"
                    );
                    return rec.checked_at;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("initial git_cache entry populated");

        // Make repo dirty; passive 15s git cache TTL will NOT pick this up unless force_git fires.
        fs::write(repo_dir.join("dirty.txt"), "uncommitted change\n").unwrap();

        // Healthy control (QA-C6-3): while prPollSeconds=60 has not elapsed, core_event traffic must not force git poll.
        let mut ticker = tokio::time::interval(Duration::from_millis(75));
        let control_start = tokio::time::Instant::now();
        while control_start.elapsed() < Duration::from_millis(1500) {
            ticker.tick().await;
            core_client
                .label_terminal("t-starve-1", BTreeMap::new())
                .await
                .unwrap();
        }
        let control_rec = store
            .list_git_cache()
            .unwrap()
            .get(&cache_key)
            .cloned()
            .unwrap();
        assert!(
            !control_rec.dirty && control_rec.checked_at == initial_checked_at,
            "QA-C6-3 control: git poll must not force before prPollSeconds=60 elapses (since_spawn_ms={})",
            now_ms() - loop_started_ms
        );

        // Lower prPollSeconds to 5s and continue pumping core_event faster than min_sleep_ms so timeout cannot win.
        let mut lowered = Map::new();
        lowered.insert("prPollSeconds".into(), json!(5));
        store.update_settings_patch(&lowered).unwrap();

        let poll_start = tokio::time::Instant::now();
        let mut observed_poll_at = None;
        while poll_start.elapsed() < Duration::from_secs(6) {
            ticker.tick().await;
            core_client
                .label_terminal("t-starve-1", BTreeMap::new())
                .await
                .unwrap();

            let rec = store
                .list_git_cache()
                .unwrap()
                .get(&cache_key)
                .cloned()
                .unwrap();
            if rec.dirty && rec.checked_at > initial_checked_at {
                observed_poll_at = Some(rec.checked_at);
                break;
            }
        }

        let polled_checked_at = observed_poll_at.expect(
            "QA-C6-1: continuous core_event traffic must not starve periodic force_git poll past 5s",
        );

        // Confirm last_pr_poll_ms advanced so subsequent core_event bursts do not spin force_git.
        for _ in 0..8 {
            ticker.tick().await;
            core_client
                .label_terminal("t-starve-1", BTreeMap::new())
                .await
                .unwrap();
        }
        let rec_after = store
            .list_git_cache()
            .unwrap()
            .get(&cache_key)
            .cloned()
            .unwrap();
        assert_eq!(
            rec_after.checked_at, polled_checked_at,
            "last_pr_poll_ms must advance after forced poll so next interval is respected"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn spawn_background_loop_wake_and_git_push_honor_lowered_pr_poll_seconds() {
        let dir = TempDir::new().unwrap();
        let base_dir = PathBuf::from(crate::domain::path::clean_display_path(
            &fs::canonicalize(dir.path()).unwrap(),
        ));
        let repo_dir = base_dir.join("repo-wake-starve");
        init_clean_git_repo_for_scheduler_test(&repo_dir);
        let repo_str = crate::domain::path::clean_display_path(&repo_dir);
        let cache_key = format!("local::{}", repo_str);

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-wake-1",
                    "name": "repo-wake-starve",
                    "folder": repo_str,
                    "tabs": [{
                        "id": "tb-wake-1",
                        "name": "Wake Starve Test",
                        "root": { "id": "p-wake-1", "type": "block", "content": { "terminal": "t-wake-1" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-wake-1",
                "status": "idle",
                "state": "live",
                "cwd": repo_str,
            })],
        );
        core_client.refresh_all().await.unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut initial_settings = Map::new();
        initial_settings.insert("prPollSeconds".into(), json!(60));
        store.update_settings_patch(&initial_settings).unwrap();

        let events = EventBus::new(64);
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-test".into()),
        ));
        let tab_locks = Arc::new(TabLockRegistry::default());
        let wake_notify = Arc::new(Notify::new());
        let forest = Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default()));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx);

        spawn_background_loop(
            Arc::clone(&store),
            Arc::clone(&core_client),
            Arc::clone(&git_pr),
            events,
            Arc::new(|| "core-test".into()),
            dir.path().to_path_buf(),
            tab_locks,
            Arc::clone(&wake_notify),
            forest,
            shutdown_rx,
        );

        let initial_checked_at = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let cache = store.list_git_cache().unwrap();
                if let Some(rec) = cache.get(&cache_key).filter(|g| g.is_git).cloned() {
                    assert!(!rec.dirty, "initial repo state must be clean");
                    assert_eq!(
                        cache.len(),
                        1,
                        "normalized repo path must produce a single git_cache entry"
                    );
                    return rec.checked_at;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("initial git_cache entry populated");

        fs::write(repo_dir.join("dirty.txt"), "uncommitted change\n").unwrap();

        // Pump wake_notify + git_push while prPollSeconds=60 has not elapsed.
        let mut warmup_ticker = tokio::time::interval(Duration::from_millis(250));
        let start = tokio::time::Instant::now();
        let mut step = 0usize;
        while start.elapsed() < Duration::from_millis(5150) {
            warmup_ticker.tick().await;
            if step.is_multiple_of(2) {
                wake_notify.notify_one();
            } else {
                git_pr.push_notify.notify_one();
            }
            step += 1;
        }
        let before_lower = store
            .list_git_cache()
            .unwrap()
            .get(&cache_key)
            .cloned()
            .unwrap();
        assert!(
            !before_lower.dirty && before_lower.checked_at == initial_checked_at,
            "QA-C6-3 control: must not force git poll while prPollSeconds=60 has not elapsed"
        );

        // Dynamically lower prPollSeconds to 5s (which is already elapsed) while pumping wake_notify + git_push
        // faster than min_sleep_ms so timeout cannot win.
        let mut lowered = Map::new();
        lowered.insert("prPollSeconds".into(), json!(5));
        store.update_settings_patch(&lowered).unwrap();

        let mut ticker = tokio::time::interval(Duration::from_millis(75));
        let lower_start = tokio::time::Instant::now();
        let mut polled_checked_at = None;
        while lower_start.elapsed() < Duration::from_secs(2) {
            ticker.tick().await;
            if step.is_multiple_of(2) {
                wake_notify.notify_one();
            } else {
                git_pr.push_notify.notify_one();
            }
            step += 1;
            let rec = store
                .list_git_cache()
                .unwrap()
                .get(&cache_key)
                .cloned()
                .unwrap();
            if rec.dirty && rec.checked_at > initial_checked_at {
                polled_checked_at = Some(rec.checked_at);
                break;
            }
        }

        let polled_checked_at = polled_checked_at.expect(
            "QA-C6-2/C6-4: wake_notify/git_push bursts must trigger force_git once lowered prPollSeconds has elapsed",
        );

        for _ in 0..8 {
            ticker.tick().await;
            wake_notify.notify_one();
        }
        let rec_after = store
            .list_git_cache()
            .unwrap()
            .get(&cache_key)
            .cloned()
            .unwrap();
        assert_eq!(
            rec_after.checked_at, polled_checked_at,
            "last_pr_poll_ms must advance after forced poll under wake_notify bursts"
        );
    }

    #[test]
    fn should_force_git_poll_respects_has_local_git_and_deadline() {
        let last_poll = 10_000;
        let poll_ms = 5_000;

        // Startup: now == last_pr_poll_ms -> false.
        assert!(!should_force_git_poll(true, last_poll, last_poll, poll_ms));
        // Before deadline -> false.
        assert!(!should_force_git_poll(
            true,
            last_poll + poll_ms - 1,
            last_poll,
            poll_ms
        ));
        // At exact deadline -> true.
        assert!(should_force_git_poll(
            true,
            last_poll + poll_ms,
            last_poll,
            poll_ms
        ));
        // Past deadline -> true.
        assert!(should_force_git_poll(
            true,
            last_poll + 60_000,
            last_poll,
            poll_ms
        ));
        // Healthy control: no local git repo -> always false.
        assert!(!should_force_git_poll(
            false,
            last_poll + 60_000,
            last_poll,
            poll_ms
        ));
        // Clock skew backward -> false rather than underflow.
        assert!(!should_force_git_poll(
            true,
            last_poll - 500,
            last_poll,
            poll_ms
        ));
        // Dynamic lowering of prPollSeconds (60s -> 5s) honors new deadline immediately.
        let now = last_poll + 6_000;
        assert!(!should_force_git_poll(true, now, last_poll, 60_000));
        assert!(should_force_git_poll(true, now, last_poll, 5_000));
    }

    #[test]
    fn update_past_due_backoff_resets_when_pr_poll_deadline_advances() {
        let mut consecutive = 0u32;
        let past_due = Some(10_000);
        assert_eq!(
            update_past_due_backoff(&mut consecutive, past_due, 10_500),
            100
        );
        assert_eq!(consecutive, 1);
        assert_eq!(
            update_past_due_backoff(&mut consecutive, past_due, 10_600),
            250
        );
        assert_eq!(consecutive, 2);
        assert_eq!(
            update_past_due_backoff(&mut consecutive, past_due, 10_850),
            250
        );
        assert_eq!(consecutive, 3);
        assert_eq!(
            update_past_due_backoff(&mut consecutive, past_due, 11_100),
            500
        );
        assert_eq!(consecutive, 4);

        // Once force_git catches up and advances pr_due_at into the future, consecutive resets to 0.
        let caught_up_due = Some(16_100);
        assert_eq!(
            update_past_due_backoff(&mut consecutive, caught_up_due, 11_100),
            5_000
        );
        assert_eq!(consecutive, 0);
    }

    #[tokio::test]
    async fn spawn_background_loop_non_git_workspace_does_not_force_poll() {
        let dir = TempDir::new().unwrap();
        let base_dir = PathBuf::from(crate::domain::path::clean_display_path(
            &fs::canonicalize(dir.path()).unwrap(),
        ));
        let plain_dir = base_dir.join("plain-workspace");
        fs::create_dir_all(&plain_dir).unwrap();
        let plain_str = crate::domain::path::clean_display_path(&plain_dir);

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-plain-1",
                    "name": "plain-workspace",
                    "folder": plain_str,
                    "tabs": [{
                        "id": "tb-plain-1",
                        "name": "Plain Test",
                        "root": { "id": "p-plain-1", "type": "block", "content": { "terminal": "t-plain-1" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-plain-1",
                "status": "idle",
                "state": "live",
                "cwd": plain_str,
            })],
        );
        core_client.refresh_all().await.unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut settings = Map::new();
        settings.insert("prPollSeconds".into(), json!(5));
        store.update_settings_patch(&settings).unwrap();

        let events = EventBus::new(32);
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-test".into()),
        ));
        let tab_locks = Arc::new(TabLockRegistry::default());
        let wake_notify = Arc::new(Notify::new());
        let forest = Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default()));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx);

        spawn_background_loop(
            Arc::clone(&store),
            Arc::clone(&core_client),
            Arc::clone(&git_pr),
            events,
            Arc::new(|| "core-test".into()),
            dir.path().to_path_buf(),
            tab_locks,
            wake_notify,
            forest,
            shutdown_rx,
        );

        let initial_checked_at = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if let Some(rec) = store.list_git_cache().unwrap().values().next().cloned() {
                    assert!(!rec.is_git, "plain folder must be cached with is_git=false");
                    return rec.checked_at;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("initial non-git entry cached");

        assert!(!store.has_any_git_repo().unwrap());

        // Pump core_event traffic past 5s prPollSeconds; without any git repo, force_git stays false.
        let mut ticker = tokio::time::interval(Duration::from_millis(120));
        let start = tokio::time::Instant::now();
        while start.elapsed() < Duration::from_secs(6) {
            ticker.tick().await;
            core_client
                .label_terminal("t-plain-1", BTreeMap::new())
                .await
                .unwrap();
        }
        let rec_after = store
            .list_git_cache()
            .unwrap()
            .values()
            .next()
            .cloned()
            .unwrap();
        assert_eq!(
            rec_after.checked_at, initial_checked_at,
            "QA-C6-3 control: non-git workspace must not trigger forced git poll"
        );
    }

    #[tokio::test]
    async fn evaluate_deadlines_skips_past_due_and_archived_working_left_at() {
        let dir = TempDir::new().unwrap();
        let store = Store::open_in_memory().unwrap();
        let now = now_ms();

        // Past-due working_left_at on an archived thread and a live non-busy thread whose
        // reconcile already evaluated at `now`, plus a future working_left_at on tb-future.
        for (tid, archived_at, left_at) in [
            ("tb-arch", Some(now - 5_000), Some(now - 60_000)),
            ("tb-stale", None, Some(now - 60_000)),
            ("tb-future", None, Some(now + 3_000)),
        ] {
            store
                .upsert_thread(&ThreadRecord {
                    id: tid.into(),
                    space_id: "sp1".into(),
                    title: tid.into(),
                    last_status: "working".into(),
                    working_since: Some(now - 70_000),
                    working_left_at: left_at,
                    archived_at,
                    ..Default::default()
                })
                .unwrap();
        }

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": dir.path().to_string_lossy(),
                    "tabs": [
                        { "id": "tb-arch", "name": "A", "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } } },
                        { "id": "tb-stale", "name": "S", "root": { "id": "p2", "type": "block", "content": { "terminal": "t2" } } },
                        { "id": "tb-future", "name": "F", "root": { "id": "p3", "type": "block", "content": { "terminal": "t3" } } }
                    ]
                }]
            }),
            vec![
                json!({ "address": "t1", "status": "idle", "state": "live", "cwd": dir.path().to_string_lossy() }),
                json!({ "address": "t2", "status": "idle", "state": "live", "cwd": dir.path().to_string_lossy() }),
                json!({ "address": "t3", "status": "idle", "state": "live", "cwd": dir.path().to_string_lossy() }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        let snap = core_client.snapshot().await;
        let threads = store.list_threads().unwrap();
        let settings = store.get_settings_map().unwrap();
        let events = EventBus::new(16);
        let tab_locks = TabLockRegistry::default();
        let forest = tokio::sync::RwLock::new(LiveTerminalForest::default());

        let dl = evaluate_deadlines_with_ctx(
            &store,
            &core_client,
            &events,
            "core-test",
            dir.path(),
            &tab_locks,
            &forest,
            Some(DeadlineEvalCtx {
                snap,
                settings,
                threads,
                evaluated_at_ms: now,
            }),
        )
        .await;

        let next_dl = dl.expect("future working_left_at still schedules wakeup");
        assert!(
            next_dl >= now + 4_500,
            "stale/archived past-due working_left_at must not pin wake_at in the past: got {next_dl} vs now {now}"
        );
    }
}
