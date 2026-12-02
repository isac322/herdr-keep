use crate::domain::path::canonical_folder_key;
use crate::protocol::domain::{DomainEvent, GitInfoRecord, PrInfoRecord};
use crate::protocol::EventBus;
use crate::store::{now_ms, Store};
use crate::workers::git_cmd::{is_gh_transient_or_auth_error, run_git_async};
use futures_util::future::join_all;
use notify::{Event, RecursiveMode, Watcher};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use tokio::process::Command;
use tokio::sync::{mpsc, Mutex, Semaphore};
use tokio::time::Duration;
use tracing::Instrument;

fn main_repo_dir_from_common(common_dir: &str) -> Option<String> {
    let norm = common_dir.trim().replace('\\', "/");
    let trimmed = norm.trim_end_matches('/');
    let main = trimmed.strip_suffix("/.git").filter(|s| !s.is_empty())?;
    if Path::new(main).is_dir() {
        Some(main.to_string())
    } else {
        None
    }
}

fn git_config_has_remote(common_dir: Option<&str>, root: &str) -> bool {
    let cfg_path = if let Some(cd) = common_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Path::new(cd).join("config")
    } else {
        Path::new(root).join(".git").join("config")
    };
    match std::fs::read_to_string(cfg_path) {
        Ok(txt) => txt.contains("[remote \""),
        Err(_) => true,
    }
}

#[derive(Clone, Debug, Default)]
pub struct RefreshFoldersResult {
    pub git_records: Vec<GitInfoRecord>,
    pub git_changed: usize,
    pub pr_changed: usize,
}

pub struct GitPrWorker {
    sem: Arc<Semaphore>,
    // Held to keep watch_rx open if watcher initialization fails.
    #[allow(dead_code)]
    watch_tx: mpsc::UnboundedSender<String>,
    watched_dirs: Mutex<HashSet<String>>,
    _watcher: Mutex<Option<notify::RecommendedWatcher>>,
    git_mem: RwLock<HashMap<String, GitInfoRecord>>,
    pr_mem: RwLock<HashMap<(String, String), PrInfoRecord>>,
}

impl GitPrWorker {
    pub fn new(
        store: Arc<Store>,
        events: EventBus,
        core_id_fn: Arc<dyn Fn() -> String + Send + Sync>,
    ) -> Arc<Self> {
        let (watch_tx, mut watch_rx) = mpsc::unbounded_channel::<String>();
        let tx_cb = watch_tx.clone();
        let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if let Ok(ev) = res {
                for p in ev.paths {
                    #[cfg(unix)]
                    let s = p.to_string_lossy().to_string();
                    #[cfg(windows)]
                    let s = p.to_string_lossy().replace('\\', "/");
                    let _ = tx_cb.send(s);
                }
            }
        });
        let worker = Arc::new(Self {
            sem: Arc::new(Semaphore::new(4)),
            watch_tx,
            watched_dirs: Mutex::new(HashSet::new()),
            _watcher: Mutex::new(watcher_res.ok()),
            git_mem: RwLock::new(HashMap::new()),
            pr_mem: RwLock::new(HashMap::new()),
        });

        // Background debouncer for .git changes
        let w_ref = Arc::downgrade(&worker);
        tokio::spawn(async move {
            let mut pending = BTreeSet::<String>::new();
            loop {
                tokio::select! {
                    Some(path_str) = watch_rx.recv() => {
                        pending.insert(path_str);
                        // Coalesce burst events for 300ms
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        while let Ok(more) = watch_rx.try_recv() {
                            pending.insert(more);
                        }
                        if let Some(w) = w_ref.upgrade() {
                            let git_cache = store.list_git_cache().unwrap_or_default();
                            let mut target_cwds = Vec::new();
                            for rec in git_cache.values() {
                                if !rec.is_git {
                                    continue;
                                }
                                let norm_cwd = rec.cwd.replace('\\', "/");
                                let norm_cd = rec.common_dir.as_ref().map(|cd| cd.replace('\\', "/"));
                                let hit = pending.iter().any(|p| {
                                    p.starts_with(&norm_cwd)
                                        || norm_cd
                                            .as_ref()
                                            .map(|cd| p.starts_with(cd))
                                            .unwrap_or(false)
                                });
                                if hit {
                                    target_cwds.push(rec.cwd.clone());
                                }
                            }
                            pending.clear();
                            if !target_cwds.is_empty() {
                                let folders_len = target_cwds.len() as i64;
                                let db_span = tracing::info_span!(
                                    "worker.git_pr.debounce_batch",
                                    folders_count = folders_len
                                );
                                async {
                                    let cid = core_id_fn();
                                    let poll_secs = store
                                        .get_settings_map()
                                        .ok()
                                        .and_then(|m| m.get("prPollSeconds").and_then(|v| v.as_i64()))
                                        .unwrap_or(60)
                                        .clamp(10, 3600);
                                    let res = w
                                        .refresh_folders_detailed(&store, &events, &cid, target_cwds, true, poll_secs)
                                        .await;
                                    if res.git_changed > 0 || res.pr_changed > 0 {
                                        let _ = events.send(DomainEvent::GitPrUpdated {
                                            core_id: cid,
                                            git_count: res.git_changed,
                                            pr_count: res.pr_changed,
                                        });
                                    }
                                }
                                .instrument(db_span)
                                .await;
                            }
                        } else {
                            break;
                        }
                    }
                    else => break,
                }
            }
        });

        worker
    }

    pub async fn ensure_watching(&self, common_dir: &str) {
        let norm_common = common_dir.replace('\\', "/");
        if norm_common.is_empty() || norm_common == "/" {
            return;
        }
        let mut set = self.watched_dirs.lock().await;
        let path = Path::new(common_dir);
        if !path.is_dir() {
            return;
        }
        let heads_dir = path.join("refs").join("heads");
        let norm_heads = heads_dir.to_string_lossy().replace('\\', "/");
        let mut guard = self._watcher.lock().await;
        if let Some(ref mut w) = *guard {
            if !set.contains(&norm_common) && w.watch(path, RecursiveMode::NonRecursive).is_ok() {
                set.insert(norm_common);
            }
            if heads_dir.is_dir()
                && !set.contains(&norm_heads)
                && w.watch(&heads_dir, RecursiveMode::Recursive).is_ok()
            {
                set.insert(norm_heads);
            }
        }
    }

    fn mem_get_git(&self, folder: &str) -> Option<GitInfoRecord> {
        self.git_mem.read().unwrap().get(folder).cloned()
    }

    fn mem_put_git(&self, rec: GitInfoRecord) {
        let mut guard = self.git_mem.write().unwrap();
        let replace = guard
            .get(&rec.cwd)
            .map(|cur| rec.checked_at >= cur.checked_at)
            .unwrap_or(true);
        if replace {
            guard.insert(rec.cwd.clone(), rec);
        }
    }

    fn mem_get_pr(&self, root: &str, branch: &str) -> Option<PrInfoRecord> {
        self.pr_mem
            .read()
            .unwrap()
            .get(&(root.to_string(), branch.to_string()))
            .cloned()
    }

    fn mem_put_pr(&self, rec: PrInfoRecord) {
        let mut guard = self.pr_mem.write().unwrap();
        let key = (rec.root.clone(), rec.branch.clone());
        let replace = guard
            .get(&key)
            .map(|cur| rec.checked_at >= cur.checked_at)
            .unwrap_or(true);
        if replace {
            guard.insert(key, rec);
        }
    }

    pub async fn refresh_git_info_detailed(
        &self,
        store: &Store,
        events: &EventBus,
        core_id: &str,
        folder: &str,
        force: bool,
    ) -> Option<(GitInfoRecord, bool)> {
        let span = tracing::info_span!(
            "worker.git_pr.refresh_git",
            force = force,
            cache_hit = tracing::field::Empty,
            updated = tracing::field::Empty
        );
        async move {
            let folder = folder.trim();
            if folder.is_empty() {
                tracing::Span::current().record("cache_hit", false);
                tracing::Span::current().record("updated", false);
                return None;
            }
            let now = now_ms();
            if !force {
                if let Some(cached) = self.mem_get_git(folder) {
                    if now - cached.checked_at < 15_000 {
                        tracing::Span::current().record("cache_hit", true);
                        tracing::Span::current().record("updated", false);
                        return Some((cached, false));
                    }
                } else if let Ok(Some(cached)) = store.get_git_cache(folder) {
                    self.mem_put_git(cached.clone());
                    if now - cached.checked_at < 15_000 {
                        tracing::Span::current().record("cache_hit", true);
                        tracing::Span::current().record("updated", false);
                        return Some((cached, false));
                    }
                }
            }
            tracing::Span::current().record("cache_hit", false);

            let folder_path = Path::new(folder);
            let canonical_cwd = canonical_folder_key(folder).filter(|path| path != folder);
            let (rev_res, st_res) = {
                let _permit = self.sem.acquire().await.ok()?;
                tokio::join!(
                    run_git_async(
                        Some(folder_path),
                        &[
                            "rev-parse",
                            "--path-format=absolute",
                            "--show-toplevel",
                            "--git-common-dir",
                        ],
                        Duration::from_secs(6),
                    ),
                    run_git_async(
                        Some(folder_path),
                        &["status", "--porcelain=v2", "--branch"],
                        Duration::from_secs(6),
                    ),
                )
            };

            let rev_out = match rev_res {
                Ok(o) => o,
                Err(e) => {
                    if e.is_timeout() {
                        tracing::Span::current().record("updated", false);
                        return self.mem_get_git(folder).map(|r| (r, false));
                    }
                    let checked_at = now_ms();
                    let rec = GitInfoRecord {
                        cwd: folder.to_string(),
                        canonical_cwd: canonical_cwd.clone(),
                        machine: None,
                        checked_at,
                        is_git: false,
                        root: canonical_cwd.unwrap_or_else(|| folder.to_string()),
                        common_dir: None,
                        branch: None,
                        is_worktree: false,
                        dirty: false,
                        ahead_count: 0,
                        ahead_known: false,
                    };
                    return match store.upsert_git_cache_if_changed_with_bus(
                        core_id,
                        &rec,
                        Some(events),
                    ) {
                        Ok((eff, changed, _)) => {
                            self.mem_put_git(eff.clone());
                            tracing::Span::current().record("updated", changed);
                            Some((eff, changed))
                        }
                        Err(_) => {
                            tracing::Span::current().record("updated", false);
                            Some((rec, false))
                        }
                    };
                }
            };

            let rev_stdout = String::from_utf8_lossy(&rev_out.stdout).into_owned();
            let rev_lines: Vec<&str> = rev_stdout
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            let root = rev_lines.first().copied().unwrap_or(folder).to_string();
            let common_dir = rev_lines
                .get(1)
                .copied()
                .map(str::to_string)
                .unwrap_or_else(|| format!("{}/.git", root));
            let is_worktree = common_dir.replace('\\', "/").trim_end_matches('/')
                != format!("{}/.git", root.replace('\\', "/").trim_end_matches('/'));

            let mut branch: Option<String> = None;
            let mut dirty = false;
            let mut ahead_count: i64 = 0;
            let mut ahead_known = false;

            if let Ok(st_out) = st_res {
                for line in String::from_utf8_lossy(&st_out.stdout).lines() {
                    if line.is_empty() {
                        continue;
                    }
                    if let Some(rest) = line.strip_prefix("# branch.head ") {
                        let b = rest.trim();
                        if b != "(detached)" && b != "(unknown)" && is_safe_git_ref_token(b) {
                            branch = Some(b.to_string());
                        }
                    } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
                        if let Some(Ok(cnt)) = rest
                            .split_whitespace()
                            .find_map(|t| t.strip_prefix('+').map(|s| s.parse::<i64>()))
                        {
                            ahead_count = cnt;
                            ahead_known = true;
                        }
                    } else if !line.starts_with('#') {
                        dirty = true;
                    }
                }
            }

            if is_worktree && !ahead_known {
                let _permit = self.sem.acquire().await.ok()?;
                let mut base_candidates: Vec<String> = Vec::new();
                if let Ok(sym_out) = run_git_async(
                    Some(folder_path),
                    &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
                    Duration::from_secs(4),
                )
                .await
                {
                    let sym = String::from_utf8_lossy(&sym_out.stdout).trim().to_string();
                    let self_ref = branch.as_deref().map(|b| format!("refs/heads/{}", b));
                    if !sym.is_empty()
                        && Some(sym.as_str()) != self_ref.as_deref()
                        && is_safe_git_ref_token(&sym)
                    {
                        base_candidates.push(sym);
                    }
                }
                if let Some(ref br) = branch {
                    let remote_br = format!("refs/remotes/origin/{}", br);
                    if is_safe_git_ref_token(&remote_br)
                        && !base_candidates.iter().any(|b| b == &remote_br)
                    {
                        base_candidates.push(remote_br);
                    }
                }
                for remote_ref in ["refs/remotes/origin/main", "refs/remotes/origin/master"] {
                    if !base_candidates.iter().any(|b| b == remote_ref) {
                        base_candidates.push(remote_ref.to_string());
                    }
                }
                for local_b in ["main", "master"] {
                    if branch.as_deref() != Some(local_b) {
                        let local_ref = format!("refs/heads/{}", local_b);
                        if !base_candidates.iter().any(|b| b == &local_ref) {
                            base_candidates.push(local_ref);
                        }
                    }
                }
                for base_ref in base_candidates {
                    if !is_safe_git_ref_token(&base_ref) {
                        continue;
                    }
                    let range = format!("{}..HEAD", base_ref);
                    if let Ok(ah_out) = run_git_async(
                        Some(folder_path),
                        &["rev-list", "--count", &range],
                        Duration::from_secs(6),
                    )
                    .await
                    {
                        if let Ok(cnt) = String::from_utf8_lossy(&ah_out.stdout)
                            .trim()
                            .parse::<i64>()
                        {
                            ahead_count = cnt;
                            ahead_known = true;
                            break;
                        }
                    }
                }
            }

            let checked_at = now_ms();
            self.ensure_watching(&common_dir).await;

            let rec = GitInfoRecord {
                cwd: folder.to_string(),
                canonical_cwd,
                machine: None,
                checked_at,
                is_git: true,
                root,
                common_dir: Some(common_dir),
                branch,
                is_worktree,
                dirty,
                ahead_count,
                ahead_known,
            };
            match store.upsert_git_cache_if_changed_with_bus(core_id, &rec, Some(events)) {
                Ok((eff, changed, _)) => {
                    self.mem_put_git(eff.clone());
                    tracing::Span::current().record("updated", changed);
                    Some((eff, changed))
                }
                Err(_) => {
                    tracing::Span::current().record("updated", false);
                    Some((rec, false))
                }
            }
        }
        .instrument(span)
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn refresh_pr_for_branch_detailed(
        &self,
        store: &Store,
        events: &EventBus,
        core_id: &str,
        root: &str,
        common_dir: Option<&str>,
        branch: &str,
        poll_secs: i64,
        force: bool,
    ) -> Option<(PrInfoRecord, bool)> {
        let span = tracing::info_span!(
            "worker.git_pr.refresh_pr",
            force = force,
            cache_hit = tracing::field::Empty,
            updated = tracing::field::Empty
        );
        async move {
            if root.is_empty() || branch.is_empty() || branch == "main" || branch == "master" {
                tracing::Span::current().record("cache_hit", false);
                tracing::Span::current().record("updated", false);
                return None;
            }
            let now = now_ms();
            if !force {
                if let Some(cached) = self.mem_get_pr(root, branch) {
                    if now - cached.checked_at < poll_secs * 1000 {
                        tracing::Span::current().record("cache_hit", true);
                        tracing::Span::current().record("updated", false);
                        return Some((cached, false));
                    }
                } else if let Ok(Some(cached)) = store.get_pr_cache(root, branch) {
                    self.mem_put_pr(cached.clone());
                    if now - cached.checked_at < poll_secs * 1000 {
                        tracing::Span::current().record("cache_hit", true);
                        tracing::Span::current().record("updated", false);
                        return Some((cached, false));
                    }
                }
            }
            tracing::Span::current().record("cache_hit", false);

            let gh_out = if is_safe_git_ref_token(branch)
                && git_config_has_remote(common_dir, root)
            {
                let gh_cwd = common_dir.and_then(main_repo_dir_from_common);
                let _permit = self.sem.acquire().await.ok()?;
                let mut gh_cmd = Command::new("gh");
                gh_cmd
                    .args([
                        "pr",
                        "view",
                        "--json",
                        "number,title,url,state,isDraft,headRefName,baseRefName,additions,deletions",
                        "--",
                        branch,
                    ])
                    .current_dir(gh_cwd.as_deref().unwrap_or(root))
                    .stdin(Stdio::null())
                    .kill_on_drop(true);
                crate::platform::hide_window_async(&mut gh_cmd);
                Some(tokio::time::timeout(Duration::from_secs(6), gh_cmd.output()).await)
            } else {
                None
            };

            let checked_at = now_ms();
            let mut rec = PrInfoRecord {
                root: root.to_string(),
                branch: branch.to_string(),
                machine: None,
                checked_at,
                none: true,
                number: None,
                title: None,
                url: None,
                state: None,
                is_draft: None,
                head_ref_name: None,
                base_ref_name: None,
                additions: None,
                deletions: None,
            };

            let mut definitely_none = !git_config_has_remote(common_dir, root);
            if !definitely_none {
                if let Some(Ok(Ok(o))) = gh_out {
                    if o.status.success() {
                        match serde_json::from_slice::<Value>(&o.stdout) {
                            Ok(v) => {
                                rec.none = false;
                                rec.number = v.get("number").and_then(|x| x.as_i64());
                                rec.title =
                                    v.get("title").and_then(|x| x.as_str()).map(str::to_string);
                                rec.url =
                                    v.get("url").and_then(|x| x.as_str()).map(str::to_string);
                                rec.state =
                                    v.get("state").and_then(|x| x.as_str()).map(str::to_string);
                                rec.is_draft = v.get("isDraft").and_then(|x| x.as_bool());
                                rec.head_ref_name = v
                                    .get("headRefName")
                                    .and_then(|x| x.as_str())
                                    .map(str::to_string);
                                rec.base_ref_name = v
                                    .get("baseRefName")
                                    .and_then(|x| x.as_str())
                                    .map(str::to_string);
                                rec.additions = v.get("additions").and_then(|x| x.as_i64());
                                rec.deletions = v.get("deletions").and_then(|x| x.as_i64());
                            }
                            Err(_) => {
                                tracing::Span::current().record("updated", false);
                                return self
                                    .mem_get_pr(root, branch)
                                    .or_else(|| store.get_pr_cache(root, branch).ok().flatten())
                                    .map(|r| (r, false));
                            }
                        }
                    } else {
                        let stderr = String::from_utf8_lossy(&o.stderr);
                        let low = stderr.to_ascii_lowercase();
                        if !is_gh_transient_or_auth_error(&stderr)
                            && (low.contains("no pull requests found")
                                || low.contains("could not resolve to a pullrequest"))
                        {
                            definitely_none = true;
                        } else {
                            // Never poison PR cache with `none: true` on timeout, auth, rate-limit, or CLI errors.
                            tracing::Span::current().record("updated", false);
                            return self
                                .mem_get_pr(root, branch)
                                .or_else(|| store.get_pr_cache(root, branch).ok().flatten())
                                .map(|r| (r, false));
                        }
                    }
                } else {
                    tracing::Span::current().record("updated", false);
                    return self
                        .mem_get_pr(root, branch)
                        .or_else(|| store.get_pr_cache(root, branch).ok().flatten())
                        .map(|r| (r, false));
                }
            }
            let _ = definitely_none;

            match store.upsert_pr_cache_if_changed_with_bus(core_id, &rec, Some(events)) {
                Ok((eff, changed, _)) => {
                    self.mem_put_pr(eff.clone());
                    tracing::Span::current().record("updated", changed);
                    Some((eff, changed))
                }
                Err(_) => {
                    tracing::Span::current().record("updated", false);
                    Some((rec, false))
                }
            }
        }
        .instrument(span)
        .await
    }

    pub async fn refresh_folders_detailed(
        &self,
        store: &Store,
        events: &EventBus,
        core_id: &str,
        folders: Vec<String>,
        force: bool,
        poll_secs: i64,
    ) -> RefreshFoldersResult {
        let mut uniq = BTreeSet::new();
        for f in folders {
            let tr = f.trim();
            if !tr.is_empty() {
                uniq.insert(tr.to_string());
            }
        }
        let span = tracing::info_span!(
            "worker.git_pr.refresh_folders",
            folders_count = uniq.len() as i64,
            force = force,
            git_updated = tracing::field::Empty,
            pr_updated = tracing::field::Empty
        );
        async move {
            // Phase 1: concurrent git refresh across unique folders (semaphore bounds subprocesses)
            let git_futs = uniq
                .iter()
                .map(|f| self.refresh_git_info_detailed(store, events, core_id, f, force));
            let git_results = join_all(git_futs).await;

            let mut res = RefreshFoldersResult::default();
            let mut pr_pairs: BTreeMap<(String, String), Option<String>> = BTreeMap::new();
            for entry in git_results.into_iter().flatten() {
                let (gi, changed) = entry;
                if changed {
                    res.git_changed += 1;
                }
                if gi.is_git {
                    if let Some(ref br) = gi.branch {
                        if !br.is_empty() && br != "main" && br != "master" {
                            pr_pairs.insert((gi.root.clone(), br.clone()), gi.common_dir.clone());
                        }
                    }
                }
                res.git_records.push(gi);
            }

            // Phase 2: concurrent PR refresh across deduplicated (root, branch) pairs
            if !pr_pairs.is_empty() {
                let pr_futs = pr_pairs.iter().map(|((root, br), common_dir)| {
                    self.refresh_pr_for_branch_detailed(
                        store,
                        events,
                        core_id,
                        root,
                        common_dir.as_deref(),
                        br,
                        poll_secs,
                        force,
                    )
                });
                let pr_results = join_all(pr_futs).await;
                for entry in pr_results.into_iter().flatten() {
                    if entry.1 {
                        res.pr_changed += 1;
                    }
                }
            }

            tracing::Span::current().record("git_updated", res.git_changed as i64);
            tracing::Span::current().record("pr_updated", res.pr_changed as i64);
            res
        }
        .instrument(span)
        .await
    }

    pub async fn list_prs(&self, folders: Vec<String>) -> Value {
        let mut uniq = BTreeSet::new();
        for f in folders {
            let tr = f.trim();
            if !tr.is_empty() {
                uniq.insert(tr.to_string());
            }
        }
        let span = tracing::info_span!("worker.git_pr.list_prs", folders_count = uniq.len() as i64);
        async move {
            let mut seen_urls = HashSet::new();
            let mut found = Vec::new();
            let mut futs = Vec::new();
            for dir in uniq {
                let sem = Arc::clone(&self.sem);
                futs.push(tokio::spawn(async move {
                    let out_res = {
                        let Ok(_permit) = sem.acquire().await else {
                            return Err((dir, "semaphore closed".to_string()));
                        };
                        let mut gh_cmd = Command::new("gh");
                        gh_cmd
                            .args([
                                "pr",
                                "list",
                                "--state",
                                "all",
                                "--limit",
                                "25",
                                "--json",
                                "number,title,url,state,isDraft,headRefName,updatedAt",
                            ])
                            .current_dir(&dir)
                            .stdin(Stdio::null())
                            .kill_on_drop(true);
                        crate::platform::hide_window_async(&mut gh_cmd);
                        tokio::time::timeout(Duration::from_secs(6), gh_cmd.output()).await
                    };
                    match out_res {
                        Ok(Ok(out)) if out.status.success() => {
                            match serde_json::from_slice::<Vec<Value>>(&out.stdout) {
                                Ok(arr) => Ok((dir, arr)),
                                Err(e) => Err((dir, e.to_string())),
                            }
                        }
                        Ok(Ok(out)) => {
                            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                            Err((
                                dir,
                                if err.is_empty() {
                                    "gh pr list failed".to_string()
                                } else {
                                    err
                                },
                            ))
                        }
                        Ok(Err(e)) => Err((dir, e.to_string())),
                        Err(_) => Err((dir, "gh pr list timed out".to_string())),
                    }
                }));
            }

            let mut by_dir: BTreeMap<String, Vec<Value>> = BTreeMap::new();
            let mut first_error: Option<String> = None;
            for f in futs {
                match f.await {
                    Ok(Ok((dir, arr))) => {
                        by_dir.insert(dir, arr);
                    }
                    Ok(Err((_dir, err))) => {
                        if first_error.is_none() {
                            first_error = Some(err);
                        }
                    }
                    Err(e) => {
                        if first_error.is_none() {
                            first_error = Some(e.to_string());
                        }
                    }
                }
            }
            for (dir, arr) in by_dir {
                for mut item in arr {
                    let url = item
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if url.is_empty() || seen_urls.contains(&url) {
                        continue;
                    }
                    seen_urls.insert(url);
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("cwd".into(), Value::String(dir.clone()));
                    }
                    found.push(item);
                }
            }
            json!({ "prs": found, "error": first_error })
        }
        .instrument(span)
        .await
    }
}

fn is_safe_git_ref_token(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('-') && !s.chars().any(|c| c.is_control() || c.is_whitespace())
}

#[cfg(test)]
mod tests {
    use super::is_safe_git_ref_token;

    #[test]
    fn safe_git_ref_token_rejects_flag_injection_and_whitespace() {
        assert!(is_safe_git_ref_token("feat/v0.1.11"));
        assert!(is_safe_git_ref_token("origin/main"));
        assert!(!is_safe_git_ref_token(""));
        assert!(!is_safe_git_ref_token("-oProxyCommand=id"));
        assert!(!is_safe_git_ref_token("--upload-pack=evil"));
        assert!(!is_safe_git_ref_token("branch with space"));
        assert!(!is_safe_git_ref_token("bad\nref"));
    }

    fn git_sync(dir: &std::path::Path, args: &[&str]) {
        let mut full_args = vec!["-c", "commit.gpgsign=false"];
        full_args.extend_from_slice(args);
        let out = std::process::Command::new("git")
            .args(&full_args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "QA")
            .env("GIT_AUTHOR_EMAIL", "qa@example.com")
            .env("GIT_COMMITTER_NAME", "QA")
            .env("GIT_COMMITTER_EMAIL", "qa@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[tokio::test]
    async fn worktree_ahead_count_detects_local_commits_detached_head_and_merged() {
        let tmp = tempfile::TempDir::new().unwrap();
        let main_repo = tmp.path().join("main-repo");
        std::fs::create_dir_all(&main_repo).unwrap();
        git_sync(&main_repo, &["init", "-b", "main"]);
        std::fs::write(main_repo.join("README.md"), "hello\n").unwrap();
        git_sync(&main_repo, &["add", "README.md"]);
        git_sync(&main_repo, &["commit", "-m", "init"]);

        // 1. Worktree with an unpushed commit ahead of local main (no origin remote)
        let wt_ahead = tmp.path().join("wt-ahead");
        git_sync(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/unpushed",
                wt_ahead.to_str().unwrap(),
            ],
        );
        std::fs::write(wt_ahead.join("feat.txt"), "work\n").unwrap();
        git_sync(&wt_ahead, &["add", "feat.txt"]);
        git_sync(&wt_ahead, &["commit", "-m", "feat commit"]);

        // 2. Worktree merged/at main (ahead = 0)
        let wt_merged = tmp.path().join("wt-merged");
        git_sync(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/merged",
                wt_merged.to_str().unwrap(),
            ],
        );

        // 3. Detached HEAD worktree with 1 commit ahead of main
        let wt_detached = tmp.path().join("wt-detached");
        git_sync(
            &main_repo,
            &[
                "worktree",
                "add",
                "--detach",
                wt_detached.to_str().unwrap(),
                "HEAD",
            ],
        );
        std::fs::write(wt_detached.join("det.txt"), "detached work\n").unwrap();
        git_sync(&wt_detached, &["add", "det.txt"]);
        git_sync(&wt_detached, &["commit", "-m", "detached commit"]);

        let store = std::sync::Arc::new(crate::store::Store::open_in_memory().unwrap());
        let events = crate::protocol::EventBus::new(16);
        let worker = super::GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-local".into()),
        );

        let (rec_ahead, _) = worker
            .refresh_git_info_detailed(&store, &events, "c", &wt_ahead.to_string_lossy(), true)
            .await
            .expect("refresh wt-ahead");
        assert!(rec_ahead.is_worktree);
        assert!(rec_ahead.ahead_known);
        assert_eq!(rec_ahead.ahead_count, 1);

        let (rec_merged, _) = worker
            .refresh_git_info_detailed(&store, &events, "c", &wt_merged.to_string_lossy(), true)
            .await
            .expect("refresh wt-merged");
        assert!(rec_merged.is_worktree);
        assert!(rec_merged.ahead_known);
        assert_eq!(rec_merged.ahead_count, 0);

        let (rec_detached, _) = worker
            .refresh_git_info_detailed(&store, &events, "c", &wt_detached.to_string_lossy(), true)
            .await
            .expect("refresh wt-detached");
        assert!(rec_detached.is_worktree);
        assert_eq!(rec_detached.branch, None);
        assert!(rec_detached.ahead_known);
        assert_eq!(rec_detached.ahead_count, 1);
    }
}
