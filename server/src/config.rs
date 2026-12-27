use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

#[derive(Clone, Debug)]
pub struct DaemonPaths {
    pub session: String,
    pub state_dir: PathBuf,
    pub db_path: PathBuf,
    pub daemon_sock_path: PathBuf,
    pub daemon_lock_path: PathBuf,
    pub ws_json_path: PathBuf,
    pub pid_path: PathBuf,
    pub core_sock_path: PathBuf,
    pub app_home: PathBuf,
    pub bind_port: Option<u16>,
}

pub fn home_dir() -> PathBuf {
    #[cfg(unix)]
    {
        env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/"))
    }
    #[cfg(windows)]
    {
        env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .or_else(|| env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\"))
    }
}

#[cfg(any(windows, test))]
fn sanitized_windows_user_from(raw: Option<&str>) -> String {
    raw.unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

#[cfg(windows)]
fn sanitized_windows_user() -> String {
    let raw = env::var("USERNAME").ok();
    sanitized_windows_user_from(raw.as_deref())
}

#[cfg(any(windows, test))]
fn fnv1a_32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in bytes {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

#[cfg(any(windows, test))]
fn windows_daemon_pipe_path(user: &str, sess: &str, custom_state_dir: Option<&str>) -> PathBuf {
    match custom_state_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => {
            let suffix = fnv1a_32(dir.as_bytes());
            PathBuf::from(format!(
                r"\\.\pipe\herdr-keepd-{}-{}-{:08x}",
                user, sess, suffix
            ))
        }
        None => PathBuf::from(format!(r"\\.\pipe\herdr-keepd-{}-{}", user, sess)),
    }
}

#[cfg(any(windows, test))]
fn windows_core_pipe_path(user: &str, sess: &str) -> PathBuf {
    PathBuf::from(format!(r"\\.\pipe\herdr-core-{}-{}.sock", user, sess))
}

pub fn normalize_session(session: Option<&str>) -> String {
    let raw = session
        .map(|s| s.trim().to_string())
        .or_else(|| env::var("HC_SESSION").ok().map(|s| s.trim().to_string()))
        .unwrap_or_default();
    if raw.is_empty() {
        "default".to_string()
    } else {
        raw.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    }
}

impl DaemonPaths {
    pub fn resolve(session: Option<&str>, port_override: Option<u16>) -> Self {
        let home = home_dir();
        let sess = normalize_session(session);
        let custom_state_dir = env::var_os("HERDR_KEEPD_STATE_DIR").filter(|v| !v.is_empty());
        let state_dir = custom_state_dir
            .as_ref()
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/state/herdr-keepd").join(&sess));

        let core_sock_path = env::var_os("HERDR_CORE_SOCK")
            .filter(|v| !v.is_empty())
            .or_else(|| env::var_os("HC_SOCKET").filter(|v| !v.is_empty()))
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                #[cfg(unix)]
                {
                    home.join(".local/state/herdr-core")
                        .join(&sess)
                        .join(format!("{}.sock", sess))
                }
                #[cfg(windows)]
                {
                    let user = sanitized_windows_user();
                    windows_core_pipe_path(&user, &sess)
                }
            });

        #[cfg(unix)]
        let daemon_sock_path = state_dir.join("daemon.sock");
        #[cfg(windows)]
        let daemon_sock_path = {
            let user = sanitized_windows_user();
            let custom_str = custom_state_dir.as_ref().map(|v| v.to_string_lossy());
            windows_daemon_pipe_path(&user, &sess, custom_str.as_deref())
        };

        let app_home = env::var_os("HERDR_APP_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config/herdr-app"));

        let bind_port = port_override.or_else(|| {
            env::var("HERDR_KEEPD_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
        });

        Self {
            session: sess,
            db_path: state_dir.join("state.db"),
            daemon_sock_path,
            daemon_lock_path: state_dir.join("daemon.lock"),
            ws_json_path: state_dir.join("ws.json"),
            pid_path: state_dir.join("daemon.pid"),
            state_dir,
            core_sock_path,
            app_home,
            bind_port,
        }
    }

    pub fn ensure_state_dir(&self) -> io::Result<()> {
        fs::create_dir_all(&self.state_dir)?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&self.state_dir, fs::Permissions::from_mode(0o700));
        }
        Ok(())
    }
}

pub fn write_atomic_private(path: &Path, contents: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, contents)?;
    #[cfg(unix)]
    {
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
        fs::rename(&tmp, path)?;
    }
    #[cfg(windows)]
    {
        let mut last_err = None;
        let mut moved = false;
        for attempt in 0..5 {
            match fs::rename(&tmp, path) {
                Ok(()) => {
                    moved = true;
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                    if attempt < 4 {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                }
            }
        }
        if !moved {
            let write_res = fs::write(path, contents);
            let _ = fs::remove_file(&tmp);
            if let Err(write_err) = write_res {
                return Err(last_err.unwrap_or(write_err));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_pipe_formulas_match_herdr_core_and_isolate_custom_state_dir() {
        let user = sanitized_windows_user_from(Some("Alice-PC_1"));
        assert_eq!(user, "AlicePC1");
        assert_eq!(
            windows_core_pipe_path(&user, "default"),
            PathBuf::from(r"\\.\pipe\herdr-core-AlicePC1-default.sock")
        );
        assert_eq!(
            windows_daemon_pipe_path(&user, "default", None),
            PathBuf::from(r"\\.\pipe\herdr-keepd-AlicePC1-default")
        );
        let iso_a = windows_daemon_pipe_path(&user, "default", Some(r"C:\tmp\a"));
        let iso_b = windows_daemon_pipe_path(&user, "default", Some(r"C:\tmp\b"));
        assert_ne!(iso_a, iso_b);
        assert!(
            iso_a
                .to_string_lossy()
                .starts_with(r"\\.\pipe\herdr-keepd-AlicePC1-default-")
        );
    }
}
