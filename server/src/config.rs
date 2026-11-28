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
    pub ws_json_path: PathBuf,
    pub pid_path: PathBuf,
    pub core_sock_path: PathBuf,
    pub app_home: PathBuf,
    pub bind_port: Option<u16>,
}

pub fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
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
        let state_dir = env::var_os("HERDR_KEEPD_STATE_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/state/herdr-keepd").join(&sess));

        let core_sock_path = env::var_os("HERDR_CORE_SOCK")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                home.join(".local/state/herdr-core")
                    .join(&sess)
                    .join(format!("{}.sock", sess))
            });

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
            daemon_sock_path: state_dir.join("daemon.sock"),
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
    }
    fs::rename(&tmp, path)?;
    Ok(())
}
