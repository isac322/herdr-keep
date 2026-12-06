use crate::domain::path::{clean_display_path, verified_folder_key};
use crate::protocol::domain::{DomainEvent, GitInfoRecord, PrInfoRecord};
use crate::protocol::EventBus;
use crate::store::{now_ms, Store};
use crate::workers::git_cmd::{is_gh_transient_or_auth_error, run_git_async, GitError};
use crate::workers::pending_prs::{
    is_default_branch, parse_fetch_specs, parse_push_reflog_line, reflog_line_identity,
    repo_spec_from_remote_url, resolve_tracking_ref, split_push_reflog_path, ObservedPush,
};
use futures_util::future::join_all;
use notify::{Event, EventKind, RecursiveMode, Watcher};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use tokio::process::Command;
use tokio::sync::{mpsc, watch, Mutex, Notify, Semaphore};
use tokio::time::{Duration, Instant};
use tracing::Instrument;

struct InflightGuard<K: Eq + std::hash::Hash + Clone> {
    map: Arc<std::sync::Mutex<HashMap<K, Arc<watch::Sender<bool>>>>>,
    key: K,
    tx: Arc<watch::Sender<bool>>,
}

impl<K: Eq + std::hash::Hash + Clone> Drop for InflightGuard<K> {
    fn drop(&mut self) {
        let _ = self.tx.send(true);
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cur) = guard.get(&self.key) {
            if Arc::ptr_eq(cur, &self.tx) {
                guard.remove(&self.key);
            }
        }
    }
}

type InflightMap<K> = Arc<std::sync::Mutex<HashMap<K, Arc<watch::Sender<bool>>>>>;
type PushReflogSeenMap = Arc<std::sync::Mutex<HashMap<String, Vec<(String, i64)>>>>;

fn acquire_inflight_leader<K: Eq + std::hash::Hash + Clone>(
    map: &InflightMap<K>,
    key: K,
) -> Result<InflightGuard<K>, watch::Receiver<bool>> {
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.get(&key) {
        return Err(existing.subscribe());
    }
    let (tx, _) = watch::channel(false);
    let tx_arc = Arc::new(tx);
    guard.insert(key.clone(), Arc::clone(&tx_arc));
    Ok(InflightGuard {
        map: Arc::clone(map),
        key,
        tx: tx_arc,
    })
}

fn path_matches_prefix(path: &str, prefix: &str) -> bool {
    let p = path.trim_end_matches('/');
    let pre = prefix.trim_end_matches('/');
    if pre.is_empty() {
        return false;
    }
    p == pre
        || p.strip_prefix(pre)
            .is_some_and(|rest| rest.starts_with('/'))
}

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
    // Held to keep watch_rx open if watcher initialization fails. The unix push-watch test feeds it the paths a
    // file event reports.
    #[cfg_attr(not(all(test, unix)), allow(dead_code))]
    watch_tx: mpsc::UnboundedSender<String>,
    watched_dirs: Mutex<HashSet<String>>,
    _watcher: Mutex<Option<notify::RecommendedWatcher>>,
    git_mem: RwLock<HashMap<String, GitInfoRecord>>,
    pr_mem: RwLock<HashMap<(String, String), PrInfoRecord>>,
    inflight_git: InflightMap<String>,
    inflight_pr: InflightMap<(String, String)>,
    /// Entries (new sha, time), in order, of each remote-tracking reflog (canonical path) already seen, so only
    /// entries git appends afterwards count as new pushes. Git only appends, and expiry drops the oldest entries,
    /// so the seen entries that remain are the start of the log and whatever follows is new. Comparing entries
    /// rather than offsets or raw lines survives `git reflog expire` (with or without `--rewrite`), a deleted and
    /// recreated branch log, and the same push repeated within one second (A, B, A again).
    reflog_seen: PushReflogSeenMap,
    observed_pushes: std::sync::Mutex<Vec<ObservedPush>>,
    /// Notified whenever a push lands in `observed_pushes`, so the scheduler attributes it right away.
    pub push_notify: Arc<Notify>,
}

/// Reflog entries older than this are history, not new pushes.
pub const PUSH_REFLOG_MAX_AGE_MS: i64 = 10 * 60 * 1000;

fn reflog_key(path: &Path) -> Option<String> {
    // A deleted log no longer resolves; its directory still does, so deletions map to the same key.
    let canon = std::fs::canonicalize(path).ok().or_else(|| {
        Some(
            std::fs::canonicalize(path.parent()?)
                .ok()?
                .join(path.file_name()?),
        )
    })?;
    // `clean_display_path` drops Windows verbatim prefixes and keeps a UNC share as `//server/share/...`.
    Some(clean_display_path(&canon).replace('\\', "/"))
}

/// Complete lines of a reflog, decoded per line (a committer name may not be UTF-8). The last line is left out
/// until git finishes writing it.
fn complete_reflog_lines(bytes: &[u8]) -> impl Iterator<Item = String> + '_ {
    let done = bytes
        .iter()
        .rposition(|b| *b == b'\n')
        .map_or(&bytes[..0], |i| &bytes[..i]);
    done.split(|b| *b == b'\n')
        .filter(|l| !l.is_empty())
        .map(|l| String::from_utf8_lossy(l).into_owned())
}

async fn git_in(common_dir: &str, args: &[&str]) -> Option<String> {
    let git_dir = format!("--git-dir={common_dir}");
    let mut full = vec![git_dir.as_str()];
    full.extend_from_slice(args);
    // Run inside the git dir itself: the daemon's own working directory may be a broken checkout.
    let out = run_git_async(Some(Path::new(common_dir)), &full, Duration::from_secs(3))
        .await
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `(repo spec, source branch)` a push recorded in `tracking` (`refs/remotes/...`) went to, or `None` when the
/// remote, its branch, or a single GitHub-style push destination cannot be told apart. Default branches (main,
/// master, the remote's `HEAD`) are skipped: they are never a pull request head.
async fn resolve_push_target(common_dir: &str, tracking: &str) -> Option<(String, String)> {
    let specs = parse_fetch_specs(
        &git_in(
            common_dir,
            &["config", "--get-regexp", r"^remote\..*\.fetch$"],
        )
        .await?,
    );
    let (remote, branch) = resolve_tracking_ref(tracking, &specs)?;
    let head_target = std::fs::read_to_string(
        Path::new(common_dir)
            .join("refs")
            .join("remotes")
            .join(&remote)
            .join("HEAD"),
    )
    .ok()
    .and_then(|raw| raw.trim().strip_prefix("ref: ").map(str::to_string));
    if is_default_branch(&branch) || head_target.as_deref() == Some(tracking) {
        return None;
    }
    // The push destination (`pushurl`, `pushInsteadOf`), not the fetch URL; every one must be the same repo.
    let urls = git_in(
        common_dir,
        &["remote", "get-url", "--push", "--all", &remote],
    )
    .await?;
    let mut specs = urls.lines().map(repo_spec_from_remote_url);
    let first = specs.next()??;
    specs
        .all(|s| s.as_deref() == Some(first.as_str()))
        .then_some((first, branch))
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
                if !matches!(
                    ev.kind,
                    EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
                ) {
                    return;
                }
                for p in ev.paths {
                    #[cfg(unix)]
                    let s = p.to_string_lossy().to_string();
                    #[cfg(windows)]
                    let s = p.to_string_lossy().replace('\\', "/");
                    if s.ends_with(".lock") || s.contains("/.git/objects/") {
                        continue;
                    }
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
            inflight_git: Arc::new(std::sync::Mutex::new(HashMap::new())),
            inflight_pr: Arc::new(std::sync::Mutex::new(HashMap::new())),
            reflog_seen: Arc::new(std::sync::Mutex::new(HashMap::new())),
            observed_pushes: std::sync::Mutex::new(Vec::new()),
            push_notify: Arc::new(Notify::new()),
        });

        // Background trailing-edge debouncer for .git changes (300ms quiet window, 1500ms max wait)
        let w_ref = Arc::downgrade(&worker);
        tokio::spawn(async move {
            let mut pending = BTreeSet::<String>::new();
            loop {
                let Some(first_path) = watch_rx.recv().await else {
                    break;
                };
                pending.insert(first_path);
                let max_deadline = Instant::now() + Duration::from_millis(1500);
                loop {
                    let now_i = Instant::now();
                    if now_i >= max_deadline {
                        while let Ok(more) = watch_rx.try_recv() {
                            pending.insert(more);
                        }
                        break;
                    }
                    let quiet = Duration::from_millis(300).min(max_deadline.duration_since(now_i));
                    match tokio::time::timeout(quiet, watch_rx.recv()).await {
                        Ok(Some(more)) => {
                            pending.insert(more);
                            while let Ok(extra) = watch_rx.try_recv() {
                                pending.insert(extra);
                            }
                        }
                        Ok(None) => return,
                        Err(_) => break,
                    }
                }
                if let Some(w) = w_ref.upgrade() {
                    let reflogs: Vec<String> = pending
                        .iter()
                        .filter(|p| p.contains("/logs/refs/remotes/"))
                        .cloned()
                        .collect();
                    if !reflogs.is_empty() {
                        w.collect_observed_pushes(&reflogs).await;
                    }
                    let git_cache = store.list_git_cache().unwrap_or_default();
                    let mut target_cwds = Vec::new();
                    for rec in git_cache.values() {
                        if !rec.is_git {
                            continue;
                        }
                        if rec.is_worktree
                            && !Path::new(&rec.cwd).is_dir()
                            && !rec.dirty
                            && !rec.ahead_known
                        {
                            continue;
                        }
                        let norm_cwd = rec.cwd.replace('\\', "/");
                        let norm_cd = rec.common_dir.as_ref().map(|cd| cd.replace('\\', "/"));
                        let hit = pending.iter().any(|p| {
                            path_matches_prefix(p, &norm_cwd)
                                || norm_cd
                                    .as_ref()
                                    .is_some_and(|cd| path_matches_prefix(p, cd))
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
                            // Local `.git` events force local git status refresh, NOT a GitHub `gh pr view` storm.
                            let res = w
                                .refresh_folders_with_modes(
                                    &store,
                                    &events,
                                    &cid,
                                    target_cwds,
                                    true,
                                    false,
                                    poll_secs,
                                )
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
        });

        worker
    }

    pub async fn ensure_watching(&self, common_dir: &str) {
        let norm_common = common_dir.replace('\\', "/");
        if norm_common.is_empty() || norm_common == "/" {
            return;
        }
        let path_owned = common_dir.to_string();
        let heads_dir = Path::new(common_dir).join("refs").join("heads");
        let norm_heads = heads_dir.to_string_lossy().replace('\\', "/");
        let logs_dir = Path::new(common_dir).join("logs");
        let norm_logs = logs_dir.to_string_lossy().replace('\\', "/");

        let (need_common, need_heads, need_logs) = {
            let set = self.watched_dirs.lock().await;
            (
                !set.contains(&norm_common),
                !set.contains(&norm_heads),
                !set.contains(&norm_logs),
            )
        };
        if !need_common && !need_heads && !need_logs {
            return;
        }

        let (common_is_dir, heads_is_dir, logs_is_dir) = tokio::task::spawn_blocking({
            let p = path_owned.clone();
            let h = heads_dir.clone();
            let l = logs_dir.clone();
            move || (Path::new(&p).is_dir(), h.is_dir(), l.is_dir())
        })
        .await
        .unwrap_or((false, false, false));

        if !common_is_dir {
            return;
        }

        if need_logs && logs_is_dir {
            let seen_ref = Arc::clone(&self.reflog_seen);
            let remotes_logs = logs_dir.join("refs").join("remotes");
            let _ = tokio::task::spawn_blocking(move || {
                Self::prime_push_reflogs_into(&seen_ref, &remotes_logs);
            })
            .await;
        }

        let mut set = self.watched_dirs.lock().await;
        let mut guard = self._watcher.lock().await;
        if let Some(w) = &mut *guard {
            if !set.contains(&norm_common)
                && w.watch(Path::new(&path_owned), RecursiveMode::NonRecursive)
                    .is_ok()
            {
                set.insert(norm_common);
            }
            if heads_is_dir
                && !set.contains(&norm_heads)
                && w.watch(&heads_dir, RecursiveMode::Recursive).is_ok()
            {
                set.insert(norm_heads);
            }
            if logs_is_dir
                && !set.contains(&norm_logs)
                && w.watch(&logs_dir, RecursiveMode::Recursive).is_ok()
            {
                set.insert(norm_logs);
            }
        }
    }

    pub async fn prune_inactive_watches(
        &self,
        active_common_dirs: &HashSet<String>,
        active_folders: &HashSet<String>,
        now_ms: i64,
    ) {
        let mut keep_watch_prefixes: Vec<String> = Vec::with_capacity(active_common_dirs.len());
        for cd in active_common_dirs {
            let norm = cd.replace('\\', "/").trim_end_matches('/').to_string();
            if !norm.is_empty() {
                keep_watch_prefixes.push(norm);
            }
        }
        let stale_dirs: Vec<String> = {
            let mut set = self.watched_dirs.lock().await;
            let to_remove: Vec<String> = set
                .iter()
                .filter(|d| {
                    !keep_watch_prefixes
                        .iter()
                        .any(|pre| path_matches_prefix(d, pre))
                })
                .cloned()
                .collect();
            for d in &to_remove {
                set.remove(d);
            }
            to_remove
        };
        if !stale_dirs.is_empty() {
            let mut guard = self._watcher.lock().await;
            if let Some(w) = &mut *guard {
                for d in &stale_dirs {
                    let _ = w.unwatch(Path::new(d));
                }
            }
        }
        {
            let mut gm = self.git_mem.write().unwrap_or_else(|e| e.into_inner());
            gm.retain(|cwd, rec| {
                active_folders.contains(cwd)
                    || rec
                        .canonical_cwd
                        .as_deref()
                        .is_some_and(|c| active_folders.contains(c))
                    || now_ms - rec.checked_at < 30 * 60 * 1000
            });
        }
        {
            let active_roots: HashSet<String> = self
                .git_mem
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .values()
                .filter(|g| g.is_git && !g.root.is_empty())
                .map(|g| g.root.clone())
                .collect();
            let mut pm = self.pr_mem.write().unwrap_or_else(|e| e.into_inner());
            pm.retain(|(root, _), rec| {
                active_roots.contains(root) || now_ms - rec.checked_at < 30 * 60 * 1000
            });
        }
        if !stale_dirs.is_empty() {
            let mut seen = self.reflog_seen.lock().unwrap_or_else(|e| e.into_inner());
            seen.retain(|k, _| {
                keep_watch_prefixes
                    .iter()
                    .any(|pre| path_matches_prefix(k, pre))
            });
        }
    }

    #[cfg(test)]
    fn prime_push_reflogs(&self, root: &Path) {
        Self::prime_push_reflogs_into(&self.reflog_seen, root);
    }

    #[cfg(test)]
    fn read_new_pushes(&self, key: &str) -> Vec<(String, i64)> {
        Self::read_new_pushes_from(&self.reflog_seen, key)
    }

    /// Marks every existing remote-tracking reflog line as seen, so only pushes made from now on are reported.
    fn prime_push_reflogs_into(
        seen_map: &std::sync::Mutex<HashMap<String, Vec<(String, i64)>>>,
        root: &Path,
    ) {
        let mut collected = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let (Some(key), Ok(bytes)) = (reflog_key(&p), std::fs::read(&p)) {
                    let entries: Vec<(String, i64)> = complete_reflog_lines(&bytes)
                        .filter_map(|l| reflog_line_identity(&l))
                        .collect();
                    collected.push((key, entries));
                }
            }
        }
        if !collected.is_empty() {
            let mut seen = seen_map.lock().unwrap_or_else(|e| e.into_inner());
            for (key, entries) in collected {
                seen.entry(key).or_insert(entries);
            }
        }
    }

    /// `(new sha, ms)` of the `update by push` entries a reflog gained since it was last seen.
    fn read_new_pushes_from(
        seen_map: &std::sync::Mutex<HashMap<String, Vec<(String, i64)>>>,
        key: &str,
    ) -> Vec<(String, i64)> {
        let bytes = match std::fs::read(key) {
            Ok(bytes) => bytes,
            Err(e) => {
                // Deleted (branch removed): a recreated log starts over. Other errors keep the state.
                if e.kind() == std::io::ErrorKind::NotFound {
                    seen_map
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(key);
                }
                return Vec::new();
            }
        };
        let entries: Vec<((String, i64), String)> = complete_reflog_lines(&bytes)
            .filter_map(|l| Some((reflog_line_identity(&l)?, l)))
            .collect();
        let mut seen = seen_map.lock().unwrap_or_else(|e| e.into_inner());
        let before = seen.entry(key.to_string()).or_default();
        let ids: Vec<&(String, i64)> = entries.iter().map(|(id, _)| id).collect();
        // The longest tail of what was seen that the log still starts with; the rest of the log is new.
        let kept = (0..before.len())
            .filter(|&j| ids.first() == Some(&&before[j]))
            .find(|&j| {
                let tail = &before[j..];
                tail.len() <= ids.len() && tail.iter().zip(&ids).all(|(a, b)| a == *b)
            })
            .map_or(0, |j| before.len() - j);
        let pushes = if kept == 0 && !before.is_empty() {
            // No overlap at the start (entries dropped from the middle, e.g. unreachable ones expired): fall
            // back to treating every entry already seen anywhere as old.
            let old: HashSet<&(String, i64)> = before.iter().collect();
            entries
                .iter()
                .filter(|(id, _)| !old.contains(id))
                .filter_map(|(_, l)| parse_push_reflog_line(l))
                .collect()
        } else {
            entries[kept..]
                .iter()
                .filter_map(|(_, l)| parse_push_reflog_line(l))
                .collect()
        };
        *before = entries.into_iter().map(|(id, _)| id).collect();
        pushes
    }

    /// Reads new pushes from changed remote-tracking reflogs and queues them for attribution.
    async fn collect_observed_pushes(&self, paths: &[String]) {
        let now = now_ms();
        let paths_owned = paths.to_vec();
        let seen_ref = Arc::clone(&self.reflog_seen);
        let parsed_batches = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            for path in &paths_owned {
                let Some(key) = reflog_key(Path::new(path)) else {
                    continue;
                };
                let Some((common_dir, tracking)) = split_push_reflog_path(&key) else {
                    continue;
                };
                let pushes: Vec<(String, i64)> = Self::read_new_pushes_from(&seen_ref, &key)
                    .into_iter()
                    .filter(|(_, at)| *at >= now - PUSH_REFLOG_MAX_AGE_MS)
                    .collect();
                if !pushes.is_empty() {
                    out.push((common_dir, tracking, pushes));
                }
            }
            out
        })
        .await
        .unwrap_or_default();

        let mut found = Vec::new();
        for (common_dir, tracking, pushes) in parsed_batches {
            let Some((repo, branch)) = resolve_push_target(&common_dir, &tracking).await else {
                continue;
            };
            found.extend(pushes.into_iter().map(|(sha, at)| ObservedPush {
                common_dir: common_dir.clone(),
                repo: repo.clone(),
                branch: branch.clone(),
                sha,
                at,
                observed_at: now,
                owner: None,
                deferred: false,
            }));
        }
        if !found.is_empty() {
            self.observed_pushes
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .extend(found);
            self.push_notify.notify_one();
        }
    }

    pub fn take_observed_pushes(&self) -> Vec<ObservedPush> {
        std::mem::take(&mut *self.observed_pushes.lock().unwrap())
    }

    /// Puts back pushes that could not be judged yet (core not connected, git failed, tab busy with another
    /// operation) for the next scheduler cycle.
    pub fn requeue_observed_pushes(&self, pushes: Vec<ObservedPush>) {
        self.observed_pushes.lock().unwrap().extend(pushes);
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
                    // A record persisted before a restart is not watched yet; pushes must still be seen.
                    if let Some(cd) = cached.common_dir.as_deref() {
                        self.ensure_watching(cd).await;
                    }
                    self.mem_put_git(cached.clone());
                    if now - cached.checked_at < 15_000 {
                        tracing::Span::current().record("cache_hit", true);
                        tracing::Span::current().record("updated", false);
                        return Some((cached, false));
                    }
                }
            }
            let _inflight_guard =
                match acquire_inflight_leader(&self.inflight_git, folder.to_string()) {
                    Ok(g) => g,
                    Err(mut rx) => {
                        let _ = rx.wait_for(|&done| done).await;
                        tracing::Span::current().record("cache_hit", true);
                        tracing::Span::current().record("updated", false);
                        return self.mem_get_git(folder).map(|r| (r, false));
                    }
                };
            tracing::Span::current().record("cache_hit", false);

            let folder_path = Path::new(folder);
            let dir_exists = tokio::fs::metadata(folder_path)
                .await
                .map(|m| m.is_dir())
                .unwrap_or(false);
            if !dir_exists {
                let prev = self
                    .mem_get_git(folder)
                    .or_else(|| store.get_git_cache(folder).ok().flatten());
                let prev_canon = prev.as_ref().and_then(|p| p.canonical_cwd.clone());
                let checked_at = now_ms();
                let rec = if let Some(mut prev_rec) = prev.filter(|p| p.is_git) {
                    prev_rec.checked_at = checked_at;
                    prev_rec.dirty = false;
                    prev_rec.ahead_count = 0;
                    prev_rec.ahead_known = false;
                    prev_rec
                } else {
                    GitInfoRecord {
                        cwd: folder.to_string(),
                        canonical_cwd: prev_canon.clone(),
                        machine: None,
                        checked_at,
                        is_git: false,
                        root: prev_canon.unwrap_or_else(|| folder.to_string()),
                        common_dir: None,
                        branch: None,
                        is_worktree: false,
                        dirty: false,
                        ahead_count: 0,
                        ahead_known: false,
                        ..Default::default()
                    }
                };
                return match store.upsert_git_cache_if_changed_with_bus(core_id, &rec, Some(events))
                {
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
            let canonical_cwd = verified_folder_key(folder).filter(|path| path != folder);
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
                    if e.is_timeout() || matches!(e, GitError::SpawnFailed { .. }) {
                        tracing::Span::current().record("updated", false);
                        return self
                            .mem_get_git(folder)
                            .or_else(|| store.get_git_cache(folder).ok().flatten())
                            .map(|r| (r, false));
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
                        ..Default::default()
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

            let root_for_meta = root.clone();
            let (remote_meta, default_branch) = {
                let _permit = self.sem.acquire().await.ok()?;
                tokio::task::spawn_blocking(move || {
                    let p = Path::new(&root_for_meta);
                    let meta = crate::workers::fs_api::resolve_repo_remote_metadata(p);
                    let def = crate::workers::fs_api::resolve_upstream_default_branch(p);
                    (meta, def)
                })
                .await
                .unwrap_or((None, None))
            };
            let (repo_identity, remote_forge, remote_slug, remote_url) = match remote_meta {
                Some((id, forge, slug, url)) => (Some(id), Some(forge), Some(slug), Some(url)),
                None => (None, None, None, None),
            };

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
                repo_identity,
                remote_url,
                remote_forge,
                remote_slug,
                default_branch,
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
            let _inflight_guard = match acquire_inflight_leader(
                &self.inflight_pr,
                (root.to_string(), branch.to_string()),
            ) {
                Ok(g) => g,
                Err(mut rx) => {
                    let _ = rx.wait_for(|&done| done).await;
                    tracing::Span::current().record("cache_hit", true);
                    tracing::Span::current().record("updated", false);
                    return self.mem_get_pr(root, branch).map(|r| (r, false));
                }
            };
            tracing::Span::current().record("cache_hit", false);

            let has_remote = if is_safe_git_ref_token(branch) {
                let cd_own = common_dir.map(str::to_string);
                let root_own = root.to_string();
                tokio::task::spawn_blocking(move || git_config_has_remote(cd_own.as_deref(), &root_own))
                    .await
                    .unwrap_or(true)
            } else {
                false
            };

            let gh_out = if has_remote {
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

            let mut definitely_none = is_safe_git_ref_token(branch) && !has_remote;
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
        self.refresh_folders_with_modes(store, events, core_id, folders, force, force, poll_secs)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn refresh_folders_with_modes(
        &self,
        store: &Store,
        events: &EventBus,
        core_id: &str,
        folders: Vec<String>,
        force_git: bool,
        force_pr: bool,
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
            force = force_git || force_pr,
            force_git = force_git,
            force_pr = force_pr,
            git_updated = tracing::field::Empty,
            pr_updated = tracing::field::Empty
        );
        async move {
            // Phase 1: concurrent git refresh across unique folders (semaphore bounds subprocesses)
            let git_futs = uniq
                .iter()
                .map(|f| self.refresh_git_info_detailed(store, events, core_id, f, force_git));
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
                        force_pr,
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
            // Never let a developer's own push-tracking hook label their real Herdr terminal.
            .env_remove("HC_TERMINAL_ID")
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

    #[cfg(unix)]
    #[tokio::test]
    async fn push_reflog_watch_reports_only_new_pushes_of_non_default_branches() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path().join("repo");
        let wt = dir.path().join("wt");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(dir.path().join("o")).unwrap();
        git_sync(dir.path(), &["init", "-q", "--bare", "o/r.git"]);
        // `git@github.com:o/r.git` is served from `<dir>/o/r.git` by a fake ssh.
        let ssh = dir.path().join("fake-ssh");
        std::fs::write(
            &ssh,
            format!(
                "#!/bin/sh\nfor last; do :; done\ncd '{}' && exec sh -c \"$last\"\n",
                dir.path().display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
        git_sync(&repo, &["init", "-q", "-b", "main"]);
        git_sync(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        git_sync(
            &repo,
            &["config", "core.sshCommand", &ssh.to_string_lossy()],
        );
        git_sync(&repo, &["config", "ssh.variant", "simple"]);
        // Fetch from upstream, push to the fork: the push destination is the PR head repo.
        git_sync(
            &repo,
            &["remote", "add", "origin", "git@github.com:upstream/r.git"],
        );
        git_sync(
            &repo,
            &["config", "remote.origin.pushurl", "git@github.com:o/r.git"],
        );
        git_sync(&repo, &["push", "-q", "origin", "HEAD:refs/heads/before"]);

        let store = std::sync::Arc::new(crate::store::Store::open_in_memory().unwrap());
        let worker = super::GitPrWorker::new(
            std::sync::Arc::clone(&store),
            crate::protocol::EventBus::new(16),
            std::sync::Arc::new(|| "core-local".into()),
        );
        worker
            .ensure_watching(&repo.join(".git").to_string_lossy())
            .await;

        // Pushed from a linked worktree: the reflog lives in the shared common dir.
        git_sync(
            &repo,
            &["worktree", "add", "-q", "-b", "feat", &wt.to_string_lossy()],
        );
        git_sync(&wt, &["commit", "-q", "--allow-empty", "-m", "feat"]);
        git_sync(&wt, &["push", "-q", "origin", "feat"]);
        git_sync(&repo, &["push", "-q", "origin", "main"]);
        let feat_sha = String::from_utf8(
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&wt)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();
        // macOS delivers file events through fseventsd, which can lag seconds behind under load and
        // then miss the test's window. Hand the debouncer the paths an event would report instead,
        // twice, as a duplicate event would; real events for the same writes go through the same task.
        let logs = repo.join(".git/logs/refs/remotes/origin");
        for _ in 0..2 {
            for branch in ["feat", "main"] {
                worker
                    .watch_tx
                    .send(logs.join(branch).to_string_lossy().into_owned())
                    .unwrap();
            }
        }

        let mut seen = Vec::new();
        for _ in 0..100 {
            seen.extend(worker.take_observed_pushes());
            if !seen.is_empty() {
                // Let a late duplicate event for the same write arrive before checking.
                tokio::time::sleep(super::Duration::from_millis(800)).await;
                seen.extend(worker.take_observed_pushes());
                break;
            }
            tokio::time::sleep(super::Duration::from_millis(100)).await;
        }
        let got: Vec<(String, String, String)> = seen
            .iter()
            .map(|p| (p.repo.clone(), p.branch.clone(), p.sha.clone()))
            .collect();
        assert_eq!(
            got,
            vec![("github.com/o/r".to_string(), "feat".to_string(), feat_sha)],
            "only the new non-default push, once"
        );
    }

    #[tokio::test]
    async fn rewritten_reflogs_neither_replay_nor_hide_pushes() {
        let dir = tempfile::TempDir::new().unwrap();
        let logs = dir.path().join(".git/logs/refs/remotes/origin");
        std::fs::create_dir_all(&logs).unwrap();
        let file = logs.join("feat");
        let line = |sha: char, secs: u32| {
            format!(
                "{} {} A <a@b.c> {secs} +0000\tupdate by push\n",
                "0".repeat(40),
                sha.to_string().repeat(40)
            )
        };
        std::fs::write(&file, format!("{}{}", line('a', 100), line('b', 200))).unwrap();
        let worker = super::GitPrWorker::new(
            std::sync::Arc::new(crate::store::Store::open_in_memory().unwrap()),
            crate::protocol::EventBus::new(16),
            std::sync::Arc::new(|| "core-local".into()),
        );
        worker.prime_push_reflogs(&dir.path().join(".git/logs/refs/remotes"));
        let key = super::reflog_key(&file).unwrap();

        // `git reflog expire` drops the old line and keeps the already-seen push: nothing is new.
        std::fs::write(&file, line('b', 200)).unwrap();
        assert!(worker.read_new_pushes(&key).is_empty());

        // Branch deleted and recreated with a log of the same length: the new push is seen.
        std::fs::remove_file(&file).unwrap();
        assert!(worker.read_new_pushes(&key).is_empty());
        std::fs::write(&file, line('c', 300)).unwrap();
        assert_eq!(
            worker.read_new_pushes(&key),
            vec![("c".repeat(40), 300_000)]
        );
        // A half-written line is not read until git finishes it.
        std::fs::write(
            &file,
            format!("{}{}", line('c', 300), line('d', 400).trim_end()),
        )
        .unwrap();
        assert!(worker.read_new_pushes(&key).is_empty());

        // `git reflog expire --rewrite` changes the old sha of a kept entry: still the same push.
        let rewritten = format!(
            "{} {} A <a@b.c> 300 +0000\tupdate by push\n",
            "e".repeat(40),
            "c".repeat(40)
        );
        std::fs::write(&file, &rewritten).unwrap();
        assert!(worker.read_new_pushes(&key).is_empty());

        // A committer name that is not UTF-8 does not hide the push.
        let mut bytes = rewritten.into_bytes();
        bytes.extend_from_slice(format!("{} {} A", "c".repeat(40), "f".repeat(40)).as_bytes());
        bytes.extend_from_slice(&[0xff, 0xfe]);
        bytes.extend_from_slice(b" <a@b.c> 500 +0000\tupdate by push\n");
        std::fs::write(&file, bytes).unwrap();
        assert_eq!(
            worker.read_new_pushes(&key),
            vec![("f".repeat(40), 500_000)]
        );

        // A push of 9, then 8, then 9 again within one second: the second 9 is new too.
        let entry = |old: char, new: char| {
            format!(
                "{} {} A <a@b.c> 600 +0000\tupdate by push\n",
                old.to_string().repeat(40),
                new.to_string().repeat(40)
            )
        };
        let mut log = std::fs::read(&file).unwrap();
        log.extend_from_slice(entry('f', '9').as_bytes());
        std::fs::write(&file, &log).unwrap();
        assert_eq!(
            worker.read_new_pushes(&key),
            vec![("9".repeat(40), 600_000)]
        );
        log.extend_from_slice(entry('9', '8').as_bytes());
        log.extend_from_slice(entry('8', '9').as_bytes());
        std::fs::write(&file, &log).unwrap();
        assert_eq!(
            worker.read_new_pushes(&key),
            vec![("8".repeat(40), 600_000), ("9".repeat(40), 600_000)]
        );

        // Between scans, expiry drops the oldest entries up to the first 9, and another push of 9 lands in the
        // same second: still new.
        let first = entry('f', '9').into_bytes();
        let at = log.windows(first.len()).position(|w| w == first).unwrap();
        log.drain(..at + first.len());
        log.extend_from_slice(entry('9', '9').as_bytes());
        std::fs::write(&file, &log).unwrap();
        assert_eq!(
            worker.read_new_pushes(&key),
            vec![("9".repeat(40), 600_000)]
        );
    }

    #[tokio::test]
    async fn deleted_worktree_preserves_git_lineage_while_existing_non_git_dir_clears() {
        let tmp = tempfile::TempDir::new().unwrap();
        let main_repo = tmp.path().join("main-repo");
        std::fs::create_dir_all(&main_repo).unwrap();
        git_sync(&main_repo, &["init", "-b", "main"]);
        std::fs::write(main_repo.join("README.md"), "hello\n").unwrap();
        git_sync(&main_repo, &["add", "README.md"]);
        git_sync(&main_repo, &["commit", "-m", "init"]);
        git_sync(
            &main_repo,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/acme/demo.git",
            ],
        );

        let wt_dir = tmp.path().join("wt-removed");
        git_sync(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/gone",
                wt_dir.to_str().unwrap(),
            ],
        );
        std::fs::write(wt_dir.join("dirty.txt"), "uncommitted\n").unwrap();

        let store = std::sync::Arc::new(crate::store::Store::open_in_memory().unwrap());
        let events = crate::protocol::EventBus::new(16);
        let worker = super::GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-local".into()),
        );

        let wt_str = wt_dir.to_string_lossy().into_owned();
        let (initial, _) = worker
            .refresh_git_info_detailed(&store, &events, "c", &wt_str, true)
            .await
            .expect("initial worktree git info");
        assert!(initial.is_git);
        assert!(initial.is_worktree);
        assert!(initial.dirty);
        assert_eq!(
            initial.repo_identity.as_deref(),
            Some("github.com/acme/demo")
        );

        // Remove the worktree directory on disk, then force-refresh git info.
        git_sync(
            &main_repo,
            &["worktree", "remove", "--force", wt_dir.to_str().unwrap()],
        );
        assert!(!wt_dir.exists());

        let (after_delete, _) = worker
            .refresh_git_info_detailed(&store, &events, "c", &wt_str, true)
            .await
            .expect("missing dir preserves lineage");
        assert!(after_delete.is_git);
        assert!(after_delete.is_worktree);
        assert_eq!(after_delete.common_dir, initial.common_dir);
        assert_eq!(
            after_delete.repo_identity.as_deref(),
            Some("github.com/acme/demo")
        );
        assert!(!after_delete.dirty);
        assert_eq!(after_delete.ahead_count, 0);
        assert!(!after_delete.ahead_known);

        // Control: an existing directory whose .git is removed transitions to is_git=false.
        let plain_repo = tmp.path().join("plain-repo");
        std::fs::create_dir_all(&plain_repo).unwrap();
        git_sync(&plain_repo, &["init", "-b", "main"]);
        let plain_str = plain_repo.to_string_lossy().into_owned();
        let (plain_before, _) = worker
            .refresh_git_info_detailed(&store, &events, "c", &plain_str, true)
            .await
            .expect("plain git");
        assert!(plain_before.is_git);

        std::fs::remove_dir_all(plain_repo.join(".git")).unwrap();
        let (plain_after, _) = worker
            .refresh_git_info_detailed(&store, &events, "c", &plain_str, true)
            .await
            .expect("plain after .git removal");
        assert!(!plain_after.is_git);
        assert!(!plain_after.is_worktree);
        assert_eq!(plain_after.common_dir, None);
    }
}
