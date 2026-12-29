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
//! A branch can have several PRs (a new one after a merge, one per base), each tracked by number. A PR belongs to
//! the thread when it contains a commit the thread pushed; an open one also when it appeared after a confirmed
//! push. Only threads with tracked pushes are polled, and a branch whose PRs all finished only while another PR can
//! still be expected from it ([`lookup_interval`]). Once every tracked PR is merged or closed and no pushed
//! commit is still waiting for its PR, the scheduler has the thread's branches looked up once more ([`SettleChecks`]),
//! then settles the idle thread and consumes those PRs, so a later manual unsettle/resume sticks.

use crate::coordinator::SessionCoordinator;
use crate::core_client::{CoreClient, CorePane, CoreSnapshot};
use crate::protocol::domain::PrInfoRecord;
use crate::store::{BranchLookup, PendingPrRow, PrLookup, Store, now_ms};
use crate::tab_locks::TabLockRegistry;
use crate::workers::sessions::{parse_iso_timestamp_ms, write_own_terminal_labels};
use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::env;
use std::io::{self, IsTerminal, Read};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use tokio::sync::Notify;
use tokio::time::Duration;

/// Terminal label prefix the git hook writes and the reconciler consumes.
pub const PUSH_LABEL_PREFIX: &str = "keep.push.";
/// How long a PR is expected from a branch: after its last push (which blocks settle meanwhile), and after its PRs
/// were seen to finish.
pub const UNRESOLVED_GRACE_MS: i64 = 2 * 60 * 60 * 1000;
/// Tolerated clock skew between the local push time and GitHub's PR `createdAt`.
const GITHUB_SKEW_MS: i64 = 10 * 60 * 1000;
const PR_GRAPHQL_FIELDS: &str = "number state headRefOid url createdAt isCrossRepository title isDraft additions deletions commits(last:100){nodes{commit{oid}}}";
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

/// Moves `keep.push.*` labels from the tab's live terminals into `thread_pushes`, then removes the labels.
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
    /// The head branch lives in another repository (a fork).
    pub cross_repository: bool,
    /// The PR's latest commits.
    pub commits: Vec<String>,
    pub title: String,
    pub is_draft: bool,
    pub additions: i64,
    pub deletions: i64,
}

impl PrCandidate {
    /// The PR holds `sha`: as its head, or among the commits of a same-repository PR whose head moved on.
    fn contains(&self, sha: &str) -> bool {
        !sha.is_empty()
            && (self.head_oid == sha
                || (!self.cross_repository && self.commits.iter().any(|c| c == sha)))
    }
}

fn parse_gh_pr(p: &Value) -> Option<PrCandidate> {
    let text = |key: &str| p.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    let count = |key: &str| p.get(key).and_then(Value::as_i64).unwrap_or(0);
    let flag = |key: &str| p.get(key).and_then(Value::as_bool).unwrap_or(false);
    Some(PrCandidate {
        number: p.get("number")?.as_i64()?,
        state: p.get("state")?.as_str()?.to_string(),
        head_oid: text("headRefOid"),
        url: text("url"),
        created_at_ms: p
            .get("createdAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_timestamp_ms),
        cross_repository: flag("isCrossRepository"),
        commits: p
            .pointer("/commits/nodes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|c| c.pointer("/commit/oid")?.as_str().map(str::to_string))
            .collect(),
        title: text("title"),
        is_draft: flag("isDraft"),
        additions: count("additions"),
        deletions: count("deletions"),
    })
}

/// Reads the reply to [`branch_query`]. A PR asked for by number that no longer exists is left out, and a repository
/// that no longer exists has no PRs: neither can be read later, so failing would block the thread's settle for good.
/// Any other error makes the lookup fail, since a partial reply could hide an open PR.
fn parse_branch_prs(raw: &[u8]) -> Option<Vec<PrCandidate>> {
    let v: Value = serde_json::from_slice(raw).ok()?;
    let errors = v.get("errors").and_then(Value::as_array);
    if errors.is_some_and(|errors| errors.iter().any(|e| e["type"] != "NOT_FOUND")) {
        return None;
    }
    let repository = v.pointer("/data/repository")?;
    if repository.is_null() && errors.is_some_and(|errors| !errors.is_empty()) {
        return Some(Vec::new());
    }
    let repository = repository.as_object()?;
    let listed = repository.get("pullRequests")?.get("nodes")?.as_array()?;
    let mut out: Vec<PrCandidate> = Vec::new();
    let by_number = repository
        .iter()
        .filter(|(key, _)| *key != "pullRequests")
        .map(|(_, pr)| pr);
    for pr in listed.iter().chain(by_number).filter_map(parse_gh_pr) {
        if !out.iter().any(|c| c.number == pr.number) {
            out.push(pr);
        }
    }
    Some(out)
}

/// The PRs of one pushed branch among `cands`, and whether they account for its waiting commit.
#[derive(Debug, Default, PartialEq)]
pub struct BranchMatch<'a> {
    pub prs: Vec<&'a PrCandidate>,
    pub covered: bool,
}

/// Matches a branch's PRs: the ones already tracked by number, and every one that contains a commit this thread
/// pushed. When none holds the waiting commit and no tracked PR is open, also the newest open same-repository PR
/// opened after a push that is known to have succeeded: a push only the `pre-push` hook reported may have been a
/// dry run or rejected, and then a newer PR is someone else's. A finished PR or a fork's PR is never matched by
/// time, so older PRs that merely reuse the branch name never match.
pub fn match_prs<'a>(cands: &'a [PrCandidate], row: &PendingPrRow) -> BranchMatch<'a> {
    let tracked = |number: i64| row.prs.iter().any(|p| p.number == number);
    let mut prs: Vec<&PrCandidate> = cands
        .iter()
        .filter(|c| tracked(c.number) || row.shas.iter().any(|s| c.contains(s)))
        .collect();
    let mut covered = prs.iter().any(|c| c.contains(&row.waiting_sha));
    let open_tracked = prs.iter().any(|c| c.state == "OPEN")
        || row
            .prs
            .iter()
            .any(|p| p.state == "OPEN" && !cands.iter().any(|c| c.number == p.number));
    if row.is_waiting() && !covered && !open_tracked && row.confirmed_at > 0 {
        let fresh = cands
            .iter()
            .filter(|c| {
                c.state == "OPEN"
                    && !c.cross_repository
                    && c.created_at_ms
                        .is_some_and(|t| t + GITHUB_SKEW_MS >= row.confirmed_at)
            })
            .max_by_key(|c| c.number);
        if let Some(pr) = fresh {
            if !prs.iter().any(|c| c.number == pr.number) {
                prs.push(pr);
            }
            covered = true;
        }
    }
    BranchMatch { prs, covered }
}

/// One query for the branch's newest PRs and, by number, the unfinished tracked ones that may have fallen out of
/// that list, each with its commits. It costs one rate-limit point however many PRs it returns; `gh pr list
/// --json commits` costs about twenty, because it also asks for every commit's authors.
fn branch_query(rows: &[&PendingPrRow]) -> String {
    let numbers: BTreeSet<i64> = rows
        .iter()
        .flat_map(|r| &r.prs)
        .filter(|p| p.state != "MERGED")
        .map(|p| p.number)
        .collect();
    let by_number: String = numbers
        .iter()
        .map(|n| format!(" pr{n}:pullRequest(number:{n}){{{PR_GRAPHQL_FIELDS}}}"))
        .collect();
    format!(
        "query($owner:String!,$name:String!,$head:String!){{repository(owner:$owner,name:$name){{\
         pullRequests(headRefName:$head,first:20,orderBy:{{field:CREATED_AT,direction:DESC}})\
         {{nodes{{{PR_GRAPHQL_FIELDS}}}}}{by_number}}}}}"
    )
}

/// The host `gh api` needs for a remote's host. `gh --repo` maps `ssh.github.com` (SSH over port 443) and the like
/// itself, `gh api --hostname` does not.
fn api_host(host: &str) -> &str {
    if host.ends_with(".github.com") {
        "github.com"
    } else {
        host
    }
}

/// Runs `gh` and returns its output. `gh api` also prints the reply, and fails, when it holds GraphQL errors.
pub async fn run_gh(args: Vec<String>) -> Option<Vec<u8>> {
    let mut cmd = tokio::process::Command::new("gh");
    cmd.args(args).stdin(Stdio::null()).kill_on_drop(true);
    crate::platform::hide_window_async(&mut cmd);
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
        .await
        .ok()?
        .ok()?;
    Some(out.stdout)
}

/// The PRs that matter for one pushed branch, read with a single `gh` call. `None` if it fails.
async fn lookup_branch<F: Future<Output = Option<Vec<u8>>>>(
    gh: &impl Fn(Vec<String>) -> F,
    repo: &str,
    branch: &str,
    rows: &[&PendingPrRow],
) -> Option<Vec<PrCandidate>> {
    let mut parts = repo.splitn(3, '/');
    let (host, owner, name) = (parts.next()?, parts.next()?, parts.next()?);
    let mut args: Vec<String> = ["api", "graphql", "--hostname", api_host(host)]
        .map(str::to_string)
        .into();
    for field in [
        format!("query={}", branch_query(rows)),
        format!("owner={owner}"),
        format!("name={name}"),
        format!("head={branch}"),
    ] {
        args.extend(["-f".to_string(), field]);
    }
    parse_branch_prs(&gh(args).await?)
}

/// `gh` lookups running at once; one per distinct (repo, branch), however many threads track it.
const PR_LOOKUP_CONCURRENCY: usize = 4;
/// Minimum interval between re-checks of a branch whose PRs all finished, so a reopened or late PR is caught
/// without tight polling.
pub const FINISHED_BRANCH_RECHECK_INTERVAL_MS: i64 = 5 * 60 * 1000;

type PartitionedPendingPrs<'a> = (
    BTreeMap<&'a str, Vec<&'a PendingPrRow>>,
    BTreeMap<&'a str, Vec<&'a PendingPrRow>>,
);

/// The daemon's own check of a checked-out branch reports an open PR of `row`'s branch that is not tracked yet.
fn has_untracked_open_pr(
    row: &PendingPrRow,
    now: i64,
    branch_prs: &BTreeMap<String, PrInfoRecord>,
) -> bool {
    let Some((host, slug)) = row.repo.split_once('/') else {
        return false;
    };
    branch_prs.values().any(|c| {
        c.state.as_deref() == Some("OPEN")
            && c.head_ref_name.as_deref() == Some(row.branch.as_str())
            && c.checked_at + UNRESOLVED_GRACE_MS >= now
            && c.number
                .is_some_and(|n| !row.prs.iter().any(|p| p.number == n))
            && c.url
                .as_deref()
                .and_then(|url| {
                    url.split_once("://")?
                        .1
                        .rsplit_once("/pull/")?
                        .0
                        .split_once('/')
                })
                .is_some_and(|(h, s)| {
                    h.eq_ignore_ascii_case(api_host(host)) && s.eq_ignore_ascii_case(slug)
                })
    })
}

/// How often a pushed branch is looked up, or `None` once no more PRs are expected from it.
///
/// - A commit waits for its PR, or a PR is open: every poll.
/// - All PRs finished less than [`UNRESOLVED_GRACE_MS`] ago: another one may still be opened without a push (a
///   second base, a replacement). Every poll while the thread can still settle on them, else `finished_interval`.
/// - Later on, `finished_interval` only while there is a sign of more: a closed PR, which can be reopened, or an
///   open PR the daemon saw on a checked-out branch.
fn lookup_interval(
    row: &PendingPrRow,
    now: i64,
    finished_interval: i64,
    branch_prs: &BTreeMap<String, PrInfoRecord>,
) -> Option<i64> {
    let waiting = row.is_waiting() && row.last_pushed_at + UNRESOLVED_GRACE_MS >= now;
    if waiting || row.prs.iter().any(|p| !p.is_terminal()) {
        return Some(0);
    }
    // A finished PR's `checked_at` is when it was seen to finish: only changes are written.
    let finished_at = row.prs.iter().map(|p| p.checked_at).max()?;
    let recent = finished_at + UNRESOLVED_GRACE_MS >= now;
    if recent && row.prs.iter().any(|p| !p.is_consumed()) {
        return Some(0);
    }
    (recent
        || row.prs.iter().any(|p| p.state == "CLOSED")
        || has_untracked_open_pr(row, now, branch_prs))
    .then_some(finished_interval)
}

/// The last lookup before a thread settles on its PRs. Its branches were last looked up at different times, some
/// minutes ago, and the agent may have opened another PR just before it went idle. So once the scheduler finds the
/// thread ready to settle, all its branches are looked up together, and it settles only if it is still ready then.
#[derive(Default)]
pub struct SettleChecks {
    /// By tab id.
    tabs: Mutex<BTreeMap<String, SettleCheck>>,
    next_id: AtomicU64,
    requested: Notify,
}

struct SettleCheck {
    /// Tells a check from an earlier one of the same thread.
    id: u64,
    state: SettleCheckState,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SettleCheckState {
    Due,
    /// GitHub could not be read. The thread does not settle on its PRs until a later try succeeds.
    Failed {
        retry_at: i64,
    },
    Passed,
}

impl SettleChecks {
    fn tabs(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, SettleCheck>> {
        self.tabs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The state of the check of a thread that is ready to settle; asks for one if there is none yet.
    pub fn check(&self, tab: &str) -> SettleCheckState {
        let mut tabs = self.tabs();
        if let Some(check) = tabs.get(tab) {
            return check.state;
        }
        let state = SettleCheckState::Due;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        tabs.insert(tab.to_string(), SettleCheck { id, state });
        self.requested.notify_one();
        state
    }

    /// Forgets the checks of all threads but `ready`: one that worked again needs a new check.
    pub fn retain(&self, ready: &BTreeSet<String>) {
        self.tabs().retain(|tab, _| ready.contains(tab));
    }

    /// Resolves once a check was asked for.
    pub async fn requested(&self) {
        self.requested.notified().await;
    }

    /// Stands in for lookups that found nothing new.
    #[cfg(test)]
    pub fn pass_all(&self) {
        for check in self.tabs().values_mut() {
            check.state = SettleCheckState::Passed;
        }
    }

    fn due(&self, now: i64) -> BTreeMap<String, u64> {
        self.tabs()
            .iter()
            .filter(|(_, c)| match c.state {
                SettleCheckState::Due => true,
                SettleCheckState::Failed { retry_at } => retry_at <= now,
                SettleCheckState::Passed => false,
            })
            .map(|(tab, c)| (tab.clone(), c.id))
            .collect()
    }

    fn finish(&self, tab: &str, id: u64, state: SettleCheckState) {
        if let Some(check) = self.tabs().get_mut(tab).filter(|c| c.id == id) {
            check.state = state;
        }
    }
}

/// Picks the rows to look up: with `regular`, those due by [`lookup_interval`], and always those of the threads in
/// `checks`.
fn select_pending_pr_rows<'a>(
    rows: &'a [PendingPrRow],
    now: i64,
    looked_up_at: &HashMap<(String, String), i64>,
    finished_interval: i64,
    branch_prs: &BTreeMap<String, PrInfoRecord>,
    checks: &BTreeMap<String, u64>,
    regular: bool,
) -> PartitionedPendingPrs<'a> {
    let mut stale: BTreeMap<&str, Vec<&PendingPrRow>> = BTreeMap::new();
    let mut live: BTreeMap<&str, Vec<&PendingPrRow>> = BTreeMap::new();
    let mut due_keys: BTreeSet<(&str, &str)> = BTreeSet::new();
    for row in rows {
        if row.is_waiting() && row.last_pushed_at + UNRESOLVED_GRACE_MS < now {
            stale.entry(row.tab_id.as_str()).or_default().push(row);
        }
        // [`lookup_interval`] bounds repeated polling. A check runs once, so it covers the old branches too.
        if checks.contains_key(&row.tab_id) {
            due_keys.insert((row.repo.as_str(), row.branch.as_str()));
        }
        if !regular {
            continue;
        }
        let Some(interval) = lookup_interval(row, now, finished_interval, branch_prs) else {
            continue;
        };
        let last = looked_up_at
            .get(&(row.repo.clone(), row.branch.clone()))
            .copied()
            .or_else(|| row.prs.iter().map(|p| p.checked_at).max())
            .unwrap_or(0);
        if interval == 0 || now.saturating_sub(last) >= interval {
            due_keys.insert((row.repo.as_str(), row.branch.as_str()));
        }
    }
    // A branch is looked up once for every thread that tracks a PR of it or waits for one.
    for row in rows {
        let expired = row.prs.is_empty() && row.last_pushed_at + UNRESOLVED_GRACE_MS < now;
        if !expired && due_keys.contains(&(row.repo.as_str(), row.branch.as_str())) {
            live.entry(row.tab_id.as_str()).or_default().push(row);
        }
    }
    (stale, live)
}

/// Looks up every branch that is due by [`lookup_interval`] (only if `regular`) or by [`SettleChecks`]. Pushes that
/// got no PR within [`UNRESOLVED_GRACE_MS`] stop waiting without a lookup.
/// A tab's changes are written together under its tab lock, which the scheduler holds while it re-reads the rows
/// and records a settle, so it never sees half of them; a busy tab is retried on the next poll. Each tab is
/// written, re-sent to clients and `wake` notified as soon as its own lookups finish, not after the slowest one.
/// Returns whether any row changed.
pub async fn refresh_pending_prs_throttled<F: Future<Output = Option<Vec<u8>>>>(
    coordinator: &SessionCoordinator,
    gh: impl Fn(Vec<String>) -> F,
    wake: &Notify,
    looked_up_at: &mut HashMap<(String, String), i64>,
    finished_interval: i64,
    regular: bool,
) -> bool {
    let store = coordinator.store();
    let tab_locks = coordinator.tab_locks();
    let rows = store.list_pending_prs().unwrap_or_default();
    let now = now_ms();
    let branch_prs = store.list_pr_cache().unwrap_or_default();
    looked_up_at
        .retain(|(repo, branch), _| rows.iter().any(|r| r.repo == *repo && r.branch == *branch));
    let mut changed = false;
    let checks = coordinator.settle_checks().due(now);
    let (stale, live) = select_pending_pr_rows(
        &rows,
        now,
        looked_up_at,
        finished_interval,
        &branch_prs,
        &checks,
        regular,
    );
    for (tab, tab_rows) in &stale {
        let Some(_guard) = tab_locks.try_lock(tab) else {
            continue;
        };
        if let Ok(Some((agg, prs, _ev, ticket))) = store.delete_pending_prs_for_tab(tab, tab_rows) {
            coordinator.publish_session_refresh(&agg, prs, ticket).await;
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
    let live_rows = &live;
    let gh = &gh;
    let mut lookups = stream::iter(keys)
        .map(|(repo, branch)| async move {
            let tracked: Vec<&PendingPrRow> = live_rows
                .values()
                .flatten()
                .copied()
                .filter(|r| r.repo == repo && r.branch == branch)
                .collect();
            let cands = lookup_branch(gh, &repo, &branch, &tracked).await;
            ((repo, branch), cands)
        })
        .buffer_unordered(PR_LOOKUP_CONCURRENCY);
    let mut found: BTreeMap<(String, String), Option<Vec<PrCandidate>>> = BTreeMap::new();
    let mut unapplied: BTreeSet<&str> = BTreeSet::new();
    while let Some((key, cands)) = lookups.next().await {
        let tabs = key_tabs.get(&key).cloned().unwrap_or_default();
        found.insert(key, cands);
        for tab in tabs {
            let Some(left) = waiting.get_mut(tab) else {
                continue;
            };
            *left -= 1;
            if *left > 0 {
                continue;
            }
            let applied =
                apply_tab_lookups(store, tab_locks, tab, &live[tab], &found, Some(coordinator))
                    .await;
            match applied {
                Some(tab_changed) => changed |= tab_changed,
                None => {
                    unapplied.insert(tab);
                }
            }
            if let Some(id) = checks.get(tab) {
                let read = live[tab].iter().all(|r| {
                    found
                        .get(&(r.repo.clone(), r.branch.clone()))
                        .is_some_and(Option::is_some)
                });
                let state = match applied {
                    _ if !read => SettleCheckState::Failed {
                        retry_at: now + finished_interval,
                    },
                    Some(_) => SettleCheckState::Passed,
                    None => SettleCheckState::Due,
                };
                coordinator.settle_checks().finish(tab, *id, state);
            }
            if applied == Some(true) || checks.contains_key(tab) {
                wake.notify_one();
            }
        }
    }
    // A result that was not written has to be looked up again.
    for (key, cands) in found {
        if cands.is_some() && key_tabs[&key].is_disjoint(&unapplied) {
            looked_up_at.insert(key, now);
        }
    }
    changed
}

/// Writes one tab's lookup results together under its tab lock. Returns whether any row changed, or
/// `None` if the results could not be written now.
async fn apply_tab_lookups(
    store: &Store,
    tab_locks: &TabLockRegistry,
    tab: &str,
    rows: &[&PendingPrRow],
    found: &BTreeMap<(String, String), Option<Vec<PrCandidate>>>,
    coordinator: Option<&SessionCoordinator>,
) -> Option<bool> {
    let updates: Vec<(&PendingPrRow, BranchLookup)> = rows
        .iter()
        .filter_map(|&row| {
            let cands = found
                .get(&(row.repo.clone(), row.branch.clone()))?
                .as_deref()?;
            let matched = match_prs(cands, row);
            let prs: Vec<PrLookup> = matched
                .prs
                .into_iter()
                .filter(|pr| {
                    !row.prs.iter().any(|p| {
                        p.number == pr.number
                            && p.state == pr.state
                            && p.title == pr.title
                            && p.is_draft == pr.is_draft
                            && p.additions == pr.additions
                            && p.deletions == pr.deletions
                    })
                })
                .map(|pr| PrLookup {
                    number: pr.number,
                    state: pr.state.clone(),
                    url: pr.url.clone(),
                    title: pr.title.clone(),
                    is_draft: pr.is_draft,
                    additions: pr.additions,
                    deletions: pr.deletions,
                })
                .collect();
            let covered = matched.covered && row.is_waiting();
            (covered || !prs.is_empty()).then_some((row, BranchLookup { prs, covered }))
        })
        .collect();
    if updates.is_empty() {
        return Some(false);
    }
    let _guard = tab_locks.try_lock(tab)?;
    let refs: Vec<(&PendingPrRow, &BranchLookup)> = updates.iter().map(|(r, l)| (*r, l)).collect();
    match store.update_pending_pr_lookups_for_tab(tab, &refs, now_ms()) {
        Ok(Some((agg, prs, _ev, ticket))) => {
            if let Some(coord) = coordinator {
                coord.publish_session_refresh(&agg, prs, ticket).await;
            }
            Some(true)
        }
        // A push landed meanwhile, or the write failed.
        _ => None,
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
        let e = acc.entry(row.tab_id.clone()).or_default();
        // A consumed PR already settled its thread once; it stays listed but never settles it again.
        for pr in row.prs.iter().filter(|p| !p.is_consumed()) {
            if pr.is_terminal() {
                e.0 += 1;
                e.2 |= pr.state == "MERGED";
            } else {
                e.1 += 1;
            }
        }
        if row.is_waiting() && row.last_pushed_at + UNRESOLVED_GRACE_MS >= now {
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
    use crate::store::ThreadPr;
    use serde_json::json;

    fn row(tab: &str, shas: &[&str], first: i64) -> PendingPrRow {
        PendingPrRow {
            tab_id: tab.into(),
            repo: "github.com/o/r".into(),
            branch: "feat".into(),
            shas: shas.iter().map(|s| s.to_string()).collect(),
            first_pushed_at: first,
            last_pushed_at: first,
            confirmed_at: first,
            waiting_sha: shas.last().map(|s| s.to_string()).unwrap_or_default(),
            ..Default::default()
        }
    }

    fn pr(number: i64, state: &str) -> ThreadPr {
        ThreadPr {
            number,
            state: state.into(),
            ..Default::default()
        }
    }

    fn matched(cands: &[PrCandidate], row: &PendingPrRow) -> (Vec<i64>, bool) {
        let m = match_prs(cands, row);
        (m.prs.iter().map(|c| c.number).collect(), m.covered)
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
    fn older_merged_pr_reusing_the_branch_name_never_matches() {
        // Reported case: the branch already had a merged PR before this thread existed.
        let old = cand(1383, "MERGED", "old-head", 1_000);
        let tracked = row("t", &["new-head"], 50_000_000);
        assert_eq!(
            matched(std::slice::from_ref(&old), &tracked),
            (vec![], false)
        );

        let fresh = cand(1400, "OPEN", "other", 50_000_000 + 1_000);
        assert_eq!(matched(&[old.clone(), fresh], &tracked), (vec![1400], true));

        // A PR whose head is one of our pushes matches even if its createdAt predates the push (reused PR).
        let reused = cand(1383, "OPEN", "new-head", 1_000);
        assert_eq!(matched(&[reused], &tracked), (vec![1383], true));
    }

    #[test]
    fn a_finished_or_fork_pr_needs_a_pushed_commit() {
        let tracked = row("t", &["ours"], 50_000_000);
        // Merged five minutes before the push, so within the clock skew, but with another commit.
        let mut before = cand(3, "MERGED", "theirs", 50_000_000 - 5 * 60 * 1000);
        before.commits = vec!["theirs".into()];
        assert_eq!(
            matched(std::slice::from_ref(&before), &tracked),
            (vec![], false)
        );
        let after = cand(4, "CLOSED", "theirs", 50_060_000);
        assert_eq!(matched(&[after], &tracked), (vec![], false));

        let mut fork = cand(5, "OPEN", "theirs", 50_060_000);
        fork.cross_repository = true;
        fork.commits = vec!["ours".into()];
        assert_eq!(
            matched(std::slice::from_ref(&fork), &tracked),
            (vec![], false)
        );
        fork.head_oid = "ours".into();
        assert_eq!(matched(&[fork], &tracked), (vec![5], true));
    }

    #[test]
    fn matching_by_time_needs_a_confirmed_push() {
        // A dry run or a rejected push, then someone else opens a PR from the same branch.
        let mut claimed = row("t", &["ours"], 50_000_000);
        claimed.confirmed_at = 0;
        let theirs = cand(9, "OPEN", "theirs", 50_060_000);
        assert_eq!(
            matched(std::slice::from_ref(&theirs), &claimed),
            (vec![], false)
        );
        // No reflog entry (single-branch clone), but the PR is at the pushed commit.
        let ours = cand(10, "OPEN", "ours", 50_060_000);
        assert_eq!(matched(&[ours, theirs.clone()], &claimed), (vec![10], true));
        // Only a PR opened after the push that succeeded counts, not after the rejected one before it.
        claimed.confirmed_at = 50_000_000 + GITHUB_SKEW_MS + 120_000;
        assert_eq!(matched(&[theirs], &claimed), (vec![], false));
    }

    /// One poll that found `cands` for every branch.
    async fn poll(store: &Store, cands: &[PrCandidate]) {
        let rows = store.list_pending_prs().unwrap();
        let found = rows
            .iter()
            .map(|r| ((r.repo.clone(), r.branch.clone()), Some(cands.to_vec())))
            .collect();
        let refs: Vec<&PendingPrRow> = rows.iter().collect();
        apply_tab_lookups(store, &TabLockRegistry::new(), "t", &refs, &found, None).await;
    }

    fn thread_store() -> Store {
        let store = Store::open_in_memory().unwrap();
        let session = crate::domain::session::SessionAggregate::new_default("t", 1);
        store.upsert_session(&session).unwrap();
        store
    }

    fn push(store: &Store, sha: &str, at: i64) {
        let recorded = store.record_pending_push("t", "github.com/o/r", "feat", sha, at);
        assert!(recorded.unwrap().is_some());
    }

    fn summary(store: &Store, now: i64) -> (bool, bool) {
        let s = summarize_pending(&store.list_pending_prs().unwrap(), now)["t"].clone();
        (s.ready, s.open)
    }

    fn listed(store: &Store) -> Vec<(Option<i64>, Option<String>)> {
        let (_, prs) = store.get_session("t").unwrap().unwrap();
        prs.into_iter().map(|p| (p.number, p.state)).collect()
    }

    fn shown(number: i64, state: &str) -> (Option<i64>, Option<String>) {
        (Some(number), Some(state.into()))
    }

    #[tokio::test]
    async fn a_later_push_is_followed_to_its_own_pr() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        poll(&store, &[cand(1, "OPEN", "s1", now)]).await;
        push(&store, "s2", now + 1);
        // #1 was merged before the second push reached it: that push still waits for its PR, then #2 opens.
        let merged = cand(1, "MERGED", "s1", now);
        poll(&store, std::slice::from_ref(&merged)).await;
        assert_eq!(summary(&store, now + 3), (false, true));
        let second = cand(2, "OPEN", "s2", now + 2);
        poll(&store, &[merged.clone(), second]).await;
        assert_eq!(summary(&store, now + 3), (false, true));
        assert_eq!(listed(&store), [shown(1, "MERGED"), shown(2, "OPEN")]);

        poll(&store, &[merged, cand(2, "MERGED", "s2", now + 2)]).await;
        assert_eq!(summary(&store, now + 3), (true, false));
    }

    #[tokio::test]
    async fn a_push_after_the_merge_blocks_until_the_cutoff() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        poll(&store, &[cand(1, "MERGED", "s1", now)]).await;
        push(&store, "s2", now + 1);
        let mut merged = cand(1, "MERGED", "s1", now);
        merged.commits = vec!["s1".into()];
        poll(&store, &[merged]).await;
        assert_eq!(summary(&store, now + 2), (false, true));
        assert_eq!(listed(&store), [(None, None), shown(1, "MERGED")]);
        assert_eq!(
            summary(&store, now + 2 + UNRESOLVED_GRACE_MS),
            (true, false)
        );

        let rows = store.list_pending_prs().unwrap();
        let expired = store.delete_pending_prs_for_tab("t", &[&rows[0]]);
        assert!(expired.unwrap().is_some());
        assert_eq!(listed(&store), [shown(1, "MERGED")]);
    }

    /// The branches due at `now`, with their lookup recorded as the poller does.
    fn due(
        rows: &[PendingPrRow],
        now: i64,
        looked_up_at: &mut HashMap<(String, String), i64>,
        branch_prs: &BTreeMap<String, PrInfoRecord>,
    ) -> usize {
        let interval = FINISHED_BRANCH_RECHECK_INTERVAL_MS;
        let (_, live) = select_pending_pr_rows(
            rows,
            now,
            looked_up_at,
            interval,
            branch_prs,
            &BTreeMap::new(),
            true,
        );
        let live: Vec<_> = live.into_values().flatten().collect();
        for r in &live {
            looked_up_at.insert((r.repo.clone(), r.branch.clone()), now);
        }
        live.len()
    }

    /// [`poll`], if the branch is due at `now`.
    async fn poll_if_due(store: &Store, now: i64, cands: &[PrCandidate]) -> bool {
        let rows = store.list_pending_prs().unwrap();
        let due = due(&rows, now, &mut HashMap::new(), &BTreeMap::new()) > 0;
        if due {
            poll(store, cands).await;
        }
        due
    }

    fn settle(store: &Store, reason: &str) {
        let settled = store.settle_session_from_prs("t", 0, |s| {
            let mut row = s.unwrap().to_persisted_row();
            row.shelf_state = "settled".into();
            row.settled_at = Some(25);
            row.settled_reason = Some(reason.into());
            let next = crate::domain::session::SessionAggregate::from_persisted_row(row);
            Ok((next, true))
        });
        assert!(settled.is_ok());
    }

    #[tokio::test]
    async fn a_pr_opened_after_the_merge_without_a_push_keeps_a_busy_thread_open() {
        let store = thread_store();
        let now = now_ms();
        push(&store, "s1", now);
        let merged = cand(1, "MERGED", "s1", now);
        poll(&store, std::slice::from_ref(&merged)).await;
        assert_eq!(summary(&store, now), (true, false));
        // Still working, the agent opens a second PR against another base: seen on the very next poll.
        let late = cand(2, "OPEN", "s1", now + 1);
        assert!(poll_if_due(&store, now + 60_000, &[merged, late]).await);
        assert_eq!(summary(&store, now + 60_000), (false, true));
        assert_eq!(listed(&store), [shown(1, "MERGED"), shown(2, "OPEN")]);
    }

    #[tokio::test]
    async fn a_late_pr_is_shown_on_a_settled_thread_without_moving_it() {
        // Settled by the first merge, or by hand.
        for reason in ["pr_merged", "user"] {
            let store = thread_store();
            let now = now_ms();
            push(&store, "s1", now);
            let merged = cand(1, "MERGED", "s1", now);
            poll(&store, std::slice::from_ref(&merged)).await;
            settle(&store, reason);
            let late = cand(2, "OPEN", "s1", now + 1);
            let later = now + 60 * 60 * 1000;
            assert!(poll_if_due(&store, later, &[merged.clone(), late]).await);
            assert_eq!(listed(&store), [shown(1, "MERGED"), shown(2, "OPEN")]);
            // Resumed, the thread has an open PR and the first merge does not settle it again.
            assert_eq!(summary(&store, later), (false, true));

            let both = [merged, cand(2, "MERGED", "s1", now + 1)];
            assert!(poll_if_due(&store, later, &both).await);
            store.consume_finished_pending_prs("t", 0).unwrap();
            let (session, prs) = store.get_session("t").unwrap().unwrap();
            assert!(session.is_settled());
            assert_eq!(session.settled_at(), Some(25));
            assert!(prs[0].caused_settle_at.is_some());
            assert_eq!(prs[1].caused_settle_at, None);
        }
    }

    #[tokio::test]
    async fn a_replacement_of_a_closed_pr_is_found_long_after() {
        let store = thread_store();
        let now = now_ms();
        push(&store, "s1", now);
        let closed = cand(1, "CLOSED", "s1", now);
        poll(&store, std::slice::from_ref(&closed)).await;
        settle(&store, "pr_closed");
        let two_days = now + 48 * 60 * 60 * 1000;
        let replacement = cand(2, "OPEN", "s1", two_days);
        assert!(poll_if_due(&store, two_days, &[closed, replacement]).await);
        assert_eq!(listed(&store), [shown(1, "CLOSED"), shown(2, "OPEN")]);
    }

    fn merged_row(consumed_at: i64) -> PendingPrRow {
        let mut r = row("t", &["s1"], 0);
        r.waiting_sha.clear();
        r.prs = vec![ThreadPr {
            checked_at: 1_000,
            consumed_at,
            ..pr(1, "MERGED")
        }];
        r
    }

    #[test]
    fn a_merged_branch_stops_being_polled_within_two_hours() {
        for (consumed_at, max_lookups) in [(1_000, 24), (0, 120)] {
            let rows = [merged_row(consumed_at)];
            let mut looked_up_at = HashMap::new();
            let mut lookups = |minutes: std::ops::RangeInclusive<i64>| -> usize {
                minutes
                    .map(|m| {
                        due(
                            &rows,
                            1_000 + m * 60_000,
                            &mut looked_up_at,
                            &BTreeMap::new(),
                        )
                    })
                    .sum()
            };
            assert_eq!(lookups(1..=120), max_lookups);
            assert_eq!(lookups(121..=7 * 24 * 60), 0);
        }
    }

    #[test]
    fn an_open_pr_seen_on_the_checked_out_branch_wakes_a_finished_branch() {
        let rows = [merged_row(1_000)];
        let now = 1_000 + 48 * 60 * 60 * 1000;
        let seen = |number: i64, state: &str, url: &str, checked_at: i64| {
            let rec = PrInfoRecord {
                root: "/r".into(),
                branch: "local-name".into(),
                machine: None,
                checked_at,
                none: false,
                number: Some(number),
                title: None,
                url: Some(url.into()),
                state: Some(state.into()),
                is_draft: None,
                head_ref_name: Some("feat".into()),
                base_ref_name: None,
                additions: None,
                deletions: None,
            };
            due(
                &rows,
                now,
                &mut HashMap::new(),
                &BTreeMap::from([(String::new(), rec)]),
            )
        };
        assert_eq!(seen(2, "OPEN", "https://github.com/O/r/pull/2", now), 1);
        // Already tracked, finished, in another repository, or from a checkout nobody looks at any more.
        assert_eq!(seen(1, "OPEN", "https://github.com/o/r/pull/1", now), 0);
        assert_eq!(seen(2, "MERGED", "https://github.com/o/r/pull/2", now), 0);
        assert_eq!(seen(2, "OPEN", "https://github.com/up/r/pull/2", now), 0);
        assert_eq!(seen(2, "OPEN", "https://github.com/o/r/pull/2", 1_000), 0);
    }

    #[tokio::test]
    async fn two_bases_from_one_branch_are_both_tracked() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        let main = cand(1, "OPEN", "s1", now);
        poll(&store, std::slice::from_ref(&main)).await;
        // The second base gets its PR later, without another push.
        poll(&store, &[main, cand(2, "OPEN", "s1", now + 1)]).await;
        poll(
            &store,
            &[cand(1, "MERGED", "s1", now), cand(2, "OPEN", "s1", now + 1)],
        )
        .await;
        assert_eq!(summary(&store, now + 3), (false, true));
        assert_eq!(listed(&store), [shown(1, "MERGED"), shown(2, "OPEN")]);
    }

    #[tokio::test]
    async fn a_merged_pr_whose_head_someone_else_advanced_still_counts() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        // Opened, updated from the base and merged between two polls: only its commits show the push.
        let mut advanced = cand(1, "MERGED", "update-branch", now + 1);
        advanced.commits = vec!["s1".into(), "update-branch".into()];
        poll(&store, &[advanced]).await;
        assert_eq!(summary(&store, now + 2), (true, false));
    }

    #[tokio::test]
    async fn a_push_to_an_open_pr_someone_else_advanced_is_covered() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        poll(&store, &[cand(1, "OPEN", "s1", now)]).await;
        push(&store, "s2", now + 1);
        // Still one badge while the open PR's new commit is being looked up.
        assert_eq!(listed(&store), [shown(1, "OPEN")]);
        let mut updated = cand(1, "OPEN", "update-branch", now);
        updated.commits = vec!["s1".into(), "s2".into(), "update-branch".into()];
        poll(&store, &[updated]).await;
        poll(&store, &[cand(1, "MERGED", "update-branch", now)]).await;
        assert_eq!(summary(&store, now + 2), (true, false));
    }

    #[tokio::test]
    async fn a_force_push_and_a_reopen_stay_on_the_same_pr() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        poll(&store, &[cand(1, "CLOSED", "s1", now)]).await;
        assert_eq!(summary(&store, now + 1), (true, false));
        store.consume_finished_pending_prs("t", 0).unwrap();
        push(&store, "rebased", now + 1);
        poll(&store, &[cand(1, "OPEN", "rebased", now)]).await;
        assert_eq!(listed(&store), [shown(1, "OPEN")]);
        assert_eq!(summary(&store, now + 2), (false, true));
        poll(&store, &[cand(1, "MERGED", "rebased", now)]).await;
        assert_eq!(summary(&store, now + 2), (true, false));
    }

    #[test]
    fn a_late_hook_label_does_not_replace_a_newer_push() {
        let store = thread_store();
        push(&store, "s2", 20_000);
        let late = store.record_claimed_push("t", "github.com/o/r", "feat", "s1", 10_000);
        assert!(late.unwrap().is_some());
        let row = store.list_pending_prs().unwrap().remove(0);
        assert_eq!((row.waiting_sha.as_str(), row.confirmed_at), ("s2", 20_000));
        assert_eq!(row.shas, ["s2", "s1"]);
    }

    #[tokio::test]
    async fn a_pr_whose_head_branch_was_renamed_is_listed_once() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        poll(&store, &[cand(1, "OPEN", "s1", now)]).await;
        let pushed = store.record_pending_push("t", "github.com/o/r", "renamed", "s2", now + 1);
        assert!(pushed.unwrap().is_some());
        let renamed = [cand(1, "OPEN", "s2", now)];
        poll(&store, &renamed).await;
        assert_eq!(listed(&store), [shown(1, "OPEN")]);
        let seq = store.head_seq().unwrap();
        poll(&store, &renamed).await;
        assert_eq!(store.head_seq().unwrap(), seq, "nothing left to write");
    }

    fn reply_pr(number: i64, state: &str, commits: &[&str]) -> Value {
        let nodes: Vec<Value> = commits
            .iter()
            .map(|oid| json!({ "commit": { "oid": oid } }))
            .collect();
        json!({
            "number": number, "state": state, "headRefOid": commits.last(), "url": format!("u{number}"),
            "createdAt": "2026-12-01T14:09:48Z", "isCrossRepository": false, "title": "T", "isDraft": true,
            "additions": 88, "deletions": 8, "commits": { "nodes": nodes },
        })
    }

    #[tokio::test]
    async fn a_second_base_opened_after_someone_else_advanced_the_head_is_tracked() {
        let store = thread_store();
        let now = 50_000_000;
        push(&store, "s1", now);
        poll(&store, &[cand(1, "OPEN", "s1", now)]).await;

        // Nothing waits any more. Someone else advances the branch, then #20 opens against another base, next to
        // finished PRs from earlier uses of the branch name.
        let calls = std::cell::Cell::new(0);
        let lookup = async |first_state: &str| {
            let mut nodes = vec![
                reply_pr(20, "OPEN", &["s1", "theirs"]),
                reply_pr(1, first_state, &["s1", "theirs"]),
            ];
            nodes.extend((2..18).map(|n| reply_pr(n, "MERGED", &["old"])));
            let reply = json!({ "data": { "repository": { "pullRequests": { "nodes": nodes } } } });
            let gh = |_: Vec<String>| {
                calls.set(calls.get() + 1);
                std::future::ready(Some(reply.to_string().into_bytes()))
            };
            let rows = store.list_pending_prs().unwrap();
            let refs: Vec<&PendingPrRow> = rows.iter().collect();
            lookup_branch(&gh, "github.com/o/r", "feat", &refs)
                .await
                .unwrap()
        };
        for polls in 1..=3 {
            poll(&store, &lookup("OPEN").await).await;
            assert_eq!(listed(&store), [shown(1, "OPEN"), shown(20, "OPEN")]);
            assert_eq!(calls.get(), polls, "one call per poll, not one per PR");
        }
        poll(&store, &lookup("MERGED").await).await;
        assert_eq!(summary(&store, now + 1), (false, true));
    }

    #[test]
    fn unfinished_tracked_prs_are_also_read_by_number() {
        let mut tracked = row("t", &["s1"], 0);
        tracked.prs = vec![pr(7, "OPEN"), pr(8, "CLOSED"), pr(9, "MERGED")];
        let query = branch_query(&[&tracked, &tracked]);
        assert_eq!(query.matches("pullRequest(number:").count(), 2);
        assert!(query.contains("pr7:pullRequest(number:7)"));
        assert!(query.contains("pr8:pullRequest(number:8)"));
    }

    #[test]
    fn branch_reply_merges_the_list_with_prs_read_by_number() {
        let reply = |errors: Value| {
            json!({
                "data": { "repository": {
                    "pullRequests": { "nodes": [reply_pr(20, "OPEN", &["a", "b"])] },
                    "pr7": reply_pr(7, "MERGED", &["c"]),
                    "pr8": null,
                    "pr20": reply_pr(20, "OPEN", &["a", "b"]),
                } },
                "errors": errors,
            })
            .to_string()
        };
        let missing = json!({ "type": "NOT_FOUND" });
        let got = parse_branch_prs(reply(json!([missing])).as_bytes()).unwrap();
        assert_eq!(
            got.iter().map(|c| c.number).collect::<Vec<_>>(),
            [20, 7],
            "each PR once, without the one that is gone"
        );
        assert!(got[0].created_at_ms.is_some());
        assert_eq!((got[0].head_oid.as_str(), got[0].commits.len()), ("b", 2));
        assert_eq!(
            (
                got[0].title.as_str(),
                got[0].is_draft,
                got[0].additions,
                got[0].deletions
            ),
            ("T", true, 88, 8)
        );
        // Anything else that went wrong may have hidden a PR.
        let partial = reply(json!([missing, { "type": "RESOURCE_LIMITS_EXCEEDED" }]));
        assert!(parse_branch_prs(partial.as_bytes()).is_none());
        assert!(parse_branch_prs(br#"{"data":{"repository":null}}"#).is_none());
        // A deleted repository has no PRs, but one that may not be read now could have some.
        let no_repository = |error: &str| {
            let reply = json!({ "data": { "repository": null }, "errors": [{ "type": error }] });
            parse_branch_prs(reply.to_string().as_bytes())
        };
        assert_eq!(no_repository("NOT_FOUND"), Some(vec![]));
        assert_eq!(no_repository("FORBIDDEN"), None);
        assert!(parse_branch_prs(b"not json").is_none());
    }

    #[test]
    fn ssh_over_https_host_maps_to_the_api_host() {
        assert_eq!(api_host("ssh.github.com"), "github.com");
        assert_eq!(api_host("github.com"), "github.com");
        assert_eq!(api_host("ghe.corp"), "ghe.corp");
    }

    #[test]
    fn summary_requires_every_tracked_pr_finished() {
        let now = 10 * UNRESOLVED_GRACE_MS;
        let mut merged = row("t", &["a"], now);
        merged.waiting_sha.clear();
        merged.prs = vec![pr(1, "MERGED")];
        let mut open = row("t", &["b"], now);
        open.branch = "b".into();
        open.waiting_sha.clear();
        open.prs = vec![pr(2, "OPEN")];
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
        closed.prs = vec![pr(1, "CLOSED")];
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
            prs: vec![ThreadPr {
                checked_at: 10_000,
                consumed_at: 10_000,
                ..pr(9, "CLOSED")
            }],
            ..Default::default()
        }];
        let t_48h = 10_000 + 48 * 3600 * 1000;
        let mut throttled = HashMap::new();
        let (_, live_due) = select_pending_pr_rows(
            &rows,
            t_48h,
            &throttled,
            FINISHED_BRANCH_RECHECK_INTERVAL_MS,
            &BTreeMap::new(),
            &BTreeMap::new(),
            true,
        );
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
            FINISHED_BRANCH_RECHECK_INTERVAL_MS,
            &BTreeMap::new(),
            &BTreeMap::new(),
            true,
        );
        assert!(
            live_skip.is_empty(),
            "CLOSED PR must be throttled inside FINISHED_BRANCH_RECHECK_INTERVAL_MS"
        );
        let (_, live_again) = select_pending_pr_rows(
            &rows,
            t_48h + FINISHED_BRANCH_RECHECK_INTERVAL_MS,
            &throttled,
            FINISHED_BRANCH_RECHECK_INTERVAL_MS,
            &BTreeMap::new(),
            &BTreeMap::new(),
            true,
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
            prs: vec![pr(10, "OPEN")],
            ..Default::default()
        });
        let (_, live_piggyback) = select_pending_pr_rows(
            &mixed,
            t_48h + 60_000,
            &throttled,
            FINISHED_BRANCH_RECHECK_INTERVAL_MS,
            &BTreeMap::new(),
            &BTreeMap::new(),
            true,
        );
        assert_eq!(live_piggyback.get("tb-open").map(|v| v.len()), Some(1));
        assert_eq!(live_piggyback.get("tb-closed").map(|v| v.len()), Some(1));
    }
}
