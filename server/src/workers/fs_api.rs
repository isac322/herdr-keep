use crate::config::home_dir;
use crate::domain::path::{canonical_path, clean_display_path, expand_tilde_nonempty};
use crate::workers::git_cmd::{
    generate_safe_worktree_leaf, run_git_async, run_git_blocking, validate_git_branch_name,
    GitError,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::env;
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

pub fn list_dirs(
    raw_path: &str,
    show_hidden: bool,
    offset: usize,
    limit: usize,
    query: &str,
) -> DirsResult {
    let span = tracing::info_span!(
        "worker.fs.list_dirs",
        scanned = tracing::field::Empty,
        total = tracing::field::Empty,
        partial = tracing::field::Empty
    );
    let _g = span.enter();
    let eff_lim = limit.clamp(1, 1000);
    let q_lower = query.trim().to_lowercase();
    let expanded = expand_tilde_nonempty(raw_path).unwrap_or_else(home_dir);

    if !expanded.is_dir() {
        return DirsResult {
            cwd: clean_display_path(&expanded),
            is_git: false,
            dirs: Vec::new(),
            total: 0,
            has_more: false,
            truncated: false,
            partial: false,
            error: Some(format!("Not a directory: {}", expanded.display())),
        };
    }

    let real = match fs::canonicalize(&expanded) {
        Ok(r) => r,
        Err(err) => {
            return DirsResult {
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
            };
        }
    };

    let cwd_str = clean_display_path(&real);
    let cur_git = real.join(".git").exists();
    let rd = match fs::read_dir(&real) {
        Ok(r) => r,
        Err(err) => {
            return DirsResult {
                cwd: cwd_str,
                is_git: cur_git,
                dirs: Vec::new(),
                total: 0,
                has_more: false,
                truncated: false,
                partial: false,
                error: Some(format_dir_read_error(&real, &err)),
            };
        }
    };

    let scan_start = Instant::now();
    let scan_budget = Duration::from_millis(SCAN_BUDGET_MS);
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
    let git_budget = Duration::from_millis(GIT_BUDGET_MS);
    let mut git_timed_out = false;
    let mut dirs = Vec::with_capacity(page.len());

    for name in page {
        let is_g = if !git_timed_out {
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

    span.record("scanned", scanned as i64);
    span.record("total", total as i64);
    span.record("partial", partial);

    DirsResult {
        cwd: cwd_str,
        is_git: cur_git,
        dirs,
        total,
        has_more,
        truncated: has_more,
        partial,
        error: None,
    }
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
    let mut found: BTreeMap<String, (String, String, u64)> = BTreeMap::new();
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
        if disp.contains("/.keep-worktrees/") || disp.contains("/.herdr/scratch/") {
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
                if !disp.contains("/.keep-worktrees/") && !disp.contains("/.herdr/scratch/") {
                    let name = dir
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| disp.clone());
                    let branch = read_git_branch(&dot_git);
                    let mtime = modified_ms(&dot_git.join("index"))
                        .max(modified_ms(&dot_git.join("HEAD")))
                        .max(modified_ms(&dir));
                    found.entry(disp).or_insert((name, branch, mtime));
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
            if seen_dirs.insert(canon_sub.clone()) {
                queue.push_back((canon_sub, depth_left - 1));
            }
        }
    }

    let mut rows: Vec<RepoDiscoveryItem> = found
        .into_iter()
        .map(|(p, (name, branch, mtime_ms))| {
            let display_path = if !home_prefix.is_empty() && p.starts_with(&home_prefix) {
                format!("~/{}", &p[home_prefix.len()..])
            } else {
                p.clone()
            };
            RepoDiscoveryItem {
                path: p,
                display_path,
                name,
                branch,
                mtime_ms,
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
    if let Some(par) = expanded.parent() {
        if let Err(e) = fs::create_dir_all(par) {
            return json!({ "ok": false, "error": e.to_string() });
        }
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
            run_git_diff_cmd_async(&expanded, &["rev-parse", "--show-toplevel"]),
            run_git_diff_cmd_async(&expanded, &["status", "--short"]),
            run_git_diff_cmd_async(&expanded, &["diff", "HEAD", "--no-color"]),
        );

        let mut err_msg: Option<String> = None;
        let repo_root = match rev_res {
            Ok(s) => {
                let t = s.trim().to_string();
                (!t.is_empty()).then_some(t)
            }
            Err(e) => {
                if e.is_timeout() || matches!(e, GitError::SpawnFailed { .. }) {
                    err_msg = Some(e.best_message());
                }
                None
            }
        };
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
                    run_git_diff_cmd_async(&expanded, &["diff", "--cached", "--no-color"]),
                    run_git_diff_cmd_async(&expanded, &["diff", "--no-color"]),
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
    let repo_root = match run_git(&["rev-parse", "--show-toplevel"]) {
        Ok(s) => {
            let t = s.trim().to_string();
            (!t.is_empty()).then_some(t)
        }
        Err(e) => {
            if e.is_timeout() || matches!(e, GitError::SpawnFailed { .. }) {
                err_msg = Some(e.best_message());
            }
            None
        }
    };
    let mut status_truncated = false;
    let status_lines: Vec<String> = match run_git(&["status", "--short"]) {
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

    let diff_raw = match run_git(&["diff", "HEAD", "--no-color"]) {
        Ok(s) => s,
        Err(e) if repo_root.is_some() => {
            let mut parts = Vec::new();
            match run_git(&["diff", "--cached", "--no-color"]) {
                Ok(s) if !s.is_empty() => parts.push(s),
                Err(se) if err_msg.is_none() => err_msg = Some(se.best_message()),
                _ => {}
            }
            match run_git(&["diff", "--no-color"]) {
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
        "statusLines": status_lines,
        "diffLines": diff_lines,
        "truncated": truncated,
        "error": err_msg,
    })
}

pub fn probe_agents() -> Value {
    let mut found = Vec::new();
    let names = ["agy", "claude", "codex", "omp", "omo"];
    let path_var = env::var_os("PATH").unwrap_or_default();
    let dirs: Vec<PathBuf> = env::split_paths(&path_var).collect();
    for k in names {
        #[cfg(unix)]
        let ok = dirs.iter().any(|d| d.join(k).is_file())
            || home_dir().join(".local/bin").join(k).is_file()
            || home_dir().join(".nix-profile/bin").join(k).is_file()
            || env::var("USER")
                .ok()
                .filter(|u| !u.is_empty())
                .map(|u| {
                    PathBuf::from("/etc/profiles/per-user")
                        .join(u)
                        .join("bin")
                        .join(k)
                        .is_file()
                })
                .unwrap_or(false)
            || Path::new("/opt/homebrew/bin").join(k).is_file()
            || Path::new("/usr/local/bin").join(k).is_file();
        #[cfg(windows)]
        let ok = {
            let exe = format!("{k}.exe");
            let cmd = format!("{k}.cmd");
            let bat = format!("{k}.bat");
            let cands = [k, exe.as_str(), cmd.as_str(), bat.as_str()];
            dirs.iter()
                .any(|d| cands.iter().any(|c| d.join(c).is_file()))
                || home_dir().join(".local/bin").join(&exe).is_file()
        };
        if ok {
            found.push(k.to_string());
        }
    }
    json!({
        "agents": found,
        "home": clean_display_path(&home_dir()),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn prepare_thread_workspace(
    folder: &str,
    worktree_mode: Option<&str>,
    branch_name: Option<&str>,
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
            rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut b);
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
        let repo_root = match run_git_blocking(
            Some(Path::new(&target_folder)),
            &["rev-parse", "--show-toplevel"],
            Duration::from_secs(10),
        ) {
            Ok(top_out) => {
                let s = String::from_utf8_lossy(&top_out.stdout).trim().to_string();
                if s.is_empty() {
                    return json!({ "ok": false, "error": "git rev-parse returned empty repository root" });
                }
                s
            }
            Err(e) => {
                return json!({
                    "ok": false,
                    "error": format!("Failed to locate git repository at {}: {}", target_folder, e.best_message()),
                });
            }
        };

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
            rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut b);
            hex::encode(b)
        };
        let safe_branch = match branch_name.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw_br) => match validate_git_branch_name(raw_br) {
                Ok(valid) => valid,
                Err(e) => return json!({ "ok": false, "error": e.best_message() }),
            },
            None => format!("keep/{}-{}", ts_secs, rand_hex),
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
        if let Err(e) = run_git_blocking(
            Some(Path::new(&repo_root)),
            &["worktree", "add", "-b", &safe_branch, "--", &wt_path_str],
            Duration::from_secs(30),
        ) {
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
        "claude" => Some(if has_claude_plugin {
            vec![
                "claude".into(),
                "--plugin-dir".into(),
                clean_display_path(&claude_plugin_dir),
            ]
        } else {
            vec!["claude".into()]
        }),
        "codex" => Some(vec!["codex".into(), "--no-daemon".into()]),
        "agy" => Some(vec!["agy".into()]),
        "omp" => Some(vec!["omp".into()]),
        "omo" => Some(vec!["omo".into()]),
        _ => None,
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

const FAVICON_CANDIDATES: &[&str] = &[
    "favicon.svg",
    "public/favicon.svg",
    "assets/favicon.svg",
    "docs/favicon.svg",
    "app/favicon.svg",
    "src/assets/favicon.svg",
    "static/favicon.svg",
    "web/favicon.svg",
    "docs/public/logo.svg",
    "assets/logo.svg",
    "logo.svg",
    "favicon.png",
    "public/favicon.png",
    "assets/favicon.png",
    "app/icon.png",
    "app/icon.svg",
    "src/app/icon.png",
    "src/app/icon.svg",
    "icon.png",
    "public/apple-touch-icon.png",
    "apple-touch-icon.png",
];

fn fnv1a_32(input: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for b in input.as_bytes() {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

pub fn detect_project_favicon(folder: &str, app_home: &Path) -> String {
    let span = tracing::info_span!("worker.fs.detect_favicon", found = tracing::field::Empty);
    let _g = span.enter();
    let norm = folder.trim_end_matches('/');
    if norm.is_empty() || norm == "/" {
        span.record("found", false);
        return String::new();
    }
    let root = Path::new(norm);
    for rel in FAVICON_CANDIDATES {
        let src = root.join(rel);
        if !src.is_file() {
            continue;
        }
        let Ok(bytes) = fs::read(&src) else { continue };
        if bytes.is_empty() || bytes.len() > 512 * 1024 {
            continue;
        }
        let ext = if rel.ends_with(".svg") { "svg" } else { "png" };
        let fname = format!("{:x}.{}", fnv1a_32(norm), ext);
        let dir = app_home.join("keep-favicons");
        if fs::create_dir_all(&dir).is_ok() && fs::write(dir.join(&fname), &bytes).is_ok() {
            span.record("found", true);
            return format!("keep-favicons/{}", fname);
        }
    }
    span.record("found", false);
    String::new()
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
            false,
            None,
            None,
            None,
            &settings,
            dir.path(),
        );
        assert_eq!(bad_branch["ok"], json!(false));
    }
}
