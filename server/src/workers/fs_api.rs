use crate::config::home_dir;
use crate::domain::path::{
    canonical_path, clean_display_path, expand_tilde_nonempty, is_managed_worktree_folder,
    is_scratch_folder,
};
use crate::domain::settings::main_repo_root_from_common_dir;
use crate::workers::git_cmd::{
    GitError, generate_safe_worktree_leaf, run_git_async, run_git_blocking,
    validate_git_branch_name,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::Semaphore;
use tracing::Instrument;

const MAX_SCAN_ENTRIES: usize = 20_000;
const SCAN_BUDGET_MS: u64 = 1200;
const GIT_BUDGET_MS: u64 = 300;
const PREFETCH_BUDGET_MS: u64 = 25;
const PREFETCH_MAX_CHILDREN: usize = 24;
const PREFETCH_CHILD_LIMIT: usize = 100;
const PREFETCH_CHILD_GIT_BUDGET_MS: u64 = 8;

#[derive(Clone, Copy, Debug, Default)]
pub struct ListDirsOptions {
    pub prefetch_children: bool,
    pub fallback_to_home: bool,
}

struct DiscoveredRepoMeta {
    name: String,
    branch: String,
    mtime_ms: u64,
    remote_info: Option<(String, String)>,
}

struct LinkedWorktreeEntry {
    path: String,
    branch: Option<String>,
    detached: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
    pub is_git: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirsResult {
    pub cwd: String,
    pub is_git: bool,
    pub dirs: Vec<DirEntryItem>,
    pub total: usize,
    pub has_more: bool,
    pub truncated: bool,
    pub partial: bool,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefetched: Option<BTreeMap<String, DirsResult>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesResult {
    pub cwd: String,
    pub entries: Vec<String>,
    pub total: usize,
    pub has_more: bool,
    pub partial: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoDiscoveryItem {
    pub path: String,
    pub display_path: String,
    pub name: String,
    pub branch: String,
    pub mtime_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_slug: Option<String>,
}

fn is_entry_dir(ent: &fs::DirEntry) -> bool {
    match ent.file_type() {
        Ok(ft) if ft.is_dir() => true,
        Ok(ft) if ft.is_symlink() => ent.path().is_dir(),
        _ => false,
    }
}

fn format_dir_read_error(path: &Path, err: &std::io::Error) -> String {
    #[cfg(target_os = "macos")]
    {
        if matches!(
            err.kind(),
            std::io::ErrorKind::Interrupted | std::io::ErrorKind::PermissionDenied
        ) {
            return format!(
                "macOS blocked access to {} ({}) — grant Full Disk Access to herdr-keepd in System Settings > Privacy & Security",
                path.display(),
                err
            );
        }
    }
    let _ = path;
    err.to_string()
}

fn should_skip_probe_dir(parent: &Path, name: &str) -> bool {
    if parent != Path::new("/") {
        return false;
    }
    #[cfg(target_os = "macos")]
    if name == "home" {
        return true;
    }
    matches!(
        name,
        "dev" | "proc" | "sys" | "net" | "Volumes" | "cores" | "System"
    )
}

pub fn list_dirs(
    raw_path: &str,
    show_hidden: bool,
    offset: usize,
    limit: usize,
    query: &str,
) -> DirsResult {
    list_dirs_with_options(
        raw_path,
        show_hidden,
        offset,
        limit,
        query,
        ListDirsOptions::default(),
    )
}

pub fn list_dirs_with_options(
    raw_path: &str,
    show_hidden: bool,
    offset: usize,
    limit: usize,
    query: &str,
    opts: ListDirsOptions,
) -> DirsResult {
    let span = tracing::info_span!(
        "worker.fs.list_dirs",
        scanned = tracing::field::Empty,
        total = tracing::field::Empty,
        partial = tracing::field::Empty,
        prefetched = tracing::field::Empty
    );
    let _g = span.enter();
    let (mut res, real_opt, eff_lim) = list_dirs_internal(
        raw_path,
        show_hidden,
        offset,
        limit,
        query,
        opts,
        Duration::from_millis(SCAN_BUDGET_MS),
        Duration::from_millis(GIT_BUDGET_MS),
    );
    let mut prefetched_count = 0usize;
    if opts.prefetch_children
        && offset == 0
        && query.trim().is_empty()
        && res.error.is_none()
        && !res.dirs.is_empty()
        && let Some(real) = real_opt
    {
        let prefetch_start = Instant::now();
        let prefetch_budget = Duration::from_millis(PREFETCH_BUDGET_MS);
        let child_limit = eff_lim.min(PREFETCH_CHILD_LIMIT);
        let mut prefetched = BTreeMap::new();
        for d in res.dirs.iter().take(PREFETCH_MAX_CHILDREN) {
            let elapsed = prefetch_start.elapsed();
            if elapsed >= prefetch_budget {
                break;
            }
            if should_skip_probe_dir(&real, &d.name) {
                continue;
            }
            let rem = prefetch_budget.saturating_sub(elapsed);
            if rem < Duration::from_millis(2) {
                break;
            }
            let child_git_budget = rem.min(Duration::from_millis(PREFETCH_CHILD_GIT_BUDGET_MS));
            let (child_res, _, _) = list_dirs_internal(
                &d.path,
                show_hidden,
                0,
                child_limit,
                "",
                ListDirsOptions::default(),
                rem,
                child_git_budget,
            );
            if child_res.error.is_none() {
                prefetched.insert(d.path.clone(), child_res);
            }
        }
        prefetched_count = prefetched.len();
        if !prefetched.is_empty() {
            res.prefetched = Some(prefetched);
        }
    }
    span.record("total", res.total as i64);
    span.record("partial", res.partial);
    span.record("prefetched", prefetched_count as i64);
    res
}

#[allow(clippy::too_many_arguments)]
fn list_dirs_internal(
    raw_path: &str,
    show_hidden: bool,
    offset: usize,
    limit: usize,
    query: &str,
    opts: ListDirsOptions,
    scan_budget: Duration,
    git_budget: Duration,
) -> (DirsResult, Option<PathBuf>, usize) {
    let eff_lim = limit.clamp(1, 1000);
    let q_lower = query.trim().to_lowercase();
    let expanded = expand_tilde_nonempty(raw_path).unwrap_or_else(home_dir);

    let can_fallback = opts.fallback_to_home && raw_path.trim() != "~";
    if !expanded.is_dir() {
        if can_fallback {
            let is_perm_err = fs::metadata(&expanded).is_err_and(|e| {
                matches!(
                    e.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Interrupted
                )
            });
            if !is_perm_err {
                let home = clean_display_path(&home_dir());
                return list_dirs_internal(
                    &home,
                    show_hidden,
                    offset,
                    limit,
                    query,
                    ListDirsOptions {
                        prefetch_children: opts.prefetch_children,
                        fallback_to_home: false,
                    },
                    scan_budget,
                    git_budget,
                );
            }
        }
        return (
            DirsResult {
                cwd: clean_display_path(&expanded),
                is_git: false,
                dirs: Vec::new(),
                total: 0,
                has_more: false,
                truncated: false,
                partial: false,
                error: Some(format!(
                    "Not a directory: {}",
                    clean_display_path(&expanded)
                )),
                prefetched: None,
            },
            None,
            eff_lim,
        );
    }

    let real = match fs::canonicalize(&expanded) {
        Ok(r) => r,
        Err(err) => {
            if can_fallback
                && !matches!(
                    err.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Interrupted
                )
            {
                let home = clean_display_path(&home_dir());
                return list_dirs_internal(
                    &home,
                    show_hidden,
                    offset,
                    limit,
                    query,
                    ListDirsOptions {
                        prefetch_children: opts.prefetch_children,
                        fallback_to_home: false,
                    },
                    scan_budget,
                    git_budget,
                );
            }
            return (
                DirsResult {
                    cwd: clean_display_path(&expanded),
                    is_git: false,
                    dirs: Vec::new(),
                    total: 0,
                    has_more: false,
                    truncated: false,
                    partial: false,
                    error: Some(format!(
                        "Permission denied or unreachable: {} ({})",
                        expanded.display(),
                        err
                    )),
                    prefetched: None,
                },
                None,
                eff_lim,
            );
        }
    };

    let cwd_str = clean_display_path(&real);
    let cur_git = if real == Path::new("/") {
        false
    } else {
        real.join(".git").exists()
    };
    let rd = match fs::read_dir(&real) {
        Ok(r) => r,
        Err(err) => {
            return (
                DirsResult {
                    cwd: cwd_str,
                    is_git: cur_git,
                    dirs: Vec::new(),
                    total: 0,
                    has_more: false,
                    truncated: false,
                    partial: false,
                    error: Some(format_dir_read_error(&real, &err)),
                    prefetched: None,
                },
                Some(real),
                eff_lim,
            );
        }
    };

    let scan_start = Instant::now();
    let mut names = Vec::new();
    let mut scanned = 0usize;
    let mut partial = false;

    for ent_res in rd {
        scanned += 1;
        if (scanned & 127) == 0 && scan_start.elapsed() >= scan_budget {
            partial = true;
            break;
        }
        if scanned >= MAX_SCAN_ENTRIES {
            partial = true;
            break;
        }
        let Ok(ent) = ent_res else { continue };
        let name = ent.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        if !q_lower.is_empty() && !name.to_lowercase().contains(&q_lower) {
            continue;
        }
        if !is_entry_dir(&ent) {
            continue;
        }
        names.push(name);
    }

    names.sort_by(|a, b| {
        a.to_lowercase()
            .cmp(&b.to_lowercase())
            .then_with(|| a.cmp(b))
    });
    let total = names.len();
    let start_idx = offset.min(total);
    let end_idx = offset.saturating_add(eff_lim).min(total);
    let page = &names[start_idx..end_idx];
    let has_more = end_idx < total || partial;

    let base_prefix = if cwd_str == "/" { "" } else { &cwd_str };
    let git_start = Instant::now();
    let mut git_timed_out = false;
    let mut dirs = Vec::with_capacity(page.len());

    for name in page {
        let is_g = if !git_timed_out && !should_skip_probe_dir(&real, name) {
            if git_start.elapsed() >= git_budget {
                git_timed_out = true;
                false
            } else {
                real.join(name).join(".git").exists()
            }
        } else {
            false
        };
        dirs.push(DirEntryItem {
            name: name.clone(),
            path: format!("{}/{}", base_prefix, name),
            is_git: is_g,
        });
    }

    tracing::Span::current().record("scanned", scanned as i64);

    (
        DirsResult {
            cwd: cwd_str,
            is_git: cur_git,
            dirs,
            total,
            has_more,
            truncated: has_more,
            partial,
            error: None,
            prefetched: None,
        },
        Some(real),
        eff_lim,
    )
}

pub fn list_files(raw_path: &str, offset: usize, limit: usize, query: &str) -> FilesResult {
    let span = tracing::info_span!(
        "worker.fs.list_files",
        scanned = tracing::field::Empty,
        total = tracing::field::Empty,
        partial = tracing::field::Empty
    );
    let _g = span.enter();
    let eff_lim = limit.clamp(1, 2000);
    let q_lower = query.trim().to_lowercase();
    let expanded = expand_tilde_nonempty(raw_path).unwrap_or_else(home_dir);

    let real = match fs::canonicalize(&expanded) {
        Ok(r) => r,
        Err(err) => {
            return FilesResult {
                cwd: clean_display_path(&expanded),
                entries: Vec::new(),
                total: 0,
                has_more: false,
                partial: false,
                error: Some(format_dir_read_error(&expanded, &err)),
            };
        }
    };
    let cwd_str = clean_display_path(&real);
    let rd = match fs::read_dir(&real) {
        Ok(r) => r,
        Err(err) => {
            return FilesResult {
                cwd: cwd_str,
                entries: Vec::new(),
                total: 0,
                has_more: false,
                partial: false,
                error: Some(format_dir_read_error(&real, &err)),
            };
        }
    };

    let scan_start = Instant::now();
    let scan_budget = Duration::from_millis(SCAN_BUDGET_MS);
    let mut entries: Vec<(bool, String)> = Vec::new();
    let mut scanned = 0usize;
    let mut partial = false;

    for ent_res in rd {
        scanned += 1;
        if (scanned & 127) == 0 && scan_start.elapsed() >= scan_budget {
            partial = true;
            break;
        }
        if scanned >= MAX_SCAN_ENTRIES {
            partial = true;
            break;
        }
        let Ok(ent) = ent_res else { continue };
        let name = ent.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        if !q_lower.is_empty() && !name.to_lowercase().contains(&q_lower) {
            continue;
        }
        entries.push((is_entry_dir(&ent), name));
    }

    entries.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
            .then_with(|| a.1.cmp(&b.1))
    });

    let total = entries.len();
    let start_idx = offset.min(total);
    let end_idx = offset.saturating_add(eff_lim).min(total);
    let has_more = end_idx < total || partial;
    let page = entries[start_idx..end_idx]
        .iter()
        .map(|(is_d, n)| if *is_d { format!("{}/", n) } else { n.clone() })
        .collect();

    span.record("scanned", scanned as i64);
    span.record("total", total as i64);
    span.record("partial", partial);

    FilesResult {
        cwd: cwd_str,
        entries: page,
        total,
        has_more,
        partial,
        error: None,
    }
}

fn is_ignored_repo_dir_name(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    matches!(
        name,
        "node_modules"
            | "target"
            | "dist"
            | "build"
            | "vendor"
            | "venv"
            | "__pycache__"
            | "pkg"
            | "Library"
            | "Applications"
            | "Desktop"
            | "Documents"
            | "Movies"
            | "Music"
            | "Pictures"
            | "Downloads"
            | "Public"
            | "Volumes"
    )
}

fn read_git_branch(git_dir: &Path) -> String {
    let Ok(mut f) = File::open(git_dir.join("HEAD")) else {
        return String::new();
    };
    let mut buf = [0u8; 512];
    let n = f.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    let trimmed = head.trim();
    if let Some(b) = trimmed.strip_prefix("ref: refs/heads/") {
        return b.trim().to_string();
    }
    if let Some(r) = trimmed.strip_prefix("ref: ") {
        return r.trim().to_string();
    }
    if trimmed.len() >= 7 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return trimmed[..7].to_string();
    }
    String::new()
}

fn modified_ms(p: &Path) -> u64 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn discover_repos(limit: usize, root_specs: &[String]) -> Vec<RepoDiscoveryItem> {
    discover_repos_with_warnings(limit, root_specs).0
}

pub fn discover_repos_with_warnings(
    limit: usize,
    root_specs: &[String],
) -> (Vec<RepoDiscoveryItem>, Vec<String>) {
    discover_repos_with_settings(limit, root_specs, &serde_json::Map::new())
}

pub fn discover_repos_with_settings(
    limit: usize,
    root_specs: &[String],
    settings: &serde_json::Map<String, Value>,
) -> (Vec<RepoDiscoveryItem>, Vec<String>) {
    let span = tracing::info_span!(
        "worker.fs.discover_repos",
        visited = tracing::field::Empty,
        found = tracing::field::Empty
    );
    let _g = span.enter();
    let eff_lim = limit.clamp(1, 200);
    let default_specs = vec![
        "2:~/workspace".to_string(),
        "2:~/Projects".to_string(),
        "2:~/projects".to_string(),
        "2:~/code".to_string(),
        "2:~/dev".to_string(),
        "2:~/src".to_string(),
        "2:~/repos".to_string(),
        "1:~".to_string(),
    ];
    let specs = if root_specs.is_empty() {
        &default_specs
    } else {
        root_specs
    };

    let home = clean_display_path(&home_dir());
    let home_prefix = if home == "/" {
        String::new()
    } else {
        format!("{}/", home.trim_end_matches('/'))
    };

    let start = Instant::now();
    let budget = Duration::from_millis(2500);
    let max_visited = 4000usize;
    let mut visited_count = 0usize;
    let mut seen_dirs: BTreeSet<PathBuf> = BTreeSet::new();
    let mut root_dirs: BTreeSet<PathBuf> = BTreeSet::new();
    let mut found: BTreeMap<String, DiscoveredRepoMeta> = BTreeMap::new();
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut seen_warnings: BTreeSet<String> = BTreeSet::new();

    for spec in specs {
        let (max_depth, raw_root) = match spec.split_once(':') {
            Some((d, p)) if d == "1" || d == "2" || d == "3" => {
                (d.parse::<usize>().unwrap_or(2), p)
            }
            _ => (2, spec.as_str()),
        };
        let Some(expanded) = expand_tilde_nonempty(raw_root) else {
            continue;
        };
        if !expanded.is_dir() {
            continue;
        }
        let canon = canonical_path(&expanded);
        let disp = clean_display_path(&canon);
        if is_managed_worktree_folder(&disp, settings) || is_scratch_folder(&disp, settings) {
            continue;
        }
        root_dirs.insert(canon.clone());
        if seen_dirs.insert(canon.clone()) {
            queue.push_back((canon, max_depth));
        }
    }

    while let Some((dir, depth_left)) = queue.pop_front() {
        if start.elapsed() >= budget || visited_count >= max_visited {
            break;
        }
        visited_count += 1;
        let dot_git = dir.join(".git");
        if let Ok(meta) = fs::symlink_metadata(&dot_git) {
            if meta.is_file() {
                continue;
            }
            if meta.is_dir() {
                let disp = clean_display_path(&dir);
                if !is_managed_worktree_folder(&disp, settings)
                    && !is_scratch_folder(&disp, settings)
                {
                    let name = dir
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| disp.clone());
                    let branch = read_git_branch(&dot_git);
                    let remote_info = read_git_repo_identity_from_dot_git(&dot_git);
                    let mtime = modified_ms(&dot_git.join("index"))
                        .max(modified_ms(&dot_git.join("HEAD")))
                        .max(modified_ms(&dir));
                    found.entry(disp).or_insert(DiscoveredRepoMeta {
                        name,
                        branch,
                        mtime_ms: mtime,
                        remote_info,
                    });
                }
                continue;
            }
        }

        if depth_left == 0 {
            continue;
        }
        let rd = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(err) => {
                let is_interrupted = err.kind() == std::io::ErrorKind::Interrupted;
                let is_root_perm =
                    root_dirs.contains(&dir) && err.kind() == std::io::ErrorKind::PermissionDenied;
                if (is_interrupted || is_root_perm) && warnings.len() < 5 {
                    let msg = format_dir_read_error(&dir, &err);
                    if seen_warnings.insert(msg.clone()) {
                        warnings.push(msg);
                    }
                }
                continue;
            }
        };
        for ent_res in rd {
            if start.elapsed() >= budget || visited_count >= max_visited {
                break;
            }
            let Ok(ent) = ent_res else { continue };
            let name = ent.file_name().to_string_lossy().into_owned();
            if is_ignored_repo_dir_name(&name) || !is_entry_dir(&ent) {
                continue;
            }
            let canon_sub = canonical_path(&ent.path());
            let disp_sub = clean_display_path(&canon_sub);
            if is_managed_worktree_folder(&disp_sub, settings)
                || is_scratch_folder(&disp_sub, settings)
            {
                continue;
            }
            if seen_dirs.insert(canon_sub.clone()) {
                queue.push_back((canon_sub, depth_left - 1));
            }
        }
    }

    let mut rows: Vec<RepoDiscoveryItem> = found
        .into_iter()
        .map(|(p, meta)| {
            let display_path = if !home_prefix.is_empty() && p.starts_with(&home_prefix) {
                format!("~/{}", &p[home_prefix.len()..])
            } else {
                p.clone()
            };
            let (repo_identity, remote_slug) = match meta.remote_info {
                Some((id, slug)) => (Some(id), Some(slug)),
                None => (None, None),
            };
            RepoDiscoveryItem {
                path: p,
                display_path,
                name: meta.name,
                branch: meta.branch,
                mtime_ms: meta.mtime_ms,
                repo_identity,
                remote_slug,
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        b.mtime_ms
            .cmp(&a.mtime_ms)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    let out: Vec<RepoDiscoveryItem> = rows.into_iter().take(eff_lim).collect();
    span.record("visited", visited_count as i64);
    span.record("found", out.len() as i64);
    (out, warnings)
}

pub fn stat_path(raw: &str) -> Value {
    let Some(expanded) = expand_tilde_nonempty(raw) else {
        return json!({
            "path": raw,
            "expanded": "",
            "canonical": "",
            "exists": false,
            "isDir": false,
            "home": clean_display_path(&home_dir()),
        });
    };
    let exists = expanded.exists();
    let is_dir = expanded.is_dir();
    let canon = if exists {
        clean_display_path(&canonical_path(&expanded))
    } else {
        clean_display_path(&expanded)
    };
    json!({
        "path": raw,
        "expanded": clean_display_path(&expanded),
        "canonical": canon,
        "exists": exists,
        "isDir": is_dir,
        "home": clean_display_path(&home_dir()),
    })
}

pub fn clone_repo(url: &str, dest_folder: &str) -> Value {
    let clean_url = url.trim();
    if clean_url.is_empty() || clean_url.starts_with('-') {
        return json!({ "ok": false, "error": "Invalid repository URL" });
    }
    let Some(expanded) = expand_tilde_nonempty(dest_folder) else {
        return json!({ "ok": false, "error": "Invalid destination folder" });
    };
    if expanded.as_os_str().is_empty() {
        return json!({ "ok": false, "error": "Invalid destination folder" });
    }
    if expanded.exists() {
        return json!({
            "ok": false,
            "error": format!("Destination already exists: {}", expanded.display())
        });
    }
    if let Some(par) = expanded.parent()
        && let Err(e) = fs::create_dir_all(par)
    {
        return json!({ "ok": false, "error": e.to_string() });
    }
    let dest_str = expanded.to_string_lossy().into_owned();
    match run_git_blocking(
        None,
        &["clone", "--", clean_url, &dest_str],
        Duration::from_secs(120),
    ) {
        Ok(_) => {
            json!({ "ok": true, "folder": clean_display_path(&canonical_path(&expanded)) })
        }
        Err(e) => json!({ "ok": false, "error": e.best_message() }),
    }
}

const DIFF_MAX_CONCURRENCY: usize = 8;

fn diff_semaphore() -> &'static Arc<Semaphore> {
    static DIFF_SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();
    DIFF_SEM.get_or_init(|| Arc::new(Semaphore::new(DIFF_MAX_CONCURRENCY)))
}

fn parse_diff_output(diff_raw: &str) -> (Vec<Value>, bool) {
    const MAX_DIFF_LINES: usize = 2000;
    let mut diff_lines = Vec::new();
    let mut truncated = false;
    for (idx, line) in diff_raw.lines().enumerate() {
        if idx >= MAX_DIFF_LINES {
            truncated = true;
            break;
        }
        let clipped = if line.len() > 4000 {
            truncated = true;
            format!("{}…", line.chars().take(1500).collect::<String>())
        } else if line.is_empty() {
            " ".to_string()
        } else {
            line.to_string()
        };
        let kind = if clipped.starts_with('+') && !clipped.starts_with("+++") {
            "+"
        } else if clipped.starts_with('-') && !clipped.starts_with("---") {
            "-"
        } else if clipped.starts_with("@@") {
            "@"
        } else if clipped.starts_with("diff ") {
            "d"
        } else {
            " "
        };
        diff_lines.push(json!({ "kind": kind, "text": clipped }));
    }
    (diff_lines, truncated)
}

// The panel matches status rows (relative to the working directory) to hunks
// (relative to the repository). Keep both formats independent of user git config.
const DIFF_LOCATION: &[&str] = &["rev-parse", "--show-toplevel", "--show-prefix"];
const DIFF_STATUS: &[&str] = &[
    "-c",
    "status.relativePaths=true",
    "status",
    "--short",
    "--no-branch",
];
// Older Git versions ignore the unknown config key but reject --no-relative.
const fn diff_args(target: &'static str) -> [&'static str; 7] {
    [
        "-c",
        "diff.relative=false",
        "diff",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        target,
    ]
}
const DIFF_HEAD: &[&str] = &diff_args("HEAD");
const DIFF_STAGED: &[&str] = &diff_args("--cached");
const DIFF_WORKTREE: &[&str] = &diff_args("--");

fn diff_location(
    res: Result<String, GitError>,
    error: &mut Option<String>,
) -> (Option<String>, String) {
    match res {
        Ok(value) => {
            let mut lines = value.lines();
            let root = lines.next().filter(|s| !s.is_empty()).map(str::to_owned);
            (root, lines.next().unwrap_or_default().to_owned())
        }
        Err(e) => {
            if e.is_timeout() || matches!(e, GitError::SpawnFailed { .. }) {
                *error = Some(e.best_message());
            }
            (None, String::new())
        }
    }
}

async fn run_git_diff_cmd_async(dir: &Path, args: &[&str]) -> Result<String, GitError> {
    run_git_async(Some(dir), args, Duration::from_secs(5))
        .await
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
}

pub async fn git_diff_for_dir_async(cwd: &str) -> Value {
    let span = tracing::info_span!(
        "worker.fs.git_diff",
        status_lines = tracing::field::Empty,
        diff_lines = tracing::field::Empty
    );
    async move {
        let Some(expanded) = expand_tilde_nonempty(cwd) else {
            return json!({
                "cwd": "",
                "repoRoot": null,
                "statusLines": [],
                "diffLines": [],
                "truncated": false,
                "error": "invalid_path",
            });
        };
        if !expanded.is_dir() {
            return json!({
                "cwd": clean_display_path(&expanded),
                "repoRoot": null,
                "statusLines": [],
                "diffLines": [],
                "truncated": false,
                "error": Value::Null,
            });
        }

        let permit = diff_semaphore().acquire().await.ok();
        let (rev_res, status_res, diff_head_res) = tokio::join!(
            run_git_diff_cmd_async(&expanded, DIFF_LOCATION),
            run_git_diff_cmd_async(&expanded, DIFF_STATUS),
            run_git_diff_cmd_async(&expanded, DIFF_HEAD),
        );

        let mut err_msg: Option<String> = None;
        let (repo_root, repo_prefix) = diff_location(rev_res, &mut err_msg);
        let mut status_truncated = false;
        let status_lines: Vec<String> = match status_res {
            Ok(s) => {
                let mut lines = Vec::new();
                for (idx, l) in s.lines().filter(|l| !l.is_empty()).enumerate() {
                    if idx >= 120 {
                        status_truncated = true;
                        break;
                    }
                    lines.push(l.to_string());
                }
                lines
            }
            Err(e) => {
                if repo_root.is_some() && err_msg.is_none() {
                    err_msg = Some(e.best_message());
                }
                Vec::new()
            }
        };

        let diff_raw = match diff_head_res {
            Ok(s) => s,
            Err(e) if repo_root.is_some() => {
                let (staged, work) = tokio::join!(
                    run_git_diff_cmd_async(&expanded, DIFF_STAGED),
                    run_git_diff_cmd_async(&expanded, DIFF_WORKTREE),
                );
                let mut parts = Vec::new();
                match staged {
                    Ok(s) if !s.is_empty() => parts.push(s),
                    Err(se) if err_msg.is_none() => err_msg = Some(se.best_message()),
                    _ => {}
                }
                match work {
                    Ok(w) if !w.is_empty() => parts.push(w),
                    Err(we) if err_msg.is_none() => err_msg = Some(we.best_message()),
                    _ => {}
                }
                if parts.is_empty() && err_msg.is_none() && e.is_timeout() {
                    err_msg = Some(e.best_message());
                }
                parts.join("\n")
            }
            Err(e) => {
                if (e.is_timeout() || matches!(e, GitError::SpawnFailed { .. }))
                    && err_msg.is_none()
                {
                    err_msg = Some(e.best_message());
                }
                String::new()
            }
        };
        drop(permit);

        let (diff_lines, diff_truncated) = parse_diff_output(&diff_raw);
        let truncated = status_truncated || diff_truncated;
        tracing::Span::current().record("status_lines", status_lines.len() as i64);
        tracing::Span::current().record("diff_lines", diff_lines.len() as i64);

        json!({
            "cwd": clean_display_path(&expanded),
            "repoRoot": repo_root,
            "repoPrefix": repo_prefix,
            "statusLines": status_lines,
            "diffLines": diff_lines,
            "truncated": truncated,
            "error": err_msg,
        })
    }
    .instrument(span)
    .await
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn git_diff_for_dir(cwd: &str) -> Value {
    let span = tracing::info_span!(
        "worker.fs.git_diff",
        status_lines = tracing::field::Empty,
        diff_lines = tracing::field::Empty
    );
    let _g = span.enter();
    let Some(expanded) = expand_tilde_nonempty(cwd) else {
        return json!({
            "cwd": "",
            "repoRoot": null,
            "statusLines": [],
            "diffLines": [],
            "truncated": false,
            "error": "invalid_path",
        });
    };
    if !expanded.is_dir() {
        return json!({
            "cwd": clean_display_path(&expanded),
            "repoRoot": null,
            "statusLines": [],
            "diffLines": [],
            "truncated": false,
            "error": Value::Null,
        });
    }
    let run_git = |args: &[&str]| -> Result<String, GitError> {
        run_git_blocking(Some(&expanded), args, Duration::from_secs(5))
            .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
    };

    let mut err_msg: Option<String> = None;
    let (repo_root, repo_prefix) = diff_location(run_git(DIFF_LOCATION), &mut err_msg);
    let mut status_truncated = false;
    let status_lines: Vec<String> = match run_git(DIFF_STATUS) {
        Ok(s) => {
            let mut lines = Vec::new();
            for (idx, l) in s.lines().filter(|l| !l.is_empty()).enumerate() {
                if idx >= 120 {
                    status_truncated = true;
                    break;
                }
                lines.push(l.to_string());
            }
            lines
        }
        Err(e) => {
            if repo_root.is_some() && err_msg.is_none() {
                err_msg = Some(e.best_message());
            }
            Vec::new()
        }
    };

    let diff_raw = match run_git(DIFF_HEAD) {
        Ok(s) => s,
        Err(e) if repo_root.is_some() => {
            let mut parts = Vec::new();
            match run_git(DIFF_STAGED) {
                Ok(s) if !s.is_empty() => parts.push(s),
                Err(se) if err_msg.is_none() => err_msg = Some(se.best_message()),
                _ => {}
            }
            match run_git(DIFF_WORKTREE) {
                Ok(w) if !w.is_empty() => parts.push(w),
                Err(we) if err_msg.is_none() => err_msg = Some(we.best_message()),
                _ => {}
            }
            if parts.is_empty() && err_msg.is_none() && e.is_timeout() {
                err_msg = Some(e.best_message());
            }
            parts.join("\n")
        }
        Err(e) => {
            if (e.is_timeout() || matches!(e, GitError::SpawnFailed { .. })) && err_msg.is_none() {
                err_msg = Some(e.best_message());
            }
            String::new()
        }
    };

    let (diff_lines, diff_truncated) = parse_diff_output(&diff_raw);
    let truncated = status_truncated || diff_truncated;

    span.record("status_lines", status_lines.len() as i64);
    span.record("diff_lines", diff_lines.len() as i64);

    json!({
        "cwd": clean_display_path(&expanded),
        "repoRoot": repo_root,
        "repoPrefix": repo_prefix,
        "statusLines": status_lines,
        "diffLines": diff_lines,
        "truncated": truncated,
        "error": err_msg,
    })
}

pub fn probe_agents() -> Value {
    let mut found = Vec::new();
    let mut agent_bins = BTreeMap::new();
    for entry in crate::domain::agents::all_agents() {
        if let Some(resolved) = crate::domain::agents::resolve_agent_executable(entry) {
            found.push(entry.id.clone());
            agent_bins.insert(entry.id.clone(), resolved);
        }
    }
    json!({
        "agents": found,
        "agentBins": agent_bins,
        "home": clean_display_path(&home_dir()),
    })
}

fn git_worktree_list_details(
    repo_dir: &Path,
    main_root: &Path,
) -> (BTreeMap<String, String>, Vec<LinkedWorktreeEntry>) {
    let mut out_map = BTreeMap::new();
    let mut linked = Vec::new();
    let Ok(out) = run_git_blocking(
        Some(repo_dir),
        &["worktree", "list", "--porcelain"],
        Duration::from_secs(10),
    ) else {
        return (out_map, linked);
    };
    let canon_main = clean_display_path(&canonical_path(main_root));
    let raw_main = clean_display_path(main_root);
    let text = String::from_utf8_lossy(&out.stdout);
    let mut cur_path = String::new();
    let mut cur_branch = String::new();
    let mut cur_detached = false;
    let mut prunable = false;

    let flush = |path: &mut String,
                 branch: &mut String,
                 detached: &mut bool,
                 prun: &mut bool,
                 dst_map: &mut BTreeMap<String, String>,
                 dst_linked: &mut Vec<LinkedWorktreeEntry>| {
        if !*prun && !path.is_empty() {
            if !branch.is_empty() {
                dst_map.insert(branch.clone(), path.clone());
            }
            let wt_canon = clean_display_path(&canonical_path(Path::new(path.as_str())));
            let is_main_checkout = wt_canon == canon_main || path.as_str() == raw_main;
            if !is_main_checkout {
                let short_branch = if branch.is_empty() {
                    None
                } else {
                    Some(
                        branch
                            .strip_prefix("refs/heads/")
                            .unwrap_or(branch)
                            .to_string(),
                    )
                };
                dst_linked.push(LinkedWorktreeEntry {
                    path: path.clone(),
                    branch: short_branch,
                    detached: *detached || branch.is_empty(),
                });
            }
        }
        path.clear();
        branch.clear();
        *detached = false;
        *prun = false;
    };

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            flush(
                &mut cur_path,
                &mut cur_branch,
                &mut cur_detached,
                &mut prunable,
                &mut out_map,
                &mut linked,
            );
            continue;
        }
        if let Some(p) = line.strip_prefix("worktree ") {
            cur_path = p.trim().to_string();
        } else if let Some(b) = line.strip_prefix("branch ") {
            cur_branch = b.trim().to_string();
        } else if line == "detached" {
            cur_detached = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            prunable = true;
        }
    }
    flush(
        &mut cur_path,
        &mut cur_branch,
        &mut cur_detached,
        &mut prunable,
        &mut out_map,
        &mut linked,
    );
    (out_map, linked)
}

fn git_worktree_list_checked_out(repo_dir: &Path) -> BTreeMap<String, String> {
    git_worktree_list_details(repo_dir, repo_dir).0
}

pub(crate) fn resolve_main_repo_root(target: &Path) -> Result<(String, bool), String> {
    let rev = run_git_blocking(
        Some(target),
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
        ],
        Duration::from_secs(10),
    )
    .or_else(|_| {
        run_git_blocking(
            Some(target),
            &["rev-parse", "--show-toplevel", "--git-common-dir"],
            Duration::from_secs(10),
        )
    });

    match rev {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let mut lines = stdout.lines().map(str::trim).filter(|s| !s.is_empty());
            let toplevel = lines.next().unwrap_or("").to_string();
            let common_dir = lines.next().map(str::to_string);
            if toplevel.is_empty() {
                return Err("git rev-parse returned empty repository root".into());
            }
            if let Some(main_root) =
                main_repo_root_from_common_dir(&toplevel, common_dir.as_deref())
            {
                let mr_path = Path::new(&main_root);
                if mr_path.join(".git").exists() {
                    return Ok((clean_display_path(&canonical_path(mr_path)), false));
                }
            }
            Ok((
                clean_display_path(&canonical_path(Path::new(&toplevel))),
                false,
            ))
        }
        Err(first_err) => {
            // Handle bare repositories cleanly (`--show-toplevel` fails inside bare repos).
            let bare_out = run_git_blocking(
                Some(target),
                &["rev-parse", "--git-common-dir"],
                Duration::from_secs(10),
            );
            if let Ok(out) = bare_out {
                let raw_cd = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !raw_cd.is_empty() {
                    let cd_path = Path::new(&raw_cd);
                    let abs_cd = if cd_path.is_absolute() {
                        cd_path.to_path_buf()
                    } else {
                        target.join(cd_path)
                    };
                    return Ok((clean_display_path(&canonical_path(&abs_cd)), true));
                }
            }
            Err(first_err.best_message())
        }
    }
}

fn strip_default_port(scheme: Option<&str>, h_port: &str) -> String {
    let default_port = match scheme {
        Some("https") => Some("443"),
        Some("http") => Some("80"),
        Some("ssh" | "git+ssh") => Some("22"),
        Some("git") => Some("9418"),
        _ => None,
    };
    if h_port.starts_with('[') {
        if let Some((bracket_host, rest)) = h_port.split_once(']')
            && let Some(port) = rest.strip_prefix(':')
            && !port.is_empty()
            && default_port == Some(port)
        {
            return format!("{}]", bracket_host);
        }
        return h_port.to_string();
    }
    if let Some((host, port)) = h_port.rsplit_once(':')
        && !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
    {
        if default_port == Some(port) {
            return host.to_string();
        }
        return h_port.to_string();
    }
    h_port.to_string()
}

fn split_remote_host_and_path(raw_url: &str) -> Option<(String, String)> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let (host_part, path_part) = if let Some(idx) = trimmed.find("://") {
        let scheme = trimmed[..idx].to_ascii_lowercase();
        let after_scheme = &trimmed[idx + 3..];
        let (authority, p) = after_scheme.split_once('/')?;
        let without_auth = authority
            .rsplit_once('@')
            .map(|(_, r)| r)
            .unwrap_or(authority);
        let mut clean_host = strip_default_port(Some(scheme.as_str()), without_auth);
        if matches!(scheme.as_str(), "ssh" | "git+ssh")
            && clean_host.eq_ignore_ascii_case("ssh.github.com:443")
        {
            clean_host = "github.com".to_string();
        }
        (clean_host, p)
    } else if !trimmed.starts_with('/') && !trimmed.starts_with('.') {
        let without_auth = trimmed.split_once('@').map(|(_, r)| r).unwrap_or(trimmed);
        let (h, p) = without_auth.split_once(':')?;
        (h.to_string(), p)
    } else {
        return None;
    };

    let host = host_part.trim().to_ascii_lowercase();
    let path_no_q = path_part.split(['?', '#']).next().unwrap_or(path_part);
    let clean_path = path_no_q
        .trim()
        .trim_start_matches('/')
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .trim_end_matches('/');
    if host.is_empty()
        || clean_path.is_empty()
        || !clean_path.contains('/')
        || clean_path
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return None;
    }
    Some((host, clean_path.to_string()))
}

fn read_git_repo_identity_from_dot_git(dot_git: &Path) -> Option<(String, String)> {
    let cfg = fs::read_to_string(dot_git.join("config")).ok()?;
    let mut section = String::new();
    let mut upstream_url: Option<String> = None;
    let mut origin_url: Option<String> = None;
    for raw in cfg.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_ascii_lowercase();
            continue;
        }
        if let Some((k, v)) = line.split_once('=')
            && k.trim().eq_ignore_ascii_case("url")
        {
            let url = v.trim().trim_matches('"').to_string();
            if section == "remote \"upstream\"" && upstream_url.is_none() {
                upstream_url = Some(url);
            } else if section == "remote \"origin\"" && origin_url.is_none() {
                origin_url = Some(url);
            }
        }
    }
    let meta = upstream_url
        .as_deref()
        .and_then(normalize_repo_remote)
        .or_else(|| origin_url.as_deref().and_then(normalize_repo_remote))?;
    Some((meta.0, meta.2))
}

pub fn normalize_repo_remote(raw_url: &str) -> Option<(String, String, String, String)> {
    let (host, slug) = split_remote_host_and_path(raw_url)?;
    let hostname = if let Some((h, _)) = host.rsplit_once(':') {
        h
    } else {
        host.as_str()
    };
    let forge = if hostname == "github.com" {
        "github"
    } else if hostname.contains("gitlab") {
        "gitlab"
    } else {
        "other"
    };
    let case_insensitive_slug = matches!(forge, "github" | "gitlab")
        || hostname == "bitbucket.org"
        || hostname == "dev.azure.com";
    let identity_slug = if case_insensitive_slug {
        slug.to_ascii_lowercase()
    } else {
        slug.clone()
    };
    let identity = format!("{}/{}", host, identity_slug);
    let web_url = format!("https://{}/{}", host, slug);
    Some((identity, forge.to_string(), slug, web_url))
}

pub fn resolve_repo_remote_metadata(repo_root: &Path) -> Option<(String, String, String, String)> {
    for remote_name in ["upstream", "origin"] {
        if let Ok(out) = run_git_blocking(
            Some(repo_root),
            &["remote", "get-url", remote_name],
            Duration::from_secs(3),
        ) {
            let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if let Some(meta) = normalize_repo_remote(&raw) {
                return Some(meta);
            }
        }
    }
    if let Ok(out) = run_git_blocking(Some(repo_root), &["remote"], Duration::from_secs(3)) {
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let name = line.trim();
            if name.is_empty() || name == "upstream" || name == "origin" {
                continue;
            }
            if let Ok(u) = run_git_blocking(
                Some(repo_root),
                &["remote", "get-url", name],
                Duration::from_secs(3),
            ) {
                let raw = String::from_utf8_lossy(&u.stdout).trim().to_string();
                if let Some(meta) = normalize_repo_remote(&raw) {
                    return Some(meta);
                }
            }
        }
    }
    None
}

fn verify_git_commit_ref(repo_root: &Path, ref_name: &str) -> bool {
    let spec = format!("{}^{{commit}}", ref_name);
    run_git_blocking(
        Some(repo_root),
        &["rev-parse", "--verify", "--quiet", &spec],
        Duration::from_secs(3),
    )
    .is_ok()
}

pub fn resolve_upstream_default_ref(repo_root: &Path) -> Option<(String, String)> {
    for (head_ref, fallback_refs) in [
        (
            "refs/remotes/upstream/HEAD",
            [
                ("refs/remotes/upstream/main", "upstream/main"),
                ("refs/remotes/upstream/master", "upstream/master"),
            ],
        ),
        (
            "refs/remotes/origin/HEAD",
            [
                ("refs/remotes/origin/main", "origin/main"),
                ("refs/remotes/origin/master", "origin/master"),
            ],
        ),
    ] {
        if let Ok(out) = run_git_blocking(
            Some(repo_root),
            &["symbolic-ref", "--quiet", "--short", head_ref],
            Duration::from_secs(3),
        ) {
            let short = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let full = format!("refs/remotes/{}", short);
            if !short.is_empty() && verify_git_commit_ref(repo_root, &full) {
                return Some((full, short));
            }
        }
        for (full_ref, short) in fallback_refs {
            if verify_git_commit_ref(repo_root, full_ref) {
                return Some((full_ref.to_string(), short.to_string()));
            }
        }
    }
    None
}

pub fn resolve_upstream_default_branch(repo_root: &Path) -> Option<String> {
    resolve_upstream_default_ref(repo_root).map(|(_, short)| short)
}

pub fn git_fetch_prune(folder: &str) -> Value {
    let Some(exp) = expand_tilde_nonempty(folder) else {
        return json!({ "ok": false, "error": "Folder path is empty" });
    };
    if !exp.is_dir() {
        return json!({
            "ok": false,
            "error": format!("Not a directory: {}", clean_display_path(&exp)),
        });
    }
    let Ok((repo_root, _)) = resolve_main_repo_root(&exp) else {
        return json!({ "ok": false, "error": "Not a git repository" });
    };
    match run_git_blocking(
        Some(Path::new(&repo_root)),
        &["fetch", "--all", "--prune"],
        Duration::from_secs(30),
    ) {
        Ok(_) => json!({ "ok": true, "repoRoot": repo_root }),
        Err(e) => json!({
            "ok": false,
            "error": format!("git fetch failed: {}", e.best_message()),
        }),
    }
}

pub fn list_branches(folder: &str) -> Value {
    let Some(exp) = expand_tilde_nonempty(folder) else {
        return json!({
            "ok": false,
            "isGit": false,
            "error": "Folder path is empty",
            "branches": [],
        });
    };
    if !exp.is_dir() {
        return json!({
            "ok": false,
            "isGit": false,
            "error": format!("Not a directory: {}", clean_display_path(&exp)),
            "branches": [],
        });
    }
    let Ok((repo_root, _is_bare)) = resolve_main_repo_root(&exp) else {
        return json!({
            "ok": true,
            "isGit": false,
            "current": Value::Null,
            "defaultBranch": Value::Null,
            "branches": [],
        });
    };

    let (checked_out, linked_worktrees) =
        git_worktree_list_details(Path::new(&repo_root), Path::new(&repo_root));
    let mut branches: Vec<Value> = Vec::new();
    let mut current: Option<String> = None;

    if let Ok(refs_out) = run_git_blocking(
        Some(Path::new(&repo_root)),
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)\t%(HEAD)\t%(committerdate:unix)",
            "refs/heads",
            "refs/remotes",
        ],
        Duration::from_secs(8),
    ) {
        for raw_line in String::from_utf8_lossy(&refs_out.stdout).lines() {
            let mut parts = raw_line.splitn(3, '\t');
            let full_ref = parts.next().unwrap_or("").trim();
            let head_mark = parts.next().unwrap_or("").trim();
            let committer_date = parts.next().and_then(|s| s.trim().parse::<i64>().ok());
            if full_ref.is_empty() {
                continue;
            }
            if let Some(local_name) = full_ref.strip_prefix("refs/heads/") {
                let is_cur = head_mark == "*";
                if is_cur && current.is_none() {
                    current = Some(local_name.to_string());
                }
                let wt_in = checked_out.get(full_ref).cloned();
                branches.push(json!({
                    "name": local_name,
                    "shortName": local_name,
                    "ref": full_ref,
                    "remote": Value::Null,
                    "kind": "local",
                    "isCurrent": is_cur,
                    "checkedOutIn": wt_in,
                    "committerDate": committer_date,
                }));
            } else if let Some(remote_full) = full_ref.strip_prefix("refs/remotes/") {
                let Some((remote, short_br)) = remote_full.split_once('/') else {
                    continue;
                };
                if short_br == "HEAD" || short_br.is_empty() {
                    continue;
                }
                branches.push(json!({
                    "name": remote_full,
                    "shortName": short_br,
                    "ref": full_ref,
                    "remote": remote,
                    "kind": "remote",
                    "isCurrent": false,
                    "checkedOutIn": Value::Null,
                    "committerDate": committer_date,
                }));
            }
        }
    }

    let upstream_default_pair = resolve_upstream_default_ref(Path::new(&repo_root));
    let default_full_ref = upstream_default_pair.as_ref().map(|(full, _)| full.clone());
    let default_branch = upstream_default_pair.map(|(_, short)| short);
    let remote_meta = resolve_repo_remote_metadata(Path::new(&repo_root));
    let repo_identity = remote_meta.as_ref().map(|m| m.0.clone());
    let remote_val = remote_meta
        .as_ref()
        .map(|(_, forge, slug, url)| json!({ "forge": forge, "slug": slug, "url": url }));
    let worktrees: Vec<Value> = linked_worktrees
        .into_iter()
        .map(|entry| {
            json!({
                "path": entry.path,
                "branch": entry.branch,
                "detached": entry.detached,
            })
        })
        .collect();

    json!({
        "ok": true,
        "isGit": true,
        "repoRoot": repo_root,
        "current": current,
        "defaultBranch": default_branch,
        "upstreamDefault": default_branch,
        "upstreamDefaultRef": default_full_ref,
        "supportsBaseRef": true,
        "repoIdentity": repo_identity,
        "remote": remote_val,
        "worktrees": worktrees,
        "branches": branches,
    })
}

/// Why `folder` is not the root of a checkout with `branch` checked out right now, or `None`
/// when it is. `repo` is any folder of the repository it must belong to; one that no longer
/// resolves to a repository is not compared.
pub(crate) fn checkout_mismatch(
    folder: &str,
    branch: &str,
    repo: Option<&str>,
) -> Result<Option<String>, GitError> {
    const TIMEOUT: Duration = Duration::from_secs(5);
    let Some(path) = expand_tilde_nonempty(folder).filter(|p| p.is_dir()) else {
        return Ok(Some(format!("Worktree folder '{folder}' no longer exists")));
    };
    // Older Git prints the common directory relative to the folder it runs in.
    let rev_parse = |dir: &Path, arg: &str| -> Result<Option<PathBuf>, GitError> {
        match run_git_blocking(Some(dir), &["rev-parse", arg], TIMEOUT) {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stdout);
                Ok(Some(canonical_path(&dir.join(text.trim()))))
            }
            Err(GitError::Failed { .. }) => Ok(None),
            Err(e) => Err(e),
        }
    };
    if rev_parse(&path, "--show-toplevel")? != Some(canonical_path(&path)) {
        return Ok(Some(format!("'{folder}' is no longer a Git checkout")));
    }
    if let Some(repo_path) = repo.and_then(expand_tilde_nonempty).filter(|p| p.is_dir())
        && let Some(expected) = rev_parse(&repo_path, "--git-common-dir")?
        && rev_parse(&path, "--git-common-dir")? != Some(expected)
    {
        return Ok(Some(format!(
            "'{folder}' now belongs to another repository"
        )));
    }
    // Unlike `rev-parse`, this also names a branch that has no commit yet.
    match run_git_blocking(Some(&path), &["symbolic-ref", "--quiet", "HEAD"], TIMEOUT) {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            let head = text.trim();
            let current = head.strip_prefix("refs/heads/").unwrap_or(head);
            Ok((current != branch)
                .then(|| format!("'{folder}' has '{current}' checked out, not '{branch}'")))
        }
        Err(GitError::Failed { code: Some(1), .. }) => Ok(Some(format!(
            "'{folder}' has a detached HEAD, not '{branch}'"
        ))),
        Err(e) => Err(e),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn prepare_thread_workspace(
    folder: &str,
    worktree_mode: Option<&str>,
    branch_name: Option<&str>,
    base_ref: Option<&str>,
    is_scratch: bool,
    agent: Option<&str>,
    name: Option<&str>,
    prompt_text: Option<&str>,
    settings_map: &serde_json::Map<String, Value>,
    app_home: &Path,
) -> Value {
    let home = clean_display_path(&home_dir());
    let resolve_base = |key: &str, rel: &str| -> String {
        let raw = settings_map
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        expand_tilde_nonempty(raw)
            .map(|p| clean_display_path(&p).trim_end_matches('/').to_string())
            .unwrap_or_else(|| format!("{}/{}", home.trim_end_matches('/'), rel))
    };

    let mut target_folder = expand_tilde_nonempty(folder)
        .map(|p| clean_display_path(&p).trim_end_matches('/').to_string())
        .unwrap_or_else(|| home.clone());
    let mut base_project_folder = target_folder.clone();
    let mut is_worktree = false;
    let warning: Option<String> = None;

    if is_scratch {
        let scratch_base = resolve_base("scratchBaseDir", ".herdr/scratch");
        let slug_src = name.or(prompt_text).unwrap_or("draft").to_lowercase();
        let slug: String = slug_src
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .chars()
            .take(24)
            .collect();
        let clean_slug = if slug.is_empty() { "draft" } else { &slug };
        let rand_hex: String = {
            let mut b = [0u8; 3];
            rand::Rng::fill_bytes(&mut rand::rng(), &mut b);
            hex::encode(b)
        };
        let ts_secs = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dir_name = format!("scratch-{}-{}-{}", ts_secs, clean_slug, rand_hex);
        let scratch_dir = PathBuf::from(&scratch_base).join(dir_name);
        if let Err(e) = fs::create_dir_all(&scratch_dir) {
            return json!({
                "ok": false,
                "error": format!("Failed to create scratch directory {}: {}", scratch_dir.display(), e),
            });
        }
        target_folder = clean_display_path(&scratch_dir);
        base_project_folder = String::new();
    } else if worktree_mode == Some("worktree") {
        if target_folder.is_empty() {
            return json!({ "ok": false, "error": "Target workspace folder is empty" });
        }
        let (repo_root, is_bare) = match resolve_main_repo_root(Path::new(&target_folder)) {
            Ok(pair) => pair,
            Err(msg) => {
                return json!({
                    "ok": false,
                    "error": format!("Failed to locate git repository at {}: {}", target_folder, msg),
                });
            }
        };
        if !is_bare {
            base_project_folder = repo_root.clone();
        }

        let repo_name = Path::new(&repo_root)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("repo");
        let ts_secs = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let rand_hex: String = {
            let mut b = [0u8; 3];
            rand::Rng::fill_bytes(&mut rand::rng(), &mut b);
            hex::encode(b)
        };

        let explicit_branch = branch_name.map(str::trim).filter(|s| !s.is_empty());
        let (safe_branch, attach_existing_local, remote_track_ref) = match explicit_branch {
            Some(raw_input) => {
                let normalized_input = raw_input
                    .strip_prefix("refs/heads/")
                    .or_else(|| raw_input.strip_prefix("refs/remotes/"))
                    .unwrap_or(raw_input);
                let valid = match validate_git_branch_name(normalized_input) {
                    Ok(v) => v,
                    Err(e) => return json!({ "ok": false, "error": e.best_message() }),
                };

                let checked_out = git_worktree_list_checked_out(Path::new(&repo_root));
                let mut local_refs = BTreeSet::new();
                let mut remote_refs = BTreeSet::new();
                if let Ok(refs_out) = run_git_blocking(
                    Some(Path::new(&repo_root)),
                    &[
                        "for-each-ref",
                        "--format=%(refname)",
                        "refs/heads",
                        "refs/remotes",
                    ],
                    Duration::from_secs(8),
                ) {
                    for line in String::from_utf8_lossy(&refs_out.stdout).lines() {
                        let r = line.trim();
                        if let Some(l) = r.strip_prefix("refs/heads/") {
                            local_refs.insert(l.to_string());
                        } else if let Some(rem) = r.strip_prefix("refs/remotes/")
                            && !rem.ends_with("/HEAD")
                        {
                            remote_refs.insert(rem.to_string());
                        }
                    }
                }

                let explicit_local = raw_input.starts_with("refs/heads/");
                let explicit_remote = raw_input.starts_with("refs/remotes/");
                if explicit_remote && !remote_refs.contains(&valid) {
                    return json!({
                        "ok": false,
                        "error": format!("Remote tracking ref '{}' does not exist", valid),
                    });
                }
                if !explicit_remote && local_refs.contains(&valid) {
                    if let Some(wt_dir) = checked_out.get(&format!("refs/heads/{}", valid)) {
                        return json!({
                            "ok": false,
                            "error": format!(
                                "Branch '{}' is already checked out in worktree '{}'",
                                valid, wt_dir
                            ),
                        });
                    }
                    (valid, true, None)
                } else if !explicit_local && remote_refs.contains(&valid) {
                    let short_br = valid
                        .split_once('/')
                        .map(|(_, b)| b.to_string())
                        .unwrap_or_else(|| valid.clone());
                    if local_refs.contains(&short_br) {
                        if let Some(wt_dir) = checked_out.get(&format!("refs/heads/{}", short_br)) {
                            return json!({
                                "ok": false,
                                "error": format!(
                                    "Local branch '{}' already exists and is checked out in '{}'",
                                    short_br, wt_dir
                                ),
                            });
                        }
                        return json!({
                            "ok": false,
                            "error": format!(
                                "Local branch '{}' already exists; choose the local branch or pick a distinct name",
                                short_br
                            ),
                        });
                    }
                    (short_br, false, Some(format!("refs/remotes/{}", valid)))
                } else {
                    (valid, false, None)
                }
            }
            None => (format!("keep/{}-{}", ts_secs, rand_hex), false, None),
        };

        let wt_root = resolve_base("worktreeBaseDir", ".keep-worktrees");
        let wt_base = PathBuf::from(&wt_root).join(repo_name);
        if let Err(e) = fs::create_dir_all(&wt_base) {
            return json!({
                "ok": false,
                "error": format!("Failed to create worktree base directory {}: {}", wt_base.display(), e),
            });
        }
        let leaf = generate_safe_worktree_leaf(&safe_branch.replace('/', "-"), ts_secs, &rand_hex);
        let wt_path = wt_base.join(leaf);
        let wt_path_str = wt_path.to_string_lossy().into_owned();
        let git_res = if attach_existing_local {
            run_git_blocking(
                Some(Path::new(&repo_root)),
                &["worktree", "add", "--", &wt_path_str, &safe_branch],
                Duration::from_secs(30),
            )
        } else if let Some(ref rem_ref) = remote_track_ref {
            run_git_blocking(
                Some(Path::new(&repo_root)),
                &[
                    "worktree",
                    "add",
                    "-b",
                    &safe_branch,
                    "--track",
                    "--",
                    &wt_path_str,
                    rem_ref,
                ],
                Duration::from_secs(30),
            )
        } else {
            let resolve_checkout_head_sha = || -> Option<String> {
                run_git_blocking(
                    Some(Path::new(&target_folder)),
                    &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                    Duration::from_secs(3),
                )
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
            };
            let requested_base = base_ref.map(str::trim).filter(|s| !s.is_empty());
            let resolved_start_point: Option<String> = if let Some(raw_base) = requested_base {
                let normalized_base = raw_base
                    .strip_prefix("refs/heads/")
                    .or_else(|| raw_base.strip_prefix("refs/remotes/"))
                    .unwrap_or(raw_base);
                if normalized_base == "HEAD" {
                    resolve_checkout_head_sha()
                } else {
                    let valid_base = match validate_git_branch_name(normalized_base) {
                        Ok(v) => v,
                        Err(e) => return json!({ "ok": false, "error": e.best_message() }),
                    };
                    let verify_target = if raw_base.starts_with("refs/") {
                        if !verify_git_commit_ref(Path::new(&repo_root), raw_base) {
                            return json!({
                                "ok": false,
                                "error": format!("Base branch ref '{}' does not exist", raw_base),
                            });
                        }
                        raw_base.to_string()
                    } else {
                        let remote_cand = format!("refs/remotes/{}", valid_base);
                        let head_cand = format!("refs/heads/{}", valid_base);
                        if verify_git_commit_ref(Path::new(&repo_root), &remote_cand) {
                            remote_cand
                        } else if verify_git_commit_ref(Path::new(&repo_root), &head_cand) {
                            head_cand
                        } else if verify_git_commit_ref(Path::new(&repo_root), &valid_base) {
                            valid_base
                        } else {
                            return json!({
                                "ok": false,
                                "error": format!("Base branch ref '{}' does not exist", raw_base),
                            });
                        }
                    };
                    Some(verify_target)
                }
            } else {
                resolve_upstream_default_ref(Path::new(&repo_root))
                    .map(|(full, _)| full)
                    .or_else(resolve_checkout_head_sha)
            };

            if let Some(ref start_point) = resolved_start_point {
                run_git_blocking(
                    Some(Path::new(&repo_root)),
                    &[
                        "worktree",
                        "add",
                        "-b",
                        &safe_branch,
                        "--no-track",
                        "--",
                        &wt_path_str,
                        start_point,
                    ],
                    Duration::from_secs(30),
                )
            } else {
                run_git_blocking(
                    Some(Path::new(&repo_root)),
                    &["worktree", "add", "-b", &safe_branch, "--", &wt_path_str],
                    Duration::from_secs(30),
                )
            }
        };
        if let Err(e) = git_res {
            return json!({
                "ok": false,
                "error": format!("Failed to create git worktree: {}", e.best_message()),
            });
        }
        target_folder = clean_display_path(&wt_path);
        is_worktree = true;
    }

    let claude_plugin_dir = app_home.join("agent-hooks/claude-plugin");
    let has_claude_plugin = claude_plugin_dir.is_dir();
    let argv: Option<Vec<String>> = match agent.unwrap_or("") {
        "claude" => {
            let bin = crate::domain::agents::resolve_agent_executable_or_bin("claude");
            Some(if has_claude_plugin {
                vec![
                    bin,
                    "--plugin-dir".into(),
                    clean_display_path(&claude_plugin_dir),
                ]
            } else {
                vec![bin]
            })
        }
        "codex" => Some(
            [
                crate::domain::agents::resolve_agent_executable_or_bin("codex"),
                "--no-daemon".to_string(),
            ]
            .into_iter()
            .chain(crate::workers::pending_prs::codex_git_hook_args(app_home))
            .collect(),
        ),
        "omp" => Some(
            [crate::domain::agents::resolve_agent_executable_or_bin(
                "omp",
            )]
            .into_iter()
            .chain(crate::workers::pending_prs::omp_git_hook_args(app_home))
            .collect(),
        ),
        other => crate::domain::agents::default_launch_args(other),
    };

    json!({
        "ok": true,
        "folder": target_folder,
        "baseProjectFolder": base_project_folder,
        "isWorktree": is_worktree,
        "argv": argv,
        "warning": warning,
    })
}

fn trim_incomplete_trailing_utf8(buf: &mut Vec<u8>) {
    let len = buf.len();
    let back = len.min(4);
    for i in 1..=back {
        let idx = len - i;
        let b = buf[idx];
        if b < 0x80 {
            return;
        }
        if (b & 0xC0) != 0x80 {
            let expected = if (b & 0xE0) == 0xC0 {
                2
            } else if (b & 0xF0) == 0xE0 {
                3
            } else if (b & 0xF8) == 0xF0 {
                4
            } else {
                buf.truncate(idx);
                return;
            };
            if i < expected {
                buf.truncate(idx);
            }
            return;
        }
    }
}

pub fn read_file_text(raw_path: &str, max_bytes: usize) -> Value {
    let Some(p) = expand_tilde_nonempty(raw_path) else {
        return json!({ "ok": false, "error": "Invalid path" });
    };
    if p.as_os_str().is_empty() {
        return json!({ "ok": false, "error": "Invalid path" });
    }
    if p.is_dir() {
        return json!({ "ok": false, "error": "Path is a directory" });
    }
    let Ok(f) = File::open(&p) else {
        return json!({ "ok": false, "error": "Unable to open file" });
    };
    let cap = max_bytes.clamp(1024, 1_000_000);
    let mut buf = Vec::with_capacity(cap.min(65_536));
    let mut limited = f.take((cap as u64) + 1);
    if let Err(e) = limited.read_to_end(&mut buf) {
        return json!({ "ok": false, "error": e.to_string() });
    }
    let truncated = buf.len() > cap;
    if truncated {
        buf.truncate(cap);
    }
    // Check NUL BEFORE O(1) trailing UTF-8 boundary trim so binary files never trigger multi-byte scans.
    if buf.contains(&0) {
        return json!({
            "ok": true,
            "path": clean_display_path(&p),
            "binary": true,
            "truncated": truncated,
            "text": Value::Null,
        });
    }
    if truncated {
        trim_incomplete_trailing_utf8(&mut buf);
    }
    let text = String::from_utf8_lossy(&buf).into_owned();
    json!({
        "ok": true,
        "path": clean_display_path(&p),
        "binary": false,
        "truncated": truncated,
        "text": text,
    })
}

const FAVICON_CANDIDATES_PRE_LOGO: &[&str] = &[
    ".herdr/icon.svg",
    ".herdr/icon.png",
    ".idea/icon.svg",
    ".idea/icon.png",
    "favicon.svg",
    "public/favicon.svg",
    "static/favicon.svg",
    "assets/favicon.svg",
    "docs/favicon.svg",
    "app/favicon.svg",
    "src/assets/favicon.svg",
    "web/favicon.svg",
    "public/icon.svg",
    "app/icon.svg",
    "src/app/icon.svg",
    "assets/icon.svg",
    "favicon.png",
    "public/favicon.png",
    "static/favicon.png",
    "assets/favicon.png",
    "public/icon.png",
    "app/icon.png",
    "src/app/icon.png",
    "assets/icon.png",
    "icon.png",
    "public/apple-touch-icon.png",
    "apple-touch-icon.png",
    "app/apple-icon.png",
    "src/app/apple-icon.png",
    "public/apple-icon.png",
];

const FAVICON_LOGO_CANDIDATES: &[&str] = &[
    "docs/public/logo.svg",
    "public/logo.svg",
    "assets/logo.svg",
    "logo.svg",
];

const MAX_FAVICON_BYTES: usize = 512 * 1024;
const MAX_CONFIG_READ_BYTES: usize = 256 * 1024;
const MAX_SUBAPP_ENTRIES: usize = 20;
const MAX_HTML_SCAN_BYTES: usize = 32 * 1024;

/// Remembers that something in a repository was there but could not be read, so that a search that
/// finds nothing is not taken for a repository without an icon.
#[derive(Default)]
struct ReadErrors(std::cell::Cell<Option<std::io::Error>>);

impl ReadErrors {
    fn ok<T>(&self, res: std::io::Result<T>) -> Option<T> {
        use std::io::ErrorKind;
        match res {
            Ok(value) => Some(value),
            Err(error) => {
                if !matches!(
                    error.kind(),
                    ErrorKind::NotFound
                        | ErrorKind::NotADirectory
                        | ErrorKind::InvalidFilename
                        | ErrorKind::InvalidInput
                ) {
                    self.0.set(Some(error));
                }
                None
            }
        }
    }
}

fn open_confined_file(canon_root: &Path, rel: &Path, errors: &ReadErrors) -> Option<fs::File> {
    if rel
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return None;
    }
    let canon_src = errors.ok(fs::canonicalize(canon_root.join(rel)))?;
    if !canon_src.starts_with(canon_root) || !canon_src.is_file() {
        return None;
    }
    errors.ok(fs::File::open(&canon_src))
}

fn read_confined_bytes_bounded(
    canon_root: &Path,
    rel: &Path,
    max_bytes: usize,
    errors: &ReadErrors,
) -> Option<Vec<u8>> {
    let file = open_confined_file(canon_root, rel, errors)?;
    if errors.ok(file.metadata())?.len() > max_bytes as u64 {
        return None;
    }
    let mut buf = Vec::new();
    errors.ok(std::io::Read::take(file, (max_bytes + 1) as u64).read_to_end(&mut buf))?;
    if buf.len() > max_bytes {
        return None;
    }
    Some(buf)
}

fn read_confined_prefix(
    canon_root: &Path,
    rel: &Path,
    max_bytes: usize,
    errors: &ReadErrors,
) -> Option<Vec<u8>> {
    let file = open_confined_file(canon_root, rel, errors)?;
    let mut buf = Vec::new();
    errors.ok(std::io::Read::take(file, max_bytes as u64).read_to_end(&mut buf))?;
    Some(buf)
}

fn fnv1a_32_bytes(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for b in bytes {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn fnv1a_32(input: &str) -> u32 {
    fnv1a_32_bytes(input.as_bytes())
}

fn is_square_like_ratio(w: f64, h: f64) -> bool {
    w > 0.0 && h > 0.0 && (0.625..=1.6).contains(&(w / h))
}

fn extract_svg_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = attr_name.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut pos = 0usize;
    while let Some(found) = lower[pos..].find(&needle) {
        let start = pos + found;
        let prev_ok = start == 0 || bytes[start - 1].is_ascii_whitespace();
        let after = start + needle.len();
        pos = after;
        if !prev_ok {
            continue;
        }
        let rest_orig = &tag[after..];
        let trimmed = rest_orig.trim_start();
        let Some(after_eq) = trimmed.strip_prefix('=') else {
            continue;
        };
        let after_eq = after_eq.trim_start();
        let quote = after_eq.chars().next()?;
        if quote != '"' && quote != '\'' {
            continue;
        }
        let val_start = &after_eq[1..];
        if let Some(end_q) = val_start.find(quote) {
            return Some(val_start[..end_q].trim().to_string());
        }
    }
    None
}

fn parse_svg_len(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.ends_with('%') {
        return None;
    }
    let num = s.strip_suffix("px").unwrap_or(s).trim();
    let v = num.parse::<f64>().ok()?;
    (v.is_finite() && v > 0.0).then_some(v)
}

pub fn is_square_like_favicon(bytes: &[u8], ext: &str) -> bool {
    if bytes.is_empty() || bytes.len() > MAX_FAVICON_BYTES {
        return false;
    }
    if bytes.starts_with(b"version https://git-lfs.github.com/spec/v1") {
        return false;
    }
    if ext == "png" {
        if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
            return false;
        }
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return w >= 16 && h >= 16 && is_square_like_ratio(w as f64, h as f64);
    }
    if ext == "svg" {
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(8192)]);
        let lower = head.to_ascii_lowercase();
        let trimmed = lower.trim_start();
        if trimmed.starts_with("<!doctype") || trimmed.starts_with("<html") {
            return false;
        }
        if lower.contains("href=\"http") || lower.contains("href='http") {
            return false;
        }
        let Some(svg_start) = lower.find("<svg") else {
            return false;
        };
        let Some(rel_end) = lower[svg_start..].find('>') else {
            return false;
        };
        let tag = &head[svg_start..=svg_start + rel_end];
        if let Some(vb) = extract_svg_attr(tag, "viewBox") {
            let nums: Vec<f64> = vb
                .split(|c: char| c.is_ascii_whitespace() || c == ',')
                .filter(|p| !p.is_empty())
                .filter_map(|p| p.parse::<f64>().ok())
                .collect();
            if nums.len() == 4 && nums[2].is_finite() && nums[3].is_finite() {
                return is_square_like_ratio(nums[2], nums[3]);
            }
        }
        if let (Some(w_raw), Some(h_raw)) = (
            extract_svg_attr(tag, "width"),
            extract_svg_attr(tag, "height"),
        ) && let (Some(w), Some(h)) = (parse_svg_len(&w_raw), parse_svg_len(&h_raw))
        {
            return is_square_like_ratio(w, h);
        }
        return true;
    }
    false
}

fn is_excluded_icon_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | ".next"
            | ".turbo"
            | ".cache"
            | "vendor"
            | "fixtures"
            | "testdata"
            | "test"
            | "tests"
            | "__tests__"
            | "e2e"
            | "diagram"
            | "diagrams"
            | "d2"
            | "screenshots"
            | "services"
            | ".keep-worktrees"
    )
}

fn has_excluded_icon_segment(rel: &str) -> bool {
    Path::new(rel).components().any(|c| match c {
        std::path::Component::Normal(os) => os.to_str().is_some_and(is_excluded_icon_dir),
        _ => true,
    })
}

fn is_excluded_icon_filename(fname_lower: &str) -> bool {
    const BANNED_SUBSTRS: &[&str] = &[
        "wordmark",
        "lockup",
        "stacked",
        "inline",
        "horizontal",
        "banner",
        "social",
        "wallpaper",
        "screenshot",
        "mono-black",
        "mono-white",
        "currentcolor",
        "cloudflare-",
        "aws-",
        "gcp-",
        "azure-",
        "k8s-",
        "kubernetes-",
    ];
    if BANNED_SUBSTRS.iter().any(|s| fname_lower.contains(s)) {
        return true;
    }
    fname_lower.starts_with("og-") || fname_lower.starts_with("og.") || fname_lower.contains("-og.")
}

fn extract_largest_png_from_ico(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 6 || bytes.len() > MAX_FAVICON_BYTES {
        return None;
    }
    if bytes[0..4] != [0, 0, 1, 0] {
        return None;
    }
    let count = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
    let max_entries = count.min(16);
    let mut best: Option<(u32, &[u8])> = None;
    for i in 0..max_entries {
        let off = 6 + i * 16;
        if off + 16 > bytes.len() {
            break;
        }
        let w = if bytes[off] == 0 {
            256u32
        } else {
            bytes[off] as u32
        };
        let h = if bytes[off + 1] == 0 {
            256u32
        } else {
            bytes[off + 1] as u32
        };
        let sz = u32::from_le_bytes([
            bytes[off + 8],
            bytes[off + 9],
            bytes[off + 10],
            bytes[off + 11],
        ]) as usize;
        let data_off = u32::from_le_bytes([
            bytes[off + 12],
            bytes[off + 13],
            bytes[off + 14],
            bytes[off + 15],
        ]) as usize;
        if sz < 24 || data_off.checked_add(sz).is_none_or(|end| end > bytes.len()) {
            continue;
        }
        let slice = &bytes[data_off..data_off + sz];
        if slice.starts_with(b"\x89PNG\r\n\x1a\n") && is_square_like_favicon(slice, "png") {
            let area = w.saturating_mul(h);
            if best.is_none_or(|(b_area, _)| area > b_area) {
                best = Some((area, slice));
            }
        }
    }
    best.map(|(_, s)| s.to_vec())
}

fn decode_percent_uri_bytes(raw: &str) -> Vec<u8> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && bytes[i + 1].is_ascii_hexdigit()
            && bytes[i + 2].is_ascii_hexdigit()
            && let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(v) = u8::from_str_radix(hex, 16)
        {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn decode_base64_std(input: &str) -> Option<Vec<u8>> {
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if (clean.len() & 3) != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for idx in (0..clean.len()).step_by(4) {
        let a = val(clean[idx])?;
        let b = val(clean[idx + 1])?;
        out.push((a << 2) | (b >> 4));
        if clean[idx + 2] != b'=' {
            let c = val(clean[idx + 2])?;
            out.push((b << 4) | (c >> 2));
            if clean[idx + 3] != b'=' {
                let d = val(clean[idx + 3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Some(out)
}

fn decode_svg_data_uri(uri: &str) -> Option<Vec<u8>> {
    let lower = uri.to_ascii_lowercase();
    let rest = if lower.starts_with("data:image/svg+xml") {
        let comma = uri.find(',')?;
        let meta = &lower[..comma];
        let payload = &uri[comma + 1..];
        if meta.contains(";base64") {
            decode_base64_std(payload)?
        } else {
            decode_percent_uri_bytes(payload)
        }
    } else {
        return None;
    };
    is_square_like_favicon(&rest, "svg").then_some(rest)
}

fn subapp_prefixes(root: &Path, errors: &ReadErrors) -> Vec<String> {
    let mut out: Vec<String> = [
        "", "app", "src/app", "web", "desktop", "site", "website", "docs",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect();
    for container in ["apps", "packages"] {
        let dir = root.join(container);
        let Some(rd) = errors.ok(fs::read_dir(&dir)) else {
            continue;
        };
        let mut names: Vec<String> = rd
            .filter_map(|e| errors.ok(e))
            .filter(|e| errors.ok(e.file_type()).is_some_and(|t| t.is_dir()))
            .filter_map(|e| e.file_name().to_str().map(str::to_string))
            .filter(|n| !is_excluded_icon_dir(n) && !n.starts_with('.'))
            .collect();
        names.sort_by_key(|n| {
            let low = n.to_ascii_lowercase();
            let prio = if matches!(low.as_str(), "app" | "web" | "frontend" | "client") {
                0
            } else if matches!(low.as_str(), "docs" | "landing") {
                2
            } else {
                1
            };
            (prio, low)
        });
        for name in names.into_iter().take(MAX_SUBAPP_ENTRIES) {
            out.push(format!("{}/{}", container, name));
        }
    }
    out
}

fn tauri_icon_candidates(root: &Path, errors: &ReadErrors) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return out;
    };
    for rel_conf in [
        "tauri.conf.json",
        "src-tauri/tauri.conf.json",
        "desktop/src-tauri/tauri.conf.json",
    ] {
        let Some(bytes) = read_confined_bytes_bounded(
            &canon_root,
            Path::new(rel_conf),
            MAX_CONFIG_READ_BYTES,
            errors,
        ) else {
            continue;
        };
        let Ok(raw) = String::from_utf8(bytes) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let base_dir = Path::new(rel_conf).parent().unwrap_or(Path::new(""));
        let mut icons: Vec<String> = Vec::new();
        if let Some(arr) = parsed
            .get("bundle")
            .and_then(|b| b.get("icon"))
            .and_then(|v| v.as_array())
        {
            for item in arr {
                if let Some(s) = item.as_str() {
                    icons.push(s.to_string());
                }
            }
        } else if let Some(s) = parsed
            .get("bundle")
            .and_then(|b| b.get("icon"))
            .and_then(|v| v.as_str())
        {
            icons.push(s.to_string());
        }
        // Prefer .svg first, then generic icon.png, then other .png
        icons.sort_by_key(|s| {
            let low = s.to_ascii_lowercase();
            if low.ends_with(".svg") {
                0
            } else if low.ends_with("/icon.png") || low == "icon.png" {
                1
            } else if low.ends_with(".png") {
                2
            } else {
                3
            }
        });
        for src in icons {
            let clean = src.trim().trim_start_matches("./");
            if clean.is_empty()
                || clean.contains("..")
                || clean.contains('\\')
                || clean.starts_with('/')
            {
                continue;
            }
            let low = clean.to_ascii_lowercase();
            if !(low.ends_with(".svg") || low.ends_with(".png")) {
                continue;
            }
            let joined = if base_dir.as_os_str().is_empty() {
                clean.to_string()
            } else {
                base_dir.join(clean).to_string_lossy().into_owned()
            };
            if !has_excluded_icon_segment(&joined) && !out.contains(&joined) {
                out.push(joined);
            }
        }
    }
    out
}

enum HtmlIconCandidate {
    RelPath(String),
    InlineSvg(Vec<u8>),
}

fn html_link_icon_candidates(
    root: &Path,
    prefixes: &[String],
    errors: &ReadErrors,
) -> Vec<HtmlIconCandidate> {
    let mut out = Vec::new();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return out;
    };
    for prefix in prefixes {
        let rel_html = if prefix.is_empty() {
            "index.html".to_string()
        } else {
            format!("{}/index.html", prefix)
        };
        let Some(buf) = read_confined_prefix(
            &canon_root,
            Path::new(&rel_html),
            MAX_HTML_SCAN_BYTES,
            errors,
        ) else {
            continue;
        };
        let head = String::from_utf8_lossy(&buf);
        let head_limit = head
            .to_ascii_lowercase()
            .find("</head>")
            .unwrap_or(head.len());
        let scan = &head[..head_limit];
        let lower = scan.to_ascii_lowercase();
        let mut pos = 0usize;
        while let Some(rel_start) = lower[pos..].find("<link") {
            let tag_start = pos + rel_start;
            let Some(rel_end) = lower[tag_start..].find('>') else {
                break;
            };
            let tag = &scan[tag_start..=tag_start + rel_end];
            pos = tag_start + rel_end + 1;
            let Some(rel_attr) = extract_svg_attr(tag, "rel") else {
                continue;
            };
            let rel_low = rel_attr.to_ascii_lowercase();
            let is_icon = rel_low
                .split_whitespace()
                .any(|tok| tok == "icon" || tok == "apple-touch-icon");
            if !is_icon {
                continue;
            }
            let Some(href_raw) = extract_svg_attr(tag, "href") else {
                continue;
            };
            let href = href_raw.trim();
            if href.to_ascii_lowercase().starts_with("data:image/svg+xml") {
                if let Some(svg_bytes) = decode_svg_data_uri(href) {
                    out.push(HtmlIconCandidate::InlineSvg(svg_bytes));
                }
                continue;
            }
            let clean = href.split(['?', '#']).next().unwrap_or("").trim();
            if clean.is_empty()
                || clean.contains("://")
                || clean.starts_with("//")
                || clean.contains("..")
                || clean.contains('\\')
            {
                continue;
            }
            let low = clean.to_ascii_lowercase();
            if !(low.ends_with(".svg") || low.ends_with(".png") || low.ends_with(".ico")) {
                continue;
            }
            let stripped = clean.trim_start_matches("./").trim_start_matches('/');
            if stripped.is_empty() {
                continue;
            }
            let base_dir = Path::new(&rel_html).parent().unwrap_or(Path::new(""));
            if clean.starts_with('/') {
                for sub_base in ["public", "static", ""] {
                    let candidate = if base_dir.as_os_str().is_empty() {
                        if sub_base.is_empty() {
                            stripped.to_string()
                        } else {
                            format!("{}/{}", sub_base, stripped)
                        }
                    } else if sub_base.is_empty() {
                        base_dir.join(stripped).to_string_lossy().into_owned()
                    } else {
                        base_dir
                            .join(sub_base)
                            .join(stripped)
                            .to_string_lossy()
                            .into_owned()
                    };
                    if !has_excluded_icon_segment(&candidate) {
                        out.push(HtmlIconCandidate::RelPath(candidate));
                    }
                }
            } else {
                let candidate = if base_dir.as_os_str().is_empty() {
                    stripped.to_string()
                } else {
                    base_dir.join(stripped).to_string_lossy().into_owned()
                };
                if !has_excluded_icon_segment(&candidate) {
                    out.push(HtmlIconCandidate::RelPath(candidate));
                }
            }
        }
    }
    out
}

fn brand_dir_candidates(root: &Path, errors: &ReadErrors) -> Vec<String> {
    let repo_name = root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut matches: Vec<(u8, String)> = Vec::new();
    for bdir in ["branding", "brand", "design", "assets/brand"] {
        let start = root.join(bdir);
        if !start.is_dir() {
            continue;
        }
        let mut stack = vec![(start, 0usize)];
        while let Some((cur, depth)) = stack.pop() {
            let Some(rd) = errors.ok(fs::read_dir(&cur)) else {
                continue;
            };
            let mut entries: Vec<_> = rd.filter_map(|e| errors.ok(e)).collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let Some(ft) = errors.ok(entry.file_type()) else {
                    continue;
                };
                let name = entry.file_name().to_string_lossy().into_owned();
                if ft.is_dir() {
                    if depth < 2 && !is_excluded_icon_dir(&name) && !name.starts_with('.') {
                        stack.push((entry.path(), depth + 1));
                    }
                    continue;
                }
                if !ft.is_file() {
                    continue;
                }
                let low = name.to_ascii_lowercase();
                if !(low.ends_with(".svg") || low.ends_with(".png")) {
                    continue;
                }
                if is_excluded_icon_filename(&low) {
                    continue;
                }
                let stem = low
                    .strip_suffix(".svg")
                    .or_else(|| low.strip_suffix(".png"))
                    .unwrap_or(&low);
                let rank = if !repo_name.is_empty()
                    && (stem == format!("{}-icon", repo_name)
                        || stem == format!("{}-mark", repo_name)
                        || stem == format!("{}-logo", repo_name))
                {
                    if low.ends_with(".svg") { 0 } else { 1 }
                } else if matches!(
                    stem,
                    "icon-app" | "icon-small" | "mark-color" | "favicon" | "icon" | "logo"
                ) {
                    if low.ends_with(".svg") { 2 } else { 3 }
                } else {
                    continue;
                };
                if let Ok(rel) = entry.path().strip_prefix(root) {
                    let rel_s = rel.to_string_lossy().into_owned();
                    if !has_excluded_icon_segment(&rel_s) {
                        matches.push((rank, rel_s));
                    }
                }
            }
        }
    }
    matches.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    matches.into_iter().map(|(_, p)| p).collect()
}

fn manifest_favicon_candidates(
    root: &Path,
    prefixes: &[String],
    errors: &ReadErrors,
) -> Vec<String> {
    let mut manifests = vec![
        "manifest.json".to_string(),
        "manifest.webmanifest".to_string(),
        "site.webmanifest".to_string(),
        "public/manifest.json".to_string(),
        "public/manifest.webmanifest".to_string(),
        "public/site.webmanifest".to_string(),
        "static/manifest.json".to_string(),
        "app/manifest.webmanifest".to_string(),
        "site/public/site.webmanifest".to_string(),
        "site/public/manifest.webmanifest".to_string(),
        "web/public/manifest.json".to_string(),
        "website/site.webmanifest".to_string(),
    ];
    for prefix in prefixes {
        if prefix.starts_with("apps/") || prefix.starts_with("packages/") {
            manifests.push(format!("{}/public/manifest.json", prefix));
            manifests.push(format!("{}/public/site.webmanifest", prefix));
            manifests.push(format!("{}/public/manifest.webmanifest", prefix));
        }
    }
    let mut primary = Vec::new();
    let mut maskable = Vec::new();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return Vec::new();
    };
    for manifest_rel in manifests {
        let Some(bytes) = read_confined_bytes_bounded(
            &canon_root,
            Path::new(&manifest_rel),
            MAX_CONFIG_READ_BYTES,
            errors,
        ) else {
            continue;
        };
        let Ok(raw) = String::from_utf8(bytes) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(icons) = parsed.get("icons").and_then(|v| v.as_array()) else {
            continue;
        };
        let base_dir = Path::new(&manifest_rel).parent().unwrap_or(Path::new(""));
        for item in icons {
            let Some(src) = item.get("src").and_then(|v| v.as_str()) else {
                continue;
            };
            let purpose = item
                .get("purpose")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let clean = src.split(['?', '#']).next().unwrap_or("").trim();
            if clean.is_empty()
                || clean.contains("://")
                || clean.starts_with("data:")
                || clean.contains("..")
                || clean.contains('\\')
            {
                continue;
            }
            let lower = clean.to_ascii_lowercase();
            if !lower.ends_with(".svg") && !lower.ends_with(".png") {
                continue;
            }
            let stripped = clean.trim_start_matches("./");
            let is_safe_rel = |p: &Path| -> bool {
                !p.as_os_str().is_empty()
                    && p.components()
                        .all(|c| matches!(c, std::path::Component::Normal(_)))
            };
            let target = if purpose == "maskable" {
                &mut maskable
            } else {
                &mut primary
            };
            if stripped.starts_with('/') {
                let abs_sub = stripped.trim_start_matches('/');
                let abs_path = Path::new(abs_sub);
                if is_safe_rel(abs_path) {
                    if !base_dir.as_os_str().is_empty() {
                        target.push(base_dir.join(abs_sub).to_string_lossy().into_owned());
                    }
                    target.push(abs_sub.to_string());
                }
            } else {
                let rel_path = Path::new(stripped);
                if is_safe_rel(rel_path) {
                    if base_dir.as_os_str().is_empty() {
                        target.push(stripped.to_string());
                    } else {
                        target.push(base_dir.join(stripped).to_string_lossy().into_owned());
                    }
                }
            }
        }
    }
    primary.extend(maskable);
    primary
}

pub fn validate_cached_favicon_rel_path(rel_path: &str) -> Result<String, String> {
    let trimmed = rel_path.trim();
    let Some(fname) = trimmed.strip_prefix("keep-favicons/") else {
        return Err("favicon path must stay inside keep-favicons/".into());
    };
    if fname.is_empty()
        || fname.len() > 128
        || fname.contains("..")
        || fname.contains('/')
        || fname.contains('\\')
        || !fname
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("invalid cached favicon filename".into());
    }
    if !(fname.ends_with(".svg") || fname.ends_with(".png")) {
        return Err("unsupported favicon extension".into());
    }
    Ok(fname.to_string())
}

pub fn read_cached_favicon_hex(
    app_home: &Path,
    rel_path: &str,
) -> Result<(String, String), String> {
    let fname = validate_cached_favicon_rel_path(rel_path)?;
    let dir = app_home.join("keep-favicons");
    let canon_dir = fs::canonicalize(&dir).map_err(|_| "not_found".to_string())?;
    let canon_file = fs::canonicalize(dir.join(&fname)).map_err(|_| "not_found".to_string())?;
    if !canon_file.starts_with(&canon_dir) || !canon_file.is_file() {
        return Err("not_found".into());
    }
    let bytes = fs::read(&canon_file).map_err(|_| "not_found".to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_FAVICON_BYTES {
        return Err("invalid_size".into());
    }
    Ok((fname, hex::encode(&bytes)))
}

/// Finds the icon of the repository in `folder` and caches it. `Ok("")` means that it has none; an
/// error means that the folder could not be fully searched or the icon not cached.
pub fn detect_project_favicon(folder: &str, app_home: &Path) -> std::io::Result<String> {
    let span = tracing::info_span!("worker.fs.detect_favicon", found = tracing::field::Empty);
    let _g = span.enter();
    let norm = folder.trim_end_matches('/');
    if norm.is_empty() || norm == "/" {
        span.record("found", false);
        return Ok(String::new());
    }
    let root = Path::new(norm);
    let canon_root = fs::canonicalize(root)?;
    let errors = ReadErrors::default();

    let try_cache_bytes = |bytes: Vec<u8>, ext: &str| -> Option<std::io::Result<String>> {
        let (final_bytes, final_ext) = if ext == "ico" {
            let png = extract_largest_png_from_ico(&bytes)?;
            (png, "png")
        } else if is_square_like_favicon(&bytes, ext) {
            (bytes, ext)
        } else {
            return None;
        };
        let content_hash = fnv1a_32_bytes(&final_bytes);
        let fname = format!("{:x}-v2-{:08x}.{}", fnv1a_32(norm), content_hash, final_ext);
        let dir = app_home.join("keep-favicons");
        let path = dir.join(&fname);
        let written = if fs::read(&path).is_ok_and(|cached| cached == final_bytes) {
            Ok(())
        } else {
            fs::create_dir_all(&dir).and_then(|()| fs::write(&path, &final_bytes))
        };
        Some(written.map(|()| format!("keep-favicons/{}", fname)))
    };

    let try_rel_path = |rel: &str| -> Option<std::io::Result<String>> {
        if has_excluded_icon_segment(rel) {
            return None;
        }
        let rel_path = Path::new(rel);
        let fname_low = rel_path
            .file_name()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        if is_excluded_icon_filename(&fname_low) {
            return None;
        }
        let bytes = read_confined_bytes_bounded(&canon_root, rel_path, MAX_FAVICON_BYTES, &errors)?;
        let ext = if fname_low.ends_with(".svg") {
            "svg"
        } else if fname_low.ends_with(".png") {
            "png"
        } else if fname_low.ends_with(".ico") {
            "ico"
        } else {
            return None;
        };
        try_cache_bytes(bytes, ext)
    };

    let prefixes = subapp_prefixes(root, &errors);
    let mut candidates: Vec<String> = Vec::new();
    let mut push_cand = |c: String| {
        if !candidates.contains(&c) {
            candidates.push(c);
        }
    };

    // Tier 0 + Root pre-logo candidates
    for s in FAVICON_CANDIDATES_PRE_LOGO {
        push_cand((*s).to_string());
    }
    // Tier 1A: Desktop app bundles (e.g. tauri.conf.json)
    for t in tauri_icon_candidates(root, &errors) {
        push_cand(t);
    }
    // Tier 1C: Web app manifests
    for m in manifest_favicon_candidates(root, &prefixes, &errors) {
        push_cand(m);
    }
    // Tier 1B: HTML <head> <link rel="icon"> declarations (including inline SVG data URIs)
    let html_cands = html_link_icon_candidates(root, &prefixes, &errors);
    for hc in &html_cands {
        if let HtmlIconCandidate::RelPath(rel) = hc {
            push_cand(rel.clone());
        }
    }
    // Tier 2: Scoped sub-app paths (site/, web/, apps/*, packages/*, ...)
    const SUBAPP_ICON_RELS: &[&str] = &[
        "favicon.svg",
        "public/favicon.svg",
        "static/favicon.svg",
        "assets/favicon.svg",
        "app/favicon.svg",
        "icon.svg",
        "public/icon.svg",
        "app/icon.svg",
        "src/app/icon.svg",
        "assets/icon.svg",
        "favicon.png",
        "public/favicon.png",
        "static/favicon.png",
        "app/favicon.png",
        "icon.png",
        "public/icon.png",
        "app/icon.png",
        "src/app/icon.png",
        "apple-touch-icon.png",
        "public/apple-touch-icon.png",
        "app/apple-icon.png",
        "public/apple-icon.png",
        "public/logo.svg",
        "assets/logo.svg",
        "logo.svg",
    ];
    for prefix in &prefixes {
        if prefix.is_empty() {
            continue;
        }
        for sub in SUBAPP_ICON_RELS {
            push_cand(format!("{}/{}", prefix, sub));
        }
    }
    for l in FAVICON_LOGO_CANDIDATES {
        push_cand((*l).to_string());
    }
    // Tier 2b: PNG-in-ICO fallback
    for prefix in &prefixes {
        for sub in [
            "favicon.ico",
            "public/favicon.ico",
            "app/favicon.ico",
            "images/favicon.ico",
        ] {
            if prefix.is_empty() {
                push_cand(sub.to_string());
            } else {
                push_cand(format!("{}/{}", prefix, sub));
            }
        }
    }
    // Tier 3: Brand directories (branding/, brand/, design/, assets/brand/)
    for b in brand_dir_candidates(root, &errors) {
        push_cand(b);
    }

    // Evaluate Tier 0..1A..1C..HTML rel paths first (Wait: check Tier 0 -> Tauri -> Manifest -> HTML -> Tier 2 -> Tier 3)
    // To preserve priority of manifest over wide logo.svg in root while still prioritizing explicit Tier 0/Tauri/Manifest:
    for rel in candidates {
        if let Some(cached) = try_rel_path(&rel) {
            span.record("found", true);
            return cached;
        }
    }
    for hc in html_cands {
        if let HtmlIconCandidate::InlineSvg(svg_bytes) = hc
            && let Some(cached) = try_cache_bytes(svg_bytes, "svg")
        {
            span.record("found", true);
            return cached;
        }
    }
    span.record("found", false);
    errors.0.into_inner().map_or(Ok(String::new()), Err)
}

pub fn format_dirs_tsv(res: &DirsResult) -> String {
    if let Some(ref err) = res.error {
        return format!("ERR\t{}\n", err);
    }
    let mut out = format!("CUR\t{}\t{}\n", res.cwd, if res.is_git { 1 } else { 0 });
    out.push_str(&format!(
        "META\t{}\t{}\t{}\t{}\n",
        res.total,
        if res.has_more { 1 } else { 0 },
        if res.partial { 1 } else { 0 },
        res.total
    ));
    if res.has_more {
        out.push_str("TRUNC\t1\n");
    }
    for d in &res.dirs {
        out.push_str(&format!(
            "DIR\t{}\t{}\n",
            d.name,
            if d.is_git { 1 } else { 0 }
        ));
    }
    out
}

pub fn format_files_tsv(res: &FilesResult) -> String {
    if let Some(ref err) = res.error {
        return format!("ERR\t{}\n", err);
    }
    let mut out = format!("CUR\t{}\n", res.cwd);
    out.push_str(&format!(
        "META\t{}\t{}\t{}\t{}\n",
        res.total,
        if res.has_more { 1 } else { 0 },
        if res.partial { 1 } else { 0 },
        res.total
    ));
    if res.has_more {
        out.push_str("TRUNC\t1\n");
    }
    for e in &res.entries {
        if let Some(dname) = e.strip_suffix('/') {
            out.push_str(&format!("d\t{}\n", dname));
        } else {
            out.push_str(&format!("f\t{}\n", e));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn detect_project_favicon(folder: &str, app_home: &Path) -> String {
        super::detect_project_favicon(folder, app_home).unwrap()
    }

    #[test]
    fn fs_dirs_files_and_repos_work() {
        let dir = TempDir::new().unwrap();
        let repo = dir.path().join("alpha");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::write(repo.join(".git/HEAD"), "ref: refs/heads/feat/v1\n").unwrap();
        fs::write(repo.join("README.md"), "# hi").unwrap();
        let sub = dir.path().join("beta");
        fs::create_dir_all(&sub).unwrap();

        let dres = list_dirs(&dir.path().to_string_lossy(), false, 0, 50, "");
        assert!(dres.error.is_none());
        assert_eq!(dres.dirs.len(), 2);
        assert!(dres.dirs[0].is_git);

        let fres = list_files(&repo.to_string_lossy(), 0, 50, "");
        assert!(fres.error.is_none());
        assert_eq!(fres.entries, vec!["README.md".to_string()]);

        let spec = format!("2:{}", dir.path().to_string_lossy());
        let repos = discover_repos(20, &[spec]);
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].name, "alpha");
        assert_eq!(repos[0].branch, "feat/v1");
    }

    #[test]
    fn discover_repos_skips_desktop_documents_unless_explicit_and_tracks_warnings() {
        let dir = TempDir::new().unwrap();
        let desktop_repo = dir.path().join("Desktop").join("desk-repo");
        let docs_repo = dir.path().join("Documents").join("docs-repo");
        let proj_repo = dir.path().join("projects").join("proj-repo");
        fs::create_dir_all(desktop_repo.join(".git")).unwrap();
        fs::create_dir_all(docs_repo.join(".git")).unwrap();
        fs::create_dir_all(proj_repo.join(".git")).unwrap();

        assert!(is_ignored_repo_dir_name("Desktop"));
        assert!(is_ignored_repo_dir_name("Documents"));

        let (repos, warnings) = discover_repos_with_warnings(
            20,
            &[
                format!("2:{}", dir.path().join("projects").to_string_lossy()),
                format!("1:{}", dir.path().to_string_lossy()),
            ],
        );
        assert!(warnings.is_empty());
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].name, "proj-repo");

        // Explicit Desktop root spec still discovers repos inside Desktop
        let (explicit_desk, _) = discover_repos_with_warnings(
            20,
            &[format!(
                "2:{}",
                dir.path().join("Desktop").to_string_lossy()
            )],
        );
        assert_eq!(explicit_desk.len(), 1);
        assert_eq!(explicit_desk[0].name, "desk-repo");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked = dir.path().join("locked-root");
            fs::create_dir_all(&locked).unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            let can_still_read = fs::read_dir(&locked).is_ok();
            if !can_still_read {
                let (locked_repos, locked_warnings) =
                    discover_repos_with_warnings(20, &[format!("1:{}", locked.to_string_lossy())]);
                assert!(locked_repos.is_empty());
                assert_eq!(locked_warnings.len(), 1);
            }
            let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o755));
        }
    }

    #[test]
    fn discover_repos_with_settings_skips_custom_worktree_and_scratch_bases() {
        let dir = TempDir::new().unwrap();
        let projects_root = dir.path().join("projects");
        let real_repo = projects_root.join("real-repo");
        let wt_base = dir.path().join("custom-worktrees");
        let wt_repo = wt_base.join("real-repo").join("wt-1");
        let scratch_base = dir.path().join("custom-scratch");
        let scratch_repo = scratch_base.join("tmp-repo");
        fs::create_dir_all(real_repo.join(".git")).unwrap();
        fs::create_dir_all(wt_repo.join(".git")).unwrap();
        fs::create_dir_all(scratch_repo.join(".git")).unwrap();

        let mut settings = serde_json::Map::new();
        settings.insert(
            "worktreeBaseDir".into(),
            json!(wt_base.to_string_lossy().into_owned()),
        );
        settings.insert(
            "scratchBaseDir".into(),
            json!(scratch_base.to_string_lossy().into_owned()),
        );

        let (repos, warnings) = discover_repos_with_settings(
            20,
            &[
                format!("3:{}", dir.path().to_string_lossy()),
                format!("2:{}", wt_base.to_string_lossy()),
                format!("2:{}", scratch_base.to_string_lossy()),
            ],
            &settings,
        );
        assert!(warnings.is_empty());
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].name, "real-repo");
    }

    #[tokio::test]
    async fn git_diff_async_matches_sync_across_nongit_unborn_and_committed_repos() {
        let dir = TempDir::new().unwrap();
        let non_git = dir.path().join("plain");
        fs::create_dir_all(&non_git).unwrap();
        let s_plain = git_diff_for_dir(&non_git.to_string_lossy());
        let a_plain = git_diff_for_dir_async(&non_git.to_string_lossy()).await;
        assert_eq!(a_plain, s_plain);

        // Unborn repo with staged change
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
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
        fs::write(repo.join("a.txt"), "hello\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "a.txt"])
            .current_dir(&repo)
            .output()
            .unwrap();

        let s_unborn = git_diff_for_dir(&repo.to_string_lossy());
        let a_unborn = git_diff_for_dir_async(&repo.to_string_lossy()).await;
        assert_eq!(a_unborn, s_unborn);
        assert!(!a_unborn["diffLines"].as_array().unwrap().is_empty());

        // Committed repo with unstaged modification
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
        fs::write(repo.join("a.txt"), "hello\nworld\n").unwrap();

        let s_mod = git_diff_for_dir(&repo.to_string_lossy());
        let a_mod = git_diff_for_dir_async(&repo.to_string_lossy()).await;
        assert_eq!(a_mod, s_mod);
        assert!(!a_mod["diffLines"].as_array().unwrap().is_empty());
        assert_eq!(a_mod["truncated"], json!(false));
        assert!(a_mod["error"].is_null());

        fs::create_dir(repo.join("nested")).unwrap();
        for (key, value) in [
            ("diff.noprefix", "true"),
            ("status.relativePaths", "false"),
            ("diff.relative", "true"),
        ] {
            assert!(
                std::process::Command::new("git")
                    .args(["config", key, value])
                    .current_dir(&repo)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let nested = repo.join("nested");
        let diff = git_diff_for_dir_async(&nested.to_string_lossy()).await;
        assert_eq!(diff, git_diff_for_dir(&nested.to_string_lossy()));
        assert_eq!(diff["repoPrefix"], "nested/");
        assert_eq!(diff["statusLines"][0], " M ../a.txt");
        assert_eq!(diff["diffLines"][0]["text"], "diff --git a/a.txt b/a.txt");
    }

    #[test]
    fn read_file_text_handles_text_truncation_binary_and_dirs() {
        let dir = TempDir::new().unwrap();
        let dir_res = read_file_text(&dir.path().to_string_lossy(), 4096);
        assert_eq!(dir_res["ok"], json!(false));

        let txt_path = dir.path().join("hello.txt");
        fs::write(&txt_path, "hello\nworld\n").unwrap();
        let ok_res = read_file_text(&txt_path.to_string_lossy(), 4096);
        assert_eq!(ok_res["ok"], json!(true));
        assert_eq!(ok_res["binary"], json!(false));
        assert_eq!(ok_res["truncated"], json!(false));
        assert_eq!(ok_res["text"], json!("hello\nworld\n"));

        let big_path = dir.path().join("big.txt");
        fs::write(&big_path, "a".repeat(2048)).unwrap();
        let trunc_res = read_file_text(&big_path.to_string_lossy(), 1024);
        assert_eq!(trunc_res["ok"], json!(true));
        assert_eq!(trunc_res["truncated"], json!(true));
        assert_eq!(trunc_res["text"].as_str().unwrap().len(), 1024);

        // Multi-byte UTF-8 boundary truncation trims at most 3 trailing bytes in O(1)
        let utf8_path = dir.path().join("utf8.txt");
        let mut utf8_bytes = vec![b'a'; 1023];
        utf8_bytes.extend_from_slice("한글".as_bytes());
        fs::write(&utf8_path, &utf8_bytes).unwrap();
        let utf8_res = read_file_text(&utf8_path.to_string_lossy(), 1024);
        assert_eq!(utf8_res["ok"], json!(true));
        assert_eq!(utf8_res["binary"], json!(false));
        assert_eq!(utf8_res["truncated"], json!(true));
        assert_eq!(utf8_res["text"].as_str().unwrap().len(), 1023);

        // Binary file with leading invalid UTF-8 bytes + late NUL byte finishes cleanly
        let bin_path = dir.path().join("bin.dat");
        let mut bin_bytes = vec![0xFFu8; 1023];
        bin_bytes.push(0);
        bin_bytes.extend_from_slice(b"tail");
        fs::write(&bin_path, &bin_bytes).unwrap();
        let bin_res = read_file_text(&bin_path.to_string_lossy(), 1024);
        assert_eq!(bin_res["ok"], json!(true));
        assert_eq!(bin_res["binary"], json!(true));
        assert!(bin_res["text"].is_null());
    }

    #[test]
    fn prepare_thread_workspace_fails_closed_on_bad_worktree_or_branch() {
        let dir = TempDir::new().unwrap();
        let plain = dir.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        let settings = serde_json::Map::new();

        // Worktree requested on non-git folder must fail closed with ok: false
        let non_git = prepare_thread_workspace(
            &plain.to_string_lossy(),
            Some("worktree"),
            Some("feat/test"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            dir.path(),
        );
        assert_eq!(non_git["ok"], json!(false));

        // Invalid branch name (option injection `-rf`) must fail closed
        let bad_branch = prepare_thread_workspace(
            &plain.to_string_lossy(),
            Some("worktree"),
            Some("-rf"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            dir.path(),
        );
        assert_eq!(bad_branch["ok"], json!(false));

        // Nonexistent folder for list_dirs returns explicit Not a directory error
        let missing_dir = dir.path().join("does-not-exist");
        let missing_res = list_dirs(&missing_dir.to_string_lossy(), false, 0, 50, "");
        assert!(
            missing_res
                .error
                .as_deref()
                .unwrap_or("")
                .starts_with("Not a directory:")
        );
    }

    fn git_sync(dir: &Path, args: &[&str]) {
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

    #[test]
    fn linked_worktree_parent_existing_branch_checked_out_conflict_and_multi_remote_list_branches()
    {
        let tmp = TempDir::new().unwrap();
        let origin_bare = tmp.path().join("origin.git");
        let upstream_bare = tmp.path().join("upstream.git");
        let repo = tmp.path().join("app-main");
        fs::create_dir_all(&origin_bare).unwrap();
        fs::create_dir_all(&upstream_bare).unwrap();
        fs::create_dir_all(&repo).unwrap();
        git_sync(&origin_bare, &["init", "--bare"]);
        git_sync(&upstream_bare, &["init", "--bare"]);

        git_sync(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "1\n").unwrap();
        git_sync(&repo, &["add", "a.txt"]);
        git_sync(&repo, &["commit", "-m", "init"]);
        git_sync(&repo, &["branch", "local-only"]);
        git_sync(&repo, &["branch", "remote-feature"]);
        git_sync(
            &repo,
            &["remote", "add", "origin", origin_bare.to_str().unwrap()],
        );
        git_sync(
            &repo,
            &["remote", "add", "upstream", upstream_bare.to_str().unwrap()],
        );
        git_sync(&repo, &["push", "origin", "main", "remote-feature"]);
        git_sync(&repo, &["push", "upstream", "main"]);
        git_sync(&repo, &["branch", "-D", "remote-feature"]);
        git_sync(&repo, &["fetch", "--all"]);

        let mut settings = serde_json::Map::new();
        settings.insert(
            "worktreeBaseDir".into(),
            json!(tmp.path().join("wt-root").to_string_lossy()),
        );

        // 1. list_branches distinguishes multi-remote refs cleanly
        let br_list = list_branches(&repo.to_string_lossy());
        assert_eq!(br_list["ok"], json!(true));
        assert_eq!(br_list["isGit"], json!(true));
        let names: Vec<&str> = br_list["branches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|b| b.get("name").and_then(|v| v.as_str()))
            .collect();
        assert!(names.contains(&"main"));
        assert!(names.contains(&"local-only"));
        assert!(names.contains(&"origin/remote-feature"));
        assert!(names.contains(&"upstream/main"));

        // 2. Checked-out branch (`main`) returns clear error
        let clash = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("main"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(clash["ok"], json!(false));
        assert!(
            clash["error"]
                .as_str()
                .unwrap_or("")
                .contains("already checked out")
        );

        // 3. Existing local branch attaches without `-b`
        let attached = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("local-only"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(attached["ok"], json!(true));
        let wt_local_folder = attached["folder"].as_str().unwrap().to_string();
        assert_eq!(
            attached["baseProjectFolder"].as_str().unwrap(),
            clean_display_path(&canonical_path(&repo))
        );

        // 4. Creating worktree from inside linked worktree resolves main repo root (`baseProjectFolder` = `app-main`)
        let from_wt = prepare_thread_workspace(
            &wt_local_folder,
            Some("worktree"),
            Some("origin/remote-feature"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(from_wt["ok"], json!(true));
        assert_eq!(
            from_wt["baseProjectFolder"].as_str().unwrap(),
            clean_display_path(&canonical_path(&repo))
        );
        let tracked_wt = PathBuf::from(from_wt["folder"].as_str().unwrap());
        let br_head = run_git_blocking(
            Some(&tracked_wt),
            &["branch", "--show-current"],
            Duration::from_secs(4),
        )
        .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&br_head.stdout).trim(),
            "remote-feature"
        );

        // 5. Upstream default is prioritized over origin, new branches use --no-track, and linked worktrees exclude main checkout
        assert_eq!(br_list["defaultBranch"], json!("upstream/main"));
        assert_eq!(br_list["upstreamDefault"], json!("upstream/main"));
        assert!(
            br_list["worktrees"].as_array().unwrap().is_empty(),
            "fresh repo with 0 linked worktrees must not list main checkout in worktrees"
        );
        let br_list_after_wt = list_branches(&repo.to_string_lossy());
        assert!(
            !br_list_after_wt["worktrees"].as_array().unwrap().is_empty(),
            "linked worktrees appear once created, excluding main checkout"
        );
        assert!(
            br_list_after_wt["worktrees"]
                .as_array()
                .unwrap()
                .iter()
                .all(|w| w["path"].as_str()
                    != Some(clean_display_path(&canonical_path(&repo)).as_str())),
            "main repo checkout must stay excluded from linked worktrees"
        );

        let wt_default = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("feat/from-upstream-default"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(wt_default["ok"], json!(true));
        let track_cfg = run_git_blocking(
            Some(&repo),
            &[
                "config",
                "--get",
                "branch.feat/from-upstream-default.remote",
            ],
            Duration::from_secs(3),
        );
        assert!(track_cfg.is_err(), "new branch must use --no-track");

        let wt_explicit_base = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("feat/from-origin-feat"),
            Some("origin/remote-feature"),
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(wt_explicit_base["ok"], json!(true));

        let wt_bad_base = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("feat/should-fail"),
            Some("origin/does-not-exist"),
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(wt_bad_base["ok"], json!(false));

        let fetch_res = git_fetch_prune(&repo.to_string_lossy());
        assert_eq!(fetch_res["ok"], json!(true));
    }

    #[test]
    fn normalize_repo_remote_parses_github_and_gitlab_nested_groups() {
        assert_eq!(
            normalize_repo_remote("git@github.com:AcMe-Org/acme-api.git"),
            Some((
                "github.com/acme-org/acme-api".into(),
                "github".into(),
                "AcMe-Org/acme-api".into(),
                "https://github.com/AcMe-Org/acme-api".into()
            ))
        );
        assert_eq!(
            normalize_repo_remote("https://gitlab.example.dev/team/sub/infra-tools.git"),
            Some((
                "gitlab.example.dev/team/sub/infra-tools".into(),
                "gitlab".into(),
                "team/sub/infra-tools".into(),
                "https://gitlab.example.dev/team/sub/infra-tools".into()
            ))
        );
        assert_eq!(
            normalize_repo_remote("ssh://git@github.com:22/owner/repo.git"),
            Some((
                "github.com/owner/repo".into(),
                "github".into(),
                "owner/repo".into(),
                "https://github.com/owner/repo".into()
            ))
        );
        assert_eq!(
            normalize_repo_remote("https://user:secret@github.com/Owner/Repo.git?token=1#frag"),
            Some((
                "github.com/owner/repo".into(),
                "github".into(),
                "Owner/Repo".into(),
                "https://github.com/Owner/Repo".into()
            ))
        );
        assert_eq!(
            normalize_repo_remote("https://git.corp.local:8443/Team/Repo.git"),
            Some((
                "git.corp.local:8443/Team/Repo".into(),
                "other".into(),
                "Team/Repo".into(),
                "https://git.corp.local:8443/Team/Repo".into()
            ))
        );
    }

    #[test]
    fn fork_upstream_fallback_and_ambiguous_ref_and_linked_head() {
        let tmp = tempfile::tempdir().unwrap();
        let origin_bare = tmp.path().join("origin.git");
        let upstream_bare = tmp.path().join("upstream.git");
        let seed_orig = tmp.path().join("seed_orig");
        let seed_up = tmp.path().join("seed_up");
        let repo = tmp.path().join("fork_repo");

        let git = |cwd: &Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(cwd)
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };

        git(
            tmp.path(),
            &[
                "init",
                "--bare",
                "--initial-branch=main",
                origin_bare.to_str().unwrap(),
            ],
        );
        git(
            tmp.path(),
            &[
                "init",
                "--bare",
                "--initial-branch=main",
                upstream_bare.to_str().unwrap(),
            ],
        );

        git(
            tmp.path(),
            &[
                "clone",
                origin_bare.to_str().unwrap(),
                seed_orig.to_str().unwrap(),
            ],
        );
        git(&seed_orig, &["config", "user.email", "t@example.com"]);
        git(&seed_orig, &["config", "user.name", "T"]);
        fs::write(seed_orig.join("f.txt"), "orig\n").unwrap();
        git(&seed_orig, &["add", "."]);
        git(&seed_orig, &["commit", "-m", "orig"]);
        git(&seed_orig, &["push", "-u", "origin", "main"]);

        git(
            tmp.path(),
            &[
                "clone",
                upstream_bare.to_str().unwrap(),
                seed_up.to_str().unwrap(),
            ],
        );
        git(&seed_up, &["config", "user.email", "t@example.com"]);
        git(&seed_up, &["config", "user.name", "T"]);
        fs::write(seed_up.join("f.txt"), "upstream-v2\n").unwrap();
        git(&seed_up, &["add", "."]);
        git(&seed_up, &["commit", "-m", "upstream"]);
        git(&seed_up, &["push", "-u", "origin", "main"]);

        // Clone origin (sets origin/HEAD) then add + fetch upstream WITHOUT upstream/HEAD
        git(
            tmp.path(),
            &[
                "clone",
                origin_bare.to_str().unwrap(),
                repo.to_str().unwrap(),
            ],
        );
        git(&repo, &["config", "user.email", "t@example.com"]);
        git(&repo, &["config", "user.name", "T"]);
        git(
            &repo,
            &["remote", "add", "upstream", upstream_bare.to_str().unwrap()],
        );
        git(&repo, &["fetch", "upstream"]);

        // Create ambiguous local branch literally named "upstream/main"
        git(&repo, &["branch", "upstream/main", "origin/main"]);

        assert_eq!(
            resolve_upstream_default_ref(&repo),
            Some(("refs/remotes/upstream/main".into(), "upstream/main".into())),
            "upstream/main fallback must beat origin/HEAD"
        );

        let settings_val = json!({ "worktreeBaseDir": tmp.path().join("wts").to_string_lossy() });
        let settings = settings_val.as_object().unwrap();
        let wt_res = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("feat/ambig-safe"),
            Some("refs/remotes/upstream/main"),
            false,
            None,
            None,
            None,
            settings,
            tmp.path(),
        );
        assert_eq!(wt_res["ok"], json!(true), "{}", wt_res);
        let wt_dir = PathBuf::from(wt_res["folder"].as_str().unwrap());
        assert_eq!(
            fs::read_to_string(wt_dir.join("f.txt")).unwrap().trim(),
            "upstream-v2"
        );

        // Advance linked worktree and branch from HEAD inside that linked worktree -> must use linked HEAD, not main repo HEAD
        fs::write(wt_dir.join("linked.txt"), "from-wt\n").unwrap();
        git(&wt_dir, &["add", "."]);
        git(&wt_dir, &["commit", "-m", "wt commit"]);

        let from_wt_head = prepare_thread_workspace(
            &wt_dir.to_string_lossy(),
            Some("worktree"),
            Some("feat/from-linked-head"),
            Some("HEAD"),
            false,
            None,
            None,
            None,
            settings,
            tmp.path(),
        );
        assert_eq!(from_wt_head["ok"], json!(true), "{}", from_wt_head);
        let wt2_dir = PathBuf::from(from_wt_head["folder"].as_str().unwrap());
        assert!(
            wt2_dir.join("linked.txt").is_file(),
            "HEAD from linked worktree must capture linked commit"
        );
    }

    #[test]
    fn prepare_thread_enforces_explicit_branch_namespaces() {
        let tmp = TempDir::new().unwrap();
        let origin_bare = tmp.path().join("origin.git");
        let repo = tmp.path().join("app-main");
        fs::create_dir_all(&origin_bare).unwrap();
        fs::create_dir_all(&repo).unwrap();
        git_sync(&origin_bare, &["init", "--bare"]);

        git_sync(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "1\n").unwrap();
        git_sync(&repo, &["add", "a.txt"]);
        git_sync(&repo, &["commit", "-m", "init"]);
        git_sync(&repo, &["branch", "topic"]);
        git_sync(
            &repo,
            &["remote", "add", "origin", origin_bare.to_str().unwrap()],
        );
        git_sync(&repo, &["push", "origin", "topic"]);

        let mut settings = serde_json::Map::new();
        settings.insert(
            "worktreeBaseDir".to_string(),
            json!(tmp.path().join("wt-ns")),
        );

        // 1. Missing explicit remote ref fails cleanly instead of creating a local `<remote>/<branch>`.
        let missing_remote = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("refs/remotes/origin/missing"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(missing_remote["ok"], json!(false));
        assert!(
            missing_remote["error"]
                .as_str()
                .unwrap_or("")
                .contains("does not exist")
        );
        let local_refs_out = run_git_blocking(
            Some(&repo),
            &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
            Duration::from_secs(4),
        )
        .unwrap();
        assert!(
            !String::from_utf8_lossy(&local_refs_out.stdout)
                .lines()
                .any(|l| l.trim() == "origin/missing"),
            "pruned/missing refs/remotes/... must not create local origin/missing"
        );

        // 2. Explicit `refs/heads/origin/topic` creates local `origin/topic` without falling back to `refs/remotes/origin/topic`.
        let explicit_local = prepare_thread_workspace(
            &repo.to_string_lossy(),
            Some("worktree"),
            Some("refs/heads/origin/topic"),
            None,
            false,
            None,
            None,
            None,
            &settings,
            tmp.path(),
        );
        assert_eq!(explicit_local["ok"], json!(true));
        let explicit_wt = PathBuf::from(explicit_local["folder"].as_str().unwrap());
        let br_head = run_git_blocking(
            Some(&explicit_wt),
            &["branch", "--show-current"],
            Duration::from_secs(4),
        )
        .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&br_head.stdout).trim(),
            "origin/topic"
        );
    }

    #[test]
    fn ssh_github_443_detached_worktree_and_discovery_repo_identity() {
        let ssh443 =
            normalize_repo_remote("ssh://git@ssh.github.com:443/Acme/Web-App.git").unwrap();
        assert_eq!(ssh443.0, "github.com/acme/web-app");
        assert_eq!(ssh443.1, "github");

        let tmp = TempDir::new().unwrap();
        let parent = tmp.path().join("scan");
        let repo = parent.join("app");
        fs::create_dir_all(&repo).unwrap();
        git_sync(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "1\n").unwrap();
        git_sync(&repo, &["add", "."]);
        git_sync(&repo, &["commit", "-m", "init"]);
        git_sync(
            &repo,
            &["remote", "add", "origin", "https://github.com/Acme/App.git"],
        );

        let items = discover_repos(10, &[parent.to_string_lossy().into_owned()]);
        assert_eq!(items.len(), 1);
        assert_eq!(
            items[0].repo_identity.as_deref(),
            Some("github.com/acme/app")
        );
        assert_eq!(items[0].remote_slug.as_deref(), Some("Acme/App"));

        let det_wt = tmp.path().join("det-wt");
        git_sync(
            &repo,
            &[
                "worktree",
                "add",
                "--detach",
                det_wt.to_str().unwrap(),
                "HEAD",
            ],
        );
        let br = list_branches(&repo.to_string_lossy());
        let wts = br["worktrees"].as_array().unwrap();
        assert_eq!(wts.len(), 1);
        assert_eq!(wts[0]["detached"], json!(true));
        assert_eq!(wts[0]["branch"], Value::Null);
    }

    #[test]
    fn favicon_aspect_ratio_manifest_and_traversal_safety() {
        let tmp = TempDir::new().unwrap();
        let app_home = tmp.path().join("app-home");
        let repo = tmp.path().join("repo");
        fs::create_dir_all(repo.join("public/icons")).unwrap();

        // Wide 4:1 wordmark logo.svg must be rejected even though it is an SVG
        fs::write(
            repo.join("logo.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 60"><rect width="240" height="60"/></svg>"#,
        )
        .unwrap();
        // Square manifest-referenced SVG must be picked
        fs::write(
            repo.join("public/icons/brand.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14"/></svg>"#,
        )
        .unwrap();
        fs::write(
            repo.join("public/manifest.json"),
            r#"{"icons":[{"src":"/icons/brand.svg"}]}"#,
        )
        .unwrap();

        let fav_rel = detect_project_favicon(&repo.to_string_lossy(), &app_home);
        assert!(fav_rel.starts_with("keep-favicons/") && fav_rel.ends_with(".svg"));

        let (fname, hex_data) = read_cached_favicon_hex(&app_home, &fav_rel).unwrap();
        assert!(fname.ends_with(".svg"));
        assert!(
            String::from_utf8(hex::decode(&hex_data).unwrap())
                .unwrap()
                .contains("viewBox=\"0 0 32 32\"")
        );

        // Wide PNG (320x80) rejected, square PNG (32x32) accepted
        let make_png = |w: u32, h: u32| -> Vec<u8> {
            let mut buf = Vec::from(&b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"[..]);
            buf.extend_from_slice(&w.to_be_bytes());
            buf.extend_from_slice(&h.to_be_bytes());
            buf.extend_from_slice(&[8, 6, 0, 0, 0]);
            buf
        };
        assert!(!is_square_like_favicon(&make_png(320, 80), "png"));
        assert!(is_square_like_favicon(&make_png(32, 32), "png"));

        // Path traversal and bad extension must be refused
        assert!(read_cached_favicon_hex(&app_home, "keep-favicons/../secret.svg").is_err());
        assert!(read_cached_favicon_hex(&app_home, "../etc/passwd").is_err());
        assert!(read_cached_favicon_hex(&app_home, "keep-favicons/bad.txt").is_err());

        // Double-slash manifest icon src ("//...") and symlinks escaping repo root must never be read
        let outside_svg = tmp.path().join("outside-secret.svg");
        fs::write(
            &outside_svg,
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32"/></svg>"#,
        )
        .unwrap();
        let sym_repo = tmp.path().join("sym-repo");
        fs::create_dir_all(&sym_repo).unwrap();
        fs::write(
            sym_repo.join("manifest.json"),
            r#"{"icons":[{"src":"//etc/evil.png"},{"src":"favicon.svg"}]}"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_svg, sym_repo.join("favicon.svg")).unwrap();
            assert_eq!(
                detect_project_favicon(&sym_repo.to_string_lossy(), &app_home),
                ""
            );
        }
        assert!(
            manifest_favicon_candidates(&sym_repo, &[], &ReadErrors::default())
                .iter()
                .all(|c| !c.starts_with('/') && !c.contains("etc/evil.png") || c == "etc/evil.png")
        );
        assert!(
            !manifest_favicon_candidates(&sym_repo, &[], &ReadErrors::default())
                .iter()
                .any(|c| Path::new(c).is_absolute())
        );
    }

    #[test]
    fn expanded_favicon_tiers_reject_traps_and_lfs_stubs() {
        let tmp = TempDir::new().unwrap();
        let app_home = tmp.path().join("app-home");

        let make_png = |w: u32, h: u32| -> Vec<u8> {
            let mut buf = Vec::from(&b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"[..]);
            buf.extend_from_slice(&w.to_be_bytes());
            buf.extend_from_slice(&h.to_be_bytes());
            buf.extend_from_slice(&[8, 6, 0, 0, 0]);
            buf
        };

        // 1. Tauri config detection (Tier 1A)
        let tauri_repo = tmp.path().join("tauri-app");
        fs::create_dir_all(tauri_repo.join("desktop/src-tauri/icons")).unwrap();
        fs::write(
            tauri_repo.join("desktop/src-tauri/tauri.conf.json"),
            r#"{"bundle":{"icon":["icons/icon.icns","icons/icon.png"]}}"#,
        )
        .unwrap();
        fs::write(
            tauri_repo.join("desktop/src-tauri/icons/icon.png"),
            make_png(128, 128),
        )
        .unwrap();
        let fav = detect_project_favicon(&tauri_repo.to_string_lossy(), &app_home);
        assert!(fav.starts_with("keep-favicons/") && fav.ends_with(".png"));

        // 2. HTML <link rel="icon"> + inline data URI (Tier 1B) & monorepo site/public (Tier 2)
        let html_repo = tmp.path().join("web-app");
        fs::create_dir_all(html_repo.join("apps/app/public")).unwrap();
        fs::write(
            html_repo.join("apps/app/index.html"),
            r#"<html><head><link rel="icon" href="/brand-mark.svg"/></head><body></body></html>"#,
        )
        .unwrap();
        fs::write(
            html_repo.join("apps/app/public/brand-mark.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>"#,
        )
        .unwrap();
        let fav_html = detect_project_favicon(&html_repo.to_string_lossy(), &app_home);
        assert!(fav_html.starts_with("keep-favicons/") && fav_html.ends_with(".svg"));

        let inline_repo = tmp.path().join("inline-svg-app");
        fs::create_dir_all(&inline_repo).unwrap();
        fs::write(
            inline_repo.join("index.html"),
            r#"<html><head><link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns%3D%27http://www.w3.org/2000/svg%27%20viewBox%3D%270%200%2016%2016%27%3E%3Ccircle%20cx%3D%278%27%20cy%3D%278%27%20r%3D%276%27/%3E%3C/svg%3E"></head></html>"#,
        )
        .unwrap();
        let fav_inline = detect_project_favicon(&inline_repo.to_string_lossy(), &app_home);
        assert!(fav_inline.starts_with("keep-favicons/") && fav_inline.ends_with(".svg"));

        // 3. Diagram & services false-positive traps MUST return empty
        let trap_diagram = tmp.path().join("infra-trap");
        fs::create_dir_all(trap_diagram.join("docs/diagram/assets")).unwrap();
        fs::write(
            trap_diagram.join("docs/diagram/assets/cloudflare-icon.png"),
            make_png(256, 256),
        )
        .unwrap();
        assert_eq!(
            detect_project_favicon(&trap_diagram.to_string_lossy(), &app_home),
            ""
        );

        let trap_services = tmp.path().join("tf-trap");
        fs::create_dir_all(trap_services.join("services/staging")).unwrap();
        fs::write(
            trap_services.join("services/staging/icon.png"),
            make_png(192, 192),
        )
        .unwrap();
        assert_eq!(
            detect_project_favicon(&trap_services.to_string_lossy(), &app_home),
            ""
        );

        // 4. Git LFS pointer stubs skipped in favor of real SVG in branding/
        let lfs_repo = tmp.path().join("lfs-brand-repo");
        fs::create_dir_all(lfs_repo.join("website")).unwrap();
        fs::create_dir_all(lfs_repo.join("branding/logo")).unwrap();
        fs::write(
            lfs_repo.join("website/favicon.png"),
            "version https://git-lfs.github.com/spec/v1\noid sha256:0000\nsize 100\n",
        )
        .unwrap();
        fs::write(
            lfs_repo.join("branding/logo/lfs-brand-repo-icon.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64"/></svg>"#,
        )
        .unwrap();
        let fav_lfs = detect_project_favicon(&lfs_repo.to_string_lossy(), &app_home);
        assert!(fav_lfs.starts_with("keep-favicons/") && fav_lfs.ends_with(".svg"));

        // 5. Multi-byte UTF-8 after '%' never panics in decode_percent_uri_bytes
        assert_eq!(
            decode_percent_uri_bytes("100%✓%aé%3C"),
            b"100%\xe2\x9c\x93%a\xc3\xa9<".to_vec()
        );

        // 6. External symlink index.html inline data URI is blocked
        #[cfg(unix)]
        {
            let ext_html = tmp.path().join("external-index.html");
            fs::write(
                &ext_html,
                r#"<html><head><link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns%3D%27http://www.w3.org/2000/svg%27%20viewBox%3D%270%200%2016%2016%27%3E%3Ccircle%20cx%3D%278%27%20cy%3D%278%27%20r%3D%276%27/%3E%3C/svg%3E"></head></html>"#,
            )
            .unwrap();
            let sym_repo = tmp.path().join("sym-html-repo");
            fs::create_dir_all(&sym_repo).unwrap();
            std::os::unix::fs::symlink(&ext_html, sym_repo.join("index.html")).unwrap();
            assert_eq!(
                detect_project_favicon(&sym_repo.to_string_lossy(), &app_home),
                ""
            );
        }

        // 7. Oversized favicon > 512 KiB is rejected cleanly
        let big_repo = tmp.path().join("oversized-repo");
        fs::create_dir_all(&big_repo).unwrap();
        let mut oversized_png = make_png(64, 64);
        oversized_png.resize(MAX_FAVICON_BYTES + 128, 0);
        fs::write(big_repo.join("favicon.png"), &oversized_png).unwrap();
        assert_eq!(
            detect_project_favicon(&big_repo.to_string_lossy(), &app_home),
            ""
        );

        // 8. PNG-in-ICO extracted; BMP-in-ICO rejected cleanly
        let png_bytes = make_png(32, 32);
        let mut png_ico = vec![0, 0, 1, 0, 1, 0];
        let entry_offset = 22u32;
        png_ico.extend_from_slice(&[32, 32, 0, 0, 1, 0, 32, 0]);
        png_ico.extend_from_slice(&(png_bytes.len() as u32).to_le_bytes());
        png_ico.extend_from_slice(&entry_offset.to_le_bytes());
        png_ico.extend_from_slice(&png_bytes);
        assert!(extract_largest_png_from_ico(&png_ico).is_some());

        let mut bmp_ico = vec![0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0];
        bmp_ico.extend_from_slice(&40u32.to_le_bytes());
        bmp_ico.extend_from_slice(&22u32.to_le_bytes());
        bmp_ico.extend_from_slice(&[0u8; 40]);
        assert!(extract_largest_png_from_ico(&bmp_ico).is_none());
    }

    #[test]
    fn list_dirs_prefetch_children_fallback_and_skip_probe_guard() {
        let dir = TempDir::new().unwrap();
        let root_canon = fs::canonicalize(dir.path()).unwrap();
        let alpha = root_canon.join("alpha");
        let beta = root_canon.join("beta");
        fs::create_dir_all(alpha.join("sub_a")).unwrap();
        fs::create_dir_all(alpha.join("sub_b/.git")).unwrap();
        fs::create_dir_all(beta.join("sub_c")).unwrap();

        let res = list_dirs_with_options(
            &root_canon.to_string_lossy(),
            false,
            0,
            50,
            "",
            ListDirsOptions {
                prefetch_children: true,
                fallback_to_home: false,
            },
        );
        assert!(res.error.is_none());
        let pref = res.prefetched.expect("expected prefetched child map");
        let alpha_key = clean_display_path(&alpha);
        let beta_key = clean_display_path(&beta);
        let alpha_res = pref.get(&alpha_key).expect("alpha prefetched");
        assert!(alpha_res.prefetched.is_none());
        assert_eq!(alpha_res.dirs.len(), 2);
        assert_eq!(alpha_res.dirs[0].name, "sub_a");
        assert!(!alpha_res.dirs[0].is_git);
        assert_eq!(alpha_res.dirs[1].name, "sub_b");
        assert!(alpha_res.dirs[1].is_git);
        let beta_res = pref.get(&beta_key).expect("beta prefetched");
        assert_eq!(beta_res.dirs.len(), 1);
        assert_eq!(beta_res.dirs[0].name, "sub_c");

        // offset > 0 or non-empty query skips lookahead prefetch
        let paged = list_dirs_with_options(
            &root_canon.to_string_lossy(),
            false,
            1,
            50,
            "",
            ListDirsOptions {
                prefetch_children: true,
                fallback_to_home: false,
            },
        );
        assert!(paged.prefetched.is_none());

        let filtered = list_dirs_with_options(
            &root_canon.to_string_lossy(),
            false,
            0,
            50,
            "alp",
            ListDirsOptions {
                prefetch_children: true,
                fallback_to_home: false,
            },
        );
        assert!(filtered.prefetched.is_none());

        // fallback_to_home resolves missing path in 1 call
        let missing = root_canon.join("does-not-exist-xyz");
        let fb = list_dirs_with_options(
            &missing.to_string_lossy(),
            false,
            0,
            50,
            "",
            ListDirsOptions {
                prefetch_children: false,
                fallback_to_home: true,
            },
        );
        assert!(
            fb.error.is_none(),
            "expected home fallback, got {:?}",
            fb.error
        );
        assert_eq!(
            fb.cwd,
            clean_display_path(&fs::canonicalize(home_dir()).unwrap_or_else(|_| home_dir()))
        );

        // Virtual/autofs probe guard applies only directly under '/'
        assert!(should_skip_probe_dir(Path::new("/"), "dev"));
        assert!(should_skip_probe_dir(Path::new("/"), "System"));
        assert!(!should_skip_probe_dir(Path::new("/"), "data"));
        assert!(!should_skip_probe_dir(Path::new("/data"), "dev"));
    }
}
