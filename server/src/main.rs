mod config;
mod core_client;
mod hub;
mod protocol;
mod store;
mod telemetry;
mod workers;
mod ws_server;

use clap::{Parser, Subcommand};
use config::DaemonPaths;
use hub::Hub;
use protocol::{server_schema_range, SERVER_RELEASE_VERSION};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use workers::fs_api::{discover_repos, format_dirs_tsv, format_files_tsv, list_dirs, list_files};
use workers::sessions::{discover_session, run_hook_cli};

#[derive(Parser)]
#[command(
    name = "herdr-keepd",
    about = "Stateful workspace daemon & SSH hub for herdr-keep"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run the stateful Keep daemon and WebSocket server
    Serve {
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        port: Option<u16>,
        /// Spawn detached in background and exit once ws.json / daemon.sock are ready
        #[arg(long)]
        daemon: bool,
    },
    /// Speak versioned NDJSON protocol over stdin/stdout (used by ssh <target> herdr-keepd connect)
    Connect {
        #[arg(long)]
        session: Option<String>,
        /// Do not auto-start the local daemon if daemon.sock is not yet running
        #[arg(long)]
        no_autostart: bool,
    },
    /// Print daemon status
    Status {
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Stop a running daemon gracefully
    Stop {
        #[arg(long)]
        session: Option<String>,
    },
    /// Print binary release version and supported schema version range
    Version {
        #[arg(long)]
        json: bool,
    },
    /// Agent hook entry point
    Hook { agent: String },
    /// Directory listing helper
    Dirs {
        path: Option<String>,
        show_hidden: Option<String>,
        offset: Option<usize>,
        limit: Option<usize>,
        query: Option<String>,
    },
    /// File listing helper
    Files {
        path: Option<String>,
        offset: Option<usize>,
        limit: Option<usize>,
        query: Option<String>,
    },
    /// Git repository scanner
    Repos {
        limit: Option<usize>,
        specs: Vec<String>,
    },
    /// Agent session discovery helper
    Session { agent: String, cwd: Option<String> },
}

fn spawn_detached_daemon(paths: &DaemonPaths) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(exe);
    cmd.arg("serve").arg("--session").arg(&paths.session);
    if let Some(p) = paths.bind_port {
        cmd.arg("--port").arg(p.to_string());
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    cmd.spawn()
        .map_err(|e| format!("Failed to spawn herdr-keepd serve: {}", e))?;
    Ok(())
}

async fn ensure_daemon_running(paths: &DaemonPaths, allow_autostart: bool) -> Result<(), String> {
    if UnixStream::connect(&paths.daemon_sock_path).await.is_ok() {
        return Ok(());
    }
    if !allow_autostart {
        return Err(format!(
            "herdr-keepd daemon is not running at {}",
            paths.daemon_sock_path.display()
        ));
    }
    spawn_detached_daemon(paths)?;
    for _ in 0..80 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if UnixStream::connect(&paths.daemon_sock_path).await.is_ok() {
            return Ok(());
        }
    }
    Err(format!(
        "Timed out waiting for herdr-keepd socket at {}",
        paths.daemon_sock_path.display()
    ))
}

async fn run_serve(paths: DaemonPaths) -> i32 {
    let hub = match Hub::start(paths.clone()).await {
        Ok(h) => h,
        Err(e) => {
            eprintln!("herdr-keepd serve error: {}", e);
            return 1;
        }
    };
    let port = match ws_server::start_servers(hub.clone()).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("herdr-keepd listener error: {}", e);
            return 1;
        }
    };
    tracing::info!(
        "herdr-keepd {} listening on ws://127.0.0.1:{}/ws and {}",
        SERVER_RELEASE_VERSION,
        port,
        paths.daemon_sock_path.display()
    );

    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigint = signal(SignalKind::interrupt()).expect("sigint");
        let mut sigterm = signal(SignalKind::terminate()).expect("sigterm");
        tokio::select! {
            _ = sigint.recv() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }

    hub.shutdown();
    let _ = fs::remove_file(&paths.ws_json_path);
    let _ = fs::remove_file(&paths.daemon_sock_path);
    let _ = fs::remove_file(&paths.pid_path);
    0
}

async fn run_connect(paths: DaemonPaths, no_autostart: bool) -> i32 {
    if let Err(e) = ensure_daemon_running(&paths, !no_autostart).await {
        eprintln!("{}", e);
        return 1;
    }
    let stream = match UnixStream::connect(&paths.daemon_sock_path).await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("connect error: {}", e);
            return 1;
        }
    };
    let (sock_r, mut sock_w) = stream.into_split();
    let mut stdin_reader = BufReader::new(tokio::io::stdin());
    let mut sock_reader = BufReader::new(sock_r);
    let mut stdout = tokio::io::stdout();

    let t1 = tokio::spawn(async move {
        let mut line = String::new();
        loop {
            line.clear();
            match stdin_reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if sock_w.write_all(line.as_bytes()).await.is_err()
                        || sock_w.flush().await.is_err()
                    {
                        break;
                    }
                }
            }
        }
    });

    let t2 = tokio::spawn(async move {
        let mut line = String::new();
        loop {
            line.clear();
            match sock_reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if stdout.write_all(line.as_bytes()).await.is_err()
                        || stdout.flush().await.is_err()
                    {
                        break;
                    }
                }
            }
        }
    });

    tokio::select! {
        _ = t1 => {}
        _ = t2 => {}
    }
    0
}

async fn run_status(paths: DaemonPaths, as_json: bool) -> i32 {
    let range = server_schema_range();
    let ws_val: Option<Value> = fs::read_to_string(&paths.ws_json_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let sock_ok = UnixStream::connect(&paths.daemon_sock_path).await.is_ok();
    let pid: Option<u32> = ws_val
        .as_ref()
        .and_then(|v| v.get("pid").and_then(|x| x.as_u64()))
        .map(|n| n as u32)
        .or_else(|| {
            fs::read_to_string(&paths.pid_path)
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
        });

    let payload = json!({
        "running": sock_ok,
        "session": paths.session,
        "version": SERVER_RELEASE_VERSION,
        "schema_range": { "min": range.min, "max": range.max },
        "pid": pid,
        "state_dir": paths.state_dir,
        "socket": paths.daemon_sock_path,
        "ws": ws_val,
    });
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_default()
        );
    } else if sock_ok {
        println!(
            "herdr-keepd {} running (session={}, schema=[{}..={}], ws={})",
            SERVER_RELEASE_VERSION,
            paths.session,
            range.min,
            range.max,
            ws_val
                .as_ref()
                .and_then(|v| v.get("url").and_then(|x| x.as_str()))
                .unwrap_or("n/a")
        );
    } else {
        println!("herdr-keepd not running (session={})", paths.session);
    }
    0
}

fn run_stop(paths: &DaemonPaths) -> i32 {
    let pid_opt = fs::read_to_string(&paths.pid_path)
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok())
        .or_else(|| {
            fs::read_to_string(&paths.ws_json_path)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v.get("pid").and_then(|x| x.as_i64()))
                .map(|n| n as i32)
        });
    if let Some(pid) = pid_opt {
        let _ = Command::new("kill")
            .arg("-TERM")
            .arg(pid.to_string())
            .status();
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(50));
            if !paths.daemon_sock_path.exists() {
                break;
            }
        }
    }
    let _ = fs::remove_file(&paths.ws_json_path);
    let _ = fs::remove_file(&paths.daemon_sock_path);
    let _ = fs::remove_file(&paths.pid_path);
    0
}

#[tokio::main]
async fn main() {
    let mut telemetry_guard = telemetry::init_telemetry();

    let cli = Cli::parse();
    let code = match cli.command {
        Commands::Version { json: as_json } => {
            let range = server_schema_range();
            if as_json {
                println!(
                    "{}",
                    json!({
                        "version": SERVER_RELEASE_VERSION,
                        "schema_range": { "min": range.min, "max": range.max },
                    })
                );
            } else {
                println!(
                    "herdr-keepd {} (schema range: {}..={})",
                    SERVER_RELEASE_VERSION, range.min, range.max
                );
            }
            0
        }
        Commands::Serve {
            session,
            port,
            daemon,
        } => {
            let paths = DaemonPaths::resolve(session.as_deref(), port);
            if daemon {
                let no_daemon_paths = DaemonPaths {
                    bind_port: port,
                    ..paths.clone()
                };
                if UnixStream::connect(&paths.daemon_sock_path).await.is_ok() {
                    0
                } else {
                    match ensure_daemon_running(&no_daemon_paths, true).await {
                        Ok(()) => 0,
                        Err(e) => {
                            eprintln!("{}", e);
                            1
                        }
                    }
                }
            } else {
                run_serve(paths).await
            }
        }
        Commands::Connect {
            session,
            no_autostart,
        } => {
            let paths = DaemonPaths::resolve(session.as_deref(), None);
            run_connect(paths, no_autostart).await
        }
        Commands::Status { session, json } => {
            let paths = DaemonPaths::resolve(session.as_deref(), None);
            run_status(paths, json).await
        }
        Commands::Stop { session } => {
            let paths = DaemonPaths::resolve(session.as_deref(), None);
            run_stop(&paths)
        }
        Commands::Hook { agent } => run_hook_cli(&agent),
        Commands::Dirs {
            path,
            show_hidden,
            offset,
            limit,
            query,
        } => {
            let res = list_dirs(
                path.as_deref().unwrap_or("~"),
                show_hidden.as_deref() == Some("1"),
                offset.unwrap_or(0),
                limit.unwrap_or(100),
                query.as_deref().unwrap_or(""),
            );
            print!("{}", format_dirs_tsv(&res));
            if res.error.is_some() {
                2
            } else {
                0
            }
        }
        Commands::Files {
            path,
            offset,
            limit,
            query,
        } => {
            let res = list_files(
                path.as_deref().unwrap_or("~"),
                offset.unwrap_or(0),
                limit.unwrap_or(120),
                query.as_deref().unwrap_or(""),
            );
            print!("{}", format_files_tsv(&res));
            if res.error.is_some() {
                2
            } else {
                0
            }
        }
        Commands::Repos { limit, specs } => {
            let repos = discover_repos(limit.unwrap_or(40), &specs);
            for r in repos {
                println!("REPO\t{}\t{}\t{}\t{}", r.path, r.name, r.branch, r.mtime_ms);
            }
            0
        }
        Commands::Session { agent, cwd } => {
            let res = discover_session(&agent, cwd.as_deref().unwrap_or(""));
            println!(
                "{{\"sessionId\":{},\"sessionFile\":{}}}",
                serde_json::to_string(&res.session_id).unwrap_or_else(|_| "\"\"".into()),
                serde_json::to_string(&res.session_file).unwrap_or_else(|_| "\"\"".into()),
            );
            0
        }
    };
    telemetry_guard.shutdown();
    if code != 0 {
        std::process::exit(code);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_version_command_parses() {
        assert!(Cli::try_parse_from(["herdr-keepd", "version", "--json"]).is_ok());
    }
}
