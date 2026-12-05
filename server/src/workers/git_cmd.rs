use std::io::Read;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::process::Command as AsyncCommand;

pub const GIT_SAFE_PREFIX: [&str; 7] = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "diff.autoRefreshIndex=false",
    "-c",
    "core.quotepath=false",
];

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum GitError {
    #[error("git timed out after {secs}s ({cmd})")]
    TimedOut { cmd: String, secs: u64 },
    #[error("failed to spawn git ({cmd}): {msg}")]
    SpawnFailed { cmd: String, msg: String },
    #[error("git command failed ({cmd}, exit={code:?}): {stderr}")]
    Failed {
        cmd: String,
        code: Option<i32>,
        stderr: String,
        stdout: String,
    },
    #[error("invalid git argument: {0}")]
    InvalidInput(String),
}

impl GitError {
    pub fn best_message(&self) -> String {
        match self {
            Self::Failed { stderr, stdout, .. } => {
                let err = stderr.trim();
                if !err.is_empty() {
                    err.to_string()
                } else {
                    let out = stdout.trim();
                    if !out.is_empty() {
                        out.to_string()
                    } else {
                        self.to_string()
                    }
                }
            }
            _ => self.to_string(),
        }
    }

    pub fn is_timeout(&self) -> bool {
        matches!(self, Self::TimedOut { .. })
    }
}

/// Executes a git subcommand synchronously with non-interactive env, safe config flags, and bounded timeout.
pub fn run_git_blocking(
    dir: Option<&Path>,
    args: &[&str],
    timeout: Duration,
) -> Result<Output, GitError> {
    let cmd_desc = format!("git {}", args.join(" "));
    let mut cmd = Command::new("git");
    cmd.args(GIT_SAFE_PREFIX).args(args);
    if let Some(d) = dir {
        cmd.current_dir(d);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0");
    crate::platform::configure_isolated_subprocess(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| GitError::SpawnFailed {
        cmd: cmd_desc.clone(),
        msg: e.to_string(),
    })?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut r) = stdout_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut r) = stderr_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let deadline = Instant::now() + timeout;
    let mut poll_ms = 1_u64;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                let now_inst = Instant::now();
                if now_inst >= deadline {
                    crate::platform::kill_subprocess_tree(&mut child);
                    let _ = child.wait();
                    drop(out_handle);
                    drop(err_handle);
                    return Err(GitError::TimedOut {
                        cmd: cmd_desc,
                        secs: timeout.as_secs(),
                    });
                }
                let remaining_ms = deadline.duration_since(now_inst).as_millis() as u64;
                std::thread::sleep(Duration::from_millis(poll_ms.min(remaining_ms.max(1))));
                poll_ms = match poll_ms {
                    1 => 2,
                    2 => 5,
                    5 => 10,
                    _ => 25,
                };
            }
            Err(e) => {
                crate::platform::kill_subprocess_tree(&mut child);
                let _ = child.wait();
                drop(out_handle);
                drop(err_handle);
                return Err(GitError::SpawnFailed {
                    cmd: cmd_desc,
                    msg: e.to_string(),
                });
            }
        }
    };
    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    if status.success() {
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    } else {
        Err(GitError::Failed {
            cmd: cmd_desc,
            code: status.code(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
        })
    }
}

/// Executes a git subcommand asynchronously with `GIT_SAFE_PREFIX`, `kill_on_drop`, and bounded timeout.
pub async fn run_git_async(
    dir: Option<&Path>,
    args: &[&str],
    timeout: Duration,
) -> Result<Output, GitError> {
    let cmd_desc = format!("git {}", args.join(" "));
    let mut cmd = AsyncCommand::new("git");
    cmd.args(GIT_SAFE_PREFIX).args(args);
    if let Some(d) = dir {
        cmd.current_dir(d);
    }
    cmd.stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    crate::platform::hide_window_async(&mut cmd);

    let out = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| GitError::TimedOut {
            cmd: cmd_desc.clone(),
            secs: timeout.as_secs(),
        })?
        .map_err(|e| GitError::SpawnFailed {
            cmd: cmd_desc.clone(),
            msg: e.to_string(),
        })?;
    if out.status.success() {
        Ok(out)
    } else {
        Err(GitError::Failed {
            cmd: cmd_desc,
            code: out.status.code(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        })
    }
}

/// Validates a git branch name per `git-check-ref-format` while preserving valid non-ASCII UTF-8 characters.
pub fn validate_git_branch_name(raw: &str) -> Result<String, GitError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(GitError::InvalidInput("Branch name cannot be empty".into()));
    }
    if trimmed == "@" || trimmed == "HEAD" {
        return Err(GitError::InvalidInput(format!(
            "Invalid branch name: {}",
            trimmed
        )));
    }
    if trimmed.starts_with('-') || trimmed.starts_with('/') || trimmed.ends_with('/') {
        return Err(GitError::InvalidInput(format!(
            "Invalid branch name boundaries: {}",
            trimmed
        )));
    }
    if trimmed.ends_with('.')
        || trimmed.contains("..")
        || trimmed.contains("//")
        || trimmed.contains("@{")
    {
        return Err(GitError::InvalidInput(format!(
            "Disallowed sequence in branch name: {}",
            trimmed
        )));
    }
    for ch in trimmed.chars() {
        if ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        {
            return Err(GitError::InvalidInput(format!(
                "Disallowed character {:?} in branch name",
                ch
            )));
        }
    }
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg.starts_with('.') || seg.ends_with(".lock") {
            return Err(GitError::InvalidInput(format!(
                "Invalid branch path segment '{}' in '{}'",
                seg, trimmed
            )));
        }
    }
    Ok(trimmed.to_string())
}

fn is_windows_reserved_stem(s: &str) -> bool {
    let stem = s.split('.').next().unwrap_or(s).to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Produces a cross-platform safe worktree directory leaf name without traversal or Windows reserved device names.
pub fn generate_safe_worktree_leaf(raw_hint: &str, ts_secs: u64, rand_hex: &str) -> String {
    let sanitized: String = raw_hint
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches(['.', '-', '_'])
        .replace("..", "-")
        .chars()
        .take(40)
        .collect();
    let cleaned = sanitized.trim_matches(['.', '-', '_']);
    if cleaned.is_empty() {
        return format!("wt-{}-{}", ts_secs, rand_hex);
    }
    let with_rand = format!("{}-{}", cleaned, rand_hex);
    if is_windows_reserved_stem(&with_rand) || is_windows_reserved_stem(cleaned) {
        format!("wt-{}", with_rand)
    } else {
        with_rand
    }
}

/// Checks whether a command/stderr output indicates auth, SSH, network, or rate-limit failure rather than missing PR.
pub fn is_gh_transient_or_auth_error(stderr: &str) -> bool {
    let low = stderr.to_ascii_lowercase();
    low.contains("not logged in")
        || low.contains("gh auth login")
        || low.contains("authentication")
        || low.contains("unauthorized")
        || low.contains("bad credentials")
        || low.contains("could not resolve host")
        || low.contains("network")
        || low.contains("timed out")
        || low.contains("connection refused")
        || low.contains("rate limit")
        || low.contains("http 5")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_git_branch_name_preserves_utf8_and_rejects_injection_or_ref_errors() {
        assert_eq!(
            validate_git_branch_name("feat/v0.1.11").unwrap(),
            "feat/v0.1.11"
        );
        assert_eq!(
            validate_git_branch_name("기능/한글-브랜치").unwrap(),
            "기능/한글-브랜치"
        );
        assert!(validate_git_branch_name("").is_err());
        assert!(validate_git_branch_name("-rf").is_err());
        assert!(validate_git_branch_name("--orphan").is_err());
        assert!(validate_git_branch_name("feat..main").is_err());
        assert!(validate_git_branch_name("feat@{0}").is_err());
        assert!(validate_git_branch_name("feat/branch.lock").is_err());
        assert!(validate_git_branch_name("feat//branch").is_err());
        assert!(validate_git_branch_name("feat branch").is_err());
        assert!(validate_git_branch_name("HEAD").is_err());
        assert!(validate_git_branch_name("@").is_err());
    }

    #[test]
    fn generate_safe_worktree_leaf_blocks_traversal_and_windows_reserved_names() {
        assert_eq!(
            generate_safe_worktree_leaf("../../etc/passwd", 100, "a1b2c3"),
            "etc-passwd-a1b2c3"
        );
        assert_eq!(
            generate_safe_worktree_leaf("...", 100, "a1b2c3"),
            "wt-100-a1b2c3"
        );
        assert_eq!(
            generate_safe_worktree_leaf("CON", 100, "a1b2c3"),
            "wt-CON-a1b2c3"
        );
        assert_eq!(
            generate_safe_worktree_leaf("NUL.git", 100, "a1b2c3"),
            "wt-NUL.git-a1b2c3"
        );
        assert_eq!(
            generate_safe_worktree_leaf("COM1", 100, "a1b2c3"),
            "wt-COM1-a1b2c3"
        );
    }

    #[cfg(unix)]
    #[test]
    fn timeout_kills_process_group_without_waiting_on_grandchild_pipes() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "(sleep 30) & wait"]);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::platform::configure_isolated_subprocess(&mut cmd);
        let mut child = cmd.spawn().expect("spawn sh");
        let stderr_pipe = child.stderr.take();
        let err_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = stderr_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });
        let t0 = Instant::now();
        crate::platform::kill_subprocess_tree(&mut child);
        let _ = child.wait();
        let _ = err_handle.join();
        assert!(
            t0.elapsed() < Duration::from_secs(2),
            "process group kill must unblock grandchild stderr pipe promptly"
        );
    }
}
