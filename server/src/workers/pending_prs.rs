//! Per-thread pending pull requests.
//!
//! A thread only auto-settles on PR completion for branches it pushed itself. Pushes are attributed to a tab in
//! two ways, neither of which touches the user's git or shell configuration:
//!
//! - **Push reflog (every harness, humans too).** A successful `git push` to a named remote appends
//!   `update by push` to its remote-tracking reflog (`<common-dir>/logs/refs/remotes/...`). `GitPrWorker`
//!   watches those files, and [`pick_push_tab`] ties each push to the tab whose terminal ran the push command,
//!   else the tab working in the worktree whose `HEAD` is the pushed commit, else the one busy tab in that
//!   repository.
//! - **Pre-push hook (Claude Code, Codex and omp started from Herdr or by Keep).** Their shell tools get
//!   `GIT_CONFIG_*` variables that include `<app-home>/git/herdr-keep.gitconfig`, a `pre-push` hook
//!   (`herdr-keepd git-hook pre-push`) that stamps the branch onto the calling terminal (`HC_TERMINAL_ID`) as a
//!   `keep.push.*` label. This names the tab exactly, even for a worktree no tab is in. A push the hook claimed
//!   is not attributed again. Git runs the hook before the update, also for a dry run or a push the remote then
//!   rejects, so the reflog entry confirms the claim. Without one, only a PR at a claimed commit matches.
//!
//! Only threads with pending rows are polled; once every tracked PR is merged or closed the scheduler settles
//! the idle thread and clears its list, so a later manual unsettle/resume sticks.

use crate::coordinator::SessionCoordinator;
use crate::core_client::{CoreClient, CorePane, CoreSnapshot};
use crate::store::{PendingPrRow, PrLookup, Store, now_ms};
use crate::tab_locks::TabLockRegistry;
use crate::workers::sessions::{parse_iso_timestamp_ms, write_own_terminal_labels};
use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::env;
use std::io::{self, IsTerminal, Read};
use std::process::{Command, Stdio};
use tokio::sync::Notify;
use tokio::time::Duration;

/// Terminal label prefix the git hook writes and the reconciler consumes.
pub const PUSH_LABEL_PREFIX: &str = "keep.push.";
/// How long a pushed branch without a PR keeps blocking settle (and stays tracked) after its last push.
pub const UNRESOLVED_GRACE_MS: i64 = 2 * 60 * 60 * 1000;
/// Tolerated clock skew between the local push time and GitHub's PR `createdAt`.
const CREATED_AT_SKEW_MS: i64 = 10 * 60 * 1000;
const ZERO_SHA_CHARS: &[char] = &['0'];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PushRecord {
    pub repo: String,
    pub branch: String,
    pub sha: String,
    pub at: i64,
}

/// `HOST/OWNER/REPO` for a remote URL (`git@host:o/r.git`, `ssh://git@host:22/o/r`, `https://u@host/o/r.git`).
/// Local paths and URLs without an owner/repo pair yield `None`.
pub fn repo_spec_from_remote_url(url: &str) -> Option<String> {
    let url = url.trim();
    let (host, path) = if let Some((scheme, rest)) = url.split_once("://") {
        if scheme == "file" {
            return None;
        }
        let (authority, path) = rest.split_once('/')?;
        let host = authority.rsplit('@').next()?;
        let host = host.split(':').next()?;
        (host, path)
    } else {
        let (authority, path) = url.split_once(':')?;
        if authority.contains('/') {
            return None;
        }
        (authority.rsplit('@').next()?, path)
    };
    let host = host.trim().to_ascii_lowercase();
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let mut parts = path.split('/').filter(|p| !p.is_empty());
    let owner = parts.next()?;
    let repo = parts.next()?;
    if host.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(format!("{host}/{owner}/{repo}"))
}

/// Parses `pre-push` stdin (`<local ref> <local sha> <remote ref> <remote sha>` per line) into pushed
/// `(remote branch, sha)` pairs, skipping deletions, tags, and `skip_branches` (the remote default branch).
pub fn parse_pre_push_refs(stdin: &str, skip_branches: &[String]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in stdin.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        let [_, local_sha, remote_ref, _] = fields[..] else {
            continue;
        };
        if local_sha.trim_matches(ZERO_SHA_CHARS).is_empty() {
            continue;
        }
        let Some(branch) = remote_ref.strip_prefix("refs/heads/") else {
            continue;
        };
        if branch.is_empty() || skip_branches.iter().any(|b| b == branch) {
            continue;
        }
        out.push((branch.to_string(), local_sha.to_string()));
    }
    out
}

fn remote_default_branch(remote: &str) -> Option<String> {
    let out = Command::new("git")
        .args([
            "symbolic-ref",
            "--quiet",
            "--short",
            &format!("refs/remotes/{remote}/HEAD"),
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let short = String::from_utf8_lossy(&out.stdout).trim().to_string();
    short
        .strip_prefix(&format!("{remote}/"))
        .map(str::to_string)
}

/// `herdr-keepd git-hook <event> [args...]`. Always exits 0 so it can never block the user's git command.
pub fn run_git_hook_cli(event: &str, args: &[String]) -> i32 {
    if event != "pre-push" {
        return 0;
    }
    let term_id = env::var("HC_TERMINAL_ID").unwrap_or_default();
    let term_id = term_id.trim();
    if term_id.is_empty() {
        return 0;
    }
    let (Some(remote), Some(url)) = (args.first(), args.get(1)) else {
        return 0;
    };
    let Some(repo) = repo_spec_from_remote_url(url) else {
        return 0;
    };
    let mut raw = String::new();
    if !io::stdin().is_terminal() {
        let _ = io::stdin().read_to_string(&mut raw);
    }
    let mut skip = vec!["main".to_string(), "master".to_string()];
    if let Some(default_branch) = remote_default_branch(remote) {
        skip.push(default_branch);
    }
    let at = now_ms();
    let mut labels = BTreeMap::new();
    for (i, (branch, sha)) in parse_pre_push_refs(&raw, &skip).into_iter().enumerate() {
        let rec = PushRecord {
            repo: repo.clone(),
            branch,
            sha,
            at,
        };
        if let Ok(v) = serde_json::to_string(&rec) {
            labels.insert(
                format!("{PUSH_LABEL_PREFIX}{at}-{}-{i}", std::process::id()),
                v,
            );
        }
    }
    if !labels.is_empty() {
        write_own_terminal_labels(term_id, &labels);
    }
    0
}

/// Moves `keep.push.*` labels from the tab's live terminals into `thread_pending_prs`, then removes the labels.
/// Labels stay in place when the thread row does not exist yet, so the next reconcile retries them.
/// Reads `keep.push.*` labels on panes in `tab_id`, records pending PR pushes, and clears the consumed labels.
/// Must be called under `TabLock` (or single-owner reconciler per tab) so the push + event commit safely.
pub async fn ingest_push_labels(
    store: &Store,
    core_client: &CoreClient,
    snap: &CoreSnapshot,
    tab_id: &str,
    tab_panes: &[&CorePane],
    coordinator: Option<&SessionCoordinator>,
) -> usize {
    let mut ingested = 0;
    for addr in tab_panes.iter().filter_map(|p| p.terminal.as_deref()) {
        let Some(term) = snap.terminals.get(addr) else {
            continue;
        };
        let mut consumed = BTreeMap::new();
        for (key, val) in &term.labels {
            if !key.starts_with(PUSH_LABEL_PREFIX) {
                continue;
            }
            let recorded = match serde_json::from_str::<PushRecord>(val) {
                Ok(rec) => match store.record_claimed_push(
                    tab_id,
                    &rec.repo,
                    &rec.branch,
                    &rec.sha,
                    rec.at,
                ) {
                    Ok(Some((agg, prs, _ev, ticket))) => {
                        if let Some(coord) = coordinator {
                            coord.publish_session_refresh(&agg, prs, ticket).await;
                        }
                        ingested += 1;
                        true
                    }
                    Ok(None) => false,
                    Err(e) => {
                        tracing::warn!(error = %e, tab_id, "failed to record pending PR push");
                        false
                    }
                },
                // Malformed label: drop it instead of retrying forever.
                Err(_) => true,
            };
            if recorded {
                consumed.insert(key.clone(), String::new());
            }
        }
        if !consumed.is_empty() {
            let _ = core_client.label_terminal(addr, consumed).await;
        }
    }
    ingested
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PrCandidate {
    pub number: i64,
    pub state: String,
    pub head_oid: String,
    pub url: String,
    pub created_at_ms: Option<i64>,
    pub title: String,
    pub is_draft: bool,
    pub additions: i64,
    pub deletions: i64,
}

pub fn parse_gh_pr_list(raw: &[u8]) -> Option<Vec<PrCandidate>> {
    let v: Value = serde_json::from_slice(raw).ok()?;
    Some(
        v.as_array()?
            .iter()
            .filter_map(|p| {
                Some(PrCandidate {
                    number: p.get("number")?.as_i64()?,
                    state: p.get("state")?.as_str()?.to_string(),
                    head_oid: p
                        .get("headRefOid")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string(),
                    url: p
                        .get("url")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string(),
                    created_at_ms: p
                        .get("createdAt")
                        .and_then(|x| x.as_str())
                        .and_then(parse_iso_timestamp_ms),
                    title: p
                        .get("title")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string(),
                    is_draft: p.get("isDraft").and_then(|x| x.as_bool()).unwrap_or(false),
                    additions: p.get("additions").and_then(|x| x.as_i64()).unwrap_or(0),
                    deletions: p.get("deletions").and_then(|x| x.as_i64()).unwrap_or(0),
                })
            })
            .collect(),
    )
}

/// Picks the PR for a tracked push: the already-resolved number, else a PR whose head is one of the pushed SHAs,
/// else a PR opened after the first push that is known to have succeeded: a push only the `pre-push` hook
/// reported may have been a dry run or rejected, and then a newer PR is someone else's. Older PRs that merely reuse the branch name never match. A resolved
/// number that is missing from the (newest-first, truncated) list is never rebound to another PR.
pub fn select_pr<'a>(cands: &'a [PrCandidate], row: &PendingPrRow) -> Option<&'a PrCandidate> {
    if let Some(n) = row.pr_number {
        return cands.iter().find(|c| c.number == n);
    }
    let newest = |it: Vec<&'a PrCandidate>| it.into_iter().max_by_key(|c| c.number);
    newest(
        cands
            .iter()
            .filter(|c| !c.head_oid.is_empty() && row.shas.iter().any(|s| s == &c.head_oid))
            .collect(),
    )
    .or_else(|| {
        newest(
            cands
                .iter()
                .filter(|c| {
                    row.confirmed_at > 0
                        && c.created_at_ms
                            .is_some_and(|t| t + CREATED_AT_SKEW_MS >= row.confirmed_at)
                })
                .collect(),
        )
    })
}

async fn gh_pr_list(repo: &str, branch: &str) -> Option<Vec<PrCandidate>> {
    let mut cmd = tokio::process::Command::new("gh");
    cmd.args([
        "pr",
        "list",
        "--repo",
        repo,
        "--head",
        branch,
        "--state",
        "all",
        "--limit",
        "20",
        "--json",
        "number,state,headRefOid,url,createdAt,title,isDraft,additions,deletions",
    ])
    .stdin(Stdio::null())
    .kill_on_drop(true);
    crate::platform::hide_window_async(&mut cmd);
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_gh_pr_list(&out.stdout)
}

/// `gh` lookups running at once; one per distinct (repo, branch), however many threads track it.
const PR_LOOKUP_CONCURRENCY: usize = 4;
/// Minimum interval between re-checks of already-`CLOSED` tracked PRs so reopens are caught without
/// tight polling or extra SQLite writes on unchanged PRs.
pub const CLOSED_PR_RECHECK_INTERVAL_MS: i64 = 5 * 60 * 1000;

type PartitionedPendingPrs<'a> = (
    BTreeMap<&'a str, Vec<&'a PendingPrRow>>,
    BTreeMap<&'a str, Vec<&'a PendingPrRow>>,
);

fn select_pending_pr_rows<'a>(
    rows: &'a [PendingPrRow],
    now: i64,
    closed_checked_at: &HashMap<(String, String), i64>,
    closed_recheck_interval_ms: i64,
) -> PartitionedPendingPrs<'a> {
    let mut stale: BTreeMap<&str, Vec<&PendingPrRow>> = BTreeMap::new();
    let mut live: BTreeMap<&str, Vec<&PendingPrRow>> = BTreeMap::new();
    let mut open_keys: BTreeSet<(&str, &str)> = BTreeSet::new();

    for row in rows.iter().filter(|r| !r.is_terminal()) {
        if row.pr_number.is_none() && row.last_pushed_at + UNRESOLVED_GRACE_MS < now {
            stale.entry(row.tab_id.as_str()).or_default().push(row);
        } else {
            open_keys.insert((row.repo.as_str(), row.branch.as_str()));
            live.entry(row.tab_id.as_str()).or_default().push(row);
        }
    }

    for row in rows
        .iter()
        .filter(|r| r.is_terminal() && r.pr_state.as_deref() == Some("CLOSED"))
    {
        let piggybacked = open_keys.contains(&(row.repo.as_str(), row.branch.as_str()));
        let last_checked = closed_checked_at
            .get(&(row.repo.clone(), row.branch.clone()))
            .copied()
            .unwrap_or(row.checked_at);
        let cooldown_elapsed = closed_recheck_interval_ms <= 0
            || now.saturating_sub(last_checked) >= closed_recheck_interval_ms;
        if piggybacked || cooldown_elapsed {
            live.entry(row.tab_id.as_str()).or_default().push(row);
        }
    }
    (stale, live)
}

/// Re-checks every unfinished tracked push against GitHub, and closed PRs too (including consumed
/// and older closed PRs at `closed_recheck_interval_ms`), since a closed PR can be reopened without
/// a new push. Pushes that got no PR within [`UNRESOLVED_GRACE_MS`] are dropped without a lookup.
/// A tab's changes are written together under its tab lock, which the scheduler holds while it re-reads the rows
/// and records a settle, so it never sees half of them; a busy tab is retried on the next poll. Each tab is
/// written, re-sent to clients and `wake` notified as soon as its own lookups finish, not after the slowest one.
/// Returns whether any row changed.
pub async fn refresh_pending_prs_throttled(
    store: &Store,
    tab_locks: &TabLockRegistry,
    coordinator: Option<&SessionCoordinator>,
    wake: &Notify,
    closed_checked_at: &mut HashMap<(String, String), i64>,
    closed_recheck_interval_ms: i64,
) -> bool {
    let rows = store.list_pending_prs().unwrap_or_default();
    let now = now_ms();
    let active_closed_keys: BTreeSet<(String, String)> = rows
        .iter()
        .filter(|r| r.pr_state.as_deref() == Some("CLOSED"))
        .map(|r| (r.repo.clone(), r.branch.clone()))
        .collect();
    closed_checked_at.retain(|k, _| active_closed_keys.contains(k));
    let mut changed = false;
    let (stale, live) =
        select_pending_pr_rows(&rows, now, closed_checked_at, closed_recheck_interval_ms);
    let checked_closed_keys: BTreeSet<(String, String)> = live
        .values()
        .flat_map(|tab_rows| tab_rows.iter())
        .filter(|r| r.pr_state.as_deref() == Some("CLOSED"))
        .map(|r| (r.repo.clone(), r.branch.clone()))
        .collect();
    for (tab, tab_rows) in &stale {
        let Some(_guard) = tab_locks.try_lock(tab) else {
            continue;
        };
        if let Ok(Some((agg, prs, _ev, ticket))) = store.delete_pending_prs_for_tab(tab, tab_rows) {
            if let Some(coord) = coordinator {
                coord.publish_session_refresh(&agg, prs, ticket).await;
            }
            changed = true;
            wake.notify_one();
        }
    }

    // Each distinct (repo, branch) is looked up once; a tab is applied when the last of its lookups returns.
    let mut key_tabs: BTreeMap<(String, String), BTreeSet<&str>> = BTreeMap::new();
    for (tab, tab_rows) in &live {
        for row in tab_rows {
            key_tabs
                .entry((row.repo.clone(), row.branch.clone()))
                .or_default()
                .insert(tab);
        }
    }
    let mut waiting: BTreeMap<&str, usize> = BTreeMap::new();
    for tabs in key_tabs.values() {
        for tab in tabs {
            *waiting.entry(tab).or_default() += 1;
        }
    }
    let keys: Vec<(String, String)> = key_tabs.keys().cloned().collect();
    let mut lookups = stream::iter(keys)
        .map(|(repo, branch)| async move {
            let cands = gh_pr_list(&repo, &branch).await;
            ((repo, branch), cands)
        })
        .buffer_unordered(PR_LOOKUP_CONCURRENCY);
    let mut found: BTreeMap<(String, String), Option<Vec<PrCandidate>>> = BTreeMap::new();
    while let Some((key, cands)) = lookups.next().await {
        if cands.is_some() && checked_closed_keys.contains(&key) {
            closed_checked_at.insert(key.clone(), now_ms());
        }
        let tabs = key_tabs.get(&key).cloned().unwrap_or_default();
        found.insert(key, cands);
        for tab in tabs {
            let Some(left) = waiting.get_mut(tab) else {
                continue;
            };
            *left -= 1;
            if *left == 0
                && apply_tab_lookups(store, tab_locks, tab, &live[tab], &found, coordinator).await
            {
                changed = true;
                wake.notify_one();
            }
        }
    }
    changed
}

/// Writes one tab's lookup results together under its tab lock. Returns whether any row changed.
async fn apply_tab_lookups(
    store: &Store,
    tab_locks: &TabLockRegistry,
    tab: &str,
    rows: &[&PendingPrRow],
    found: &BTreeMap<(String, String), Option<Vec<PrCandidate>>>,
    coordinator: Option<&SessionCoordinator>,
) -> bool {
    let updates: Vec<(&PendingPrRow, PrLookup)> = rows
        .iter()
        .filter_map(|&row| {
            let cands = found
                .get(&(row.repo.clone(), row.branch.clone()))?
                .as_deref()?;
            let pr = select_pr(cands, row)?;
            let differs = row.pr_number != Some(pr.number)
                || row.pr_state.as_deref() != Some(pr.state.as_str())
                || row.pr_title != pr.title
                || row.pr_is_draft != pr.is_draft
                || row.pr_additions != pr.additions
                || row.pr_deletions != pr.deletions;
            differs.then(|| {
                (
                    row,
                    PrLookup {
                        number: pr.number,
                        state: pr.state.clone(),
                        url: pr.url.clone(),
                        title: pr.title.clone(),
                        is_draft: pr.is_draft,
                        additions: pr.additions,
                        deletions: pr.deletions,
                    },
                )
            })
        })
        .collect();
    if updates.is_empty() {
        return false;
    }
    let Some(_guard) = tab_locks.try_lock(tab) else {
        return false;
    };
    let refs: Vec<(&PendingPrRow, &PrLookup)> = updates.iter().map(|(r, l)| (*r, l)).collect();
    match store.update_pending_pr_lookups_for_tab(tab, &refs, now_ms()) {
        Ok(Some((agg, prs, _ev, ticket))) => {
            if let Some(coord) = coordinator {
                coord.publish_session_refresh(&agg, prs, ticket).await;
            }
            true
        }
        _ => false,
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct TabPendingSummary {
    /// Every tracked PR merged/closed (ignoring pushes that never got a PR within the grace window).
    pub ready: bool,
    pub any_merged: bool,
    /// Tracked work still in flight: an open PR, or a recent push still waiting for its PR.
    pub open: bool,
}

pub fn summarize_pending(rows: &[PendingPrRow], now: i64) -> BTreeMap<String, TabPendingSummary> {
    let mut acc: BTreeMap<String, (usize, usize, bool)> = BTreeMap::new();
    for row in rows {
        // Already settled its thread once; it stays listed but never settles it again.
        if row.is_consumed() {
            continue;
        }
        let e = acc.entry(row.tab_id.clone()).or_default();
        if row.is_terminal() {
            e.0 += 1;
            e.2 |= row.pr_state.as_deref() == Some("MERGED");
        } else if row.pr_number.is_some() || row.last_pushed_at + UNRESOLVED_GRACE_MS >= now {
            e.1 += 1;
        }
    }
    acc.into_iter()
        .map(|(tab, (terminal, blocking, any_merged))| {
            (
                tab,
                TabPendingSummary {
                    ready: terminal > 0 && blocking == 0,
                    any_merged,
                    open: blocking > 0,
                },
            )
        })
        .collect()
}

/// A push git recorded in a remote-tracking reflog, not yet tied to a thread.
#[derive(Clone, Debug, PartialEq)]
pub struct ObservedPush {
    pub common_dir: String,
    pub repo: String,
    pub branch: String,
    pub sha: String,
    /// Reflog time of the push (whole seconds).
    pub at: i64,
    /// When the daemon read it; a push not judged soon after is dropped rather than credited to whoever sits in
    /// the checkout later.
    pub observed_at: i64,
    /// Tab already chosen for it, kept while that tab's lock is busy.
    pub owner: Option<String>,
    /// It could not be judged when first read (core away, git failing): by now, sitting in the checkout says
    /// nothing about who pushed it, so it needs a push command or a busy agent.
    pub deferred: bool,
}

const PUSH_REFLOG_MARKER: &str = "/logs/refs/remotes/";

/// Splits `<common-dir>/logs/refs/remotes/<x>` into `(common_dir, "refs/remotes/<x>")`. A branch may be named
/// `.../HEAD`; the remote's own symbolic `HEAD` never logs `update by push`, so it needs no special case.
pub fn split_push_reflog_path(path: &str) -> Option<(String, String)> {
    let idx = path.find(PUSH_REFLOG_MARKER)?;
    let rest = &path[idx + PUSH_REFLOG_MARKER.len()..];
    if idx == 0 || rest.is_empty() {
        return None;
    }
    Some((path[..idx].to_string(), format!("refs/remotes/{rest}")))
}

/// Maps a remote-tracking ref back to `(remote, source branch)` through the remotes' fetch refspecs
/// (`remote.<name>.fetch` values), so prefixed refspecs and remote names containing `/` resolve correctly.
/// `None` unless exactly one `refs/heads/` source matches.
pub fn resolve_tracking_ref(
    tracking: &str,
    fetch_specs: &[(String, String)],
) -> Option<(String, String)> {
    let mut found: Vec<(String, String)> = Vec::new();
    for (remote, spec) in fetch_specs {
        let spec = spec.trim().trim_start_matches('+');
        let Some((src, dst)) = spec.split_once(':') else {
            continue;
        };
        let source = match (src.split_once('*'), dst.split_once('*')) {
            (Some((src_pre, src_post)), Some((dst_pre, dst_post))) => tracking
                .strip_prefix(dst_pre)
                .and_then(|r| r.strip_suffix(dst_post))
                .map(|mid| format!("{src_pre}{mid}{src_post}")),
            (None, None) if dst == tracking => Some(src.to_string()),
            _ => None,
        };
        if let Some(branch) = source
            .as_deref()
            .and_then(|s| s.strip_prefix("refs/heads/"))
            .filter(|b| !b.is_empty())
        {
            let hit = (remote.clone(), branch.to_string());
            if !found.contains(&hit) {
                found.push(hit);
            }
        }
    }
    match found.as_slice() {
        [only] => Some(only.clone()),
        _ => None,
    }
}

/// `(remote, refspec)` pairs from `git config --get-regexp '^remote\..*\.fetch$'` output.
pub fn parse_fetch_specs(out: &str) -> Vec<(String, String)> {
    out.lines()
        .filter_map(|l| {
            let (key, spec) = l.split_once(' ')?;
            let remote = key.strip_prefix("remote.")?.strip_suffix(".fetch")?;
            Some((remote.to_string(), spec.to_string()))
        })
        .collect()
}

/// The `(new sha, ms)` a reflog line records (`<old> <new> <name> <email> <seconds> <tz>\t<message>`). The
/// committer name may be in any encoding; only the ASCII fields are read.
pub fn reflog_line_identity(line: &str) -> Option<(String, i64)> {
    let head = line.split_once('\t').map_or(line, |(h, _)| h);
    let fields: Vec<&str> = head.split_whitespace().collect();
    if fields.len() < 4 {
        return None;
    }
    let secs: i64 = fields[fields.len() - 2].parse().ok()?;
    Some((fields[1].to_string(), secs * 1000))
}

/// The new sha and time in ms of a push (`update by push`) that did not delete the branch.
pub fn parse_push_reflog_line(line: &str) -> Option<(String, i64)> {
    let (_, message) = line.split_once('\t')?;
    if !message.starts_with("update by push") {
        return None;
    }
    reflog_line_identity(line).filter(|(new, _)| !new.trim_matches(ZERO_SHA_CHARS).is_empty())
}

/// `(path, HEAD sha)` of every checked-out worktree in `git worktree list --porcelain` output.
pub fn parse_worktree_heads(porcelain: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut path: Option<&str> = None;
    for line in porcelain.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            path = Some(p);
        } else if let (Some(sha), Some(p)) = (line.strip_prefix("HEAD "), path) {
            out.push((p.to_string(), sha.to_string()));
            path = None;
        }
    }
    out
}

/// A live tab that may have made a push.
#[derive(Clone, Debug, PartialEq)]
pub struct PushTabCandidate {
    pub tab_id: String,
    pub created_at: i64,
    /// Canonical working directories of the tab's live panes.
    pub cwds: Vec<String>,
    /// An agent in the tab is working (or waiting on the user mid-turn).
    pub busy: bool,
    /// `(start, end)` of the latest `git push` / `gh pr create` one of the tab's terminals showed (foreground
    /// program or shell title); `end` is now while it still runs.
    pub push_command: Option<(i64, i64)>,
}

/// A tab that opens shortly after the push cannot have made it; allow this much clock skew.
const PUSH_TAB_CREATED_SKEW_MS: i64 = 5_000;
/// Reflog times have whole-second resolution and the terminal may report the command's end a little late.
const PUSH_COMMAND_SLACK_MS: i64 = 5_000;

fn path_within(path: &str, root: &str) -> bool {
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('/') || root.ends_with('/'))
}

/// The worktree a directory belongs to: the deepest worktree containing it (worktrees can nest).
fn owning_worktree<'a>(
    cwd: &str,
    worktrees: &'a [(String, String)],
) -> Option<&'a (String, String)> {
    worktrees
        .iter()
        .filter(|(wt, _)| path_within(cwd, wt))
        .max_by_key(|(wt, _)| wt.len())
}

/// Picks the tab that made a push of `sha` at `at`, given the repository's worktrees (canonical paths) and the
/// candidate tabs whose terminals sit in that repository.
///
/// A tab whose terminal showed `git push` / `gh pr create` while the push ran wins over everything else (it may
/// have pushed a branch checked out elsewhere). Otherwise the tabs in the worktree whose `HEAD` is the pushed
/// commit come first: a lone one wins (only when `lone_wins`: the push was judged when read and no hook claim
/// names the commit for another tab), else the one busy agent. With no tab in that worktree (an agent created
/// another worktree and pushed from there), the one busy tab in the repository. Anything ambiguous credits
/// nobody, so an unrelated tab is never settled.
pub fn pick_push_tab(
    sha: &str,
    at: i64,
    worktrees: &[(String, String)],
    tabs: &[PushTabCandidate],
    lone_wins: bool,
) -> Option<String> {
    let mut in_repo = Vec::new();
    let mut at_head = Vec::new();
    for t in tabs
        .iter()
        .filter(|t| t.created_at <= at + PUSH_TAB_CREATED_SKEW_MS)
    {
        let owned: Vec<_> = t
            .cwds
            .iter()
            .filter_map(|c| owning_worktree(c, worktrees))
            .collect();
        if owned.iter().any(|(_, head)| head == sha) {
            at_head.push(t);
        } else if !owned.is_empty() {
            in_repo.push(t);
        }
    }
    let single = |cands: Vec<&PushTabCandidate>| -> Result<Option<String>, ()> {
        match cands.as_slice() {
            [] => Ok(None),
            [only] => Ok(Some(only.tab_id.clone())),
            _ => Err(()),
        }
    };
    // The reflog line is written while the push command runs (its time is floored to the second).
    let ran_push = |t: &&PushTabCandidate| {
        t.push_command
            .is_some_and(|(start, end)| at + 1_000 >= start && at <= end + PUSH_COMMAND_SLACK_MS)
    };
    let signalled = at_head.iter().chain(&in_repo).copied().filter(ran_push);
    match single(signalled.collect()) {
        Ok(Some(tab)) => return Some(tab),
        Err(()) => return None,
        Ok(None) => {}
    }
    if let (true, [only]) = (lone_wins, at_head.as_slice()) {
        return Some(only.tab_id.clone());
    }
    let pool = if at_head.is_empty() {
        &in_repo
    } else {
        &at_head
    };
    single(pool.iter().copied().filter(|t| t.busy).collect())
        .ok()
        .flatten()
}

/// Whether pushes of `branch` are ignored: `main` / `master` are never a pull request head (the remote's own
/// `HEAD` branch is checked by the caller).
pub fn is_default_branch(branch: &str) -> bool {
    branch == "main" || branch == "master"
}

/// `-c` overrides that give a Codex launched by Keep (new thread, resume) the `pre-push` hook include in its
/// shell tool, like the installer's `programs.json` entry. Empty when the hook file is not installed, and on
/// Windows (the hook is unix-only, like Claude's env line). The path is a TOML basic string (JSON escaping is
/// valid TOML and keeps non-ASCII literal), so apostrophes and backslashes survive.
pub fn codex_git_hook_args(app_home: &std::path::Path) -> Vec<String> {
    let hook = app_home.join("git").join("herdr-keep.gitconfig");
    if cfg!(windows) || !hook.is_file() {
        return Vec::new();
    }
    let path =
        serde_json::to_string(&crate::domain::path::clean_display_path(&hook)).unwrap_or_default();
    let prefix = "shell_environment_policy.set.GIT_CONFIG_";
    vec![
        "-c".into(),
        format!("{prefix}COUNT=\"1\""),
        "-c".into(),
        format!("{prefix}KEY_0=\"include.path\""),
        "-c".into(),
        format!("{prefix}VALUE_0={path}"),
    ]
}

/// `-e` argument that loads the installed omp extension, which gives omp's shell tools the same include. Empty
/// when the extension is not installed, and on Windows, like [`codex_git_hook_args`].
pub fn omp_git_hook_args(app_home: &std::path::Path) -> Vec<String> {
    let extension = app_home.join("git").join("herdr-keep-omp.ts");
    if cfg!(windows) || !extension.is_file() {
        return Vec::new();
    }
    vec![
        "-e".into(),
        crate::domain::path::clean_display_path(&extension),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(tab: &str, shas: &[&str], first: i64) -> PendingPrRow {
        PendingPrRow {
            tab_id: tab.into(),
            repo: "github.com/o/r".into(),
            branch: "feat".into(),
            shas: shas.iter().map(|s| s.to_string()).collect(),
            first_pushed_at: first,
            last_pushed_at: first,
            confirmed_at: first,
            ..Default::default()
        }
    }

    fn cand(number: i64, state: &str, head: &str, created: i64) -> PrCandidate {
        PrCandidate {
            number,
            state: state.into(),
            head_oid: head.into(),
            url: format!("https://github.com/o/r/pull/{number}"),
            created_at_ms: Some(created),
            ..Default::default()
        }
    }

    #[test]
    fn remote_urls_map_to_gh_repo_specs() {
        for (url, want) in [
            (
                "git@github.com:example-org/web-app.git",
                Some("github.com/example-org/web-app"),
            ),
            ("https://github.com/o/r.git", Some("github.com/o/r")),
            ("https://user@GitHub.com/o/r/", Some("github.com/o/r")),
            ("ssh://git@ghe.corp:2222/o/r.git", Some("ghe.corp/o/r")),
            ("/srv/git/r.git", None),
            ("../remote.git", None),
            ("file:///srv/git/o/r.git", None),
            ("https://github.com/o", None),
        ] {
            assert_eq!(repo_spec_from_remote_url(url).as_deref(), want, "{url}");
        }
    }

    #[test]
    fn pre_push_refs_skip_deletes_tags_and_default_branch() {
        let z = "0000000000000000000000000000000000000000";
        let stdin = format!(
            "refs/heads/a aaa refs/heads/feat-a {z}\n\
             HEAD bbb refs/heads/other-name {z}\n\
             (delete) {z} refs/heads/gone ccc\n\
             refs/tags/v1 ddd refs/tags/v1 {z}\n\
             refs/heads/main eee refs/heads/main fff\n\
             refs/heads/trunk ggg refs/heads/trunk hhh\n"
        );
        let got = parse_pre_push_refs(&stdin, &["main".into(), "trunk".into()]);
        assert_eq!(
            got,
            vec![
                ("feat-a".to_string(), "aaa".to_string()),
                ("other-name".to_string(), "bbb".to_string()),
            ]
        );
    }

    #[test]
    fn select_pr_ignores_older_merged_pr_reusing_branch_name() {
        // Reported case: the branch already had a merged PR before this thread existed.
        let old = cand(1383, "MERGED", "old-head", 1_000);
        let tracked = row("t", &["new-head"], 50_000_000);
        assert_eq!(select_pr(std::slice::from_ref(&old), &tracked), None);

        let fresh = cand(1400, "OPEN", "other", 50_000_000 + 1_000);
        assert_eq!(
            select_pr(&[old.clone(), fresh.clone()], &tracked),
            Some(&fresh)
        );

        // A PR whose head is one of our pushes matches even if its createdAt predates the push (reused PR).
        let reused = cand(1383, "OPEN", "new-head", 1_000);
        assert_eq!(
            select_pr(std::slice::from_ref(&reused), &tracked),
            Some(&reused)
        );
    }

    #[test]
    fn select_pr_needs_a_confirmed_push_unless_the_commit_matches() {
        // A dry run or a rejected push, then someone else opens a PR from the same branch.
        let mut claimed = row("t", &["ours"], 50_000_000);
        claimed.confirmed_at = 0;
        let theirs = cand(9, "MERGED", "theirs", 50_060_000);
        assert_eq!(select_pr(std::slice::from_ref(&theirs), &claimed), None);
        // No reflog entry (single-branch clone), but the PR is at the pushed commit.
        let ours = cand(10, "OPEN", "ours", 50_060_000);
        assert_eq!(
            select_pr(&[ours.clone(), theirs.clone()], &claimed),
            Some(&ours)
        );
        // Only a PR opened after the push that succeeded counts, not after the rejected one before it.
        claimed.confirmed_at = 50_000_000 + CREATED_AT_SKEW_MS + 120_000;
        assert_eq!(select_pr(std::slice::from_ref(&theirs), &claimed), None);
    }

    #[test]
    fn select_pr_sticks_to_resolved_number() {
        let mut tracked = row("t", &["s1"], 0);
        tracked.pr_number = Some(7);
        let a = cand(7, "MERGED", "s9", 0);
        let b = cand(8, "OPEN", "s1", 10);
        assert_eq!(select_pr(&[a.clone(), b], &tracked), Some(&a));
    }

    #[test]
    fn select_pr_never_rebinds_a_resolved_number_missing_from_the_list() {
        let mut tracked = row("t", &["s1"], 0);
        tracked.pr_number = Some(7);
        assert_eq!(select_pr(&[cand(8, "OPEN", "s1", 10)], &tracked), None);
    }

    #[test]
    fn gh_pr_list_json_parses() {
        let raw = br#"[{"number":1383,"state":"MERGED","headRefOid":"12ca","url":"u","createdAt":"2026-12-01T14:09:48Z","title":"T","isDraft":true,"additions":88,"deletions":8}]"#;
        let got = parse_gh_pr_list(raw).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].number, 1383);
        assert!(got[0].created_at_ms.is_some());
        assert_eq!(
            (
                got[0].title.as_str(),
                got[0].is_draft,
                got[0].additions,
                got[0].deletions
            ),
            ("T", true, 88, 8)
        );
        assert!(parse_gh_pr_list(b"not json").is_none());
    }

    #[test]
    fn summary_requires_every_tracked_pr_finished() {
        let now = 10 * UNRESOLVED_GRACE_MS;
        let mut merged = row("t", &["a"], now);
        merged.pr_number = Some(1);
        merged.pr_state = Some("MERGED".into());
        let mut open = row("t", &["b"], now);
        open.branch = "b".into();
        open.pr_number = Some(2);
        open.pr_state = Some("OPEN".into());
        let s = summarize_pending(&[merged.clone(), open], now);
        assert_eq!(
            s["t"],
            TabPendingSummary {
                ready: false,
                any_merged: true,
                open: true
            }
        );

        // A fresh push still waiting for its PR blocks; a stale one does not.
        let mut waiting = row("t", &["c"], now - 1_000);
        waiting.branch = "c".into();
        assert!(!summarize_pending(&[merged.clone(), waiting.clone()], now)["t"].ready);
        waiting.last_pushed_at = now - UNRESOLVED_GRACE_MS - 1;
        assert!(summarize_pending(&[merged.clone(), waiting], now)["t"].ready);

        let mut closed = merged.clone();
        closed.pr_state = Some("CLOSED".into());
        let s = summarize_pending(&[closed], now);
        assert!(s["t"].ready && !s["t"].any_merged);
    }

    #[test]
    fn tracking_refs_resolve_through_fetch_refspecs() {
        let specs = parse_fetch_specs(
            "remote.origin.fetch +refs/heads/*:refs/remotes/origin/*\n\
             remote.fork/team.fetch +refs/heads/*:refs/remotes/fork/team/*\n\
             remote.pre.fetch +refs/heads/*:refs/remotes/pre/prefix/*\n\
             remote.one.fetch refs/heads/only:refs/remotes/one/only\n",
        );
        let r = |t: &str| resolve_tracking_ref(t, &specs);
        assert_eq!(
            r("refs/remotes/origin/feat/x"),
            Some(("origin".into(), "feat/x".into()))
        );
        // A remote named with a slash is not mistaken for remote `fork`.
        assert_eq!(
            r("refs/remotes/fork/team/topic"),
            Some(("fork/team".into(), "topic".into()))
        );
        // A prefixed refspec maps back to the source branch, not `prefix/topic`.
        assert_eq!(
            r("refs/remotes/pre/prefix/topic"),
            Some(("pre".into(), "topic".into()))
        );
        assert_eq!(
            r("refs/remotes/one/only"),
            Some(("one".into(), "only".into()))
        );
        assert_eq!(r("refs/remotes/unknown/topic"), None);
        // `*` may match nothing: `feat*` covers the branch `feat` itself.
        let partial = vec![(
            "o".to_string(),
            "refs/heads/feat*:refs/remotes/o/feat*".to_string(),
        )];
        assert_eq!(
            resolve_tracking_ref("refs/remotes/o/feat", &partial),
            Some(("o".into(), "feat".into()))
        );
        // Two remotes writing the same tracking ref: ambiguous.
        let clash = vec![
            (
                "a".to_string(),
                "+refs/heads/*:refs/remotes/shared/*".to_string(),
            ),
            (
                "b".to_string(),
                "+refs/heads/*:refs/remotes/shared/*".to_string(),
            ),
        ];
        assert_eq!(resolve_tracking_ref("refs/remotes/shared/x", &clash), None);
    }

    #[test]
    fn push_reflog_paths_and_lines_parse() {
        assert_eq!(
            split_push_reflog_path("/r/.git/logs/refs/remotes/origin/feat/x"),
            Some(("/r/.git".into(), "refs/remotes/origin/feat/x".into()))
        );
        // A branch may be named `feature/HEAD`; its push log is a normal tracking ref.
        assert_eq!(
            split_push_reflog_path("/r/.git/logs/refs/remotes/origin/feature/HEAD"),
            Some(("/r/.git".into(), "refs/remotes/origin/feature/HEAD".into()))
        );
        assert_eq!(split_push_reflog_path("/r/.git/logs/refs/heads/feat"), None);

        let push = "1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 \
                    A U Thor <a@b.c> 1796213409 +0900\tupdate by push";
        assert_eq!(
            parse_push_reflog_line(push),
            Some((
                "2222222222222222222222222222222222222222".into(),
                1_796_213_409_000
            ))
        );
        let fetch = push.replace("update by push", "fetch: fast-forward");
        assert_eq!(parse_push_reflog_line(&fetch), None);
        let delete = "2222222222222222222222222222222222222222 0000000000000000000000000000000000000000 \
                      A <a@b.c> 1796213409 +0900\tupdate by push";
        assert_eq!(parse_push_reflog_line(delete), None);
    }

    #[test]
    fn worktree_heads_skip_bare_entries() {
        let porcelain = "worktree /r\nbare\n\nworktree /r/main\nHEAD aaa\nbranch refs/heads/main\n\n\
                         worktree /r/wt\nHEAD bbb\ndetached\n";
        assert_eq!(
            parse_worktree_heads(porcelain),
            vec![
                ("/r/main".into(), "aaa".into()),
                ("/r/wt".into(), "bbb".into())
            ]
        );
    }

    /// The picker for a push judged when read, with no claim on its commit.
    fn pick(
        sha: &str,
        at: i64,
        wts: &[(String, String)],
        tabs: &[PushTabCandidate],
    ) -> Option<String> {
        pick_push_tab(sha, at, wts, tabs, true)
    }

    #[test]
    fn a_late_judged_push_needs_evidence_beyond_sitting_in_the_checkout() {
        let wts = vec![("/r".to_string(), "sha".to_string())];
        let idle = tab("moved-in", "/r", false);
        assert_eq!(
            pick_push_tab("sha", 10, &wts, std::slice::from_ref(&idle), true).as_deref(),
            Some("moved-in")
        );
        assert_eq!(pick_push_tab("sha", 10, &wts, &[idle], false), None);
        let busy = tab("agent", "/r", true);
        assert_eq!(
            pick_push_tab("sha", 10, &wts, &[busy], false).as_deref(),
            Some("agent")
        );
    }

    fn tab(id: &str, cwd: &str, busy: bool) -> PushTabCandidate {
        PushTabCandidate {
            tab_id: id.into(),
            created_at: 0,
            cwds: vec![cwd.into()],
            busy,
            push_command: None,
        }
    }

    #[test]
    fn push_goes_to_the_tab_in_the_pushed_worktree() {
        // `/r/.worktrees/x` nests inside the main checkout `/r`.
        let wts = vec![
            ("/r".to_string(), "main-sha".to_string()),
            ("/r/.worktrees/x".to_string(), "x-sha".to_string()),
        ];
        let tabs = vec![
            tab("main-tab", "/r/src", true),
            tab("x-tab", "/r/.worktrees/x/src", false),
            tab("other-repo", "/elsewhere", true),
        ];
        assert_eq!(pick("x-sha", 10, &wts, &tabs).as_deref(), Some("x-tab"));

        // Two tabs in the pushed worktree: only the busy one counts; two idle ones are ambiguous.
        let mut two = tabs.clone();
        two.push(tab("x-tab-2", "/r/.worktrees/x", true));
        assert_eq!(pick("x-sha", 10, &wts, &two).as_deref(), Some("x-tab-2"));
        two[3].busy = false;
        assert_eq!(pick("x-sha", 10, &wts, &two), None);
    }

    #[test]
    fn push_from_a_worktree_no_tab_is_in_goes_to_the_busy_tab_in_that_repo() {
        // The agent in `main-tab` created `/r/.worktrees/new`, committed there and pushed.
        let wts = vec![
            ("/r".to_string(), "main-sha".to_string()),
            ("/r/.worktrees/new".to_string(), "new-sha".to_string()),
        ];
        let busy = vec![
            tab("main-tab", "/r", true),
            tab("idle-tab", "/r/docs", false),
        ];
        assert_eq!(
            pick("new-sha", 10, &wts, &busy).as_deref(),
            Some("main-tab")
        );

        // Nobody busy, or two busy tabs: nobody is guessed.
        let idle = vec![tab("main-tab", "/r", false)];
        assert_eq!(pick("new-sha", 10, &wts, &idle), None);
        let two_busy = vec![tab("a", "/r", true), tab("b", "/r/docs", true)];
        assert_eq!(pick("new-sha", 10, &wts, &two_busy), None);
    }

    #[test]
    fn push_before_the_tab_existed_is_not_its_push() {
        let wts = vec![("/r".to_string(), "sha".to_string())];
        let mut late = tab("late", "/r", true);
        late.created_at = 100_000;
        assert_eq!(pick("sha", 10_000, &wts, &[late.clone()]), None);
        assert_eq!(pick("sha", 99_000, &wts, &[late]).as_deref(), Some("late"));
    }

    #[test]
    fn a_shown_push_command_picks_among_tabs_sharing_a_worktree() {
        let wts = vec![
            ("/r".to_string(), "sha".to_string()),
            ("/r-other".to_string(), "other".to_string()),
        ];
        // Three idle shells in the same checkout; the one whose title/foreground showed `git push` made it.
        let mut typed = tab("typed", "/r", false);
        typed.push_command = Some((60_400, 63_000));
        let tabs = vec![tab("a", "/r", false), typed.clone(), tab("b", "/r", true)];
        // Reflog time is floored to the second, so it can read just before the command started.
        assert_eq!(pick("sha", 60_000, &wts, &tabs).as_deref(), Some("typed"));
        // A push made after that command finished is not its push: fall back to the busy agent.
        assert_eq!(pick("sha", 90_000, &wts, &tabs).as_deref(), Some("b"));
        // `git -C ../new push` typed in a tab sitting in another worktree of the repo.
        let elsewhere = vec![typed, tab("busy", "/r-other", true)];
        assert_eq!(
            pick("new-sha", 62_000, &wts, &elsewhere).as_deref(),
            Some("typed")
        );
    }

    #[test]
    fn a_push_command_elsewhere_beats_a_lone_tab_at_the_pushed_commit() {
        // `git push origin feat` typed in worktree B while feat is checked out in A, where one idle tab sits.
        let wts = vec![
            ("/a".to_string(), "feat-sha".to_string()),
            ("/b".to_string(), "b-sha".to_string()),
        ];
        let mut typed = tab("in-b", "/b", false);
        typed.push_command = Some((10_000, 12_000));
        let tabs = vec![tab("in-a", "/a", false), typed.clone()];
        assert_eq!(
            pick("feat-sha", 11_000, &wts, &tabs).as_deref(),
            Some("in-b")
        );
        // Two tabs ran a push at that time: nobody.
        let mut also = tab("in-a", "/a", false);
        also.push_command = Some((10_500, 11_500));
        assert_eq!(pick("feat-sha", 11_000, &wts, &[also, typed]), None);
    }

    #[test]
    fn closed_prs_remain_eligible_across_consumed_and_age_with_throttle() {
        let rows = vec![PendingPrRow {
            tab_id: "tb-closed".into(),
            repo: "github.com/o/r".into(),
            branch: "feat/reopen".into(),
            shas: vec!["sha1".into()],
            first_pushed_at: 1_000,
            last_pushed_at: 1_000,
            pr_number: Some(9),
            pr_state: Some("CLOSED".into()),
            pr_url: Some("https://github.com/o/r/pull/9".into()),
            checked_at: 10_000,
            pr_title: "Closed PR".into(),
            pr_is_draft: false,
            pr_additions: 1,
            pr_deletions: 0,
            consumed_at: 10_000,
            caused_settle_at: 10_000,
            confirmed_at: 1_000,
        }];
        let t_48h = 10_000 + 48 * 3600 * 1000;
        let mut throttled = HashMap::new();
        let (_, live_due) =
            select_pending_pr_rows(&rows, t_48h, &throttled, CLOSED_PR_RECHECK_INTERVAL_MS);
        assert_eq!(
            live_due.get("tb-closed").map(|v| v.len()),
            Some(1),
            "consumed CLOSED PR older than 24h must still be polled for reopens"
        );
        throttled.insert(("github.com/o/r".into(), "feat/reopen".into()), t_48h);
        let (_, live_skip) = select_pending_pr_rows(
            &rows,
            t_48h + 60_000,
            &throttled,
            CLOSED_PR_RECHECK_INTERVAL_MS,
        );
        assert!(
            live_skip.is_empty(),
            "CLOSED PR must be throttled inside CLOSED_PR_RECHECK_INTERVAL_MS"
        );
        let (_, live_again) = select_pending_pr_rows(
            &rows,
            t_48h + CLOSED_PR_RECHECK_INTERVAL_MS,
            &throttled,
            CLOSED_PR_RECHECK_INTERVAL_MS,
        );
        assert_eq!(live_again.get("tb-closed").map(|v| v.len()), Some(1));

        // When another tab has an OPEN PR on the same (repo, branch), the closed row rides
        // along even inside its cooldown so OPEN lookups never starve CLOSED reopen detection.
        let mut mixed = rows;
        mixed.push(PendingPrRow {
            tab_id: "tb-open".into(),
            repo: "github.com/o/r".into(),
            branch: "feat/reopen".into(),
            shas: vec!["sha2".into()],
            first_pushed_at: 1_000,
            last_pushed_at: 1_000,
            pr_number: Some(10),
            pr_state: Some("OPEN".into()),
            pr_url: Some("https://github.com/o/r/pull/10".into()),
            checked_at: t_48h,
            pr_title: "Open PR".into(),
            pr_is_draft: false,
            pr_additions: 1,
            pr_deletions: 0,
            consumed_at: 0,
            caused_settle_at: 0,
            confirmed_at: 1_000,
        });
        let (_, live_piggyback) = select_pending_pr_rows(
            &mixed,
            t_48h + 60_000,
            &throttled,
            CLOSED_PR_RECHECK_INTERVAL_MS,
        );
        assert_eq!(live_piggyback.get("tb-open").map(|v| v.len()), Some(1));
        assert_eq!(live_piggyback.get("tb-closed").map(|v| v.len()), Some(1));
    }
}
