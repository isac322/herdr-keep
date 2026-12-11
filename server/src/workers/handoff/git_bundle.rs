use crate::platform::{configure_isolated_subprocess, hide_window_async};
use crate::protocol::domain::HandoffGitignoredCandidate;
use crate::workers::git_cmd::{run_git_blocking, GIT_SAFE_PREFIX};
use crate::workers::handoff::stream::{pack_tar_gz, unpack_tar_gz_safe, ArchiveEntrySpec};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
use tempfile::TempDir;
use tokio::io::AsyncWriteExt;
use tokio::process::Command as AsyncCommand;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCaptureManifest {
    pub is_git: bool,
    pub transfer_id: String,
    pub src_cwd: String,
    pub repo_root: String,
    pub repo_identity: Option<String>,
    pub branch: Option<String>,
    pub head_sha: String,
    pub is_clean: bool,
    pub code_scope: String,
    pub bundle_skipped: bool,
    pub has_index_ref: bool,
    pub has_worktree_ref: bool,
    pub has_untracked_ref: bool,
    pub ita_paths: Vec<String>,
    pub empty_dirs: Vec<String>,
    pub bundle_bytes: u64,
    pub bundle_sha256: Option<String>,
}

const IGNORED_BUILD_CACHE_PREFIXES: &[&str] = &[
    "node_modules",
    "target",
    ".venv",
    "venv",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".cache",
    "__pycache__",
    ".herdr-handoff",
    ".git",
];

pub fn is_auto_excluded_cache(rel_path: &str) -> bool {
    let norm = rel_path.trim().replace('\\', "/");
    let trimmed = norm.trim_matches('/');
    let first = trimmed.split('/').next().unwrap_or("");
    IGNORED_BUILD_CACHE_PREFIXES
        .iter()
        .any(|p| first.eq_ignore_ascii_case(p))
}

pub fn is_sensitive_gitignored(rel_path: &str) -> bool {
    let norm = rel_path.trim().replace('\\', "/");
    let lower = norm.to_ascii_lowercase();
    let leaf = lower.rsplit('/').next().unwrap_or("");
    leaf.starts_with(".env")
        || lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p12")
        || lower.contains("credentials")
        || lower.contains("secret")
        || leaf.starts_with("id_rsa")
        || leaf.starts_with("id_ed25519")
}

const GIT_NO_HOOKS_CONFIG: &str = if cfg!(windows) {
    "core.hooksPath=NUL"
} else {
    "core.hooksPath=/dev/null"
};

const GIT_COMMIT_IDENT_ENV: &[(&str, &str)] = &[
    ("GIT_AUTHOR_NAME", "Herdr Keep"),
    ("GIT_AUTHOR_EMAIL", "keep@herdr.local"),
    ("GIT_COMMITTER_NAME", "Herdr Keep"),
    ("GIT_COMMITTER_EMAIL", "keep@herdr.local"),
];

fn run_git_env(
    dir: &Path,
    extra_env: &[(&str, &str)],
    args: &[&str],
) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.args(GIT_SAFE_PREFIX)
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0");
    for &(k, v) in extra_env {
        cmd.env(k, v);
    }
    configure_isolated_subprocess(&mut cmd);
    let out = cmd
        .output()
        .map_err(|e| format!("spawn git {}: {}", args.join(" "), e))?;
    if out.status.success() {
        Ok(out)
    } else {
        Err(format!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

pub fn git_stdout(dir: &Path, args: &[&str]) -> Option<String> {
    run_git_blocking(Some(dir), args, Duration::from_secs(10))
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn detect_git_root(cwd: &Path) -> Option<PathBuf> {
    git_stdout(cwd, &["rev-parse", "--show-toplevel"]).map(PathBuf::from)
}

pub fn detect_git_common_dir(cwd: &Path) -> Option<PathBuf> {
    let raw = git_stdout(
        cwd,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .or_else(|| git_stdout(cwd, &["rev-parse", "--git-common-dir"]))?;
    let p = PathBuf::from(&raw);
    if p.is_absolute() {
        Some(p)
    } else {
        Some(cwd.join(p))
    }
}

pub fn check_in_progress_git_state(repo_dir: &Path) -> Option<String> {
    let git_dir_raw = git_stdout(
        repo_dir,
        &["rev-parse", "--path-format=absolute", "--git-dir"],
    )
    .or_else(|| git_stdout(repo_dir, &["rev-parse", "--git-dir"]))?;
    let gd = PathBuf::from(&git_dir_raw);
    let abs = if gd.is_absolute() {
        gd
    } else {
        repo_dir.join(gd)
    };
    for marker in [
        "MERGE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
    ] {
        if abs.join(marker).exists() {
            return Some(format!("git operation in progress ({})", marker));
        }
    }
    if let Ok(out) = run_git_blocking(Some(repo_dir), &["ls-files", "-u"], Duration::from_secs(5)) {
        if !String::from_utf8_lossy(&out.stdout).trim().is_empty() {
            return Some("unresolved merge conflicts in index".into());
        }
    }
    None
}

pub fn collect_candidate_shas(repo_dir: &Path) -> Vec<String> {
    let specs = [
        "HEAD",
        "@{u}",
        "origin/HEAD",
        "refs/heads/main",
        "refs/heads/master",
        "HEAD~1",
        "HEAD~2",
        "HEAD~4",
        "HEAD~8",
        "HEAD~16",
        "HEAD~32",
        "HEAD~64",
        "HEAD~128",
        "HEAD~256",
    ];
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for spec in specs {
        if let Some(sha) = git_stdout(repo_dir, &["rev-parse", "--verify", "--quiet", spec]) {
            if seen.insert(sha.clone()) {
                out.push(sha);
            }
        }
    }
    out
}

/// Verifies that a commit SHA is reachable from at least one ref in `refs/*`, since
/// `git fetch <bundle>` rejects prerequisites that exist only in detached `HEAD` or loose objects.
async fn is_sha_reachable_from_refs(repo_dir: &Path, sha: &str) -> bool {
    let contains_arg = format!("--contains={}", sha);
    let mut cmd = AsyncCommand::new("git");
    cmd.args(GIT_SAFE_PREFIX)
        .args(["for-each-ref", "--count=1", &contains_arg])
        .current_dir(repo_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    hide_window_async(&mut cmd);
    let Ok(child) = cmd.spawn() else {
        return false;
    };
    let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(5), child.wait_with_output()).await
    else {
        return false;
    };
    out.status.success() && !String::from_utf8_lossy(&out.stdout).trim().is_empty()
}

/// Performs `git cat-file --batch-check` against `cands` and filters to commits reachable from
/// advertised `refs/*` in this repository.
pub async fn filter_existing_shas(repo_dir: &Path, cands: &[String]) -> Vec<String> {
    if cands.is_empty() {
        return Vec::new();
    }
    let mut cmd = AsyncCommand::new("git");
    cmd.args(GIT_SAFE_PREFIX)
        .args(["cat-file", "--batch-check"])
        .current_dir(repo_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    hide_window_async(&mut cmd);
    let Ok(mut child) = cmd.spawn() else {
        return Vec::new();
    };
    if let Some(mut stdin) = child.stdin.take() {
        let mut input = String::new();
        for sha in cands {
            let trimmed = sha.trim();
            if trimmed.chars().all(|c| c.is_ascii_hexdigit()) && !trimmed.is_empty() {
                input.push_str(trimmed);
                input.push('\n');
            }
        }
        let _ = stdin.write_all(input.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }
    let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(5), child.wait_with_output()).await
    else {
        return Vec::new();
    };
    let mut have = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let mut parts = line.split_whitespace();
        let Some(sha) = parts.next() else {
            continue;
        };
        let Some(kind) = parts.next() else {
            continue;
        };
        if kind == "commit" && is_sha_reachable_from_refs(repo_dir, sha).await {
            have.push(sha.to_string());
        }
    }
    have
}

pub fn list_gitignored_candidates(repo_dir: &Path) -> Vec<HandoffGitignoredCandidate> {
    let Ok(out) = run_git_blocking(
        Some(repo_dir),
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
        Duration::from_secs(5),
    ) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for raw in out.stdout.split(|&b| b == 0) {
        if raw.is_empty() {
            continue;
        }
        let rel = String::from_utf8_lossy(raw).to_string();
        if is_auto_excluded_cache(&rel) {
            continue;
        }
        let full = repo_dir.join(rel.trim_end_matches('/'));
        let size_bytes = if full.is_file() {
            full.metadata().map(|m| m.len()).unwrap_or(0)
        } else {
            dir_size_capped(&full, 256)
        };
        // Skip huge (>25 MiB) unconfigured binary directories to keep interactive prompt snappy.
        if size_bytes > 25 * 1024 * 1024 {
            continue;
        }
        let sensitive = is_sensitive_gitignored(&rel);
        candidates.push(HandoffGitignoredCandidate {
            path: rel,
            size_bytes,
            sensitive,
            selected: false,
        });
        if candidates.len() >= 64 {
            break;
        }
    }
    candidates
}

fn dir_size_capped(dir: &Path, max_files: usize) -> u64 {
    let mut total = 0u64;
    let mut seen = 0usize;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else {
            continue;
        };
        for ent in rd.flatten() {
            seen += 1;
            if seen > max_files {
                return total;
            }
            let p = ent.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(p);
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn collect_untracked_empty_dirs(repo_dir: &Path) -> Vec<String> {
    let mut dirs = Vec::new();
    let mut stack = vec![PathBuf::new()];
    while let Some(rel) = stack.pop() {
        let abs = if rel.as_os_str().is_empty() {
            repo_dir.to_path_buf()
        } else {
            repo_dir.join(&rel)
        };
        let Ok(rd) = fs::read_dir(&abs) else {
            continue;
        };
        let mut child_count = 0usize;
        for ent in rd.flatten() {
            let name = ent.file_name();
            let name_s = name.to_string_lossy();
            if name_s == ".git" || name_s == ".herdr-handoff" {
                continue;
            }
            child_count += 1;
            let child_rel = if rel.as_os_str().is_empty() {
                PathBuf::from(&name)
            } else {
                rel.join(&name)
            };
            let p = ent.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.is_dir() && !meta.file_type().is_symlink() {
                let rel_str = child_rel.to_string_lossy().replace('\\', "/");
                if !is_auto_excluded_cache(&rel_str) {
                    stack.push(child_rel);
                }
            }
        }
        if child_count == 0 && !rel.as_os_str().is_empty() {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if let Ok(out) = run_git_blocking(
                Some(repo_dir),
                &["check-ignore", "-q", "--no-index", "--", &rel_str],
                Duration::from_secs(2),
            ) {
                if out.status.success() {
                    continue;
                }
            }
            dirs.push(rel_str);
            if dirs.len() >= 128 {
                break;
            }
        }
    }
    dirs
}

struct RefCleanupGuard<'a> {
    repo_dir: &'a Path,
    refs: Vec<String>,
}

impl Drop for RefCleanupGuard<'_> {
    fn drop(&mut self) {
        for r in &self.refs {
            let _ = run_git_env(
                self.repo_dir,
                &[],
                &["-c", "core.logAllRefUpdates=false", "update-ref", "-d", r],
            );
        }
    }
}

struct WorktreeCleanupGuard<'a> {
    main_repo: &'a Path,
    wt_dir: Option<PathBuf>,
    created_branch: Option<String>,
}

impl Drop for WorktreeCleanupGuard<'_> {
    fn drop(&mut self) {
        if let Some(ref wt) = self.wt_dir {
            let wt_str = wt.to_string_lossy().into_owned();
            if run_git_env(
                self.main_repo,
                &[],
                &["worktree", "remove", "--force", "--", &wt_str],
            )
            .is_err()
            {
                let _ = fs::remove_dir_all(wt);
                let _ = run_git_env(self.main_repo, &[], &["worktree", "prune"]);
            }
        }
        if let Some(ref br) = self.created_branch {
            let _ = run_git_env(self.main_repo, &[], &["branch", "-D", "--", br]);
        }
    }
}

/// Captures git state cleanly with ZERO mutation to Source A working tree, `.git/index`, `HEAD`,
/// or reflogs. Creates an incremental `git bundle` relative to `have_shas` when possible.
#[allow(clippy::too_many_arguments)]
pub fn capture_git_bundle_zero_mutation(
    repo_dir: &Path,
    transfer_id: &str,
    code_scope: &str,
    branch: Option<String>,
    repo_identity: Option<String>,
    have_shas: &[String],
    out_bundle_path: &Path,
) -> Result<GitCaptureManifest, String> {
    if let Some(err) = check_in_progress_git_state(repo_dir) {
        return Err(err);
    }
    let head_sha = git_stdout(repo_dir, &["rev-parse", "--verify", "HEAD"])
        .ok_or_else(|| "repository has no HEAD commit yet".to_string())?;
    let status_out = run_git_blocking(
        Some(repo_dir),
        &["status", "--porcelain=v1"],
        Duration::from_secs(5),
    )
    .map_err(|e| e.best_message())?;
    let status_text = String::from_utf8_lossy(&status_out.stdout);
    let is_clean = status_text.trim().is_empty();

    if (code_scope == "committed_only" || is_clean) && have_shas.contains(&head_sha) {
        return Ok(GitCaptureManifest {
            is_git: true,
            transfer_id: transfer_id.to_string(),
            src_cwd: repo_dir.to_string_lossy().into_owned(),
            repo_root: detect_git_root(repo_dir)
                .unwrap_or_else(|| repo_dir.to_path_buf())
                .to_string_lossy()
                .into_owned(),
            repo_identity,
            branch,
            head_sha,
            is_clean,
            code_scope: code_scope.to_string(),
            bundle_skipped: true,
            has_index_ref: false,
            has_worktree_ref: false,
            has_untracked_ref: false,
            ita_paths: Vec::new(),
            empty_dirs: Vec::new(),
            bundle_bytes: 0,
            bundle_sha256: None,
        });
    }

    let tmp = TempDir::new().map_err(|e| format!("tempdir: {}", e))?;
    let real_index = git_stdout(
        repo_dir,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
    )
    .map(PathBuf::from)
    .unwrap_or_else(|| repo_dir.join(".git/index"));
    let temp_index = tmp.path().join("temp.index");
    if real_index.is_file() {
        fs::copy(&real_index, &temp_index).map_err(|e| format!("copy temp git index: {}", e))?;
    }
    let temp_idx_str = temp_index.to_string_lossy().into_owned();

    let ref_prefix = format!("refs/keep-handoff/{}", transfer_id);
    let mut guard = RefCleanupGuard {
        repo_dir,
        refs: Vec::new(),
    };

    let head_ref = format!("{}/head", ref_prefix);
    run_git_env(
        repo_dir,
        &[],
        &[
            "-c",
            "core.logAllRefUpdates=false",
            "update-ref",
            &head_ref,
            &head_sha,
        ],
    )?;
    guard.refs.push(head_ref.clone());

    let mut has_index_ref = false;
    let mut has_worktree_ref = false;
    let mut has_untracked_ref = false;
    let mut ita_paths = Vec::new();
    let mut empty_dirs = Vec::new();
    let mut bundle_refs = vec![head_ref.clone()];

    if code_scope != "committed_only" && !is_clean {
        // Detect intent-to-add paths (` A ` lines with empty blob in porcelain or --diff-filter=A)
        for line in status_text.lines() {
            if line.len() > 3 && &line.as_bytes()[0..2] == b" A" {
                ita_paths.push(line[3..].trim_matches('"').to_string());
            }
        }

        // 1) Staged index snapshot (`IDX_TREE`)
        let idx_tree = String::from_utf8_lossy(
            &run_git_env(
                repo_dir,
                &[("GIT_INDEX_FILE", &temp_idx_str)],
                &["write-tree"],
            )?
            .stdout,
        )
        .trim()
        .to_string();
        let idx_commit = String::from_utf8_lossy(
            &run_git_env(
                repo_dir,
                GIT_COMMIT_IDENT_ENV,
                &[
                    "commit-tree",
                    &idx_tree,
                    "-p",
                    &head_sha,
                    "-m",
                    "handoff-index",
                ],
            )?
            .stdout,
        )
        .trim()
        .to_string();
        let idx_ref = format!("{}/index", ref_prefix);
        run_git_env(
            repo_dir,
            &[],
            &[
                "-c",
                "core.logAllRefUpdates=false",
                "update-ref",
                &idx_ref,
                &idx_commit,
            ],
        )?;
        guard.refs.push(idx_ref.clone());
        bundle_refs.push(idx_ref);
        has_index_ref = true;

        // 2) Working tree (tracked + unstaged) snapshot (`WT_TREE`) using ONLY private temp index
        run_git_env(
            repo_dir,
            &[("GIT_INDEX_FILE", &temp_idx_str)],
            &["add", "-u"],
        )?;
        let wt_tree = String::from_utf8_lossy(
            &run_git_env(
                repo_dir,
                &[("GIT_INDEX_FILE", &temp_idx_str)],
                &["write-tree"],
            )?
            .stdout,
        )
        .trim()
        .to_string();
        let wt_commit = String::from_utf8_lossy(
            &run_git_env(
                repo_dir,
                GIT_COMMIT_IDENT_ENV,
                &[
                    "commit-tree",
                    &wt_tree,
                    "-p",
                    &head_sha,
                    "-m",
                    "handoff-worktree",
                ],
            )?
            .stdout,
        )
        .trim()
        .to_string();
        let wt_ref = format!("{}/worktree", ref_prefix);
        run_git_env(
            repo_dir,
            &[],
            &[
                "-c",
                "core.logAllRefUpdates=false",
                "update-ref",
                &wt_ref,
                &wt_commit,
            ],
        )?;
        guard.refs.push(wt_ref.clone());
        bundle_refs.push(wt_ref);
        has_worktree_ref = true;

        // 3) Untracked files snapshot (`UNTRACKED_TREE`) via empty private index
        let untracked_out = run_git_env(
            repo_dir,
            &[],
            &["ls-files", "--others", "--exclude-standard", "-z"],
        )?
        .stdout;
        let ut_paths: Vec<String> = untracked_out
            .split(|&b| b == 0)
            .filter(|raw| !raw.is_empty())
            .map(|raw| String::from_utf8_lossy(raw).into_owned())
            .filter(|p| {
                let norm = p.replace('\\', "/");
                norm != ".git" && !norm.ends_with("/.git") && !norm.starts_with(".herdr-handoff/")
            })
            .collect();
        if !ut_paths.is_empty() {
            let ut_idx = tmp.path().join("untracked.index");
            let ut_idx_str = ut_idx.to_string_lossy().into_owned();
            for chunk in ut_paths.chunks(64) {
                let mut args = vec!["update-index", "--add", "--"];
                let refs: Vec<&str> = chunk.iter().map(String::as_str).collect();
                args.extend(refs);
                run_git_env(repo_dir, &[("GIT_INDEX_FILE", &ut_idx_str)], &args)?;
            }
            let ut_tree = String::from_utf8_lossy(
                &run_git_env(
                    repo_dir,
                    &[("GIT_INDEX_FILE", &ut_idx_str)],
                    &["write-tree"],
                )?
                .stdout,
            )
            .trim()
            .to_string();
            let ut_commit = String::from_utf8_lossy(
                &run_git_env(
                    repo_dir,
                    GIT_COMMIT_IDENT_ENV,
                    &[
                        "commit-tree",
                        &ut_tree,
                        "-p",
                        &head_sha,
                        "-m",
                        "handoff-untracked",
                    ],
                )?
                .stdout,
            )
            .trim()
            .to_string();
            let ut_ref = format!("{}/untracked", ref_prefix);
            run_git_env(
                repo_dir,
                &[],
                &[
                    "-c",
                    "core.logAllRefUpdates=false",
                    "update-ref",
                    &ut_ref,
                    &ut_commit,
                ],
            )?;
            guard.refs.push(ut_ref.clone());
            bundle_refs.push(ut_ref);
            has_untracked_ref = true;
        }
        empty_dirs = collect_untracked_empty_dirs(repo_dir);
    }

    if let Some(parent) = out_bundle_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let out_str = out_bundle_path.to_string_lossy().into_owned();
    let mut inc_args: Vec<String> = vec!["bundle".into(), "create".into(), out_str.clone()];
    inc_args.extend(bundle_refs.iter().cloned());
    for h in have_shas {
        inc_args.push(format!("^{}", h));
    }
    let inc_arg_refs: Vec<&str> = inc_args.iter().map(String::as_str).collect();
    if have_shas.is_empty() || run_git_env(repo_dir, &[], &inc_arg_refs).is_err() {
        let mut full_args: Vec<String> = vec!["bundle".into(), "create".into(), out_str];
        full_args.extend(bundle_refs);
        let full_refs: Vec<&str> = full_args.iter().map(String::as_str).collect();
        run_git_env(repo_dir, &[], &full_refs)?;
    }

    let (bundle_bytes, bundle_sha) = crate::workers::handoff::stream::sha256_file(out_bundle_path)?;
    Ok(GitCaptureManifest {
        is_git: true,
        transfer_id: transfer_id.to_string(),
        src_cwd: repo_dir.to_string_lossy().into_owned(),
        repo_root: detect_git_root(repo_dir)
            .unwrap_or_else(|| repo_dir.to_path_buf())
            .to_string_lossy()
            .into_owned(),
        repo_identity,
        branch,
        head_sha,
        is_clean,
        code_scope: code_scope.to_string(),
        bundle_skipped: false,
        has_index_ref,
        has_worktree_ref,
        has_untracked_ref,
        ita_paths,
        empty_dirs,
        bundle_bytes,
        bundle_sha256: Some(bundle_sha),
    })
}

pub fn pack_selected_gitignored(
    repo_dir: &Path,
    selected_paths: &[String],
    out_tgz: &Path,
) -> Result<Option<(u64, String)>, String> {
    if selected_paths.is_empty() {
        return Ok(None);
    }
    let canon_repo = canonicalize_path_or_self(repo_dir);
    let mut specs = Vec::new();
    for raw in selected_paths {
        let trimmed = raw.trim().trim_end_matches(['/', '\\']);
        if trimmed.is_empty() || is_auto_excluded_cache(trimmed) {
            continue;
        }
        let Ok(safe_rel) = crate::workers::handoff::stream::validate_archive_rel_path(trimmed)
        else {
            continue;
        };
        let rel = safe_rel.to_string_lossy().replace('\\', "/");
        if is_auto_excluded_cache(&rel) {
            continue;
        }
        let abs = canon_repo.join(&safe_rel);
        let Ok(meta) = fs::symlink_metadata(&abs) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let canon_entry = canonicalize_path_or_self(&abs);
        if !canon_entry.starts_with(&canon_repo) {
            continue;
        }
        if meta.is_file() {
            specs.push(ArchiveEntrySpec {
                rel_path: rel,
                src_path: canon_entry,
                mode: 0o600,
            });
        } else if meta.is_dir() {
            let mut stack = vec![(PathBuf::from(&rel), canon_entry)];
            while let Some((r, a)) = stack.pop() {
                let Ok(rd) = fs::read_dir(&a) else {
                    continue;
                };
                for ent in rd.flatten() {
                    let p = ent.path();
                    let Ok(emeta) = fs::symlink_metadata(&p) else {
                        continue;
                    };
                    if emeta.file_type().is_symlink() {
                        continue;
                    }
                    let canon_p = canonicalize_path_or_self(&p);
                    if !canon_p.starts_with(&canon_repo) {
                        continue;
                    }
                    let next_r = r.join(ent.file_name());
                    if emeta.is_dir() {
                        stack.push((next_r, canon_p));
                    } else if emeta.is_file() {
                        specs.push(ArchiveEntrySpec {
                            rel_path: next_r.to_string_lossy().replace('\\', "/"),
                            src_path: canon_p,
                            mode: 0o600,
                        });
                    }
                }
            }
        }
    }
    if specs.is_empty() {
        return Ok(None);
    }
    pack_tar_gz(&specs, out_tgz).map(Some)
}

pub fn branch_ref_exists(main_repo: &Path, branch: &str) -> bool {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    let ref_name = format!("refs/heads/{}", trimmed);
    run_git_env(
        main_repo,
        &[],
        &["show-ref", "--verify", "--quiet", &ref_name],
    )
    .is_ok()
}

pub fn list_checked_out_branches(main_repo: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let Ok(res) = run_git_blocking(
        Some(main_repo),
        &["worktree", "list", "--porcelain"],
        Duration::from_secs(5),
    ) else {
        return out;
    };
    for line in String::from_utf8_lossy(&res.stdout).lines() {
        if let Some(branch_ref) = line.strip_prefix("branch refs/heads/") {
            out.insert(branch_ref.trim().to_string());
        }
    }
    out
}

pub fn is_clean_existing_worktree(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let Ok(out) = run_git_blocking(
        Some(dir),
        &["status", "--porcelain=v1"],
        Duration::from_secs(4),
    ) else {
        return false;
    };
    String::from_utf8_lossy(&out.stdout).trim().is_empty()
}

/// Restores a captured git bundle + optional gitignored overlay onto Target B without `--force`,
/// reusing an existing clean worktree on round-trips when available.
#[allow(clippy::too_many_arguments)]
pub fn restore_git_bundle_on_target(
    main_repo: &Path,
    preferred_wt_path: &Path,
    reuse_clean_existing: Option<&Path>,
    manifest: &GitCaptureManifest,
    bundle_path: Option<&Path>,
    gitignored_tgz: Option<&Path>,
    src_machine: &str,
) -> Result<PathBuf, String> {
    let ref_prefix = format!("refs/keep-handoff/{}", manifest.transfer_id);
    let mut ref_cleanup = RefCleanupGuard {
        repo_dir: main_repo,
        refs: Vec::new(),
    };

    if !manifest.bundle_skipped {
        let bp = bundle_path.ok_or_else(|| "missing git bundle payload".to_string())?;
        let bp_str = bp.to_string_lossy().into_owned();
        let refspec = format!("{0}/*:{0}/*", ref_prefix);
        run_git_env(
            main_repo,
            &[],
            &[
                "-c",
                GIT_NO_HOOKS_CONFIG,
                "fetch",
                "--no-tags",
                "--",
                &bp_str,
                &refspec,
            ],
        )?;
        ref_cleanup.refs.push(format!("{}/head", ref_prefix));
        if manifest.has_index_ref {
            ref_cleanup.refs.push(format!("{}/index", ref_prefix));
        }
        if manifest.has_worktree_ref {
            ref_cleanup.refs.push(format!("{}/worktree", ref_prefix));
        }
        if manifest.has_untracked_ref {
            ref_cleanup.refs.push(format!("{}/untracked", ref_prefix));
        }
    }

    let head_ref_cand = format!("{}/head", ref_prefix);
    let head_target = if !manifest.bundle_skipped
        && run_git_env(
            main_repo,
            &[],
            &["rev-parse", "--verify", "--quiet", &head_ref_cand],
        )
        .is_ok()
    {
        head_ref_cand
    } else {
        manifest.head_sha.clone()
    };

    let mut wt_cleanup = WorktreeCleanupGuard {
        main_repo,
        wt_dir: None,
        created_branch: None,
    };

    let wt_dir = if let Some(existing) =
        reuse_clean_existing.filter(|p| is_clean_existing_worktree(p))
    {
        run_git_env(
            existing,
            &[],
            &[
                "-c",
                GIT_NO_HOOKS_CONFIG,
                "checkout",
                "--detach",
                &head_target,
            ],
        )
        .or_else(|_| {
            run_git_env(
                existing,
                &[("GIT_LFS_SKIP_SMUDGE", "1")],
                &[
                    "-c",
                    GIT_NO_HOOKS_CONFIG,
                    "checkout",
                    "--detach",
                    &head_target,
                ],
            )
        })?;
        existing.to_path_buf()
    } else {
        if let Some(parent) = preferred_wt_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
        }
        let mut target_wt = preferred_wt_path.to_path_buf();
        if target_wt.exists() {
            let short = &manifest.transfer_id[..manifest.transfer_id.len().min(6)];
            let name = target_wt
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("wt");
            target_wt = target_wt.with_file_name(format!("{}-{}", name, short));
        }
        let target_str = target_wt.to_string_lossy().into_owned();
        let checked_out = list_checked_out_branches(main_repo);
        let desired_branch = manifest
            .branch
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty() && *b != "HEAD" && !b.starts_with('-'));
        let mut created_br: Option<String> = None;
        let add_res = if let Some(br) = desired_branch {
            let mut target_branch = if checked_out.contains(br) || branch_ref_exists(main_repo, br)
            {
                let short = &manifest.transfer_id[..manifest.transfer_id.len().min(6)];
                let clean_src: String = src_machine
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || c == '-' {
                            c
                        } else {
                            '-'
                        }
                    })
                    .collect();
                format!("{}-from-{}-{}", br, clean_src, short)
            } else {
                br.to_string()
            };
            let mut suffix = 1u32;
            while checked_out.contains(&target_branch)
                || branch_ref_exists(main_repo, &target_branch)
            {
                target_branch = format!(
                    "{}-from-{}",
                    br,
                    &manifest.transfer_id[..manifest.transfer_id.len().min(6)]
                );
                if suffix > 1 {
                    target_branch = format!("{}-{}", target_branch, suffix);
                }
                suffix += 1;
            }
            let r = run_git_env(
                main_repo,
                &[],
                &[
                    "-c",
                    GIT_NO_HOOKS_CONFIG,
                    "worktree",
                    "add",
                    "-b",
                    &target_branch,
                    "--",
                    &target_str,
                    &head_target,
                ],
            );
            if r.is_ok() {
                created_br = Some(target_branch);
            }
            r
        } else {
            run_git_env(
                main_repo,
                &[],
                &[
                    "-c",
                    GIT_NO_HOOKS_CONFIG,
                    "worktree",
                    "add",
                    "--detach",
                    "--",
                    &target_str,
                    &head_target,
                ],
            )
        };
        if let Err(err1) = add_res {
            created_br = None;
            run_git_env(
                main_repo,
                &[("GIT_LFS_SKIP_SMUDGE", "1")],
                &[
                    "-c",
                    GIT_NO_HOOKS_CONFIG,
                    "worktree",
                    "add",
                    "--detach",
                    "--",
                    &target_str,
                    &head_target,
                ],
            )
            .map_err(|_| err1)?;
        }
        wt_cleanup.wt_dir = Some(target_wt.clone());
        wt_cleanup.created_branch = created_br;
        target_wt
    };

    if manifest.has_worktree_ref {
        let wt_ref = format!("{}/worktree^{{tree}}", ref_prefix);
        run_git_env(
            &wt_dir,
            &[],
            &[
                "-c",
                GIT_NO_HOOKS_CONFIG,
                "read-tree",
                "--reset",
                "-u",
                &wt_ref,
            ],
        )?;
    }
    if manifest.has_index_ref {
        let idx_ref = format!("{}/index^{{tree}}", ref_prefix);
        run_git_env(
            &wt_dir,
            &[],
            &["-c", GIT_NO_HOOKS_CONFIG, "read-tree", "--reset", &idx_ref],
        )?;
    }
    if manifest.has_untracked_ref {
        let ut_tmp = TempDir::new().map_err(|e| format!("tempdir: {}", e))?;
        let ut_idx = ut_tmp.path().join("ut.index");
        let ut_idx_str = ut_idx.to_string_lossy().into_owned();
        let ut_ref = format!("{}/untracked^{{tree}}", ref_prefix);
        run_git_env(
            &wt_dir,
            &[("GIT_INDEX_FILE", &ut_idx_str)],
            &["read-tree", &ut_ref],
        )?;
        run_git_env(
            &wt_dir,
            &[("GIT_INDEX_FILE", &ut_idx_str)],
            &["checkout-index", "-a", "-f"],
        )?;
    }
    for ita in &manifest.ita_paths {
        let rel = ita.trim();
        if !rel.is_empty() && wt_dir.join(rel).is_file() {
            let _ = run_git_env(&wt_dir, &[], &["add", "-N", "--", rel]);
        }
    }
    for rel_dir in &manifest.empty_dirs {
        if let Ok(safe) = crate::workers::handoff::stream::validate_archive_rel_path(rel_dir) {
            let _ = fs::create_dir_all(wt_dir.join(safe));
        }
    }

    if let Some(tgz) = gitignored_tgz {
        if tgz.is_file() {
            let _ = unpack_tar_gz_safe(tgz, &wt_dir, Some(0o600))?;
        }
    }
    wt_cleanup.wt_dir = None;
    wt_cleanup.created_branch = None;
    Ok(wt_dir)
}

/// Idempotently registers a pattern in `<git-common-dir>/info/exclude` (never pollutes `.gitignore`).
pub fn ensure_git_info_exclude(repo_dir: &Path, pattern: &str) -> Result<(), String> {
    let Some(common_dir) = detect_git_common_dir(repo_dir) else {
        return Ok(());
    };
    let info_dir = common_dir.join("info");
    fs::create_dir_all(&info_dir).map_err(|e| format!("mkdir {}: {}", info_dir.display(), e))?;
    let excl = info_dir.join("exclude");
    let existing = fs::read_to_string(&excl).unwrap_or_default();
    if existing.lines().any(|l| l.trim() == pattern.trim()) {
        return Ok(());
    }
    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(pattern.trim());
    next.push('\n');
    fs::write(&excl, next).map_err(|e| format!("write {}: {}", excl.display(), e))?;
    Ok(())
}

pub fn canonicalize_path_or_self(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

pub fn init_empty_repo(repo_dir: &Path) -> Result<(), String> {
    if repo_dir.join(".git").exists() {
        return Ok(());
    }
    let out = run_git_blocking(
        Some(repo_dir),
        &["init", "--initial-branch=main"],
        Duration::from_secs(5),
    )
    .map_err(|e| e.best_message())?;
    if !out.status.success() {
        let _ = run_git_blocking(Some(repo_dir), &["init"], Duration::from_secs(5))
            .map_err(|e| e.best_message())?;
    }
    Ok(())
}

pub fn remove_worktree_safe(main_repo: &Path, wt_dir: &Path) -> Result<(), String> {
    if !wt_dir.exists() {
        return Ok(());
    }
    let wt_str = wt_dir.to_string_lossy().into_owned();
    if let Err(e) = run_git_env(main_repo, &[], &["worktree", "remove", "--force", &wt_str]) {
        let _ = fs::remove_dir_all(wt_dir);
        let _ = run_git_env(main_repo, &[], &["worktree", "prune"]);
        return Err(e);
    }
    Ok(())
}
