use crate::protocol::domain::{DomainEvent, GitInfoRecord, PrInfoRecord};
use crate::protocol::EventBus;
use crate::store::{now_ms, Store};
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

            let git_prefix = [
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "diff.autoRefreshIndex=false",
            ];

            let (rev_res, st_res) = {
                let _permit = self.sem.acquire().await.ok()?;
                let mut rev_cmd = Command::new("git");
                rev_cmd
                    .args(git_prefix)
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

                let mut st_cmd = Command::new("git");
                st_cmd
                    .args(git_prefix)
                    .args(["status", "--porcelain=v2", "--branch"])
                    .current_dir(folder)
                    .stdin(Stdio::null())
                    .env("GIT_TERMINAL_PROMPT", "0")
                    .kill_on_drop(true);
                crate::platform::hide_window_async(&mut st_cmd);

                tokio::join!(
                    tokio::time::timeout(Duration::from_secs(6), rev_cmd.output()),
                    tokio::time::timeout(Duration::from_secs(6), st_cmd.output()),
                )
            };

            let rev_out = match rev_res {
                Ok(Ok(o)) if o.status.success() => Some(o),
                _ => None,
            };
            if rev_out.is_none() {
                let checked_at = now_ms();
                let rec = GitInfoRecord {
                    cwd: folder.to_string(),
                    machine: None,
                    checked_at,
                    is_git: false,
                    root: folder.to_string(),
                    common_dir: None,
                    branch: None,
                    is_worktree: false,
                    dirty: false,
                    ahead_count: 0,
                };
                return match store.upsert_git_cache_if_changed(&rec) {
                    Ok((eff, changed, maybe_ev)) => {
                        self.mem_put_git(eff.clone());
                        if let Some(ev) = maybe_ev {
                            let _ = events.send(DomainEvent::StatePatch {
                                core_id: core_id.to_string(),
                                machine: None,
                                seq: ev.seq,
                                kind: ev.kind,
                                entity_id: ev.entity_id,
                                payload: ev.payload,
                            });
                        }
                        tracing::Span::current().record("updated", changed);
                        Some((eff, changed))
                    }
                    Err(_) => {
                        tracing::Span::current().record("updated", false);
                        Some((rec, false))
                    }
                };
            }

            let rev_stdout = String::from_utf8_lossy(&rev_out.unwrap().stdout).into_owned();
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
            let is_worktree = common_dir != format!("{}/.git", root);

            let mut branch: Option<String> = None;
            let mut dirty = false;
            let mut ahead_count: i64 = 0;
            let mut saw_ab = false;

            if let Ok(Ok(st_out)) = st_res {
                if st_out.status.success() {
                    for line in String::from_utf8_lossy(&st_out.stdout).lines() {
                        if line.is_empty() {
                            continue;
                        }
                        if let Some(rest) = line.strip_prefix("# branch.head ") {
                            let b = rest.trim();
                            if !b.is_empty() && b != "(detached)" && b != "(unknown)" {
                                branch = Some(b.to_string());
                            }
                        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
                            saw_ab = true;
                            if let Some(tok) = rest.split_whitespace().find(|t| t.starts_with('+'))
                            {
                                ahead_count = tok[1..].parse::<i64>().unwrap_or(0);
                            }
                        } else if !line.starts_with('#') {
                            dirty = true;
                        }
                    }
                }
            }

            if is_worktree && !saw_ab {
                if let Some(ref br) = branch {
                    if br != "main" && br != "master" {
                        let _permit = self.sem.acquire().await.ok()?;
                        let mut ah_cmd = Command::new("git");
                        ah_cmd
                            .args(git_prefix)
                            .args(["rev-list", "--count", "main..HEAD"])
                            .current_dir(folder)
                            .stdin(Stdio::null())
                            .env("GIT_TERMINAL_PROMPT", "0")
                            .kill_on_drop(true);
                        crate::platform::hide_window_async(&mut ah_cmd);
                        if let Ok(Ok(ah_out)) =
                            tokio::time::timeout(Duration::from_secs(6), ah_cmd.output()).await
                        {
                            if ah_out.status.success() {
                                ahead_count = String::from_utf8_lossy(&ah_out.stdout)
                                    .trim()
                                    .parse::<i64>()
                                    .unwrap_or(0);
                            }
                        }
                    }
                }
            }

            let checked_at = now_ms();
            self.ensure_watching(&common_dir).await;

            let rec = GitInfoRecord {
                cwd: folder.to_string(),
                machine: None,
                checked_at,
                is_git: true,
                root,
                common_dir: Some(common_dir),
                branch,
                is_worktree,
                dirty,
                ahead_count,
            };
            match store.upsert_git_cache_if_changed(&rec) {
                Ok((eff, changed, maybe_ev)) => {
                    self.mem_put_git(eff.clone());
                    if let Some(ev) = maybe_ev {
                        let _ = events.send(DomainEvent::StatePatch {
                            core_id: core_id.to_string(),
                            machine: None,
                            seq: ev.seq,
                            kind: ev.kind,
                            entity_id: ev.entity_id,
                            payload: ev.payload,
                        });
                    }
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

            let gh_out = if git_config_has_remote(common_dir, root) {
                let gh_cwd = common_dir.and_then(main_repo_dir_from_common);
                let _permit = self.sem.acquire().await.ok()?;
                let mut gh_cmd = Command::new("gh");
                gh_cmd
                    .args([
                        "pr",
                        "view",
                        branch,
                        "--json",
                        "number,title,url,state,isDraft,headRefName,baseRefName,additions,deletions",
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

            if let Some(Ok(Ok(o))) = gh_out {
                if o.status.success() {
                    if let Ok(v) = serde_json::from_slice::<Value>(&o.stdout) {
                        rec.none = false;
                        rec.number = v.get("number").and_then(|x| x.as_i64());
                        rec.title = v.get("title").and_then(|x| x.as_str()).map(str::to_string);
                        rec.url = v.get("url").and_then(|x| x.as_str()).map(str::to_string);
                        rec.state = v.get("state").and_then(|x| x.as_str()).map(str::to_string);
                        rec.is_draft = v.get("isDraft").and_then(|x| x.as_bool());
                        rec.head_ref_name = v.get("headRefName").and_then(|x| x.as_str()).map(str::to_string);
                        rec.base_ref_name = v.get("baseRefName").and_then(|x| x.as_str()).map(str::to_string);
                        rec.additions = v.get("additions").and_then(|x| x.as_i64());
                        rec.deletions = v.get("deletions").and_then(|x| x.as_i64());
                    }
                }
            }

            match store.upsert_pr_cache_if_changed(&rec) {
                Ok((eff, changed, maybe_ev)) => {
                    self.mem_put_pr(eff.clone());
                    if let Some(ev) = maybe_ev {
                        let _ = events.send(DomainEvent::StatePatch {
                            core_id: core_id.to_string(),
                            machine: None,
                            seq: ev.seq,
                            kind: ev.kind,
                            entity_id: ev.entity_id,
                            payload: ev.payload,
                        });
                    }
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
                    let out = {
                        let _permit = sem.acquire().await.ok()?;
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
                        tokio::time::timeout(Duration::from_secs(6), gh_cmd.output())
                            .await
                            .ok()?
                            .ok()?
                    };
                    if !out.status.success() {
                        return None;
                    }
                    let arr: Vec<Value> = serde_json::from_slice(&out.stdout).ok()?;
                    Some((dir, arr))
                }));
            }

            let mut by_dir = HashMap::new();
            for f in futs {
                if let Ok(Some((dir, arr))) = f.await {
                    by_dir.insert(dir, arr);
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
            json!({ "prs": found })
        }
        .instrument(span)
        .await
    }
}
