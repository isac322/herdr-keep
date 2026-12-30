use crate::coordinator::SessionCoordinator;
use crate::core_client::{CoreClient, CorePane, CoreSnapshot, CoreUpdate};
use crate::domain::path::{
    canonical_existing_path_for_compare, canonical_folder_key, canonical_worktree_key,
    is_managed_worktree_folder, normalize_folder,
};
use crate::domain::session::{
    SessionAggregate, SessionAutomationPolicy, SessionEvent, UnloadEligibility,
};
pub(crate) use crate::domain::settings::{
    any_cleanup_rule_active, main_repo_root_from_common_dir, normalized_global_cleanup_rule,
    resolve_project_cleanup_rule, rule_is_active,
};
use crate::domain::terminal_tree::{
    LiveTerminalForest, descendant_tabs_in_snapshot, has_live_descendants_in_snapshot,
};
use crate::protocol::domain::{DomainEvent, GitInfoRecord, SessionView};
use crate::store::{CachedTables, MutationPolicy, Store, WorktreeQuarantineRow, now_ms};
use crate::tab_locks::TabLockRegistry;
use crate::workers::commands::any_runs_command_now;
use crate::workers::git_cmd::run_git_async;
use crate::workers::git_pr::GitPrWorker;
use crate::workers::git_pr::PUSH_REFLOG_MAX_AGE_MS;
use crate::workers::pending_prs::{
    ObservedPush, PUSH_LABEL_PREFIX, PushRecord, PushTabCandidate, SettleCheckState,
    TabPendingSummary, parse_worktree_heads, pick_push_tab, summarize_pending,
};
use crate::workers::reconciler::{
    CompoundResumeSpec, ORPHAN_CLEANUP_BATCH_LIMIT, OrphanFlushOutcome, ReconcileState,
    delete_local_session_locked, flush_deferred_orphan_cleanups_batch, is_pane_busy,
    pane_runs_command, reconcile_local_with_coordinator, resume_local_session_locked,
    session_views_equal_ignoring_epoch, unload_idle_session_locked, unload_local_session_locked,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{Notify, watch};
use tokio::time::Duration;
use tracing::Instrument;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClosedWorktreeCandidate {
    pub tab_id: String,
    pub folder: String,
}

pub struct DeadlineEvalCtx {
    pub snap: Arc<CoreSnapshot>,
    pub settings: Map<String, Value>,
    pub tables: Arc<CachedTables>,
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
pub(crate) fn resolve_session_cwd(
    meta: &SessionAggregate,
    tab_panes: &[&CorePane],
    space_folder: &str,
) -> String {
    meta.snapshot()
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

pub(crate) fn resolve_session_workspace_root(
    thread_cwd: &str,
    gi: Option<&GitInfoRecord>,
) -> String {
    if let Some(g) = gi
        && g.is_git
        && !g.root.trim().is_empty()
    {
        return g.root.clone();
    }
    thread_cwd.to_string()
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
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    git_pr: &GitPrWorker,
) {
    let store = coordinator.store();
    let tab_locks = coordinator.tab_locks();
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
    let sessions = store.list_sessions().unwrap_or_default();
    let recorded = store.list_pending_prs().unwrap_or_default();
    // Per tab, its panes with a live terminal: (directory, busy since, push-command window). A pane without a
    // running terminal (dormant) cannot have pushed. A busy pane whose start the core did not report gives no
    // busy evidence: it cannot be shown to have been working when the push happened.
    type PaneEvidence = (String, Option<i64>, Option<(i64, i64)>);
    let mut tabs: Vec<(String, i64, Vec<PaneEvidence>)> = Vec::new();
    let mut managed_terms = Vec::new();
    for sp in snap.spaces.iter().filter(|sp| sp.machine.is_none()) {
        for tab in &sp.tabs {
            let Some(sess) = sessions.get(&tab.id) else {
                continue;
            };
            let mut panes = Vec::new();
            for p in snap.panes.iter().filter(|p| p.tab == tab.id) {
                let Some(addr) = p.terminal.as_deref() else {
                    continue;
                };
                managed_terms.push((tab.id.as_str(), addr));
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
                tabs.push((tab.id.clone(), sess.created_at(), panes));
            }
        }
    }
    // Hook labels a managed tab has yet to ingest; an unattached terminal's stale label never counts.
    let hook_claims: Vec<(&str, PushRecord)> = managed_terms
        .iter()
        .filter_map(|(tab, a)| Some((*tab, snap.terminals.get(*a)?)))
        .flat_map(|(tab, t)| t.labels.iter().map(move |(k, v)| (tab, k, v)))
        .filter(|(_, k, _)| k.starts_with(PUSH_LABEL_PREFIX))
        .filter_map(|(tab, _, v)| Some((tab, serde_json::from_str::<PushRecord>(v).ok()?)))
        .collect();
    let mut worktrees: BTreeMap<String, Option<Vec<(String, String)>>> = BTreeMap::new();
    let mut cwd_repos: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut retry = Vec::new();
    for mut push in pushes {
        // Named by the `pre-push` hook: a saved row or a label still waiting to be ingested, from around this push.
        // The reflog entry confirms that claim; the one nearest to the push wins, another may be a dry run or a
        // rejected push. An older claim (a rejected push) does not hide this one from another tab.
        let near =
            |at: i64| at >= push.at - HOOK_CLAIM_BEFORE_MS && at <= push.at + HOOK_CLAIM_AFTER_MS;
        let saved = recorded
            .iter()
            .filter(|r| r.repo == push.repo && r.branch == push.branch)
            .filter(|r| r.shas.contains(&push.sha) && near(r.last_pushed_at))
            .map(|r| {
                let open = r.confirmed_at == 0 && r.is_waiting();
                (r.last_pushed_at, open, r.tab_id.as_str())
            });
        let labelled = hook_claims
            .iter()
            .filter(|(_, r)| r.repo == push.repo && r.branch == push.branch)
            .filter(|(_, r)| r.sha == push.sha && near(r.at))
            .map(|(tab, r)| (r.at, true, *tab));
        if let Some((_, open, tab)) = saved
            .chain(labelled)
            .min_by_key(|(at, _, _)| (at - push.at).abs())
        {
            if !open {
                continue;
            }
            push.owner = Some(tab.to_string());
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
        match store.record_pending_push(&tab_id, &push.repo, &push.branch, &push.sha, push.at) {
            Ok(Some((agg, prs, _ev, ticket))) => {
                coordinator.publish_session_refresh(&agg, prs, ticket).await;
            }
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(error = %e, tab_id, "failed to record observed push");
            }
        }
    }
    git_pr.requeue_observed_pushes(retry);
}

static QUARANTINE_SEQ: AtomicU64 = AtomicU64::new(0);

fn find_matching_worktree_admin_dir(main_repo: &str, top_path: &str) -> Option<PathBuf> {
    let worktrees_admin = Path::new(main_repo).join(".git").join("worktrees");
    let entries = std::fs::read_dir(&worktrees_admin).ok()?;
    let target_norm = normalize_folder(top_path);
    let target_canon = canonical_worktree_key(top_path);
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
        let wt_canon = canonical_worktree_key(&wt_root);
        #[cfg(windows)]
        let matched = wt_norm.eq_ignore_ascii_case(&target_norm)
            || (!target_canon.is_empty() && wt_canon.eq_ignore_ascii_case(&target_canon));
        #[cfg(not(windows))]
        let matched =
            wt_norm == target_norm || (!target_canon.is_empty() && wt_canon == target_canon);
        if matched {
            return Some(ent_path);
        }
    }
    None
}

fn is_worktree_admin_locked(main_repo: &str, top_path: &str) -> bool {
    find_matching_worktree_admin_dir(main_repo, top_path)
        .is_some_and(|dir| dir.join("locked").exists())
}

fn prune_single_prunable_worktree_admin(main_repo: &str, top_path: &str) -> bool {
    if Path::new(top_path).exists() {
        return false;
    }
    find_matching_worktree_admin_dir(main_repo, top_path)
        .is_some_and(|ent_path| std::fs::remove_dir_all(ent_path).is_ok())
}

pub(crate) async fn worktree_lock_key_for_folder(
    folder: &str,
    tab_locks: &TabLockRegistry,
) -> Option<String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return None;
    }
    let canon = canonical_worktree_key(trimmed);
    if let Some(removing_root) = tab_locks.find_removing_worktree_root(&canon) {
        return Some(format!("wt::{removing_root}"));
    }
    if Path::new(trimmed).exists() {
        let (top_path, _) = resolve_worktree_top_and_main(trimmed).await.ok()?;
        let top_canon = canonical_worktree_key(&top_path);
        return Some(format!("wt::{top_canon}"));
    }
    Some(format!("wt::{canon}"))
}

pub(crate) async fn resolve_worktree_top_and_main(
    folder: &str,
) -> Result<(String, String), &'static str> {
    if folder.trim().is_empty() {
        return Err("empty-path");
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
        return Err("not-git");
    };

    let rev_stdout = String::from_utf8_lossy(&rev_out.stdout);
    let rev_lines: Vec<&str> = rev_stdout
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if rev_lines.len() != 2 {
        return Err("not-git");
    }
    let top_path = rev_lines[0].replace('\\', "/");
    let common_path = rev_lines[1].replace('\\', "/");
    let top_trimmed = top_path.trim_end_matches('/');
    let common_trimmed = common_path.trim_end_matches('/');
    let expected_main_git = format!("{}/.git", top_trimmed);
    #[cfg(windows)]
    let is_main = common_trimmed.eq_ignore_ascii_case(&expected_main_git);
    #[cfg(not(windows))]
    let is_main = common_trimmed == expected_main_git;
    if is_main {
        return Err("main-checkout");
    }
    let Some(main_repo) = common_trimmed
        .strip_suffix("/.git")
        .filter(|s| !s.is_empty())
        .or_else(|| (!common_trimmed.ends_with("/.git")).then_some(common_trimmed))
    else {
        return Err("not-git");
    };
    Ok((top_path, main_repo.to_string()))
}

fn path_in_worktree_root(candidate: &str, wt_root_cmp: &str) -> bool {
    let trimmed = candidate.trim();
    if trimmed.is_empty() || wt_root_cmp.is_empty() {
        return false;
    }
    let cmp = canonical_worktree_key(trimmed);
    let cmp = cmp.trim_end_matches('/');
    let root = wt_root_cmp.trim_end_matches('/');
    #[cfg(windows)]
    {
        let cmp_lc = cmp.to_ascii_lowercase();
        let root_lc = root.to_ascii_lowercase();
        cmp_lc == root_lc || cmp_lc.starts_with(&format!("{root_lc}/"))
    }
    #[cfg(not(windows))]
    {
        cmp == root || cmp.starts_with(&format!("{root}/"))
    }
}

pub(crate) fn is_worktree_in_use_by_other(
    wt_top_path: &str,
    excluded_tab_ids: &[&str],
    excluded_term_ids: &HashSet<String>,
    snap: &CoreSnapshot,
    sessions: &BTreeMap<String, SessionAggregate>,
) -> bool {
    let wt_root_cmp = canonical_worktree_key(wt_top_path);
    if wt_root_cmp.trim().is_empty() {
        return false;
    }

    let mut local_tab_ids: HashSet<&str> = HashSet::new();
    for sp in &snap.spaces {
        if sp.machine.is_some() {
            continue;
        }
        let mut has_other_tab = false;
        for tb in &sp.tabs {
            local_tab_ids.insert(tb.id.as_str());
            if !excluded_tab_ids.contains(&tb.id.as_str()) {
                has_other_tab = true;
            }
        }
        if has_other_tab && path_in_worktree_root(&sp.folder, &wt_root_cmp) {
            return true;
        }
    }

    for pane in &snap.panes {
        if excluded_tab_ids.contains(&pane.tab.as_str())
            || !local_tab_ids.contains(pane.tab.as_str())
        {
            continue;
        }
        if path_in_worktree_root(&pane.cwd, &wt_root_cmp) {
            return true;
        }
    }

    for (addr, term) in &snap.terminals {
        if addr.contains('/') || excluded_term_ids.contains(addr) || term.term_state == "finished" {
            continue;
        }
        if path_in_worktree_root(&term.cwd, &wt_root_cmp) {
            return true;
        }
    }

    for (tid, sess) in sessions {
        if excluded_tab_ids.contains(&tid.as_str()) {
            continue;
        }
        if path_in_worktree_root(sess.workspace_folder(), &wt_root_cmp) {
            return true;
        }
        if let Some(s) = sess.snapshot()
            && path_in_worktree_root(&s.cwd, &wt_root_cmp)
        {
            return true;
        }
    }

    false
}

/// Orders `worktreeKeepWhen` policies by how much local work they protect.
fn keep_when_strictness(keep_when: &str) -> u8 {
    match keep_when {
        "any-local-files" => 3,
        "uncommitted-changes" => 2,
        "tracked-changes" => 1,
        _ => 0,
    }
}

async fn check_worktree_clean(top_path: &str, keep_when: &str) -> Result<(), &'static str> {
    if !matches!(
        keep_when,
        "any-local-files" | "uncommitted-changes" | "tracked-changes"
    ) {
        return Ok(());
    }
    let status_args: &[&str] = if keep_when == "any-local-files" {
        // Include gitignored files (e.g. .env, local caches) only under the "any-local-files" policy;
        // "uncommitted-changes" intentionally excludes gitignored build artifacts (target/, node_modules/).
        &["status", "--porcelain", "-uall", "--ignored=matching"]
    } else {
        &["status", "--porcelain", "-uall"]
    };
    let Ok(st) = run_git_async(
        Some(Path::new(top_path)),
        status_args,
        Duration::from_secs(5),
    )
    .await
    else {
        // Fail-closed: if git status fails or times out, never delete a potentially dirty worktree.
        return Err("status-error");
    };
    let lines: Vec<String> = String::from_utf8_lossy(&st.stdout)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(str::to_string)
        .collect();
    if (keep_when == "any-local-files" || keep_when == "uncommitted-changes") && !lines.is_empty() {
        return Err("dirty-kept");
    }
    if keep_when == "tracked-changes" && lines.iter().any(|l| !l.starts_with("?? ")) {
        return Err("tracked-dirty-kept");
    }
    Ok(())
}

#[cfg(test)]
async fn remove_worktree_dir(main_repo: &str, top_path: &str) -> (bool, &'static str) {
    #[cfg(not(windows))]
    {
        if run_git_async(
            Some(Path::new(main_repo)),
            &["worktree", "remove", "--force", "--", top_path],
            Duration::from_secs(10),
        )
        .await
        .is_ok()
        {
            return (true, "removed");
        }
        if prune_single_prunable_worktree_admin(main_repo, top_path) {
            return (true, "pruned");
        }
        (false, "git-error")
    }
    #[cfg(windows)]
    {
        for attempt in 0..5 {
            if run_git_async(
                Some(Path::new(main_repo)),
                &["worktree", "remove", "--force", "--", top_path],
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
        if prune_single_prunable_worktree_admin(main_repo, top_path) {
            return (true, "pruned");
        }
        (false, "git-error")
    }
}

#[cfg(test)]
pub(crate) async fn maybe_remove_worktree(folder: &str, keep_when: &str) -> (bool, &'static str) {
    let (top_path, main_repo) = match resolve_worktree_top_and_main(folder).await {
        Ok(v) => v,
        Err(reason) => return (false, reason),
    };
    if let Err(reason) = check_worktree_clean(&top_path, keep_when).await {
        return (false, reason);
    }
    remove_worktree_dir(&main_repo, &top_path).await
}

/// Whether the tab's own terminal is busy, runs a command or has live children, wherever those run.
fn is_tab_active(snap: &CoreSnapshot, tab_id: &str) -> bool {
    snap.panes.iter().any(|p| {
        p.tab == tab_id
            && (is_pane_busy(p, &snap.terminals) || pane_runs_command(p, &snap.terminals))
    }) || has_live_descendants_in_snapshot(snap, tab_id)
}

async fn verify_worktree_unused_now(
    store: &Store,
    core_client: &CoreClient,
    tab_locks: &TabLockRegistry,
    top_path: &str,
    excluded_tab_ids: &[&str],
    excluded_term_ids: &HashSet<String>,
) -> Result<(), &'static str> {
    let snap = core_client.snapshot().await;
    if !snap.connected {
        return Err("core-disconnected");
    }
    if !snap.doc_loaded || !snap.terminals_loaded {
        return Err("core-incomplete");
    }
    let Ok(sessions) = store.list_sessions() else {
        return Err("store-error");
    };
    let wt_canon = canonical_worktree_key(top_path);
    // Being excluded only means "does not count as another user": a tab still in the layout can start
    // working at any time before the removal is final.
    if tab_locks.is_worktree_leased(&wt_canon)
        || excluded_tab_ids.iter().any(|id| is_tab_active(&snap, id))
        || is_worktree_in_use_by_other(
            top_path,
            excluded_tab_ids,
            excluded_term_ids,
            &snap,
            &sessions,
        )
    {
        return Err("in-use-kept");
    }
    Ok(())
}

async fn remove_quarantined_dir(quarantine_path: &Path) -> bool {
    #[cfg(not(windows))]
    {
        tokio::fs::remove_dir_all(quarantine_path).await.is_ok()
    }
    #[cfg(windows)]
    {
        for attempt in 0..5 {
            if tokio::fs::remove_dir_all(quarantine_path).await.is_ok() {
                return true;
            }
            if attempt < 4 {
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }
        false
    }
}

async fn refresh_live_state_with_retry(core_client: &CoreClient) -> Result<(), &'static str> {
    for _ in 0..2 {
        if core_client.refresh_live_state_strict().await.is_ok() {
            return Ok(());
        }
    }
    Err("core-refresh-failed")
}

/// Recovery RAII guard ensuring cancelled/panicked tasks restore an intact `"quarantined"`
/// directory back to its original path, while never restoring after entering `"deleting"`.
struct QuarantineRollbackGuard<'a> {
    store: &'a Store,
    tab_locks: &'a TabLockRegistry,
    wt_lock_key: String,
    original_path: PathBuf,
    quarantine_path: PathBuf,
    quarantine_str: String,
    deleting: bool,
    disarmed: bool,
}

impl QuarantineRollbackGuard<'_> {
    fn enter_deleting_phase(&mut self) {
        self.deleting = true;
    }

    fn rollback_now(&mut self) {
        if self.deleting || self.disarmed {
            return;
        }
        self.disarmed = true;
        let restored_or_gone = if !self.quarantine_path.exists() {
            true
        } else if !self.original_path.exists() {
            std::fs::rename(&self.quarantine_path, &self.original_path).is_ok()
        } else {
            false
        };
        if restored_or_gone {
            let _ = self.store.delete_worktree_quarantine(&self.quarantine_str);
        }
        self.tab_locks.unmark_worktree_removing(&self.wt_lock_key);
    }

    fn commit_or_leave_deleting_row(&mut self) {
        self.disarmed = true;
        self.tab_locks.unmark_worktree_removing(&self.wt_lock_key);
    }
}

impl Drop for QuarantineRollbackGuard<'_> {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        if !self.deleting {
            let restored_or_gone = if !self.quarantine_path.exists() {
                true
            } else if !self.original_path.exists() {
                std::fs::rename(&self.quarantine_path, &self.original_path).is_ok()
            } else {
                false
            };
            if restored_or_gone {
                let _ = self.store.delete_worktree_quarantine(&self.quarantine_str);
            }
        }
        self.tab_locks.unmark_worktree_removing(&self.wt_lock_key);
    }
}

/// Recover or complete any worktree removals left mid-flight in `worktree_quarantines` across a crash/restart.
pub(crate) fn recover_interrupted_worktree_quarantines(store: &Store) {
    let Ok(rows) = store.list_worktree_quarantines() else {
        return;
    };
    for row in rows {
        let q = Path::new(&row.quarantine_path);
        let orig = Path::new(&row.original_path);
        if row.phase == "quarantined" {
            if !q.exists() {
                let _ = store.delete_worktree_quarantine(&row.quarantine_path);
            } else if !orig.exists() && std::fs::rename(q, orig).is_ok() {
                let _ = store.delete_worktree_quarantine(&row.quarantine_path);
                tracing::info!(
                    original = %row.original_path,
                    "restored interrupted quarantined worktree on startup"
                );
            }
        } else if row.phase == "deleting" {
            if q.exists() {
                let _ = std::fs::remove_dir_all(q);
            }
            if !q.exists() {
                let _ = prune_single_prunable_worktree_admin(&row.main_repo, &row.original_path);
                let _ = store.delete_worktree_quarantine(&row.quarantine_path);
                tracing::info!(
                    original = %row.original_path,
                    "finished deleting interrupted worktree quarantine on startup"
                );
            } else {
                tracing::warn!(
                    original = %row.original_path,
                    quarantine = %row.quarantine_path,
                    "interrupted worktree deletion still incomplete on startup; keeping quarantine state"
                );
            }
        }
    }
}

/// Remove a linked worktree using a WAL-backed two-phase atomic quarantine protocol under a per-worktree lock:
/// 1) verify unused + leased + clean + unlocked + fresh core state,
/// 2) persist `"quarantined"` WAL row and atomically rename to a sibling `.keep-deleting-*` directory,
/// 3) run strict core refresh and re-verify both original and quarantined paths are still unused/unleased,
///    rolling back atomically (and on task cancellation/panic) if any reuse or refresh error occurred,
/// 4) transition WAL row to `"deleting"`, delete the quarantined directory (never restoring partial failures),
///    and prune only its matching git worktree admin entry.
///
/// Lock ordering: always acquire any `tab_id` lock before calling this (never reverse).
///
/// `excluded_tab_ids` are the sessions going away together with the worktree; the caller must hold the
/// lock of each one that still exists.
pub(crate) async fn remove_worktree_guarded(
    store: &Store,
    core_client: &CoreClient,
    tab_locks: &TabLockRegistry,
    folder: &str,
    keep_when: &str,
    excluded_tab_ids: &[&str],
    excluded_term_ids: &HashSet<String>,
) -> (bool, &'static str) {
    remove_worktree_guarded_with_options(
        store,
        core_client,
        tab_locks,
        folder,
        keep_when,
        excluded_tab_ids,
        excluded_term_ids,
        || async {},
        false,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
async fn remove_worktree_guarded_with_hook<F, Fut>(
    store: &Store,
    core_client: &CoreClient,
    tab_locks: &TabLockRegistry,
    folder: &str,
    keep_when: &str,
    excluded_tab_ids: &[&str],
    excluded_term_ids: &HashSet<String>,
    on_after_quarantine: F,
) -> (bool, &'static str)
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    remove_worktree_guarded_with_options(
        store,
        core_client,
        tab_locks,
        folder,
        keep_when,
        excluded_tab_ids,
        excluded_term_ids,
        on_after_quarantine,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn remove_worktree_guarded_with_options<F, Fut>(
    store: &Store,
    core_client: &CoreClient,
    tab_locks: &TabLockRegistry,
    folder: &str,
    keep_when: &str,
    excluded_tab_ids: &[&str],
    excluded_term_ids: &HashSet<String>,
    on_after_quarantine: F,
    simulate_partial_delete_failure: bool,
) -> (bool, &'static str)
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let (top_path, main_repo) = match resolve_worktree_top_and_main(folder).await {
        Ok(v) => v,
        Err(reason) => return (false, reason),
    };
    let wt_lock_key = canonical_worktree_key(&top_path);
    let _wt_guard = tab_locks.lock(&format!("wt::{wt_lock_key}")).await;

    if let Err(reason) = verify_worktree_unused_now(
        store,
        core_client,
        tab_locks,
        &top_path,
        excluded_tab_ids,
        excluded_term_ids,
    )
    .await
    {
        return (false, reason);
    }

    if let Err(reason) = check_worktree_clean(&top_path, keep_when).await {
        return (false, reason);
    }

    if is_worktree_admin_locked(&main_repo, &top_path) {
        return (false, "locked-kept");
    }

    if let Err(reason) = refresh_live_state_with_retry(core_client).await {
        return (false, reason);
    }
    if let Err(reason) = verify_worktree_unused_now(
        store,
        core_client,
        tab_locks,
        &top_path,
        excluded_tab_ids,
        excluded_term_ids,
    )
    .await
    {
        return (false, reason);
    }

    let top = Path::new(&top_path);
    let (Some(parent), Some(leaf)) = (top.parent(), top.file_name().and_then(|n| n.to_str()))
    else {
        return (false, "git-error");
    };
    let seq = QUARANTINE_SEQ.fetch_add(1, Ordering::Relaxed);
    let quarantine_path = parent.join(format!(
        ".keep-deleting-{leaf}-{}-{seq}",
        std::process::id()
    ));
    let quarantine_str = quarantine_path.to_string_lossy().into_owned();

    if store
        .upsert_worktree_quarantine(&WorktreeQuarantineRow {
            quarantine_path: quarantine_str.clone(),
            original_path: top_path.clone(),
            main_repo: main_repo.clone(),
            phase: "quarantined".into(),
            created_at: now_ms(),
        })
        .is_err()
    {
        return (false, "store-error");
    }
    tab_locks.mark_worktree_removing(&wt_lock_key);
    let mut guard = QuarantineRollbackGuard {
        store,
        tab_locks,
        wt_lock_key: wt_lock_key.clone(),
        original_path: top.to_path_buf(),
        quarantine_path: quarantine_path.clone(),
        quarantine_str: quarantine_str.clone(),
        deleting: false,
        disarmed: false,
    };

    // Synchronous rename ensures task cancellation cannot leave an orphaned rename without the guard.
    if std::fs::rename(top, &quarantine_path).is_err() {
        guard.commit_or_leave_deleting_row();
        if !quarantine_path.exists() {
            let _ = store.delete_worktree_quarantine(&quarantine_str);
        }
        if !Path::new(&top_path).exists()
            && prune_single_prunable_worktree_admin(&main_repo, &top_path)
        {
            return (true, "pruned");
        }
        return (false, "in-use-or-rename-failed");
    }

    on_after_quarantine().await;

    let revalidate_res = match refresh_live_state_with_retry(core_client).await {
        Err(reason) => Err(reason),
        Ok(()) => {
            if let Err(reason) = verify_worktree_unused_now(
                store,
                core_client,
                tab_locks,
                &top_path,
                excluded_tab_ids,
                excluded_term_ids,
            )
            .await
            {
                Err(reason)
            } else {
                verify_worktree_unused_now(
                    store,
                    core_client,
                    tab_locks,
                    &quarantine_str,
                    excluded_tab_ids,
                    excluded_term_ids,
                )
                .await
            }
        }
    };
    if let Err(reason) = revalidate_res {
        guard.rollback_now();
        return (false, reason);
    }

    if store
        .set_worktree_quarantine_phase(&quarantine_str, "deleting")
        .is_err()
    {
        guard.rollback_now();
        return (false, "store-error");
    }
    guard.enter_deleting_phase();

    let removed_ok = if simulate_partial_delete_failure {
        let victim = quarantine_path.join("README.md");
        if victim.exists() {
            let _ = tokio::fs::remove_file(&victim).await;
        }
        false
    } else {
        remove_quarantined_dir(&quarantine_path).await
    };
    if !removed_ok {
        guard.commit_or_leave_deleting_row();
        tracing::warn!(
            worktree = %top_path,
            quarantine = %quarantine_str,
            "partial worktree deletion failed; preserving quarantine state without restoring damaged worktree"
        );
        return (false, "partial-remove-failed");
    }

    let _ = prune_single_prunable_worktree_admin(&main_repo, &top_path);
    let _ = store.delete_worktree_quarantine(&quarantine_str);
    guard.commit_or_leave_deleting_row();
    (true, "removed")
}

pub(crate) async fn cleanup_closed_session_worktree(
    store: &Store,
    core_client: &CoreClient,
    tab_locks: &TabLockRegistry,
    candidate: &ClosedWorktreeCandidate,
) -> (bool, &'static str) {
    let (top_path, main_repo) = match resolve_worktree_top_and_main(&candidate.folder).await {
        Ok(v) => v,
        Err(reason) => return (false, reason),
    };
    let settings = store.get_settings_map().unwrap_or_default();
    if !is_managed_worktree_folder(&top_path, &settings) {
        return (false, "unmanaged-kept");
    }
    let global_rule = normalized_global_cleanup_rule(&settings);
    let eff_rule = resolve_project_cleanup_rule(
        &global_rule,
        &settings,
        &[&candidate.folder, &top_path, &main_repo],
    );
    let mode_on = eff_rule
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("off")
        == "custom";
    let close_on = eff_rule
        .get("worktreeOnClose")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !mode_on || !close_on {
        return (false, "mode-off");
    }
    let keep_when = eff_rule
        .get("worktreeKeepWhen")
        .and_then(|v| v.as_str())
        .unwrap_or("uncommitted-changes");
    let empty_terms = HashSet::new();
    let res = remove_worktree_guarded(
        store,
        core_client,
        tab_locks,
        &top_path,
        keep_when,
        &[&candidate.tab_id],
        &empty_terms,
    )
    .await;
    if res.0 {
        tracing::info!(
            tab_id = %candidate.tab_id,
            worktree = %top_path,
            reason = res.1,
            "removed managed worktree after session close"
        );
    } else {
        tracing::debug!(
            tab_id = %candidate.tab_id,
            worktree = %top_path,
            reason = res.1,
            "kept managed worktree after session close"
        );
    }
    res
}

pub(crate) async fn cleanup_closed_session_worktrees(
    store: &Store,
    core_client: &CoreClient,
    tab_locks: &TabLockRegistry,
    candidates: &[ClosedWorktreeCandidate],
) -> Vec<(String, bool, &'static str)> {
    let mut seen = HashSet::new();
    let mut results = Vec::new();
    for cand in candidates {
        let trimmed = cand.folder.trim();
        if trimmed.is_empty() {
            continue;
        }
        let dedup_key = canonical_worktree_key(trimmed);
        if !seen.insert(dedup_key) {
            continue;
        }
        let (ok, reason) =
            cleanup_closed_session_worktree(store, core_client, tab_locks, cand).await;
        results.push((cand.tab_id.clone(), ok, reason));
    }
    results
}

/// A settled or archived session whose cleanup rule is due.
struct DueSession {
    id: String,
    settled_at: Option<i64>,
    reason: &'static str,
    keep_when: String,
    ws_root: String,
    is_worktree: bool,
    terminals: Vec<String>,
}

pub async fn run_storage_cleanup(
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    force: bool,
) -> Value {
    let store = coordinator.store();
    let tab_locks = coordinator.tab_locks();
    let core_id = coordinator.current_core_id();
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
    let sessions = store.list_sessions().unwrap_or_default();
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

    // Due sessions that share a worktree form one group: judged one by one, each would count as the
    // other's user and none of them could ever be cleaned up.
    let mut groups: Vec<Vec<DueSession>> = Vec::new();
    let mut group_by_worktree: HashMap<String, usize> = HashMap::new();
    let descendant_tabs = descendant_tabs_in_snapshot(&snap);
    for sp in &snap.spaces {
        if sp.machine.is_some() {
            continue;
        }
        let norm_sp = normalize_folder(&sp.folder);
        for tab in &sp.tabs {
            let Some(meta) = sessions.get(&tab.id).cloned() else {
                continue;
            };
            let tab_panes: Vec<_> = snap.panes.iter().filter(|p| p.tab == tab.id).collect();
            let has_busy_pane = tab_panes
                .iter()
                .any(|p| is_pane_busy(p, &snap.terminals) || pane_runs_command(p, &snap.terminals));
            if has_busy_pane || meta.is_pinned() || descendant_tabs.live.contains(&tab.id) {
                kept += 1;
                continue;
            }
            if !(meta.is_settled() || meta.is_archived()) {
                continue;
            }

            let folder = resolve_session_cwd(&meta, &tab_panes, &sp.folder);
            let norm_folder = normalize_folder(&folder);
            let gi = git_cache
                .get(&format!("local::{}", norm_folder))
                .or_else(|| git_cache.get(&format!("local::{}", folder)))
                .or_else(|| git_cache.get(&format!("local::{}", norm_sp)));
            let ws_root = resolve_session_workspace_root(&folder, gi);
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

            let settled_days = meta
                .settled_at()
                .map(|sa| (now - sa) as f64 / 86_400_000.0)
                .unwrap_or(-1.0);

            let settled_grace_days = eff_rule
                .get("worktreeSettledAfterDays")
                .and_then(|v| v.as_f64())
                .filter(|&d| d > 0.0);
            let unchanged_grace_ok = settled_grace_days
                .map(|d| settled_days >= d || meta.is_archived())
                .unwrap_or(true);

            let mut reason: Option<&'static str> = None;
            if let Some(d) = eff_rule
                .get("worktreeSettledAfterDays")
                .and_then(|v| v.as_f64())
                && settled_days >= d {
                    reason = Some("settled-days");
                }
            if reason.is_none()
                && eff_rule
                    .get("worktreeOnMerge")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                && pr.and_then(|p| p.state.as_deref()) == Some("MERGED")
            {
                reason = Some("pr-merged");
            }
            if reason.is_none()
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

            let Some(reason) = reason else { continue };
            let is_worktree = gi.is_some_and(|g| g.is_worktree);
            let group = if is_worktree {
                *group_by_worktree
                    .entry(canonical_worktree_key(&ws_root))
                    .or_insert(groups.len())
            } else {
                groups.len()
            };
            if group == groups.len() {
                groups.push(Vec::new());
            }
            groups[group].push(DueSession {
                id: tab.id.clone(),
                settled_at: meta.settled_at(),
                reason,
                keep_when: keep_when.to_string(),
                ws_root,
                is_worktree,
                terminals: tab_panes.iter().filter_map(|p| p.terminal.clone()).collect(),
            });
        }
    }

    for mut group in groups {
        // Tab locks are taken in sorted order and held until the whole group is done, so no member can be
        // resumed or unsettled while its worktree goes away.
        group.sort_by(|a, b| a.id.cmp(&b.id));
        // A damaged layout can list one tab twice; its lock is not reentrant.
        group.dedup_by(|a, b| a.id == b.id);
        let mut locked = Vec::with_capacity(group.len());
        for due in group {
            let tab_guard = tab_locks.lock(&due.id).await;
            locked.push((due, tab_guard));
        }
        // Judge the members only once every lock is held: any of them may have changed during the wait.
        let live = core_client.snapshot().await;
        let mut members = Vec::with_capacity(locked.len());
        for (due, tab_guard) in locked {
            let Some((cur_meta, _)) = store.get_session(&due.id).ok().flatten() else {
                continue;
            };
            let settled_again = cur_meta.settled_at() != due.settled_at;
            if !(cur_meta.is_settled() || cur_meta.is_archived())
                || settled_again
                || is_tab_active(&live, &due.id)
                || coordinator.commands().keeps_output(&due.id, now_ms())
                || any_runs_command_now(core_client, &due.terminals).await
            {
                kept += 1;
                continue;
            }
            members.push((due, cur_meta, tab_guard));
        }
        let Some((first, ..)) = members.first() else {
            continue;
        };

        let mut removed_worktree = false;
        if first.is_worktree {
            let kept_reason = match tokio::fs::try_exists(&first.ws_root).await {
                Ok(true) => {
                    let tab_ids: Vec<&str> = members.iter().map(|(m, ..)| m.id.as_str()).collect();
                    let terminals: HashSet<String> = members
                        .iter()
                        .flat_map(|(m, ..)| m.terminals.iter().cloned())
                        .collect();
                    let keep_when = members
                        .iter()
                        .map(|(m, ..)| m.keep_when.as_str())
                        .max_by_key(|k| keep_when_strictness(k))
                        .unwrap_or("uncommitted-changes");
                    let (rm_ok, wt_reason) = remove_worktree_guarded(
                        store,
                        core_client,
                        tab_locks,
                        &first.ws_root,
                        keep_when,
                        &tab_ids,
                        &terminals,
                    )
                    .await;
                    removed_worktree = rm_ok;
                    (!rm_ok).then_some(wt_reason)
                }
                Ok(false) if action == "worktree_only" => continue,
                Ok(false) => None,
                Err(_) => Some("workspace-inaccessible"),
            };
            if let Some(kept_reason) = kept_reason {
                for (tab, cur_meta, _) in &members {
                    kept += 1;
                    entries.push(json!({ "tabId": tab.id, "title": cur_meta.title(), "outcome": "kept", "reason": kept_reason }));
                }
                continue;
            }
        } else if action == "worktree_only" {
            continue;
        }

        for (tab, cur_meta, tab_guard) in &members {
            let match_reason = tab.reason;
            if action == "delete_thread" {
                if delete_local_session_locked(
                    tab_guard,
                    coordinator,
                    core_client,
                    &tab.id,
                    true,
                )
                .await
                .is_ok()
                {
                    removed += 1;
                    entries.push(json!({ "tabId": tab.id, "title": cur_meta.title(), "outcome": "delete_thread", "reason": match_reason }));
                }
            } else if action == "archive_thread" {
                if cur_meta.is_archived() {
                    if !removed_worktree {
                        continue;
                    }
                    if !cur_meta.is_dormant() {
                        let _ = unload_local_session_locked(
                            tab_guard,
                            coordinator,
                            core_client,
                            &tab.id,
                            true,
                        )
                        .await;
                    }
                    removed += 1;
                    entries.push(json!({ "tabId": tab.id, "title": cur_meta.title(), "outcome": "worktree_removed", "reason": match_reason }));
                } else {
                    let ctx = SessionCoordinator::transition_ctx_from_settings(now, &settings);
                    let mut archived_now = false;
                    if let Ok(applied) = coordinator
                        .apply_locked(
                            tab_guard,
                            &tab.id,
                            MutationPolicy::ExistingOnly,
                            &ctx,
                            |_| Ok((None, SessionEvent::CleanupArchive)),
                        )
                        .await
                    {
                        archived_now = applied.changed && applied.aggregate.is_archived();
                    }
                    if archived_now {
                        let _ = unload_local_session_locked(
                            tab_guard,
                            coordinator,
                            core_client,
                            &tab.id,
                            true,
                        )
                        .await;
                        removed += 1;
                        entries.push(json!({ "tabId": tab.id, "title": cur_meta.title(), "outcome": "archive_thread", "reason": match_reason }));
                    } else if removed_worktree {
                        if !cur_meta.is_dormant() {
                            let _ = unload_local_session_locked(
                                tab_guard,
                                coordinator,
                                core_client,
                                &tab.id,
                                true,
                            )
                            .await;
                        }
                        removed += 1;
                        entries.push(json!({ "tabId": tab.id, "title": cur_meta.title(), "outcome": "worktree_removed", "reason": match_reason }));
                    } else {
                        kept += 1;
                        entries.push(json!({ "tabId": tab.id, "title": cur_meta.title(), "outcome": "kept", "reason": "archive-skipped" }));
                    }
                }
            } else {
                removed += 1;
                entries.push(json!({ "tabId": tab.id, "title": cur_meta.title(), "outcome": "worktree_removed", "reason": match_reason }));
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
    if let Some(events) = coordinator.events() {
        let _ = events.send(DomainEvent::CleanupStatus {
            core_id,
            cleanup: cleanup_val.clone(),
        });
    }
    cleanup_val
    }
    .instrument(span)
    .await
}

#[cfg(test)]
pub async fn evaluate_deadlines_with_ctx(
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    app_home: &Path,
    shared_ctx: Option<DeadlineEvalCtx>,
) -> Option<i64> {
    let evaluated_at_ms = shared_ctx.as_ref().map(|c| c.evaluated_at_ms);
    evaluate_deadlines_inner(
        coordinator,
        core_client,
        app_home,
        shared_ctx,
        evaluated_at_ms,
        None,
    )
    .await
}

async fn evaluate_deadlines_inner(
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    app_home: &Path,
    shared_ctx: Option<DeadlineEvalCtx>,
    reconcile_evaluated_at_ms: Option<i64>,
    mut last_live_views: Option<&mut BTreeMap<String, SessionView>>,
) -> Option<i64> {
    let store = coordinator.store();
    let tab_locks = coordinator.tab_locks();
    let forest = coordinator.forest();
    let runtimes_in = |forest: &LiveTerminalForest, snap: &CoreSnapshot| {
        snap.spaces
            .iter()
            .filter(|sp| sp.machine.is_none())
            .flat_map(|sp| sp.tabs.iter())
            .map(|tab| (tab.id.clone(), forest.live_runtime_for_tab(&tab.id)))
            .collect::<HashMap<_, _>>()
    };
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
        let (settings, snap, tables, runtimes, shared_evaluated_at) = match shared_ctx {
            Some(ctx) => {
                let runtimes = runtimes_in(&*forest.read().await, &ctx.snap);
                (
                    ctx.settings,
                    ctx.snap,
                    ctx.tables,
                    runtimes,
                    reconcile_evaluated_at_ms.or(Some(ctx.evaluated_at_ms)),
                )
            }
            None => {
                let live = match coordinator.rebuild_live_forest(core_client).await {
                    Ok(live) => live,
                    Err(error) => {
                        tracing::warn!(%error, "could not read sessions; skipping deadlines");
                        return None;
                    }
                };
                let runtimes = runtimes_in(&live.forest, &live.core);
                (
                    store.get_settings_map().unwrap_or_default(),
                    live.core,
                    live.tables,
                    runtimes,
                    reconcile_evaluated_at_ms,
                )
            }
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
        let tctx = SessionCoordinator::transition_ctx_from_settings(now, &settings);
        let policy = SessionAutomationPolicy {
            working_hysteresis_ms: tctx.working_hysteresis_ms,
            auto_settle_on_merge,
            auto_settle_days,
            keep_open_prs: keep_open_prs_setting(&settings),
            unload_settled,
            unload_snoozed,
            unload_grace_ms: grace_ms,
            auto_resume_on_unsettle,
        };

        let settle_checks = coordinator.settle_checks();
        let mut checked_tabs = BTreeSet::new();
        let commands = coordinator.commands();
        let command_tabs: HashSet<&str> = snap
            .panes
            .iter()
            .filter(|p| pane_runs_command(p, &snap.terminals))
            .map(|p| p.tab.as_str())
            .collect();
        let mut awake_tabs = HashSet::new();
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
                let Some(m) = tables.sessions.get(&tab.id).cloned() else {
                    continue;
                };
                let mut rt = runtimes.get(&tab.id).cloned().unwrap_or_default();
                if rt.has_term_pane {
                    awake_tabs.insert(tab.id.as_str());
                    let running = command_tabs.contains(tab.id.as_str());
                    rt.commands = commands.observe(&tab.id, running, now);
                }
                let is_busy = rt.has_busy_pane || rt.children.has_active;
                let pending = pending_prs.get(&tab.id);
                let pr_settle_reason = if policy.auto_settle_on_merge && !is_busy {
                    pending.and_then(pr_settle_reason_of)
                } else {
                    None
                };
                let pending_open_pr = pending.is_some_and(|p| p.open);
                let dl = m.next_deadlines(
                    &rt,
                    pending_open_pr,
                    pr_settle_reason.is_some(),
                    &policy,
                    shared_evaluated_at,
                    now,
                );
                if let Some(ts) = dl.next_deadline_ms {
                    push_dl(ts);
                }
                let wake_due = dl.wake_due;
                let days_settle_due = dl.days_settle_due;
                let unload_due = matches!(dl.unload, Some(UnloadEligibility::Due));

                if !wake_due && pr_settle_reason.is_none() && !days_settle_due && !unload_due {
                    continue;
                }

                // Serialize steps 1-4 per tab cleanly under one TabLockGuard.
                let tab_guard = tab_locks.lock(&tab.id).await;
                let Some((mut cur_m, _)) = store.get_session(&tab.id).ok().flatten() else {
                    continue;
                };
                // Re-read runtime and recompute idle-days eligibility under the tab lock:
                // the pre-lock snapshot can predate an intervening wake/unsettle/activity update,
                // a push the reconciler recorded, or a PR the poller saw reopen.
                let mut cur_rt = forest.read().await.live_runtime_for_tab(&tab.id);
                cur_rt.commands = rt.commands;
                let cur_is_busy = cur_rt.has_busy_pane || cur_rt.children.has_active;
                let has_child_failure = cur_rt.has_pending_child_failure;
                let locked_days_due = if !cur_is_busy && !has_child_failure {
                    match cur_m.idle_settle_due_at(&policy) {
                        Some(due) if due <= now => true,
                        Some(due) => {
                            push_dl(due);
                            false
                        }
                        None => false,
                    }
                } else {
                    false
                };
                let pr_candidate = pr_settle_reason.is_some() && !cur_is_busy && !has_child_failure;
                let (tab_summary, pr_lookup_failed) =
                    if pr_candidate || (locked_days_due && policy.keep_open_prs) {
                        match store.list_pending_prs() {
                            Ok(all_rows) => {
                                let rows: Vec<_> = all_rows
                                    .into_iter()
                                    .filter(|r| r.tab_id == tab.id)
                                    .collect();
                                (summarize_pending(&rows, now).remove(&tab.id), false)
                            }
                            Err(_) => (None, true),
                        }
                    } else {
                        (None, false)
                    };
                let mut pr_settle_reason = if pr_candidate {
                    tab_summary.as_ref().and_then(pr_settle_reason_of)
                } else {
                    None
                };
                // A settle on PRs waits for one more lookup of the thread's branches. An inactive thread waits with
                // it, but still settles as inactive when GitHub cannot be read.
                let mut check_due = false;
                if pr_settle_reason.is_some() && cur_m.is_auto_settle_eligible() {
                    let check = settle_checks.check(&tab.id);
                    checked_tabs.insert(tab.id.clone());
                    if check != SettleCheckState::Passed {
                        pr_settle_reason = None;
                        check_due = check == SettleCheckState::Due;
                    }
                }
                let days_settle_due = locked_days_due
                    && !check_due
                    && !(policy.keep_open_prs
                        && (pr_lookup_failed || tab_summary.as_ref().is_some_and(|p| p.open)));

                // 1. Wake snoozed sessions (+ atomic CompoundResume on F-05 if unloaded & autoResumeOnUnsettle).
                if cur_m.is_snooze_expired(now) {
                    let will_auto_resume = cur_m.is_dormant() && policy.auto_resume_on_unsettle;
                    if will_auto_resume {
                        if let Ok(out) = resume_local_session_locked(
                            &tab_guard,
                            coordinator,
                            core_client,
                            app_home,
                            &tab.id,
                            CompoundResumeSpec {
                                snooze_expired: true,
                                resume_if_unloaded: Some(true),
                                ..Default::default()
                            },
                        )
                        .await
                        {
                            if out.seq.is_some()
                                && let Some(ref mut lv) = last_live_views
                            {
                                lv.insert(tab.id.clone(), out.view);
                            }
                            woken_count += 1;
                            continue;
                        }
                    } else if let Ok(applied) = coordinator
                        .apply_locked(
                            &tab_guard,
                            &tab.id,
                            MutationPolicy::ExistingOnly,
                            &tctx,
                            |_| {
                                Ok((
                                    None,
                                    SessionEvent::SnoozeExpired {
                                        will_auto_resume: false,
                                    },
                                ))
                            },
                        )
                        .await
                        && applied.seq.is_some()
                    {
                        if let Some(ref mut lv) = last_live_views {
                            lv.insert(tab.id.clone(), applied.view);
                        }
                        woken_count += 1;
                        continue;
                    }
                }

                // 2 & 3. Auto-settle (pending PRs finished or inactive days).
                let settle_reason = pr_settle_reason
                    .map(str::to_string)
                    .or_else(|| days_settle_due.then(|| "inactive".to_string()));
                let stale_before = now - crate::workers::pending_prs::UNRESOLVED_GRACE_MS;
                let mut settled_by_prs = false;
                if let Some(reason) = settle_reason {
                    let settleable = cur_m.is_auto_settle_eligible();
                    if settleable {
                        let settled = if pr_settle_reason.is_some() {
                            coordinator
                                .settle_from_prs_locked(
                                    &tab_guard,
                                    &tab.id,
                                    stale_before,
                                    &tctx,
                                    |_| Ok(SessionEvent::AutoSettle { reason }),
                                )
                                .await
                        } else {
                            coordinator
                                .apply_locked(
                                    &tab_guard,
                                    &tab.id,
                                    MutationPolicy::ExistingOnly,
                                    &tctx,
                                    |_| Ok((None, SessionEvent::AutoSettle { reason })),
                                )
                                .await
                        };
                        if let Ok(applied) = settled {
                            if applied.seq.is_some() {
                                settled_by_prs = pr_settle_reason.is_some();
                                if let Some(ref mut lv) = last_live_views {
                                    lv.insert(tab.id.clone(), applied.view);
                                }
                            }
                            cur_m = applied.aggregate;
                        }
                    }
                }
                // Finished PRs are consumed once: whether they settled the session (consumed above) or the user
                // had already pinned/settled/snoozed it, they never settle it again, so a later unsettle/resume
                // is never undone. They stay listed so the session still shows what it shipped.
                if pr_settle_reason.is_some()
                    && !settled_by_prs
                    && let Ok((_, Some((agg, prs, _ev, ticket)))) =
                        store.consume_finished_pending_prs(&tab.id, stale_before)
                {
                    let view = coordinator.publish_session_refresh(&agg, prs, ticket).await;
                    if let Some(ref mut lv) = last_live_views {
                        lv.insert(tab.id.clone(), view);
                    }
                }

                // 4. Headless idle unload
                match cur_m.unload_eligibility(&cur_rt, &policy, now) {
                    UnloadEligibility::Due => {
                        if let Ok(Some(applied)) = unload_idle_session_locked(
                            &tab_guard,
                            coordinator,
                            core_client,
                            &tab.id,
                        )
                        .await
                        {
                            if let Some(ref mut lv) = last_live_views {
                                lv.insert(tab.id.clone(), applied.view);
                            }
                            unloaded_count += 1;
                        }
                    }
                    UnloadEligibility::DeferredUntil(due) => {
                        push_dl(due);
                    }
                    UnloadEligibility::Ineligible => {}
                }
            }
        }
        settle_checks.retain(&checked_tabs);
        commands.retain(&awake_tabs);

        if woken_count > 0 || unloaded_count > 0 || store.write_epoch() != start_write_epoch {
            let next_live_views = coordinator
                .rebuild_live_forest(core_client)
                .await
                .map(|live| live.views());
            if let Ok(next_live_views) = next_live_views {
                let is_stale_rev = |tid: &str, rev: i64| {
                    store
                        .cached_tables_for_snapshot()
                        .ok()
                        .and_then(|t| t.sessions.get(tid).map(|s| s.revision()))
                        .is_some_and(|r| r > rev)
                };
                if let Some(prev_map) = last_live_views.take() {
                    for (tid, next_v) in &next_live_views {
                        if is_stale_rev(tid, next_v.revision) {
                            continue;
                        }
                        let changed = !prev_map
                            .get(tid)
                            .is_some_and(|p| session_views_equal_ignoring_epoch(p, next_v));
                        if changed {
                            coordinator.emit_upserted(None, next_v.clone());
                        }
                    }
                    for old_tid in prev_map.keys() {
                        if !next_live_views.contains_key(old_tid) {
                            coordinator.emit_removed(None, old_tid);
                        }
                    }
                    *prev_map = next_live_views;
                } else {
                    for (tid, next_v) in &next_live_views {
                        if is_stale_rev(tid, next_v.revision) {
                            continue;
                        }
                        coordinator.emit_upserted(None, next_v.clone());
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

/// Polls GitHub only for PRs that sessions pushed themselves (`thread_pushes`), every `prPollSeconds`.
/// With no tracked pushes this is a single `SELECT ... LIMIT 1` per interval and no `gh` calls. A status change
/// wakes the scheduler, which settles sessions whose tracked PRs all finished, after asking for one more lookup of
/// their branches ([`SettleChecks`]) that runs here at once.
///
/// [`SettleChecks`]: crate::workers::pending_prs::SettleChecks
fn spawn_pending_pr_poller(
    coordinator: SessionCoordinator,
    wake_notify: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let store = coordinator.store();
        let mut looked_up_at: std::collections::HashMap<(String, String), i64> =
            std::collections::HashMap::new();
        let mut next_poll = tokio::time::Instant::now();
        let mut regular = true;
        loop {
            if store.has_pending_prs().unwrap_or(false) {
                crate::workers::pending_prs::refresh_pending_prs_throttled(
                    &coordinator,
                    crate::workers::pending_prs::run_gh,
                    &wake_notify,
                    &mut looked_up_at,
                    crate::workers::pending_prs::FINISHED_BRANCH_RECHECK_INTERVAL_MS,
                    regular,
                )
                .await;
            }
            if regular {
                let settings = store.get_settings_map().unwrap_or_default();
                next_poll = tokio::time::Instant::now()
                    + Duration::from_millis(pr_poll_interval_ms(&settings) as u64);
            }
            regular = tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                    false
                }
                _ = tokio::time::sleep_until(next_poll) => true,
                _ = coordinator.settle_checks().requested() => false,
            };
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
    let sessions = store.list_sessions().unwrap_or_default();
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
    for sess in sessions.values() {
        if let Some(s) = sess.snapshot() {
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

pub fn spawn_background_loop(
    coordinator: SessionCoordinator,
    core_client: Arc<CoreClient>,
    git_pr: Arc<GitPrWorker>,
    app_home: PathBuf,
    wake_notify: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) {
    let store = Arc::clone(coordinator.store());
    recover_interrupted_worktree_quarantines(&store);
    spawn_pending_pr_poller(
        coordinator.clone(),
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
    super::favicon::spawn_favicon_refresh_loop(
        coordinator.clone(),
        app_home.clone(),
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
        let wt_close_sem = Arc::new(tokio::sync::Semaphore::new(2));

        loop {
            let force_git = {
                let settings = store.get_settings_map().unwrap_or_default();
                let pr_poll_ms = pr_poll_interval_ms(&settings);
                let has_local_git = store.has_any_git_repo().unwrap_or(false);
                should_force_git_poll(has_local_git, now_ms(), last_pr_poll_ms, pr_poll_ms)
            };
            let cycle_span = tracing::info_span!(
                "worker.scheduler.cycle",
                trigger = trigger,
                force_git = force_git
            );
            let (shell_due, missing_due, live_claim_due, title_settle_due, next_dl) = async {
                let outcome = reconcile_local_with_coordinator(
                    &coordinator,
                    &core_client,
                    &git_pr,
                    &app_home,
                    force_git,
                    &mut rec_state,
                )
                .await;
                if !outcome.closed_worktree_candidates.is_empty() {
                    let store_c = Arc::clone(&store);
                    let core_c = Arc::clone(&core_client);
                    let tab_locks_c = Arc::clone(coordinator.tab_locks());
                    let sem_c = Arc::clone(&wt_close_sem);
                    let candidates = outcome.closed_worktree_candidates;
                    tokio::spawn(async move {
                        let Ok(_permit) = sem_c.acquire_owned().await else {
                            return;
                        };
                        let _ = cleanup_closed_session_worktrees(
                            &store_c,
                            &core_c,
                            &tab_locks_c,
                            &candidates,
                        )
                        .await;
                    });
                }
                let s_due = outcome.shell_cleanup_due_at;
                let m_due = outcome.missing_prune_due_at;
                let lc_due = outcome.live_claim_due_at;
                let ts_due = outcome.title_settle_due_at;
                // After the reconcile ingested `pre-push` hook labels, so hook-recorded pushes are skipped.
                attribute_observed_pushes(&coordinator, &core_client, &git_pr).await;
                let dl = evaluate_deadlines_inner(
                    &coordinator,
                    &core_client,
                    &app_home,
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
                let _ = run_storage_cleanup(&coordinator, &core_client, false).await;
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
    use crate::domain::session::StoredSessionRow;
    use crate::domain::terminal_tree::LiveTerminalForest;
    use crate::protocol::EventBus;
    use crate::protocol::domain::SessionSnapshot;
    use crate::tab_locks::TabLockRegistry;
    use std::fs;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn make_coord(store: Arc<Store>, events: Option<EventBus>) -> SessionCoordinator {
        SessionCoordinator::new(
            "core-test",
            store,
            Arc::new(TabLockRegistry::new()),
            Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default())),
            events,
        )
    }

    fn seed_row(id: &str, now_ms: i64) -> StoredSessionRow {
        let mut r = SessionAggregate::new_default(id, now_ms).to_persisted_row();
        r.space_id = "sp1".into();
        r.title = id.into();
        r.title_source = "manual".into();
        r
    }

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
            "worktreeSettledAfterDays": 1,
            "worktreeUnchanged": true
        })));
        assert!(!rule_is_active(&json!({ "mode": "custom" })));
        let mut settings = Map::new();
        settings.insert(
            "worktreeCleanup".into(),
            json!({ "mode": "off", "worktreeOnMerge": true }),
        );
        assert!(!any_cleanup_rule_active(&settings));
        settings.insert(
            "projectCleanupOverrides".into(),
            json!({ "local::/tmp/repo": { "mode": "custom", "worktreeUnchanged": true } }),
        );
        assert!(any_cleanup_rule_active(&settings));
        let eff =
            resolve_project_cleanup_rule(&settings["worktreeCleanup"], &settings, &["/tmp/repo/"]);
        assert_eq!(eff["mode"], json!("custom"));
        assert_eq!(eff["worktreeOnMerge"], json!(false));
        assert_eq!(eff["worktreeUnchanged"], json!(true));
    }

    #[tokio::test]
    async fn evaluate_deadlines_respects_busy_settled_and_finished_terminal_unload() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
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
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let now = now_ms();

        let mk_settled = |id: &str, settled_at: i64, last_activity_at: i64| {
            let mut r = seed_row(id, settled_at);
            r.updated_at = last_activity_at;
            r.last_activity_at = last_activity_at;
            r.shelf_state = "settled".into();
            r.settled_at = Some(settled_at);
            r.settled_reason = Some("manual".into());
            r.settled_active_anchor = Some("working".into());
            SessionAggregate::from_persisted_row(r)
        };
        let post_activity = now - 2_000;
        store
            .upsert_session(&mk_settled("tb-busy", now - 60_000, now - 60_000))
            .unwrap();
        store
            .upsert_session(&mk_settled("tb-post", now - 60_000, post_activity))
            .unwrap();
        store
            .upsert_session(&mk_settled("tb-fin", now - 20_000, now - 20_000))
            .unwrap();
        store
            .upsert_session(&mk_settled("tb-blocked", now - 60_000, now - 60_000))
            .unwrap();

        let next_dl =
            evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;

        assert!(
            !store
                .get_session("tb-busy")
                .unwrap()
                .unwrap()
                .0
                .is_dormant(),
            "busy settled thread must not unload while working"
        );
        assert!(
            !store
                .get_session("tb-blocked")
                .unwrap()
                .unwrap()
                .0
                .is_dormant(),
            "blocked settled thread must not unload while awaiting approval/input"
        );
        assert!(
            !store
                .get_session("tb-post")
                .unwrap()
                .unwrap()
                .0
                .is_dormant(),
            "recently finished thread must wait full grace_ms after last_activity_at"
        );
        assert!(
            store.get_session("tb-fin").unwrap().unwrap().0.is_dormant(),
            "idle settled thread with finished terminal pane unloads past grace"
        );
        assert_eq!(
            mock.state.lock().unwrap().doc["spaces"][0]["tabs"][2]["root"]["children"][0]["content"]
                ["mod"],
            "keep-dormant"
        );
        assert!(
            next_dl.is_some_and(|dl| dl >= post_activity + 10_000),
            "next_deadline respects post_activity + grace_ms (got {:?})",
            next_dl
        );
    }

    #[tokio::test]
    async fn evaluate_deadlines_keeps_busy_threads_even_beside_a_failed_pane() {
        for beside_failed in [false, true] {
            let dir = TempDir::new().unwrap();
            let store = Arc::new(Store::open_in_memory().unwrap());
            store
                .update_settings_patch(&Map::from_iter([
                    ("unloadSettledWhenIdle".into(), json!(true)),
                    ("unloadSnoozedWhenIdle".into(), json!(true)),
                    ("unloadGraceSeconds".into(), json!(10)),
                    ("sidebarAutoSettleAfterDays".into(), json!(1)),
                ]))
                .unwrap();
            let kinds = ["plan", "question", "working", "idle"];
            let shelves = ["settled", "snoozed", "active"];
            let ids: Vec<(String, &str, &str)> = kinds
                .iter()
                .flat_map(|k| shelves.iter().map(move |s| (format!("{k}-{s}"), *k, *s)))
                .collect();
            let tabs: Vec<Value> = ids
            .iter()
            .map(|(id, ..)| {
                let pane = |term: String| json!({ "id": format!("p-{term}"), "type": "block", "content": { "terminal": term } });
                let mut panes = vec![pane(format!("t-{id}"))];
                if beside_failed {
                    panes.push(pane(format!("fail-{id}")));
                }
                json!({ "id": id, "name": id, "root": { "id": format!("row-{id}"), "type": "row", "children": panes } })
            })
            .collect();
            let terminals = ids
            .iter()
            .flat_map(|(id, kind, _)| {
                let status = if matches!(*kind, "idle" | "working") {
                    json!({ "app": "claude", "state": kind })
                } else {
                    json!({ "app": "claude", "state": "blocked", "kind": kind })
                };
                let term = |address: String, status: Value| json!({ "address": address, "status": status, "state": "live", "cwd": "/tmp/demo" });
                let mut terms = vec![term(format!("t-{id}"), status)];
                if beside_failed {
                    terms.push(term(format!("fail-{id}"), json!({ "app": "claude", "state": "error" })));
                }
                terms
            })
            .collect();
            let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
                dir.path(),
                json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp/demo", "tabs": tabs }] }),
                terminals,
            );
            core_client.refresh_all().await.unwrap();
            let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
            let now = now_ms();
            let old = now - 2 * 86_400_000;
            for (id, _, shelf) in &ids {
                let mut r = seed_row(id, old);
                r.shelf_state = (*shelf).into();
                match *shelf {
                    "settled" => {
                        r.settled_at = Some(old);
                        r.settled_reason = Some("manual".into());
                    }
                    "snoozed" => {
                        r.snoozed_at = Some(old);
                        r.snoozed_until = Some(now + 86_400_000);
                    }
                    _ => {}
                }
                store
                    .upsert_session(&SessionAggregate::from_persisted_row(r))
                    .unwrap();
            }

            evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;

            for (id, kind, shelf) in &ids {
                let session = store.get_session(id).unwrap().unwrap().0;
                let idle = *kind == "idle";
                if *shelf == "active" {
                    assert_eq!(
                        session.is_settled(),
                        idle,
                        "{id} auto-settle (beside failed: {beside_failed})"
                    );
                } else {
                    assert_eq!(
                        session.is_dormant(),
                        idle,
                        "{id} auto-unload (beside failed: {beside_failed})"
                    );
                    assert_eq!(
                        mock.state
                            .lock()
                            .unwrap()
                            .terminals
                            .contains_key(&format!("t-{id}")),
                        !idle,
                        "{id} terminal (beside failed: {beside_failed})"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn auto_settle_defers_unload_until_idle_child_finishes() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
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
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let last_activity_at = now_ms() - 2 * 86_400_000;
        let mut r = seed_row("tb", last_activity_at);
        r.title = "Parent".into();
        r.title_source = "auto".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r))
            .unwrap();

        let tick = || evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None);
        tick().await;
        let (settled_agg, _) = store.get_session("tb").unwrap().unwrap();
        let mut settled = settled_agg.to_persisted_row();
        assert_eq!(settled.settled_reason.as_deref(), Some("inactive"));
        assert!(!settled.dormant);

        // Move the settle timestamp past the grace period without sleeping.
        settled.settled_at = Some(now_ms() - 20_000);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(settled))
            .unwrap();
        tick().await;
        assert!(!store.get_session("tb").unwrap().unwrap().0.is_dormant());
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
        assert!(store.get_session("tb").unwrap().unwrap().0.is_dormant());
    }

    #[tokio::test]
    async fn run_storage_cleanup_protects_unsettled_pinned_and_grace_period_worktrees() {
        use crate::protocol::domain::GitInfoRecord;

        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let now = now_ms();

        let mut patch = Map::new();
        patch.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "custom",
                "worktreeOnDelete": true,
                "worktreeOnMerge": false,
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
            let mut r = seed_row(id, now);
            r.created_at = now - 3 * 86_400_000;
            r.shelf_state = if pinned_at.is_some() {
                "pinned".into()
            } else if settled {
                "settled".into()
            } else {
                "active".into()
            };
            r.settled_at = settled_at;
            r.settled_reason = settled.then_some("manual".into());
            r.pinned_at = pinned_at;
            r.dormant = true;
            r.unloaded_at = settled_at.or(pinned_at);
            r.snapshot = Some(SessionSnapshot {
                tab_id: id.into(),
                agent: "shell".into(),
                cwd: cwd.to_string_lossy().into(),
                branch: Some("t3/test".into()),
                title: id.into(),
                captured_at: now,
                ..Default::default()
            });
            SessionAggregate::from_persisted_row(r)
        };

        let one_hour_ago = now - 3_600_000;
        let two_days_ago = now - 2 * 86_400_000;
        store
            .upsert_session(&mk_rec("tb-unsettled", &wt_unsettled, false, None, None))
            .unwrap();
        store
            .upsert_session(&mk_rec("tb-pinned", &wt_pinned, false, None, Some(now)))
            .unwrap();
        store
            .upsert_session(&mk_rec(
                "tb-recent",
                &wt_recent,
                true,
                Some(one_hour_ago),
                None,
            ))
            .unwrap();
        store
            .upsert_session(&mk_rec("tb-old", &wt_old, true, Some(two_days_ago), None))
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

        let summary = run_storage_cleanup(&coordinator, &core_client, false).await;
        assert_eq!(summary["lastRun"]["counts"]["removed"], json!(1));
        assert!(store.get_session("tb-unsettled").unwrap().is_some());
        assert!(store.get_session("tb-pinned").unwrap().is_some());
        assert!(store.get_session("tb-recent").unwrap().is_some());
        assert!(store.get_session("tb-old").unwrap().is_none());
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

    struct SharedWorktreeFixture {
        _dir: TempDir,
        mock: Arc<crate::core_client::test_mock::MockCore>,
        store: Arc<Store>,
        coordinator: SessionCoordinator,
        core_client: Arc<CoreClient>,
        worktree: PathBuf,
    }

    impl SharedWorktreeFixture {
        fn has(&self, tab_id: &str) -> bool {
            self.store.get_session(tab_id).unwrap().is_some()
        }

        async fn cleanup(&self) -> Value {
            run_storage_cleanup(&self.coordinator, &self.core_client, false).await["lastRun"]
                .clone()
        }
    }

    /// One space whose folder is a linked worktree, holding `tb-a` (cwd: worktree root) and `tb-b`
    /// (cwd: `web/` inside it). Each is settled for the given number of days, or active on `None`.
    async fn shared_worktree_fixture(
        settled_days: [Option<i64>; 2],
        settings: Value,
    ) -> SharedWorktreeFixture {
        use crate::protocol::domain::GitInfoRecord;

        let dir = TempDir::new().unwrap();
        let repo = dir.path().join("repo");
        let worktree = dir.path().join("wt-shared");
        fs::create_dir_all(repo.join("web")).unwrap();
        fs::write(repo.join("web/f.txt"), "hi\n").unwrap();
        for args in [
            &["init", "-q"][..],
            &["add", "."],
            &[
                "-c",
                "user.email=t@e.c",
                "-c",
                "user.name=T",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                "init",
            ],
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "shared",
                &worktree.to_string_lossy(),
            ],
        ] {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        store
            .update_settings_patch(settings.as_object().unwrap())
            .unwrap();
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let dormant_tab = |id: &str| {
            json!({ "id": id, "name": id, "root": { "id": format!("p-{id}"), "type": "block",
                "content": { "mod": "keep-dormant", "props": { "tabId": id } } } })
        };
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{
                "id": "sp1", "name": "repo", "folder": worktree.to_string_lossy(),
                "tabs": [dormant_tab("tb-a"), dormant_tab("tb-b")]
            }] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();

        let now = now_ms();
        let cwds = [worktree.clone(), worktree.join("web")];
        for ((id, cwd), days) in ["tb-a", "tb-b"].into_iter().zip(&cwds).zip(settled_days) {
            let settled_at = days.map(|d| now - d * 86_400_000 - 60_000);
            let mut r = seed_row(id, now);
            r.shelf_state = if days.is_some() { "settled" } else { "active" }.into();
            r.settled_at = settled_at;
            r.settled_reason = days.map(|_| "manual".into());
            r.dormant = true;
            r.unloaded_at = Some(now);
            r.workspace_folder = worktree.to_string_lossy().into();
            r.snapshot = Some(SessionSnapshot {
                tab_id: id.into(),
                agent: "omp".into(),
                cwd: cwd.to_string_lossy().into(),
                captured_at: now,
                ..Default::default()
            });
            store
                .upsert_session(&SessionAggregate::from_persisted_row(r))
                .unwrap();
            store
                .upsert_git_cache_if_changed(&GitInfoRecord {
                    cwd: cwd.to_string_lossy().into(),
                    checked_at: now,
                    is_git: true,
                    root: worktree.to_string_lossy().into(),
                    common_dir: Some(repo.join(".git").to_string_lossy().into()),
                    branch: Some("shared".into()),
                    is_worktree: true,
                    ahead_known: true,
                    ..Default::default()
                })
                .unwrap();
        }
        SharedWorktreeFixture {
            _dir: dir,
            mock,
            store,
            coordinator,
            core_client,
            worktree,
        }
    }

    fn after_one_day(keep_when: &str) -> Value {
        json!({ "mode": "custom", "worktreeSettledAfterDays": 1, "worktreeKeepWhen": keep_when })
    }

    #[tokio::test]
    async fn run_storage_cleanup_removes_worktree_shared_only_by_due_threads() {
        for action in ["delete_thread", "archive_thread", "worktree_only"] {
            let fx = shared_worktree_fixture(
                [Some(8), Some(8)],
                json!({
                    "worktreeCleanup": after_one_day("never"),
                    "settledThreadCleanupAction": action,
                }),
            )
            .await;
            let run = fx.cleanup().await;
            assert_eq!(run["counts"]["removed"], json!(2), "{action}: {run}");
            assert_eq!(run["counts"]["kept"], json!(0), "{action}: {run}");
            assert!(!fx.worktree.exists(), "{action}");
            for id in ["tb-a", "tb-b"] {
                assert_eq!(fx.has(id), action != "delete_thread", "{action} {id}");
                if action != "delete_thread" {
                    let (meta, _) = fx.store.get_session(id).unwrap().unwrap();
                    assert_eq!(meta.is_archived(), action == "archive_thread", "{id}");
                }
            }
            let again = fx.cleanup().await;
            assert_eq!(again["counts"]["removed"], json!(0), "{action}: {again}");
        }
    }

    #[tokio::test]
    async fn run_storage_cleanup_keeps_a_thread_that_waits_for_a_plan_review() {
        for kind in ["plan", "question"] {
            let fx = shared_worktree_fixture(
                [Some(3), Some(3)],
                json!({
                    "worktreeCleanup": after_one_day("never"),
                    "settledThreadCleanupAction": "delete_thread"
                }),
            )
            .await;
            {
                let mut st = fx.mock.state.lock().unwrap();
                st.doc["spaces"][0]["tabs"][0]["root"]["content"] = json!({ "terminal": "t-ask" });
                st.terminals.insert(
                    "t-ask".into(),
                    json!({
                        "address": "t-ask",
                        "status": { "app": "claude", "state": "blocked", "kind": kind },
                        "state": "live",
                        "cwd": fx.worktree.to_string_lossy()
                    }),
                );
            }
            fx.core_client.refresh_all().await.unwrap();

            fx.cleanup().await;
            assert!(fx.has("tb-a"), "{kind}");
            assert!(fx.worktree.exists(), "{kind}");
            assert_eq!(
                fx.mock.state.lock().unwrap().terminals["t-ask"]["state"],
                "live",
                "{kind}"
            );
        }
    }

    #[tokio::test]
    async fn run_storage_cleanup_waits_for_a_running_command() {
        for action in ["delete_thread", "archive_thread", "worktree_only"] {
            // Also one that Keep has not heard of yet. Without a worktree nothing else asks Core again.
            for known in [true, false] {
                let case = format!("{action}, known: {known}");
                let fx = shared_worktree_fixture(
                    [Some(3), Some(3)],
                    json!({
                        "worktreeCleanup": after_one_day("never"),
                        "settledThreadCleanupAction": action
                    }),
                )
                .await;
                let set_foreground = |argv: Value| {
                    let mut st = fx.mock.state.lock().unwrap();
                    let name = argv[0].clone();
                    st.terminals.insert(
                        "t-cmd".into(),
                        json!({
                            "address": "t-cmd", "state": "live", "status": null, "pid": 7,
                            "cwd": fx.worktree.to_string_lossy(),
                            "foreground": { "pid": 9, "name": name, "argv": argv }
                        }),
                    );
                };
                fx.mock.state.lock().unwrap().doc["spaces"][0]["tabs"][0]["root"]["content"] =
                    json!({ "terminal": "t-cmd" });
                set_foreground(if known {
                    json!(["make"])
                } else {
                    json!(["bash"])
                });
                fx.core_client.refresh_all().await.unwrap();
                set_foreground(json!(["make"]));
                if !known {
                    fs::remove_dir_all(&fx.worktree).unwrap();
                }

                fx.cleanup().await;
                assert!(fx.has("tb-a"), "{case}");
                let (meta, _) = fx.store.get_session("tb-a").unwrap().unwrap();
                assert!(!meta.is_archived(), "{case}");
                assert_eq!(fx.worktree.exists(), known, "{case}");
                let state = fx.mock.state.lock().unwrap().terminals["t-cmd"]["state"].clone();
                assert_eq!(state, "live", "{case}");

                // Its output stays for a while after it ended.
                let commands = fx.coordinator.commands();
                let hour = 3_600_000;
                set_foreground(json!(["bash"]));
                fx.core_client.refresh_all().await.unwrap();
                commands.observe("tb-a", true, now_ms() - 10_000);
                commands.observe("tb-a", false, now_ms());
                fx.cleanup().await;
                assert!(fx.has("tb-a"), "{case}");
                commands.retain(&HashSet::new());
                commands.observe("tb-a", true, now_ms() - hour - 10_000);
                commands.observe("tb-a", false, now_ms() - hour);
                fx.cleanup().await;
                assert!(!fx.worktree.exists(), "{case}");
            }
        }
    }

    #[tokio::test]
    async fn a_thread_with_a_command_settles_and_sleeps_after_it_ended() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let settings = json!({ "unloadGraceSeconds": 1, "sidebarAutoSettleAfterDays": 1 });
        store
            .update_settings_patch(settings.as_object().unwrap())
            .unwrap();
        let shell = |argv: Value| {
            json!({
                "address": "t-1", "state": "live", "status": null, "pid": 7, "cwd": "/tmp",
                "foreground": { "pid": 9, "name": argv[0], "argv": argv }
            })
        };
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp", "tabs": [{
                "id": "tb-1", "name": "demo",
                "root": { "id": "p-1", "type": "block", "content": { "terminal": "t-1" } }
            }] }] }),
            vec![shell(json!(["make"]))],
        );
        let coordinator = make_coord(Arc::clone(&store), None);
        let old = now_ms() - 2 * 86_400_000;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(seed_row("tb-1", old)))
            .unwrap();
        let evaluate = async || {
            core_client.refresh_all().await.unwrap();
            evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;
            store.get_session("tb-1").unwrap().unwrap().0
        };
        for _ in 0..2 {
            let sess = evaluate().await;
            assert!(sess.is_settled() && !sess.is_dormant());
            tokio::time::sleep(Duration::from_millis(1_100)).await;
        }
        mock.state
            .lock()
            .unwrap()
            .terminals
            .insert("t-1".into(), shell(json!(["bash"])));
        assert!(
            !evaluate().await.is_dormant(),
            "the grace period starts now"
        );
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        assert!(evaluate().await.is_dormant());
    }

    #[test]
    fn unload_waits_for_the_output_of_a_command() {
        use crate::domain::session::{CommandHold, LiveRuntime};
        let mut row = seed_row("tb-1", 1_000);
        row.shelf_state = "settled".into();
        row.settled_at = Some(1_000);
        let sess = SessionAggregate::from_persisted_row(row);
        let policy = SessionAutomationPolicy {
            working_hysteresis_ms: 0,
            auto_settle_on_merge: false,
            auto_settle_days: None,
            keep_open_prs: false,
            unload_settled: true,
            unload_snoozed: false,
            unload_grace_ms: 10_000,
            auto_resume_on_unsettle: false,
        };
        for (commands, due) in [
            (CommandHold::default(), Some(11_000)),
            (CommandHold::Running, None),
            (
                CommandHold::Ended {
                    at: 50_000,
                    output_until: 0,
                },
                Some(60_000),
            ),
            (
                CommandHold::Ended {
                    at: 50_000,
                    output_until: 90_000,
                },
                Some(90_000),
            ),
        ] {
            let rt = LiveRuntime {
                has_term_pane: true,
                commands,
                ..Default::default()
            };
            let expected = due.map_or(
                UnloadEligibility::Ineligible,
                UnloadEligibility::DeferredUntil,
            );
            assert_eq!(sess.unload_eligibility(&rt, &policy, 1_000), expected);
        }
    }

    #[tokio::test]
    async fn run_storage_cleanup_keeps_worktree_shared_with_a_thread_that_is_not_due() {
        for other in [None, Some(0)] {
            let fx = shared_worktree_fixture(
                [Some(8), other],
                json!({ "worktreeCleanup": after_one_day("never") }),
            )
            .await;
            let run = fx.cleanup().await;
            assert_eq!(run["counts"]["removed"], json!(0), "{other:?}: {run}");
            assert_eq!(run["entries"][0]["reason"], json!("in-use-kept"), "{run}");
            assert!(fx.worktree.exists() && fx.has("tb-a") && fx.has("tb-b"));
        }
    }

    #[tokio::test]
    async fn run_storage_cleanup_handles_tab_listed_twice_in_layout() {
        let fx = shared_worktree_fixture(
            [Some(8), Some(8)],
            json!({ "worktreeCleanup": after_one_day("never") }),
        )
        .await;
        {
            let mut st = fx.mock.state.lock().unwrap();
            let tabs = st.doc["spaces"][0]["tabs"].as_array_mut().unwrap();
            let twin = tabs[0].clone();
            tabs.push(twin);
            st.doc_version += 1;
        }
        fx.core_client.refresh_all().await.unwrap();
        assert_eq!(fx.core_client.snapshot().await.spaces[0].tabs.len(), 3);

        let run = tokio::time::timeout(Duration::from_secs(20), fx.cleanup())
            .await
            .expect("cleanup must not wait for a lock it already holds");
        assert_eq!(run["counts"]["removed"], json!(2), "{run}");
        assert!(!fx.worktree.exists() && !fx.has("tb-a") && !fx.has("tb-b"));
    }

    #[tokio::test]
    async fn run_storage_cleanup_rechecks_shared_threads_after_waiting_for_locks() {
        for change in ["settled-again", "working"] {
            let fx = shared_worktree_fixture(
                [Some(8), Some(8)],
                json!({ "worktreeCleanup": after_one_day("never") }),
            )
            .await;
            let tab_locks = fx.coordinator.tab_locks();
            let held = tab_locks.lock("tb-b").await;
            let change_while_waiting = async {
                // Cleanup owns `tb-a` and is now waiting for `tb-b`.
                while tab_locks.try_lock("tb-a").is_some() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                if change == "settled-again" {
                    let (meta, _) = fx.store.get_session("tb-a").unwrap().unwrap();
                    let mut row = meta.to_persisted_row();
                    row.settled_at = Some(now_ms());
                    fx.store
                        .upsert_session(&SessionAggregate::from_persisted_row(row))
                        .unwrap();
                } else {
                    let mut snap = (*fx.core_client.snapshot().await).clone();
                    let pane = snap.panes.iter_mut().find(|p| p.tab == "tb-a").unwrap();
                    pane.status = "working".into();
                    fx.core_client.set_snapshot_for_test(snap).await;
                }
                drop(held);
            };
            let (run, ()) = tokio::time::timeout(Duration::from_secs(20), async {
                tokio::join!(fx.cleanup(), change_while_waiting)
            })
            .await
            .unwrap();
            assert_eq!(run["counts"]["removed"], json!(0), "{change}: {run}");
            assert_eq!(run["counts"]["kept"], json!(2), "{change}: {run}");
            assert!(fx.worktree.exists() && fx.has("tb-a") && fx.has("tb-b"));
        }
    }

    #[tokio::test]
    async fn remove_worktree_guarded_rolls_back_when_excluded_tab_starts_working() {
        // The terminals run outside the worktree, so only the activity of `tb-a` can protect it.
        let lead = |status: &str| json!({ "address": "t-a", "status": status, "state": "live", "cwd": "/tmp" });
        let child = json!({ "address": "t-child", "parent": "t-a", "status": "idle", "state": "live", "cwd": "/tmp" });
        for (case, terminals, removed) in [
            ("idle", vec![lead("idle")], true),
            ("working", vec![lead("working")], false),
            ("live child", vec![lead("idle"), child], false),
        ] {
            let fx = shared_worktree_fixture([Some(8), Some(8)], json!({})).await;
            let res = remove_worktree_guarded_with_hook(
                &fx.store,
                &fx.core_client,
                fx.coordinator.tab_locks(),
                &fx.worktree.to_string_lossy(),
                "never",
                &["tb-a", "tb-b"],
                &HashSet::from(["t-a".to_string()]),
                || async {
                    let mut st = fx.mock.state.lock().unwrap();
                    st.doc["spaces"][0]["tabs"][0]["root"] = json!({ "id": "p-tb-a", "type": "block",
                        "content": { "type": "terminal", "terminal": "t-a" } });
                    st.doc_version += 1;
                    for t in terminals {
                        let address = t["address"].as_str().unwrap().to_string();
                        st.terminals.insert(address, t);
                    }
                },
            )
            .await;
            let expected = if removed { "removed" } else { "in-use-kept" };
            assert_eq!(res, (removed, expected), "{case}");
            assert_eq!(fx.worktree.exists(), !removed, "{case}");
        }
    }

    #[tokio::test]
    async fn run_storage_cleanup_applies_strictest_keep_policy_of_shared_worktree() {
        // Overrides give `tb-a` "never" and `tb-b` (in `web/`) "uncommitted-changes".
        let fx = shared_worktree_fixture([Some(8), Some(8)], json!({})).await;
        let root = fx.worktree.to_string_lossy();
        let settings = json!({
            "worktreeCleanup": after_one_day("never"),
            "projectCleanupOverrides": {
                format!("local::{root}/web"): after_one_day("uncommitted-changes"),
            },
        });
        fx.store
            .update_settings_patch(settings.as_object().unwrap())
            .unwrap();
        fs::write(fx.worktree.join("draft.txt"), "wip").unwrap();

        let run = fx.cleanup().await;
        assert_eq!(run["counts"]["kept"], json!(2), "{run}");
        assert_eq!(run["entries"][0]["reason"], json!("dirty-kept"), "{run}");
        assert!(fx.worktree.exists() && fx.has("tb-a") && fx.has("tb-b"));

        fs::remove_file(fx.worktree.join("draft.txt")).unwrap();
        let run = fx.cleanup().await;
        assert_eq!(run["counts"]["removed"], json!(2), "{run}");
        assert!(!fx.worktree.exists());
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
    async fn run_storage_cleanup_does_not_rearchive_or_recount_already_archived_thread() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};
        use crate::protocol::domain::GitInfoRecord;

        let dir = TempDir::new().unwrap();
        let sp_dir = dir.path().join("repo");
        fs::create_dir_all(sp_dir.join(".git")).unwrap();

        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(16)));
        let core_client = CoreClient::new(PathBuf::from("/nonexistent/core.sock"));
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

        let mut r = seed_row("tb-arch-nonwt", old_ts);
        r.title = "Archived Non-Worktree".into();
        r.shelf_state = "archived".into();
        r.settled_at = Some(old_ts);
        r.settled_reason = Some("manual".into());
        r.archived_at = Some(old_ts);
        r.dormant = true;
        r.unloaded_at = Some(old_ts);
        r.snapshot = Some(SessionSnapshot {
            tab_id: "tb-arch-nonwt".into(),
            agent: "shell".into(),
            cwd: sp_dir.to_string_lossy().into(),
            title: "Archived Non-Worktree".into(),
            captured_at: old_ts,
            ..Default::default()
        });
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r))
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

        let summary = run_storage_cleanup(&coordinator, &core_client, false).await;
        assert_eq!(summary["lastRun"]["counts"]["removed"], json!(0));
        assert!(summary["lastRun"]["entries"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn f05_snooze_expired_unloaded_thread_auto_resumes_and_preserves_woke_from_snooze() {
        let dir = TempDir::new().unwrap();
        let repo_dir = dir.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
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
        let mut r = seed_row("tb-snz", now - 10_000);
        r.title = "Snoozed".into();
        r.title_source = "auto".into();
        r.updated_at = now - 5_000;
        r.last_activity_at = now - 5_000;
        r.shelf_state = "snoozed".into();
        r.snoozed_at = Some(now - 5_000);
        r.snoozed_until = Some(now - 500);
        r.dormant = true;
        r.unloaded_at = Some(now - 4_000);
        r.snapshot = Some(SessionSnapshot {
            tab_id: "tb-snz".into(),
            agent: "shell".into(),
            cwd: repo_dir.to_string_lossy().into(),
            title: "Snoozed".into(),
            captured_at: now - 4_000,
            ..Default::default()
        });
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r))
            .unwrap();

        evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;

        let (rec, _) = store.get_session("tb-snz").unwrap().unwrap();
        assert!(!rec.is_dormant());
        assert!(rec.wake().is_some());
        assert!(rec.snoozed_until().is_none());
        let st = mock.state.lock().unwrap();
        assert!(
            st.doc["spaces"][0]["tabs"][0]["root"]["children"][0]["content"]["terminal"]
                .is_string()
        );
    }

    #[tokio::test]
    async fn f20_f21_unchanged_safety_force_respects_mode_off_and_override_isolation() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};
        use crate::protocol::domain::GitInfoRecord;

        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let core_client = CoreClient::new(PathBuf::from("/nonexistent/core.sock"));
        let now = now_ms();
        let old = now - 5 * 86_400_000;

        let sp_dir = dir.path().join("repo");
        let wt_dirty_main = dir.path().join("wt-override-dirty");
        fs::create_dir_all(&sp_dir).unwrap();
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
        fs::write(sp_dir.join("a.txt"), "1\n").unwrap();
        git_in_sp(&["add", "."]);
        git_in_sp(&["commit", "-q", "-m", "init"]);
        git_in_sp(&[
            "worktree",
            "add",
            "-b",
            "br-ov",
            wt_dirty_main.to_str().unwrap(),
        ]);
        fs::write(wt_dirty_main.join("dirty.txt"), "unsaved\n").unwrap();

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
            fs::create_dir_all(&cwd_p).unwrap();
            let mut r = seed_row(tid, old);
            r.shelf_state = "settled".into();
            r.settled_at = Some(old);
            r.dormant = true;
            r.unloaded_at = Some(old);
            r.snapshot = Some(SessionSnapshot {
                tab_id: (*tid).into(),
                agent: "shell".into(),
                cwd: cwd_p.to_string_lossy().into(),
                captured_at: old,
                ..Default::default()
            });
            store
                .upsert_session(&SessionAggregate::from_persisted_row(r))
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

        let off_sum = run_storage_cleanup(&coordinator, &core_client, true).await;
        assert_eq!(off_sum["lastRun"]["counts"]["removed"], json!(0));
        assert!(store.get_session("tb-dirty").unwrap().is_some());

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

        let ov_sum = run_storage_cleanup(&coordinator, &core_client, true).await;
        assert_eq!(ov_sum["lastRun"]["counts"]["removed"], json!(0));
        assert!(wt_dirty_main.exists());
        assert!(store.get_session("tb-unknown").unwrap().is_some());
        assert!(store.get_session("tb-ahead").unwrap().is_some());
        assert!(store.get_session("tb-dirty").unwrap().is_some());
    }

    #[tokio::test]
    async fn pending_prs_settle_only_own_finished_prs_when_idle_and_unsettle_sticks() {
        use crate::protocol::domain::{GitInfoRecord, PrInfoRecord};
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
        let now = now_ms();
        let active = |id: &str| SessionAggregate::from_persisted_row(seed_row(id, now));
        for id in ["tb-guess", "tb-own", "tb-busy", "tb-mixed"] {
            store.upsert_session(&active(id)).unwrap();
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
            ingest_push_labels(&store, &core_client, &snap, "tb-own", &own_panes, None).await,
            1
        );
        let labels = mock.state.lock().unwrap().terminals["t-own"]["labels"].clone();
        assert!(labels.get("keep.push.1-1-0").is_none(), "{labels}");
        assert_eq!(labels["keep.agent"], "claude");

        let resolve = |tab: &str, branch: &str, number: i64, state: &str| {
            store
                .record_pending_push(tab, "github.com/o/r", branch, "s", now)
                .unwrap();
            let row = store
                .list_pending_prs()
                .unwrap()
                .into_iter()
                .find(|r| r.tab_id == tab && r.branch == branch)
                .unwrap();
            assert!(
                store
                    .update_pending_pr_lookup(
                        &row,
                        &crate::store::PrLookup {
                            number,
                            state: state.into(),
                            ..Default::default()
                        },
                        now,
                    )
                    .unwrap()
                    .is_some()
            );
        };
        let own = store.list_pending_prs().unwrap();
        assert_eq!(own.len(), 1);
        assert!(
            store
                .update_pending_pr_lookup(
                    &own[0],
                    &crate::store::PrLookup {
                        number: 7,
                        state: "MERGED".into(),
                        title: "own work".into(),
                        ..Default::default()
                    },
                    now,
                )
                .unwrap()
                .is_some()
        );
        resolve("tb-busy", "feat-busy", 8, "MERGED");
        resolve("tb-mixed", "feat-a", 9, "MERGED");
        resolve("tb-mixed", "feat-b", 10, "OPEN");
        let mut pending_forest = LiveTerminalForest::default();
        pending_forest.rebuild(
            &snap,
            &store.list_sessions().unwrap(),
            &BTreeMap::new(),
            &BTreeMap::new(),
            now,
        );
        let forest = Arc::new(tokio::sync::RwLock::new(pending_forest));
        let coordinator = SessionCoordinator::new(
            "core-test",
            Arc::clone(&store),
            Arc::new(TabLockRegistry::new()),
            Arc::clone(&forest),
            Some(EventBus::new(32)),
        );

        let eval = async || {
            evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;
            coordinator.settle_checks().pass_all();
            evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;
        };
        let pending_of = |tab: &str| {
            store
                .list_pending_prs()
                .unwrap()
                .into_iter()
                .filter(|r| {
                    r.tab_id == tab && (r.is_waiting() || r.prs.iter().any(|p| !p.is_consumed()))
                })
                .count()
        };
        eval().await;
        assert!(!store.get_session("tb-own").unwrap().unwrap().0.is_settled());
        assert_eq!(
            pending_of("tb-own"),
            1,
            "pending child failure defers PR settlement"
        );
        assert!(forest.write().await.clear_recent_failed("tb-own"));
        eval().await;

        assert!(
            !store
                .get_session("tb-guess")
                .unwrap()
                .unwrap()
                .0
                .is_settled()
        );
        let (own_t, own_prs) = store.get_session("tb-own").unwrap().unwrap();
        assert!(own_t.is_settled());
        assert_eq!(
            own_t.to_persisted_row().settled_reason.as_deref(),
            Some("pr_merged")
        );
        assert_eq!(
            pending_of("tb-own"),
            0,
            "settling consumes the pending list"
        );
        // The consumed PR stays tracked for the session, so the settled row still shows what it shipped.
        assert_eq!(own_prs.len(), 1);
        assert_eq!(
            (
                own_prs[0].number,
                own_prs[0].state.as_deref(),
                own_prs[0].title.as_str()
            ),
            (Some(7), Some("MERGED"), "own work")
        );
        assert!(
            !store
                .get_session("tb-busy")
                .unwrap()
                .unwrap()
                .0
                .is_settled()
        );
        assert_eq!(pending_of("tb-busy"), 1, "busy thread keeps its list");
        assert!(
            !store
                .get_session("tb-mixed")
                .unwrap()
                .unwrap()
                .0
                .is_settled()
        );
        assert_eq!(pending_of("tb-mixed"), 2);

        // User unsettles: nothing re-settles it on later ticks.
        store.upsert_session(&active("tb-own")).unwrap();
        eval().await;
        assert!(!store.get_session("tb-own").unwrap().unwrap().0.is_settled());

        // The busy thread settles on the first tick after it goes idle.
        mock.state
            .lock()
            .unwrap()
            .terminals
            .get_mut("t-busy")
            .unwrap()["status"] = json!("idle");
        core_client.refresh_all().await.unwrap();
        eval().await;
        let (busy_t, _) = store.get_session("tb-busy").unwrap().unwrap();
        assert!(busy_t.is_settled());
        assert_eq!(pending_of("tb-busy"), 0);
    }

    type GitHubPrs = BTreeMap<&'static str, Vec<(i64, &'static str)>>;

    /// An idle thread `tb` that resumed after #1 of branch `a` was merged, and whose #9 of branch `b` was just
    /// seen merged.
    struct SettleFixture {
        dir: TempDir,
        mock: Arc<crate::core_client::test_mock::MockCore>,
        core_client: Arc<CoreClient>,
        coordinator: SessionCoordinator,
        /// GitHub's PRs by branch; `None` while it cannot be read.
        github: std::cell::RefCell<Option<GitHubPrs>>,
        calls: std::cell::Cell<usize>,
        looked_up_at: std::cell::RefCell<HashMap<(String, String), i64>>,
    }

    impl SettleFixture {
        async fn new(last_activity_at: i64) -> Self {
            Self::with_a_merged_at(last_activity_at, now_ms()).await
        }

        async fn with_a_merged_at(last_activity_at: i64, a_merged_at: i64) -> Self {
            let dir = TempDir::new().unwrap();
            let store = Arc::new(Store::open_in_memory().unwrap());
            store
                .update_settings_patch(&Map::from_iter([
                    ("unloadSettledWhenIdle".into(), json!(false)),
                    ("sidebarAutoSettleAfterDays".into(), json!(1)),
                ]))
                .unwrap();
            let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
                dir.path(),
                json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp/demo", "tabs": [
                    { "id": "tb", "name": "tb", "root": { "id": "p", "type": "block", "content": { "terminal": "t" } } }
                ] }] }),
                vec![
                    json!({ "address": "t", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
                ],
            );
            core_client.refresh_all().await.unwrap();
            store
                .upsert_session(&SessionAggregate::from_persisted_row(seed_row(
                    "tb",
                    last_activity_at,
                )))
                .unwrap();
            let now = now_ms();
            for (branch, number, at) in [("a", 1, a_merged_at), ("b", 9, now)] {
                let pushed = store.record_pending_push("tb", "github.com/o/r", branch, "s", at);
                assert!(pushed.unwrap().is_some());
                let rows = store.list_pending_prs().unwrap();
                let row = rows.iter().find(|r| r.branch == branch).unwrap();
                let merged = crate::store::PrLookup {
                    number,
                    state: "MERGED".into(),
                    ..Default::default()
                };
                let seen = store.update_pending_pr_lookup(row, &merged, at);
                assert!(seen.unwrap().is_some());
                if branch == "a" {
                    store.consume_finished_pending_prs("tb", 0).unwrap();
                }
            }
            let looked_up =
                |branch: &str| (("github.com/o/r".to_string(), branch.to_string()), now);
            Self {
                dir,
                mock,
                core_client,
                coordinator: make_coord(store, Some(EventBus::new(32))),
                github: Some(BTreeMap::from([
                    ("a", vec![(1, "MERGED")]),
                    ("b", vec![(9, "MERGED")]),
                ]))
                .into(),
                calls: 0.into(),
                looked_up_at: HashMap::from([looked_up("a"), looked_up("b")]).into(),
            }
        }

        fn open_late_pr(&self) {
            let mut github = self.github.borrow_mut();
            let prs = github.as_mut().unwrap().get_mut("a").unwrap();
            prs.push((2, "OPEN"));
        }

        async fn eval(&self) {
            let app = self.dir.path();
            evaluate_deadlines_with_ctx(&self.coordinator, &self.core_client, app, None).await;
        }

        /// Runs the poller once and returns how often it called `gh`.
        async fn poll(&self, regular: bool) -> usize {
            self.calls.set(0);
            let gh = |args: Vec<String>| {
                self.calls.set(self.calls.get() + 1);
                let branch = args.iter().find_map(|a| a.strip_prefix("head=")).unwrap();
                let reply = self.github.borrow().as_ref().map(|github| {
                    let nodes: Vec<Value> = github[branch]
                        .iter()
                        .map(|(number, state)| {
                            json!({ "number": number, "state": state, "headRefOid": "s" })
                        })
                        .collect();
                    json!({ "data": { "repository": { "pullRequests": { "nodes": nodes } } } })
                });
                std::future::ready(reply.map(|r| r.to_string().into_bytes()))
            };
            let mut looked_up_at = self.looked_up_at.take();
            crate::workers::pending_prs::refresh_pending_prs_throttled(
                &self.coordinator,
                gh,
                &Notify::new(),
                &mut looked_up_at,
                crate::workers::pending_prs::FINISHED_BRANCH_RECHECK_INTERVAL_MS,
                regular,
            )
            .await;
            self.looked_up_at.replace(looked_up_at);
            self.calls.get()
        }

        async fn set_status(&self, status: &str) {
            self.mock
                .state
                .lock()
                .unwrap()
                .terminals
                .get_mut("t")
                .unwrap()["status"] = json!(status);
            self.core_client.refresh_all().await.unwrap();
        }

        fn settled(&self) -> Option<String> {
            let (session, _) = self.coordinator.store().get_session("tb").unwrap().unwrap();
            session.to_persisted_row().settled_reason
        }

        fn shows(&self, number: i64) -> bool {
            let (_, prs) = self.coordinator.store().get_session("tb").unwrap().unwrap();
            prs.iter().any(|p| p.number == Some(number))
        }
    }

    #[tokio::test]
    async fn a_thread_settles_only_after_all_its_branches_were_looked_up_again() {
        // #2 was opened on branch `a` after its last lookup, which is not due again for five minutes.
        let f = SettleFixture::new(now_ms()).await;
        f.open_late_pr();
        f.eval().await;
        assert_eq!(f.settled(), None);
        assert_eq!(f.poll(false).await, 2, "one lookup per branch");
        assert!(f.shows(2));
        f.eval().await;
        assert_eq!(f.settled(), None, "#2 is open");
        assert_eq!(f.poll(false).await, 0, "nothing is about to settle");

        // Without a late PR the same lookups let it settle.
        let f = SettleFixture::new(now_ms()).await;
        f.eval().await;
        assert_eq!(f.poll(false).await, 2);
        f.eval().await;
        assert_eq!(f.settled().as_deref(), Some("pr_merged"));
        assert_eq!(f.poll(false).await, 0);
    }

    #[tokio::test]
    async fn a_settle_looks_up_branches_too_old_for_regular_polling() {
        let f = SettleFixture::with_a_merged_at(now_ms(), now_ms() - 3 * 3_600_000).await;
        f.looked_up_at.take();
        assert_eq!(f.poll(true).await, 1, "only `b` is polled");
        f.open_late_pr();
        f.eval().await;
        assert_eq!(f.poll(false).await, 2);
        f.eval().await;
        assert_eq!(f.settled(), None);
        assert!(f.shows(2));

        // Without a late PR the old branch is read once, and the thread settles.
        let f = SettleFixture::with_a_merged_at(now_ms(), now_ms() - 3 * 3_600_000).await;
        f.eval().await;
        assert_eq!(f.poll(false).await, 2);
        f.eval().await;
        assert_eq!(f.settled().as_deref(), Some("pr_merged"));
        assert_eq!(f.poll(true).await, 0);
    }

    #[tokio::test]
    async fn a_thread_that_worked_after_the_lookup_needs_another_one() {
        let f = SettleFixture::new(now_ms()).await;
        f.eval().await;
        f.poll(false).await;
        // The agent opens #2 as its last step before it goes idle.
        f.set_status("working").await;
        f.eval().await;
        f.open_late_pr();
        f.set_status("idle").await;
        f.eval().await;
        assert_eq!(f.settled(), None);
        f.poll(false).await;
        f.eval().await;
        assert_eq!(f.settled(), None);
        assert!(f.shows(2));
    }

    #[tokio::test]
    async fn a_failed_lookup_never_settles_on_prs_but_does_not_stop_the_inactive_settle() {
        let f = SettleFixture::new(now_ms()).await;
        let github = f.github.take();
        f.eval().await;
        assert_eq!(f.poll(false).await, 2);
        f.eval().await;
        assert_eq!(f.settled(), None);
        assert_eq!(f.poll(false).await, 0, "not retried at once");
        f.github.replace(github);
        f.eval().await;
        assert_eq!(f.settled(), None);

        let f = SettleFixture::new(now_ms() - 2 * 86_400_000).await;
        f.github.take();
        f.eval().await;
        assert_eq!(f.settled(), None, "the lookup comes first");
        f.poll(false).await;
        f.eval().await;
        assert_eq!(f.settled().as_deref(), Some("inactive"));
    }

    #[tokio::test]
    async fn a_result_a_busy_tab_could_not_take_is_looked_up_on_the_next_poll() {
        let f = SettleFixture::new(now_ms()).await;
        f.open_late_pr();
        f.coordinator
            .store()
            .consume_finished_pending_prs("tb", 0)
            .unwrap();
        // Both branches are due by their age.
        f.looked_up_at.borrow_mut().extend(["a", "b"].map(|b| {
            (
                ("github.com/o/r".to_string(), b.to_string()),
                now_ms() - 600_000,
            )
        }));
        let guard = f.coordinator.tab_locks().lock("tb").await;
        assert_eq!(f.poll(true).await, 2);
        assert!(!f.shows(2));
        drop(guard);
        assert_eq!(f.poll(true).await, 2);
        assert!(f.shows(2));
    }

    #[tokio::test]
    async fn keep_open_prs_guards_inactive_settle_with_merge_settle_off() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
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
        let mk_sess = |id: &str, last_activity_at: i64| {
            SessionAggregate::from_persisted_row(seed_row(id, last_activity_at))
        };
        let two_days_ago = now - 2 * 86_400_000;
        store
            .upsert_session(&mk_sess("tb-open", two_days_ago))
            .unwrap();
        store
            .upsert_session(&mk_sess("tb-plain", two_days_ago))
            .unwrap();
        store.upsert_session(&mk_sess("tb-done", now)).unwrap();
        for (tab, number, state) in [("tb-open", 1, "OPEN"), ("tb-done", 2, "MERGED")] {
            store
                .record_pending_push(tab, "github.com/o/r", "b", "s", now)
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
                )
                .unwrap();
        }

        evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;

        assert!(
            !store
                .get_session("tb-open")
                .unwrap()
                .unwrap()
                .0
                .is_settled(),
            "an open tracked PR keeps an inactive thread even with merge settle off"
        );
        let (plain, _) = store.get_session("tb-plain").unwrap().unwrap();
        assert!(plain.is_settled());
        assert_eq!(
            plain.to_persisted_row().settled_reason.as_deref(),
            Some("inactive")
        );
        assert!(
            !store
                .get_session("tb-done")
                .unwrap()
                .unwrap()
                .0
                .is_settled(),
            "merge settle is off"
        );
    }

    #[test]
    fn pending_push_rows_require_thread_reset_after_finish_and_cascade() {
        let store = Store::open_in_memory().unwrap();
        assert!(
            store
                .record_pending_push("tb-x", "github.com/o/r", "b", "s1", 10)
                .unwrap()
                .is_none()
        );
        let mut r = seed_row("tb-x", 10);
        r.space_id.clear();
        r.title = "x".into();
        r.title_source = "auto".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r))
            .unwrap();
        assert!(
            store
                .record_pending_push("tb-x", "github.com/o/r", "b", "s1", 10)
                .unwrap()
                .is_some()
        );
        assert!(
            store
                .record_pending_push("tb-x", "github.com/o/r", "b", "s2", 20)
                .unwrap()
                .is_some()
        );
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
        assert!(
            store
                .update_pending_pr_lookup(&stale, &merged_1, 30)
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .update_pending_pr_lookup(&rows[0], &merged_1, 30)
                .unwrap()
                .is_some()
        );

        // Pushing again after the PR finished waits for a PR with the new commit and keeps the old one.
        store
            .record_pending_push("tb-x", "github.com/o/r", "b", "s3", 40)
            .unwrap();
        let rows = store.list_pending_prs().unwrap();
        assert_eq!(rows[0].waiting_sha, "s3");
        assert_eq!(rows[0].prs[0].number, 1);
        assert_eq!(rows[0].confirmed_at, 40);

        // A fresh push survives consuming the finished PR; deleting the session drops everything.
        assert_eq!(store.consume_finished_pending_prs("tb-x", 0).unwrap().0, 1);
        assert_eq!(store.list_pending_prs().unwrap()[0].waiting_sha, "s3");
        store.delete_session("tb-x").unwrap();
        assert!(store.list_pending_prs().unwrap().is_empty());
    }

    #[tokio::test]
    async fn reflog_push_goes_to_the_worktree_tab_unless_the_hook_already_named_another() {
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
            let mut r = seed_row(id, now);
            r.created_at = now - 60_000;
            r.title_source = "auto".into();
            store
                .upsert_session(&SessionAggregate::from_persisted_row(r))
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
        let coordinator = make_coord(Arc::clone(&store), None);

        // The hook's label for this push is still on tb-hook's terminal (not ingested yet): the reflog entry confirms
        // it there, and the lone tab in the pushed worktree must not be credited as well.
        git_pr.requeue_observed_pushes(vec![push("feat")]);
        attribute_observed_pushes(&coordinator, &core_client, &git_pr).await;
        let rows = store.list_pending_prs().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].tab_id.as_str(), rows[0].confirmed_at),
            ("tb-hook", now)
        );

        // A claim already saved is confirmed in place; the same entry seen again changes nothing.
        store
            .record_claimed_push("tb-hook", "github.com/o/r", "feat-1", &sha, now - 2_000)
            .unwrap();
        let saved = |branch: &str| {
            let rows = store.list_pending_prs().unwrap();
            let rows: Vec<_> = rows.into_iter().filter(|r| r.branch == branch).collect();
            assert_eq!(rows.len(), 1);
            rows[0].clone()
        };
        assert_eq!(saved("feat-1").confirmed_at, 0);
        for _ in 0..2 {
            git_pr.requeue_observed_pushes(vec![push("feat-1")]);
            attribute_observed_pushes(&coordinator, &core_client, &git_pr).await;
            let row = saved("feat-1");
            assert_eq!((row.tab_id.as_str(), row.confirmed_at), ("tb-hook", now));
        }
        for branch in ["feat", "feat-1"] {
            store.delete_pending_pr(&saved(branch)).unwrap();
        }

        // Without a hook record, the push goes to the tab working in the worktree at the pushed commit.
        git_pr.requeue_observed_pushes(vec![push("feat-2")]);
        attribute_observed_pushes(&coordinator, &core_client, &git_pr).await;
        let rows = store.list_pending_prs().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].tab_id.as_str(), rows[0].branch.as_str()),
            ("tb-wt", "feat-2")
        );

        // A slow push: the hook's saved claim for tb-hook is older than the claim window. The lone tab at the
        // pushed commit still does not take it without a push command or busy agent of its own.
        store
            .record_claimed_push(
                "tb-hook",
                "github.com/o/r",
                "feat-3",
                &sha,
                now - 10 * 60_000,
            )
            .unwrap();
        git_pr.requeue_observed_pushes(vec![push("feat-3")]);
        attribute_observed_pushes(&coordinator, &core_client, &git_pr).await;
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
        let dir = TempDir::new().unwrap();
        let repo_dir = dir.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(32);
        let coordinator = make_coord(Arc::clone(&store), Some(events.clone()));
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
        let mut r = seed_row("tb-snz-live", now - 5_000);
        r.created_at = now - 10_000;
        r.title = "Live Snoozed".into();
        r.title_source = "auto".into();
        r.shelf_state = "snoozed".into();
        r.snoozed_at = Some(now - 5_000);
        r.snoozed_until = Some(now - 100);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r))
            .unwrap();

        let mut last_views = BTreeMap::new();
        let mut rx = events.subscribe();

        evaluate_deadlines_inner(
            &coordinator,
            &core_client,
            dir.path(),
            None,
            None,
            Some(&mut last_views),
        )
        .await;

        let mut woke_views = Vec::new();
        while let Ok(env) = rx.try_recv() {
            if let DomainEvent::SessionUpserted { ref session, .. } = env.event {
                woke_views.push((**session).clone());
            }
        }
        assert_eq!(
            woke_views.len(),
            1,
            "SnoozeExpired must publish SessionUpserted"
        );
        let v = woke_views
            .iter()
            .find(|s| s.id == "tb-snz-live")
            .expect("view for tb-snz-live");
        assert_eq!(v.shelf, "active");
        assert_eq!(
            v.primary_attention.as_ref().map(|a| a.kind.as_str()),
            Some("woke")
        );
        assert!(
            session_views_equal_ignoring_epoch(last_views.get("tb-snz-live").unwrap(), v),
            "last_views must track latest SessionView for tb-snz-live"
        );

        // Second cycle with no deadline mutations must emit 0 SessionUpserted events.
        evaluate_deadlines_inner(
            &coordinator,
            &core_client,
            dir.path(),
            None,
            None,
            Some(&mut last_views),
        )
        .await;
        let mut noop_live = 0usize;
        while let Ok(env) = rx.try_recv() {
            if matches!(env.event, DomainEvent::SessionUpserted { .. }) {
                noop_live += 1;
            }
        }
        assert_eq!(
            noop_live, 0,
            "no-op deadline cycle must not emit SessionUpserted"
        );
    }

    #[tokio::test]
    async fn run_storage_cleanup_handles_already_deleted_worktree_dirs() {
        use crate::protocol::domain::GitInfoRecord;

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
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let now = now_ms();
        let old_ts = now - 5 * 86_400_000;

        for (tid, wt_path) in [
            ("tb-del", &gone_wt_del),
            ("tb-arch", &gone_wt_arch),
            ("tb-only", &gone_wt_only),
        ] {
            let wt_str = wt_path.to_string_lossy().into_owned();
            let mut r = seed_row(tid, old_ts);
            r.shelf_state = "settled".into();
            r.settled_at = Some(old_ts);
            r.dormant = true;
            r.unloaded_at = Some(old_ts);
            r.snapshot = Some(SessionSnapshot {
                tab_id: tid.into(),
                agent: "claude".into(),
                cwd: wt_str.clone(),
                ..Default::default()
            });
            store
                .upsert_session(&SessionAggregate::from_persisted_row(r))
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
        let res_only = run_storage_cleanup(&coordinator, &core_client, false).await;
        assert_eq!(res_only["lastRun"]["counts"]["removed"], json!(0));
        assert!(store.get_session("tb-only").unwrap().is_some());

        // 2. archive_thread archives tb-arch instead of getting stuck on missing worktree dir.
        store
            .update_settings_patch(&rule_settings("archive_thread"))
            .unwrap();
        let res_arch = run_storage_cleanup(&coordinator, &core_client, false).await;
        assert!(res_arch["lastRun"]["counts"]["removed"].as_i64().unwrap() >= 1);
        assert!(
            store
                .get_session("tb-arch")
                .unwrap()
                .unwrap()
                .0
                .archived_at()
                .is_some()
        );

        // 3. delete_thread deletes tb-del even though its worktree directory was already gone.
        store
            .update_settings_patch(&rule_settings("delete_thread"))
            .unwrap();
        let res_del = run_storage_cleanup(&coordinator, &core_client, false).await;
        assert!(res_del["lastRun"]["counts"]["removed"].as_i64().unwrap() >= 1);
        assert!(store.get_session("tb-del").unwrap().is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_storage_cleanup_preserves_thread_when_workspace_inaccessible() {
        use crate::protocol::domain::GitInfoRecord;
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
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let now = now_ms();
        let old_ts = now - 5 * 86_400_000;
        let wt_str = wt_dir.to_string_lossy().into_owned();
        let mut r = seed_row("tb-locked", old_ts);
        r.title = "Locked WT".into();
        r.shelf_state = "settled".into();
        r.settled_at = Some(old_ts);
        r.dormant = true;
        r.unloaded_at = Some(old_ts);
        r.snapshot = Some(SessionSnapshot {
            tab_id: "tb-locked".into(),
            agent: "claude".into(),
            cwd: wt_str.clone(),
            ..Default::default()
        });
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r))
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

        let res = run_storage_cleanup(&coordinator, &core_client, false).await;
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
            store.get_session("tb-locked").unwrap().is_some(),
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

        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(64)));
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            EventBus::new(64),
            Arc::new(|| "core-test".into()),
        ));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx);

        let loop_started_ms = now_ms();
        spawn_background_loop(
            coordinator,
            Arc::clone(&core_client),
            Arc::clone(&git_pr),
            dir.path().to_path_buf(),
            Arc::new(Notify::new()),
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
        while poll_start.elapsed() < Duration::from_secs(10) {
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

        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(64)));
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            EventBus::new(64),
            Arc::new(|| "core-test".into()),
        ));
        let wake_notify = Arc::new(Notify::new());
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx);

        spawn_background_loop(
            coordinator,
            Arc::clone(&core_client),
            Arc::clone(&git_pr),
            dir.path().to_path_buf(),
            Arc::clone(&wake_notify),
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
        while lower_start.elapsed() < Duration::from_secs(8) {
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

        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            EventBus::new(32),
            Arc::new(|| "core-test".into()),
        ));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx);

        spawn_background_loop(
            coordinator,
            Arc::clone(&core_client),
            Arc::clone(&git_pr),
            dir.path().to_path_buf(),
            Arc::new(Notify::new()),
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
        let store = Arc::new(Store::open_in_memory().unwrap());
        let now = now_ms();

        // Past-due working_left_at on an archived thread and a live non-busy thread whose
        // reconcile already evaluated at `now`, plus a future working_left_at on tb-future.
        for (tid, archived_at, left_at) in [
            ("tb-arch", Some(now - 5_000), Some(now - 60_000)),
            ("tb-stale", None, Some(now - 60_000)),
            ("tb-future", None, Some(now + 3_000)),
        ] {
            let mut r = seed_row(tid, now - 70_000);
            r.title_source = "auto".into();
            r.last_status = "working".into();
            r.working_since = Some(now - 70_000);
            r.working_left_at = left_at;
            if let Some(arch) = archived_at {
                r.shelf_state = "archived".into();
                r.settled_at = Some(arch);
                r.archived_at = Some(arch);
            }
            store
                .upsert_session(&SessionAggregate::from_persisted_row(r))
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
        let tables = store.cached_tables_for_snapshot().unwrap();
        let settings = store.get_settings_map().unwrap();
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(16)));

        let dl = evaluate_deadlines_with_ctx(
            &coordinator,
            &core_client,
            dir.path(),
            Some(DeadlineEvalCtx {
                snap,
                settings,
                tables,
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

    #[tokio::test]
    async fn cleanup_closed_session_worktrees_respects_managed_settings_dirty_and_in_use_guards() {
        let dir = TempDir::new().unwrap();
        let wt_base = dir.path().join("managed-wts");
        let main_repo = dir.path().join("repo");
        fs::create_dir_all(&main_repo).unwrap();
        let run_g = |cwd: &Path, args: &[&str]| {
            let mut full = vec!["-c", "commit.gpgsign=false"];
            full.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run_g(&main_repo, &["init", "-q"]);
        run_g(&main_repo, &["config", "user.email", "qa@example.com"]);
        run_g(&main_repo, &["config", "user.name", "QA"]);
        fs::write(main_repo.join("README.md"), "hi\n").unwrap();
        run_g(&main_repo, &["add", "."]);
        run_g(&main_repo, &["commit", "--no-gpg-sign", "-q", "-m", "init"]);

        let wt_clean = wt_base.join("repo/wt-clean");
        let wt_dirty = wt_base.join("repo/wt-dirty");
        let wt_shared = wt_base.join("repo/wt-shared");
        let wt_unmanaged = dir.path().join("manual-wt");
        for (path, br) in [
            (&wt_clean, "br-clean"),
            (&wt_dirty, "br-dirty"),
            (&wt_shared, "br-shared"),
            (&wt_unmanaged, "br-unmanaged"),
        ] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            run_g(
                &main_repo,
                &["worktree", "add", "-q", "-b", br, &path.to_string_lossy()],
            );
        }
        fs::write(wt_dirty.join("untracked.txt"), "keep me\n").unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .update_settings_patch(
                json!({ "worktreeBaseDir": wt_base.to_string_lossy() })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();

        // Seed another active session holding wt_shared
        let mut other = seed_row("tb-other", now_ms());
        other.workspace_folder = wt_shared.to_string_lossy().into_owned();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(other))
            .unwrap();

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let tab_locks = TabLockRegistry::new();

        // 1. worktreeOnClose=false preserves clean managed worktree
        store
            .update_settings_patch(
                json!({ "worktreeCleanup": { "mode": "custom", "worktreeOnClose": false } })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();
        let r_off = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-clean".into(),
                folder: wt_clean.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(r_off, vec![("tb-clean".into(), false, "mode-off")]);
        assert!(wt_clean.exists());

        // 2. Enable worktreeOnClose=true: unmanaged, dirty, in-use, and project-override=off stay; clean is removed (branch preserved)
        let wt_proj_off = wt_base.join("repo/wt-proj-off");
        std::fs::create_dir_all(wt_proj_off.parent().unwrap()).unwrap();
        run_g(
            &main_repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "br-proj-off",
                &wt_proj_off.to_string_lossy(),
            ],
        );
        let main_ov_key = format!("local::{}", main_repo.to_string_lossy());
        store
            .update_settings_patch(
                json!({
                    "worktreeCleanup": { "mode": "custom", "worktreeOnClose": true },
                    "projectCleanupOverrides": {
                        main_ov_key: { "mode": "custom", "worktreeOnClose": false }
                    }
                })
                .as_object()
                .unwrap(),
            )
            .unwrap();
        let r_proj_off = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-proj-off".into(),
                folder: wt_proj_off.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(r_proj_off, vec![("tb-proj-off".into(), false, "mode-off")]);
        assert!(wt_proj_off.exists());
        store
            .update_settings_patch(
                json!({ "projectCleanupOverrides": {} })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();
        let res = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[
                ClosedWorktreeCandidate {
                    tab_id: "tb-unmanaged".into(),
                    folder: wt_unmanaged.to_string_lossy().into_owned(),
                },
                ClosedWorktreeCandidate {
                    tab_id: "tb-dirty".into(),
                    folder: wt_dirty.to_string_lossy().into_owned(),
                },
                ClosedWorktreeCandidate {
                    tab_id: "tb-shared".into(),
                    folder: wt_shared.to_string_lossy().into_owned(),
                },
                ClosedWorktreeCandidate {
                    tab_id: "tb-clean".into(),
                    folder: wt_clean.to_string_lossy().into_owned(),
                },
            ],
        )
        .await;
        assert_eq!(
            res,
            vec![
                ("tb-unmanaged".into(), false, "unmanaged-kept"),
                ("tb-dirty".into(), false, "dirty-kept"),
                ("tb-shared".into(), false, "in-use-kept"),
                ("tb-clean".into(), true, "removed"),
            ]
        );
        assert!(wt_unmanaged.exists());
        assert!(wt_dirty.exists());
        assert!(wt_shared.exists());
        assert!(!wt_clean.exists());

        // Branch remains intact in main_repo after worktree removal.
        let br_check = std::process::Command::new("git")
            .args(["show-ref", "--verify", "refs/heads/br-clean"])
            .current_dir(&main_repo)
            .output()
            .unwrap();
        assert!(br_check.status.success(), "branch must remain in main repo");

        // 3. Once the other session leaves, wt_shared can be removed.
        store.delete_session("tb-other").unwrap();
        let r_shared2 = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-shared".into(),
                folder: wt_shared.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(r_shared2, vec![("tb-shared".into(), true, "removed")]);
        assert!(!wt_shared.exists());
    }

    #[tokio::test]
    async fn remove_worktree_guarded_respects_ignored_files_and_incomplete_live_state() {
        fs_write_gitignore_regression_helper().await;
    }

    async fn fs_write_gitignore_regression_helper() {
        let dir = TempDir::new().unwrap();
        let wt_base = dir.path().join("managed-wts");
        let main_repo = dir.path().join("repo");
        fs::create_dir_all(&main_repo).unwrap();
        let run_g = |cwd: &Path, args: &[&str]| {
            let mut full = vec!["-c", "commit.gpgsign=false"];
            full.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run_g(&main_repo, &["init", "-q"]);
        run_g(&main_repo, &["config", "user.email", "qa@example.com"]);
        run_g(&main_repo, &["config", "user.name", "QA"]);
        fs::write(main_repo.join(".gitignore"), ".env\n").unwrap();
        fs::write(main_repo.join("README.md"), "hi\n").unwrap();
        run_g(&main_repo, &["add", "."]);
        run_g(&main_repo, &["commit", "--no-gpg-sign", "-q", "-m", "init"]);

        let wt_env = wt_base.join("repo/wt-env");
        let wt_reused = wt_base.join("repo/wt-reused");
        for (p, br) in [(&wt_env, "br-env"), (&wt_reused, "br-reused")] {
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            run_g(
                &main_repo,
                &["worktree", "add", "-q", "-b", br, &p.to_string_lossy()],
            );
        }
        fs::write(wt_env.join(".env"), "SECRET=keep\n").unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .update_settings_patch(
                json!({
                    "worktreeBaseDir": wt_base.to_string_lossy(),
                    "worktreeCleanup": {
                        "mode": "custom",
                        "worktreeOnClose": true,
                        "worktreeKeepWhen": "any-local-files"
                    }
                })
                .as_object()
                .unwrap(),
            )
            .unwrap();

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        let tab_locks = TabLockRegistry::new();

        // F3: disconnected or partially loaded live snapshot must fail closed before deleting.
        core_client
            .set_snapshot_for_test(crate::core_client::CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                doc_loaded: false,
                terminals_loaded: true,
                ..Default::default()
            })
            .await;
        let r_incomplete_doc = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-env".into(),
                folder: wt_env.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(
            r_incomplete_doc,
            vec![("tb-env".into(), false, "core-incomplete")]
        );
        assert!(wt_env.exists());

        core_client
            .set_snapshot_for_test(crate::core_client::CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                doc_loaded: true,
                terminals_loaded: false,
                ..Default::default()
            })
            .await;
        let r_incomplete_terms = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-env".into(),
                folder: wt_env.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(
            r_incomplete_terms,
            vec![("tb-env".into(), false, "core-incomplete")]
        );
        assert!(wt_env.exists());

        // Complete live state: F1 any-local-files keeps ignored .env, while uncommitted-changes removes it.
        core_client.refresh_all().await.unwrap();
        let r_any_local = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-env".into(),
                folder: wt_env.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(r_any_local, vec![("tb-env".into(), false, "dirty-kept")]);
        assert!(wt_env.exists());

        store
            .update_settings_patch(
                json!({
                    "worktreeCleanup": {
                        "mode": "custom",
                        "worktreeOnClose": true,
                        "worktreeKeepWhen": "uncommitted-changes"
                    }
                })
                .as_object()
                .unwrap(),
            )
            .unwrap();
        let r_uncommitted = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-env".into(),
                folder: wt_env.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(r_uncommitted, vec![("tb-env".into(), true, "removed")]);
        assert!(!wt_env.exists());

        // F2: if core opens a new space/tab referencing wt_reused AFTER the cached snapshot
        // was taken (without calling core_client.refresh_all()), pre-removal strict refresh must catch it.
        {
            let mut st = mock.state.lock().unwrap();
            st.doc = json!({
                "spaces": [{
                    "id": "sp-new",
                    "name": "repo",
                    "folder": wt_reused.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-other-new",
                        "name": "Reused",
                        "root": { "id": "p-new", "type": "block", "content": { "type": "terminal", "terminal": "tm-new" } }
                    }]
                }]
            });
            st.doc_version += 1;
        }
        let r_reused = cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &[ClosedWorktreeCandidate {
                tab_id: "tb-reused".into(),
                folder: wt_reused.to_string_lossy().into_owned(),
            }],
        )
        .await;
        assert_eq!(r_reused, vec![("tb-reused".into(), false, "in-use-kept")]);
        assert!(wt_reused.exists());
    }

    #[tokio::test]
    async fn remove_worktree_guarded_rolls_back_quarantine_when_reused_in_final_window() {
        let dir = TempDir::new().unwrap();
        let wt_base = dir.path().join("managed-wts");
        let main_repo = dir.path().join("repo");
        fs::create_dir_all(&main_repo).unwrap();
        let run_g = |cwd: &Path, args: &[&str]| {
            let mut full = vec!["-c", "commit.gpgsign=false"];
            full.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        run_g(&main_repo, &["init", "-q"]);
        run_g(&main_repo, &["config", "user.email", "qa@example.com"]);
        run_g(&main_repo, &["config", "user.name", "QA"]);
        fs::write(main_repo.join("README.md"), "hi\n").unwrap();
        run_g(&main_repo, &["add", "."]);
        run_g(&main_repo, &["commit", "--no-gpg-sign", "-q", "-m", "init"]);

        let wt_race = wt_base.join("repo/wt-race");
        let wt_sibling = wt_base.join("repo/wt-sibling");
        for (p, br) in [(&wt_race, "br-race"), (&wt_sibling, "br-sibling")] {
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            run_g(
                &main_repo,
                &["worktree", "add", "-q", "-b", br, &p.to_string_lossy()],
            );
        }

        let store = Arc::new(Store::open_in_memory().unwrap());
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let tab_locks = TabLockRegistry::new();
        let empty_terms = HashSet::new();

        let res = remove_worktree_guarded_with_hook(
            &store,
            &core_client,
            &tab_locks,
            &wt_race.to_string_lossy(),
            "uncommitted-changes",
            &["tb-closing"],
            &empty_terms,
            || async {
                assert!(
                    !wt_race.exists(),
                    "worktree must already be quarantined away from its original path during final window"
                );
                let mut st = mock.state.lock().unwrap();
                st.doc = json!({
                    "spaces": [{
                        "id": "sp-race",
                        "name": "repo",
                        "folder": wt_race.to_string_lossy(),
                        "tabs": [{
                            "id": "tb-late-open",
                            "name": "Race",
                            "root": { "id": "p-race", "type": "block", "content": { "type": "terminal", "terminal": "tm-race" } }
                        }]
                    }]
                });
                st.doc_version += 1;
            },
        )
        .await;

        assert_eq!(res, (false, "in-use-kept"));
        assert!(wt_race.exists(), "quarantined worktree must be rolled back");
        assert_eq!(
            fs::read_to_string(wt_race.join("README.md"))
                .unwrap()
                .trim(),
            "hi"
        );
        let leftovers: Vec<_> = fs::read_dir(wt_base.join("repo"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".keep-deleting-")
            })
            .collect();
        assert!(leftovers.is_empty(), "no quarantine dirs may remain");
        let wt_list_after_rollback = run_g(&main_repo, &["worktree", "list", "--porcelain"]);
        assert!(wt_list_after_rollback.contains("br-race"));
        assert!(wt_list_after_rollback.contains("br-sibling"));

        // Clear late tab reference and confirm normal two-phase removal prunes only wt_race admin entry.
        {
            let mut st = mock.state.lock().unwrap();
            st.doc = json!({ "spaces": [] });
            st.doc_version += 1;
        }
        core_client.refresh_all().await.unwrap();
        let res_ok = remove_worktree_guarded(
            &store,
            &core_client,
            &tab_locks,
            &wt_race.to_string_lossy(),
            "uncommitted-changes",
            &["tb-closing"],
            &empty_terms,
        )
        .await;
        assert_eq!(res_ok, (true, "removed"));
        assert!(!wt_race.exists());
        let wt_list_after_remove = run_g(&main_repo, &["worktree", "list", "--porcelain"]);
        assert!(!wt_list_after_remove.contains("br-race"));
        assert!(wt_list_after_remove.contains("br-sibling"));
        assert!(store.list_worktree_quarantines().unwrap().is_empty());
    }

    #[tokio::test]
    async fn remove_worktree_guarded_respects_acquisition_lease_and_quarantined_lock_key() {
        let dir = TempDir::new().unwrap();
        let wt_base = dir.path().join("managed-wts");
        let main_repo = dir.path().join("repo");
        fs::create_dir_all(&main_repo).unwrap();
        let run_g = |cwd: &Path, args: &[&str]| {
            let mut full = vec!["-c", "commit.gpgsign=false"];
            full.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", args);
        };
        run_g(&main_repo, &["init", "-q"]);
        run_g(&main_repo, &["config", "user.email", "qa@example.com"]);
        run_g(&main_repo, &["config", "user.name", "QA"]);
        fs::write(main_repo.join("README.md"), "hi\n").unwrap();
        run_g(&main_repo, &["add", "."]);
        run_g(&main_repo, &["commit", "--no-gpg-sign", "-q", "-m", "init"]);

        let wt_lease = wt_base.join("repo/wt-lease");
        fs::create_dir_all(wt_lease.parent().unwrap()).unwrap();
        run_g(
            &main_repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "br-lease",
                &wt_lease.to_string_lossy(),
            ],
        );

        let store = Arc::new(Store::open_in_memory().unwrap());
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let tab_locks = TabLockRegistry::new();
        let wt_canon = canonical_worktree_key(&wt_lease.to_string_lossy());

        // Active TTL lease blocks removal ("in-use-kept"); once expired/cleared, removal succeeds.
        tab_locks.lease_worktree(&wt_canon, std::time::Duration::from_secs(30));
        assert!(tab_locks.is_worktree_leased(&wt_canon));

        let empty_terms = HashSet::new();
        let res_leased = remove_worktree_guarded(
            &store,
            &core_client,
            &tab_locks,
            &wt_lease.to_string_lossy(),
            "uncommitted-changes",
            &["tb-lease"],
            &empty_terms,
        )
        .await;
        assert_eq!(res_leased, (false, "in-use-kept"));
        assert!(wt_lease.exists());

        tab_locks.clear_worktree_lease(&wt_canon);
        assert!(!tab_locks.is_worktree_leased(&wt_canon));
        let res_removed = remove_worktree_guarded(
            &store,
            &core_client,
            &tab_locks,
            &wt_lease.to_string_lossy(),
            "uncommitted-changes",
            &["tb-lease"],
            &empty_terms,
        )
        .await;
        assert_eq!(res_removed, (true, "removed"));
        assert!(!wt_lease.exists());

        // While removing (original path quarantined away), worktree_lock_key_for_folder
        // resolves both the root and subpaths to the same removing lock key.
        let wt_missing = dir.path().join("quarantined-missing/wt-q");
        let miss_canon = canonical_worktree_key(&wt_missing.to_string_lossy());
        tab_locks.mark_worktree_removing(&miss_canon);
        assert_eq!(
            worktree_lock_key_for_folder(&wt_missing.to_string_lossy(), &tab_locks).await,
            Some(format!("wt::{miss_canon}"))
        );
        assert_eq!(
            worktree_lock_key_for_folder(&wt_missing.join("sub").to_string_lossy(), &tab_locks)
                .await,
            Some(format!("wt::{miss_canon}"))
        );
        tab_locks.unmark_worktree_removing(&miss_canon);
    }

    #[tokio::test]
    async fn remove_worktree_guarded_restores_on_cancellation_and_startup_recovery_handles_both_phases()
     {
        let dir = TempDir::new().unwrap();
        let wt_base = dir.path().join("managed-wts");
        let main_repo = dir.path().join("repo");
        fs::create_dir_all(&main_repo).unwrap();
        let run_g = |cwd: &Path, args: &[&str]| {
            let mut full = vec!["-c", "commit.gpgsign=false"];
            full.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", args);
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        run_g(&main_repo, &["init", "-q"]);
        run_g(&main_repo, &["config", "user.email", "qa@example.com"]);
        run_g(&main_repo, &["config", "user.name", "QA"]);
        fs::write(main_repo.join("README.md"), "hi\n").unwrap();
        run_g(&main_repo, &["add", "."]);
        run_g(&main_repo, &["commit", "--no-gpg-sign", "-q", "-m", "init"]);

        let wt_cancel = wt_base.join("repo/wt-cancel");
        let wt_rec_q = wt_base.join("repo/wt-rec-q");
        let wt_rec_d = wt_base.join("repo/wt-rec-d");
        let wt_partial = wt_base.join("repo/wt-partial");
        for (p, br) in [
            (&wt_cancel, "br-cancel"),
            (&wt_rec_q, "br-rec-q"),
            (&wt_rec_d, "br-rec-d"),
            (&wt_partial, "br-partial"),
        ] {
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            run_g(
                &main_repo,
                &["worktree", "add", "-q", "-b", br, &p.to_string_lossy()],
            );
        }

        let store = Arc::new(Store::open_in_memory().unwrap());
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let tab_locks = Arc::new(TabLockRegistry::new());

        // 1. Task cancellation during quarantine rolls back atomically via Drop guard.
        let entered = Arc::new(tokio::sync::Notify::new());
        let proceed = Arc::new(tokio::sync::Notify::new());
        let store_t = Arc::clone(&store);
        let core_t = Arc::clone(&core_client);
        let locks_t = Arc::clone(&tab_locks);
        let wt_cancel_str = wt_cancel.to_string_lossy().into_owned();
        let entered_c = Arc::clone(&entered);
        let proceed_c = Arc::clone(&proceed);
        let handle = tokio::spawn(async move {
            let empty_terms = HashSet::new();
            remove_worktree_guarded_with_hook(
                &store_t,
                &core_t,
                &locks_t,
                &wt_cancel_str,
                "uncommitted-changes",
                &["tb-cancel"],
                &empty_terms,
                move || async move {
                    entered_c.notify_one();
                    proceed_c.notified().await;
                },
            )
            .await;
        });
        entered.notified().await;
        assert!(!wt_cancel.exists());
        assert_eq!(store.list_worktree_quarantines().unwrap().len(), 1);
        handle.abort();
        let _ = handle.await;
        assert!(
            wt_cancel.exists(),
            "Drop guard must restore original path on abort"
        );
        assert_eq!(
            fs::read_to_string(wt_cancel.join("README.md"))
                .unwrap()
                .trim(),
            "hi"
        );
        assert!(store.list_worktree_quarantines().unwrap().is_empty());

        // If original_path was recreated externally before rollback, WAL row MUST be retained (never dropped).
        let wt_collide = wt_base.join("repo/wt-collide");
        fs::create_dir_all(wt_collide.parent().unwrap()).unwrap();
        run_g(
            &main_repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "br-collide",
                &wt_collide.to_string_lossy(),
            ],
        );
        let empty_collide = HashSet::new();
        let wt_collide_clone = wt_collide.clone();
        let locks_collide = Arc::clone(&tab_locks);
        let collide_reserved_key = canonical_worktree_key(&wt_collide.to_string_lossy());
        let res_collide = remove_worktree_guarded_with_hook(
            &store,
            &core_client,
            &tab_locks,
            &wt_collide.to_string_lossy(),
            "uncommitted-changes",
            &["tb-collide"],
            &empty_collide,
            move || async move {
                fs::create_dir_all(&wt_collide_clone).unwrap();
                locks_collide.lease_worktree(
                    &canonical_worktree_key(&wt_collide_clone.to_string_lossy()),
                    std::time::Duration::from_secs(30),
                );
            },
        )
        .await;
        tab_locks.clear_worktree_lease(&collide_reserved_key);
        assert_eq!(res_collide, (false, "in-use-kept"));
        let kept_rows = store.list_worktree_quarantines().unwrap();
        assert_eq!(
            kept_rows.len(),
            1,
            "WAL row must remain when rollback cannot safely rename over recreated original_path"
        );
        let _ = store.delete_worktree_quarantine(&kept_rows[0].quarantine_path);
        if Path::new(&kept_rows[0].quarantine_path).exists() {
            fs::remove_dir_all(&kept_rows[0].quarantine_path).unwrap();
        }
        fs::remove_dir_all(&wt_collide).unwrap();
        run_g(&main_repo, &["worktree", "prune"]);

        // 2. Startup recovery: "quarantined" restores original; "deleting" finishes deleting & prunes admin only.
        let q_restore = wt_base.join("repo/.keep-deleting-wt-rec-q-test");
        let q_delete = wt_base.join("repo/.keep-deleting-wt-rec-d-test");
        fs::rename(&wt_rec_q, &q_restore).unwrap();
        fs::rename(&wt_rec_d, &q_delete).unwrap();
        store
            .upsert_worktree_quarantine(&WorktreeQuarantineRow {
                quarantine_path: q_restore.to_string_lossy().into_owned(),
                original_path: wt_rec_q.to_string_lossy().into_owned(),
                main_repo: main_repo.to_string_lossy().into_owned(),
                phase: "quarantined".into(),
                created_at: now_ms(),
            })
            .unwrap();
        store
            .upsert_worktree_quarantine(&WorktreeQuarantineRow {
                quarantine_path: q_delete.to_string_lossy().into_owned(),
                original_path: wt_rec_d.to_string_lossy().into_owned(),
                main_repo: main_repo.to_string_lossy().into_owned(),
                phase: "deleting".into(),
                created_at: now_ms(),
            })
            .unwrap();

        recover_interrupted_worktree_quarantines(&store);
        assert!(wt_rec_q.exists(), "quarantined crash row must be restored");
        assert!(
            !wt_rec_d.exists(),
            "deleting crash row must never be restored"
        );
        assert!(
            !q_delete.exists(),
            "deleting crash dir must be removed on startup"
        );
        assert!(store.list_worktree_quarantines().unwrap().is_empty());
        let wt_list = run_g(&main_repo, &["worktree", "list", "--porcelain"]);
        assert!(wt_list.contains("br-rec-q"));
        assert!(!wt_list.contains("br-rec-d"));

        // 3. Partial delete failure after entering "deleting" must NOT restore damaged worktree back to original_path.
        let empty_terms = HashSet::new();
        let res_partial = remove_worktree_guarded_with_options(
            &store,
            &core_client,
            &tab_locks,
            &wt_partial.to_string_lossy(),
            "uncommitted-changes",
            &["tb-partial"],
            &empty_terms,
            || async {},
            true,
        )
        .await;
        assert_eq!(res_partial, (false, "partial-remove-failed"));
        assert!(
            !wt_partial.exists(),
            "partially deleted worktree must NOT be renamed back as intact"
        );
        let wal_rows = store.list_worktree_quarantines().unwrap();
        assert_eq!(wal_rows.len(), 1);
        assert_eq!(wal_rows[0].phase, "deleting");

        // Startup recovery completes cleanup of the leftover partial quarantine.
        recover_interrupted_worktree_quarantines(&store);
        assert!(!wt_partial.exists());
        assert!(store.list_worktree_quarantines().unwrap().is_empty());
    }

    #[tokio::test]
    async fn snooze_expired_and_manual_unsettle_survive_immediate_scheduler_repass() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
        let coordinator = make_coord(Arc::clone(&store), Some(EventBus::new(32)));
        let mut patch = Map::new();
        patch.insert("unloadSettledWhenIdle".into(), Value::Bool(false));
        patch.insert("sidebarAutoSettleOnMerge".into(), Value::Bool(false));
        patch.insert("sidebarAutoSettleAfterDays".into(), json!(1));
        store.update_settings_patch(&patch).expect("settings");

        let tab = |id: &str, term: &str| json!({ "id": id, "name": id, "root": { "id": format!("p-{id}"), "type": "block", "content": { "terminal": term } } });
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp/demo", "tabs": [
                tab("tb-snz", "t-snz"), tab("tb-stl", "t-stl")
            ] }] }),
            vec![
                json!({ "address": "t-snz", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
                json!({ "address": "t-stl", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        let now = now_ms();
        let two_days_ago = now - 2 * 86_400_000;

        // Tab 1: live snoozed thread with 2-day-old last_activity_at whose snooze just expired.
        let mut r_snz = seed_row("tb-snz", two_days_ago);
        r_snz.shelf_state = "snoozed".into();
        r_snz.activated_at = None;
        r_snz.snoozed_at = Some(now - 3 * 3_600_000);
        r_snz.snoozed_until = Some(now - 500);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r_snz))
            .unwrap();

        // Tab 2: settled thread with 2-day-old last_activity_at.
        let mut r_stl = seed_row("tb-stl", two_days_ago);
        r_stl.shelf_state = "settled".into();
        r_stl.activated_at = None;
        r_stl.settled_at = Some(now - 60_000);
        r_stl.settled_reason = Some("inactive".into());
        store
            .upsert_session(&SessionAggregate::from_persisted_row(r_stl))
            .unwrap();

        // Manually unsettle tb-stl before running scheduler.
        coordinator
            .apply(
                "tb-stl",
                MutationPolicy::ExistingOnly,
                &crate::domain::session::TransitionCtx {
                    now_ms: now,
                    working_hysteresis_ms: 0,
                    snooze_wake_policy: crate::domain::session::SnoozeWakePolicy::OnEscalation,
                    auto_await_children: false,
                },
                |_| {
                    Ok((
                        None,
                        SessionEvent::Settle {
                            settled: false,
                            reason: None,
                            live_activity: None,
                            live_turn: None,
                            children_active: false,
                            child_baseline: std::collections::BTreeMap::new(),
                        },
                    ))
                },
            )
            .await
            .unwrap();

        // Pass 1: wakes tb-snz, keeps tb-stl Active.
        evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;
        // Pass 2 immediately after: MUST NOT re-settle either tb-snz or tb-stl.
        evaluate_deadlines_with_ctx(&coordinator, &core_client, dir.path(), None).await;

        let (snz_after, _) = store.get_session("tb-snz").unwrap().unwrap();
        let snz_row = snz_after.to_persisted_row();
        assert_eq!(snz_row.shelf_state, "active");
        assert!(
            snz_row.wake.is_some(),
            "woke signal must survive subsequent scheduler passes"
        );
        assert_eq!(snz_after.last_activity_at(), two_days_ago);

        let (stl_after, _) = store.get_session("tb-stl").unwrap().unwrap();
        let stl_row = stl_after.to_persisted_row();
        assert_eq!(stl_row.shelf_state, "active");
        assert_eq!(stl_after.last_activity_at(), two_days_ago);
    }

    #[tokio::test]
    async fn scheduler_rechecks_idle_deadline_under_tab_lock_against_intervening_reactivation() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
        let coordinator = Arc::new(make_coord(Arc::clone(&store), Some(EventBus::new(32))));
        let mut patch = Map::new();
        patch.insert("unloadSettledWhenIdle".into(), Value::Bool(false));
        patch.insert("sidebarAutoSettleOnMerge".into(), Value::Bool(false));
        patch.insert("sidebarAutoSettleAfterDays".into(), json!(1));
        store.update_settings_patch(&patch).expect("settings");

        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "demo", "folder": "/tmp/demo", "tabs": [
                { "id": "tb-race", "name": "race", "root": { "id": "p-race", "type": "block", "content": { "terminal": "t-race" } } }
            ] }] }),
            vec![
                json!({ "address": "t-race", "status": "idle", "term_state": "live", "cwd": "/tmp/demo" }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        let now = now_ms();
        let two_days_ago = now - 2 * 86_400_000;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(seed_row(
                "tb-race",
                two_days_ago,
            )))
            .unwrap();

        let tab_locks = coordinator.tab_locks();

        // Hold the tab lock while evaluate_deadlines_with_ctx reads the stale pre-lock snapshot.
        let guard = tab_locks.lock("tb-race").await;
        let eval_task = {
            let coordinator = Arc::clone(&coordinator);
            let core_client = core_client.clone();
            let app_home = dir.path().to_path_buf();
            tokio::spawn(async move {
                evaluate_deadlines_with_ctx(&coordinator, &core_client, &app_home, None).await
            })
        };

        // Yield so evaluate_deadlines_with_ctx computes the stale pre-lock deadline and blocks on tab_locks.lock().
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        // While holding the lock, simulate an intervening settle + unsettle (fresh activated_at = now).
        let mut reactivated = seed_row("tb-race", two_days_ago);
        reactivated.activated_at = Some(now);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(reactivated))
            .unwrap();
        drop(guard);

        eval_task.await.unwrap();
        let (after, _) = store.get_session("tb-race").unwrap().unwrap();
        assert_eq!(
            after.to_persisted_row().shelf_state,
            "active",
            "scheduler must recompute idle deadline under tab lock and not settle a newly reactivated session"
        );
    }
}
