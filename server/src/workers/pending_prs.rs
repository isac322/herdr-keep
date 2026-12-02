//! Per-thread pending pull requests.
//!
//! A thread only auto-settles on PR completion for branches it pushed itself. Every Herdr terminal runs with
//! `HC_TERMINAL_ID`, and the global `pre-push` git hook (`herdr-keepd git-hook pre-push`) stamps each pushed
//! branch onto that terminal as a `keep.push.*` label. The reconciler moves those labels into
//! `thread_pending_prs` for the tab that owns the terminal, so pushes from any harness and any worktree or
//! directory count. Only threads with pending rows are polled; once every tracked PR is merged or closed the
//! scheduler settles the idle thread and clears its list, so a later manual unsettle/resume sticks.

use crate::core_client::{CoreClient, CorePane, CoreSnapshot};
use crate::store::{now_ms, PendingPrRow, Store};
use crate::workers::sessions::{parse_iso_timestamp_ms, write_own_terminal_labels};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::env;
use std::io::{self, IsTerminal, Read};
use std::process::{Command, Stdio};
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
pub async fn ingest_push_labels(
    store: &Store,
    core_client: &CoreClient,
    snap: &CoreSnapshot,
    tab_id: &str,
    tab_panes: &[&CorePane],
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
                Ok(rec) => match store.record_pending_push(
                    tab_id,
                    &rec.repo,
                    &rec.branch,
                    &rec.sha,
                    rec.at,
                ) {
                    Ok(true) => {
                        ingested += 1;
                        true
                    }
                    Ok(false) => false,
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

#[derive(Clone, Debug, PartialEq)]
pub struct PrCandidate {
    pub number: i64,
    pub state: String,
    pub head_oid: String,
    pub url: String,
    pub created_at_ms: Option<i64>,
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
                })
            })
            .collect(),
    )
}

/// Picks the PR for a tracked push: the already-resolved number, else a PR whose head is one of the pushed SHAs,
/// else a PR opened after the first push. Older PRs that merely reuse the branch name never match. A resolved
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
                    c.created_at_ms
                        .is_some_and(|t| t + CREATED_AT_SKEW_MS >= row.first_pushed_at)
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
        "number,state,headRefOid,url,createdAt",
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

/// Re-checks every unfinished tracked push against GitHub. Pushes that got no PR within
/// [`UNRESOLVED_GRACE_MS`] are dropped without a lookup. Returns whether any row changed.
pub async fn refresh_pending_prs(store: &Store) -> bool {
    let rows = store.list_pending_prs().unwrap_or_default();
    let now = now_ms();
    let mut changed = false;
    let mut live = Vec::new();
    for row in rows.iter().filter(|r| !r.is_terminal()) {
        if row.pr_number.is_none() && row.last_pushed_at + UNRESOLVED_GRACE_MS < now {
            let _ = store.delete_pending_pr(row);
            changed = true;
        } else {
            live.push(row);
        }
    }
    let lookups = live.into_iter().map(|row| async move {
        let found = gh_pr_list(&row.repo, &row.branch).await;
        (row, found)
    });
    for (row, found) in join_all(lookups).await {
        let Some(pr) = found.as_deref().and_then(|cands| select_pr(cands, row)) else {
            continue;
        };
        let differs =
            row.pr_number != Some(pr.number) || row.pr_state.as_deref() != Some(pr.state.as_str());
        if differs
            && store
                .update_pending_pr_lookup(
                    row,
                    Some(pr.number),
                    Some(&pr.state),
                    Some(&pr.url),
                    now_ms(),
                )
                .unwrap_or(false)
        {
            changed = true;
        }
    }
    changed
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
            pr_number: None,
            pr_state: None,
            pr_url: None,
            checked_at: 0,
        }
    }

    fn cand(number: i64, state: &str, head: &str, created: i64) -> PrCandidate {
        PrCandidate {
            number,
            state: state.into(),
            head_oid: head.into(),
            url: format!("https://github.com/o/r/pull/{number}"),
            created_at_ms: Some(created),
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
        let raw = br#"[{"number":1383,"state":"MERGED","headRefOid":"12ca","url":"u","createdAt":"2026-12-01T14:09:48Z"}]"#;
        let got = parse_gh_pr_list(raw).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].number, 1383);
        assert!(got[0].created_at_ms.is_some());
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
}
