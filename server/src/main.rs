mod config;
mod coordinator;
mod core_client;
mod domain;
mod hub;
mod platform;
mod protocol;
mod store;
mod tab_locks;
mod telemetry;
#[cfg(any(debug_assertions, feature = "ui-bridge"))]
mod ui_bridge;
mod workers;
mod ws_server;

use clap::{Parser, Subcommand};
use config::DaemonPaths;
use hub::Hub;
use protocol::{server_schema_range, SERVER_RELEASE_VERSION};
use serde_json::{json, Value};
use std::fs;
use std::process::{Command, Stdio};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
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
        /// Auto-exit once all herdr-app WebSocket clients disconnect (or parent app PID exits)
        #[arg(long)]
        managed_by_app: bool,
        /// Seconds after the last herdr-app disconnect before managed daemon exits (default: 5)
        #[arg(long)]
        idle_exit_secs: Option<u64>,
        #[arg(long, hide = true)]
        watch_pid: Option<u32>,
        /// Enable the QA/test UI monitoring & interaction bridge (also via HERDR_KEEP_UI_BRIDGE=1)
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        #[arg(long)]
        ui_bridge: bool,
    },
    /// Query and drive mounted UI bridge instances over the daemon socket
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    Ui {
        #[arg(long)]
        session: Option<String>,
        #[command(subcommand)]
        action: UiAction,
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
    Hook {
        agent: String,
        #[arg(long)]
        event: Option<String>,
    },
    /// Git hook entry point (`pre-push`): records branches pushed from Herdr terminals as pending PRs
    GitHook {
        event: String,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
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
    /// Receive binary tar.gz/bundle payload over stdin pipe into staged handoff directory
    StreamRecv {
        #[arg(long)]
        token: String,
        #[arg(long)]
        session: Option<String>,
    },
}

#[cfg(any(debug_assertions, feature = "ui-bridge"))]
#[derive(Subcommand)]
enum UiAction {
    /// List mounted UI bridge instances and active modals
    Instances,
    /// Capture an interactive UI snapshot across mounted mods/instances
    Snapshot {
        #[arg(long = "mod")]
        mods: Vec<String>,
        #[arg(long = "instance")]
        instances: Vec<String>,
        #[arg(long)]
        all_items: bool,
        #[arg(long)]
        timeout_ms: Option<u64>,
    },
    /// Query matching nodes across mounted UI bridge instances
    Query {
        #[arg(long = "mod")]
        mods: Vec<String>,
        #[arg(long = "instance")]
        instances: Vec<String>,
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        role: Option<String>,
        #[arg(long)]
        text_contains: Option<String>,
        #[arg(long)]
        state: Option<String>,
        #[arg(long)]
        visible: Option<bool>,
        #[arg(long)]
        enabled: Option<bool>,
        #[arg(long)]
        limit: Option<usize>,
    },
    /// Dispatch a UI action by ref or (instance + id)
    Act {
        /// Node ref (`<instanceId>@v<treeVersion>:<nodeId>`)
        #[arg(long = "ref")]
        node_ref: Option<String>,
        #[arg(long)]
        instance: Option<String>,
        #[arg(long)]
        id: Option<String>,
        /// Action (`click`, `double_click`, `right_click`, `hover`, `focus`, `blur`, `type`, `clear`, `key`, `toggle`, `select`, `scroll_to`, `scroll_to_item`)
        #[arg(long)]
        action: String,
        #[arg(long)]
        text: Option<String>,
        #[arg(long)]
        key: Option<String>,
        #[arg(long)]
        value: Option<String>,
        #[arg(long)]
        index: Option<usize>,
        #[arg(long)]
        item_key: Option<String>,
        #[arg(long)]
        force_stale: bool,
        #[arg(long)]
        allow_confirm: bool,
        #[arg(long)]
        reveal_hover: bool,
        #[arg(long)]
        timeout_ms: Option<u64>,
    },
    /// Wait until mounted UI bridge instances settle (and optional predicates pass)
    Wait {
        #[arg(long = "mod")]
        mods: Vec<String>,
        #[arg(long = "instance")]
        instances: Vec<String>,
        #[arg(long)]
        expect_id: Option<String>,
        #[arg(long)]
        expect_absent: Option<String>,
        #[arg(long)]
        expect_text: Option<String>,
        #[arg(long)]
        quiet_ms: Option<u64>,
        #[arg(long)]
        timeout_ms: Option<u64>,
    },
    /// Fetch buffered UI bridge events
    Events {
        #[arg(long)]
        since_seq: Option<u64>,
        #[arg(long)]
        limit: Option<usize>,
    },
}

#[derive(Clone, Default)]
struct ServeLifecycleOpts {
    managed_by_app: bool,
    idle_exit_secs: Option<u64>,
    watch_pid: Option<u32>,
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    ui_bridge: bool,
}

#[cfg(unix)]
fn is_transient_wrapper_comm(comm: &str) -> bool {
    let base = comm
        .trim()
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim_start_matches('-')
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "fish"
            | "ash"
            | "mksh"
            | "ksh"
            | "env"
            | "timeout"
            | "herdr-keepd"
    )
}

#[cfg(unix)]
fn parent_comm_name(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(s) = fs::read_to_string(format!("/proc/{}/comm", pid)) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    let out = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn resolve_app_watch_pid(opts: &ServeLifecycleOpts) -> Option<u32> {
    if let Some(pid) = opts.watch_pid {
        return (pid > 1).then_some(pid);
    }
    #[cfg(unix)]
    if opts.managed_by_app {
        let ppid = std::os::unix::process::parent_id();
        if ppid <= 1 {
            return None;
        }
        if parent_comm_name(ppid)
            .as_deref()
            .is_some_and(is_transient_wrapper_comm)
        {
            return None;
        }
        return Some(ppid);
    }
    None
}

fn spawn_app_lifecycle_watchdog(hub: std::sync::Arc<Hub>, opts: ServeLifecycleOpts) {
    if !opts.managed_by_app {
        return;
    }
    let idle_secs = opts.idle_exit_secs.unwrap_or(30).max(1);
    let startup_grace_secs = if opts.idle_exit_secs.is_some_and(|s| s < 5) {
        idle_secs.saturating_mul(4).max(5)
    } else {
        idle_secs.saturating_mul(3).max(30)
    };
    let notify = hub.app_client_notify();
    let mut shutdown_rx = hub.subscribe_shutdown();

    tokio::spawn(async move {
        // Phase 1: allow initial WebSocket connection before enforcing idle exit.
        let startup_deadline =
            tokio::time::Instant::now() + Duration::from_secs(startup_grace_secs);
        loop {
            if *shutdown_rx.borrow() {
                return;
            }
            if hub.saw_app_client() {
                break;
            }
            let notified = notify.notified();
            if hub.saw_app_client() {
                break;
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep_until(startup_deadline) => {
                    if !hub.saw_app_client() {
                        tracing::info!("managed-by-app startup grace elapsed with no herdr-app client; shutting down");
                        hub.shutdown();
                        return;
                    }
                }
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
            }
        }

        // Phase 2: validate watched parent PID once an app client is active (ignores transient wrappers).
        let watch_pid = opts
            .watch_pid
            .filter(|&p| p > 1 && platform::is_process_alive(p));

        let mut zero_since: Option<tokio::time::Instant> = None;
        loop {
            if *shutdown_rx.borrow() {
                return;
            }
            if let Some(wp) = watch_pid {
                if !platform::is_process_alive(wp) {
                    tracing::info!(
                        pid = wp,
                        "watched herdr-app PID exited; shutting down managed daemon"
                    );
                    hub.shutdown();
                    return;
                }
            }

            if hub.active_app_client_count() == 0 {
                let deadline = *zero_since.get_or_insert_with(|| {
                    tokio::time::Instant::now() + Duration::from_secs(idle_secs)
                });
                if tokio::time::Instant::now() >= deadline {
                    tracing::info!(
                        idle_secs,
                        "all herdr-app clients disconnected; shutting down managed daemon"
                    );
                    hub.shutdown();
                    return;
                }
                let notified = notify.notified();
                if hub.active_app_client_count() > 0 {
                    zero_since = None;
                    continue;
                }
                let poll_step = tokio::time::Instant::now() + Duration::from_secs(1);
                let next_wake = if watch_pid.is_some() {
                    deadline.min(poll_step)
                } else {
                    deadline
                };
                tokio::select! {
                    _ = notified => {}
                    _ = tokio::time::sleep_until(next_wake) => {}
                    res = shutdown_rx.changed() => {
                        if res.is_err() || *shutdown_rx.borrow() {
                            return;
                        }
                    }
                }
            } else {
                zero_since = None;
                let notified = notify.notified();
                if hub.active_app_client_count() == 0 {
                    continue;
                }
                if watch_pid.is_some() {
                    tokio::select! {
                        _ = notified => {}
                        _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                        res = shutdown_rx.changed() => {
                            if res.is_err() || *shutdown_rx.borrow() {
                                return;
                            }
                        }
                    }
                } else {
                    tokio::select! {
                        _ = notified => {}
                        res = shutdown_rx.changed() => {
                            if res.is_err() || *shutdown_rx.borrow() {
                                return;
                            }
                        }
                    }
                }
            }
        }
    });
}

fn spawn_detached_daemon(paths: &DaemonPaths, opts: &ServeLifecycleOpts) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(exe);
    cmd.arg("serve").arg("--session").arg(&paths.session);
    if let Some(p) = paths.bind_port {
        cmd.arg("--port").arg(p.to_string());
    }
    if opts.managed_by_app {
        cmd.arg("--managed-by-app");
        if let Some(secs) = opts.idle_exit_secs {
            cmd.arg("--idle-exit-secs").arg(secs.to_string());
        }
        if let Some(wp) = resolve_app_watch_pid(opts) {
            cmd.arg("--watch-pid").arg(wp.to_string());
        }
    }
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    if opts.ui_bridge {
        cmd.arg("--ui-bridge");
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    platform::configure_detached(&mut cmd);
    cmd.spawn()
        .map_err(|e| format!("Failed to spawn herdr-keepd serve: {}", e))?;
    Ok(())
}

async fn daemon_is_ready(paths: &DaemonPaths) -> bool {
    platform::connect_local(&paths.daemon_sock_path)
        .await
        .is_ok()
        && paths.ws_json_path.is_file()
}

async fn ensure_daemon_running(
    paths: &DaemonPaths,
    allow_autostart: bool,
    opts: &ServeLifecycleOpts,
) -> Result<(), String> {
    if daemon_is_ready(paths).await {
        return Ok(());
    }
    if !allow_autostart {
        return Err(format!(
            "herdr-keepd daemon is not running at {}",
            paths.daemon_sock_path.display()
        ));
    }
    spawn_detached_daemon(paths, opts)?;
    for _ in 0..80 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if daemon_is_ready(paths).await {
            return Ok(());
        }
    }
    Err(format!(
        "Timed out waiting for herdr-keepd socket and ws.json at {}",
        paths.daemon_sock_path.display()
    ))
}

async fn acquire_daemon_lock(paths: &DaemonPaths) -> Result<Option<fs::File>, String> {
    paths
        .ensure_state_dir()
        .map_err(|e| format!("Failed to create state dir: {}", e))?;
    let lock_file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&paths.daemon_lock_path)
        .map_err(|e| {
            format!(
                "Failed to open daemon lock {}: {}",
                paths.daemon_lock_path.display(),
                e
            )
        })?;

    match lock_file.try_lock() {
        Ok(()) => Ok(Some(lock_file)),
        Err(fs::TryLockError::WouldBlock) => {
            if platform::connect_local(&paths.daemon_sock_path)
                .await
                .is_ok()
            {
                eprintln!("herdr-keepd already running for session {}", paths.session);
                return Ok(None);
            }
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if platform::connect_local(&paths.daemon_sock_path)
                    .await
                    .is_ok()
                {
                    eprintln!("herdr-keepd already running for session {}", paths.session);
                    return Ok(None);
                }
                match lock_file.try_lock() {
                    Ok(()) => return Ok(Some(lock_file)),
                    Err(fs::TryLockError::WouldBlock) => continue,
                    Err(fs::TryLockError::Error(e)) => {
                        return Err(format!(
                            "Failed to acquire daemon lock {}: {}",
                            paths.daemon_lock_path.display(),
                            e
                        ));
                    }
                }
            }
            Err(format!(
                "Timed out waiting for existing herdr-keepd lock at {}",
                paths.daemon_lock_path.display()
            ))
        }
        Err(fs::TryLockError::Error(e)) => Err(format!(
            "Failed to acquire daemon lock {}: {}",
            paths.daemon_lock_path.display(),
            e
        )),
    }
}

async fn run_serve(paths: DaemonPaths, opts: ServeLifecycleOpts) -> i32 {
    let _lock_file = match acquire_daemon_lock(&paths).await {
        Ok(Some(f)) => f,
        Ok(None) => return 0,
        Err(e) => {
            eprintln!("{}", e);
            return 1;
        }
    };
    let hub = match Hub::start(paths.clone()).await {
        Ok(h) => h,
        Err(e) => {
            eprintln!("herdr-keepd serve error: {}", e);
            return 1;
        }
    };
    hub.set_managed_by_app(opts.managed_by_app);
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    hub.ui_bridge
        .set_enabled(resolve_ui_bridge_enabled(opts.ui_bridge));
    let port = match ws_server::start_servers(hub.clone()).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("herdr-keepd listener error: {}", e);
            return 1;
        }
    };
    spawn_app_lifecycle_watchdog(hub.clone(), opts);
    tracing::info!(
        "herdr-keepd {} listening on ws://127.0.0.1:{}/ws and {}",
        SERVER_RELEASE_VERSION,
        port,
        paths.daemon_sock_path.display()
    );

    let mut shutdown_rx = hub.subscribe_shutdown();
    let ipc_shutdown = async {
        while !*shutdown_rx.borrow() {
            if shutdown_rx.changed().await.is_err() {
                break;
            }
        }
    };

    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigint = signal(SignalKind::interrupt()).expect("sigint");
        let mut sigterm = signal(SignalKind::terminate()).expect("sigterm");
        tokio::select! {
            _ = sigint.recv() => {}
            _ = sigterm.recv() => {}
            _ = ipc_shutdown => {}
        }
    }
    #[cfg(not(unix))]
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = ipc_shutdown => {}
        }
    }

    hub.shutdown();
    tokio::time::sleep(std::time::Duration::from_millis(350)).await;
    let store_shutdown = std::sync::Arc::clone(&hub.store);
    let _ = tokio::task::spawn_blocking(move || store_shutdown.checkpoint_and_vacuum(true)).await;
    platform::cleanup_local_endpoint(&paths.daemon_sock_path);
    let _ = fs::remove_file(&paths.ws_json_path);
    let _ = fs::remove_file(&paths.pid_path);
    drop(_lock_file);
    0
}

#[derive(Debug, PartialEq, Eq)]
enum ConnectFrame1Check {
    PeerHello,
    Rejected { id: Value },
}

fn classify_connect_frame1(raw_trimmed: &str) -> ConnectFrame1Check {
    match serde_json::from_str::<Value>(raw_trimmed) {
        Ok(Value::Object(map)) => {
            if map.get("type").and_then(|v| v.as_str()) == Some("peer_hello") {
                ConnectFrame1Check::PeerHello
            } else {
                ConnectFrame1Check::Rejected {
                    id: map.get("id").cloned().unwrap_or(Value::Null),
                }
            }
        }
        Ok(_) | Err(_) => ConnectFrame1Check::Rejected { id: Value::Null },
    }
}

async fn run_connect(paths: DaemonPaths, no_autostart: bool) -> i32 {
    if let Err(e) =
        ensure_daemon_running(&paths, !no_autostart, &ServeLifecycleOpts::default()).await
    {
        eprintln!("{}", e);
        return 1;
    }
    let mut stdin_reader = BufReader::new(tokio::io::stdin());
    let mut stdout = tokio::io::stdout();

    // Enforce peer_hello as frame 1 before forwarding anything to daemon.sock so remote
    // SSH callers cannot impersonate a local client and bypass ConnContext::is_peer checks.
    let mut first_line = String::new();
    loop {
        first_line.clear();
        match stdin_reader.read_line(&mut first_line).await {
            Ok(0) => return 0,
            Ok(_) if first_line.trim().is_empty() => continue,
            Ok(_) => break,
            Err(_) => return 1,
        }
    }
    if let ConnectFrame1Check::Rejected { id } = classify_connect_frame1(first_line.trim()) {
        let err = json!({
            "type": "peer_welcome",
            "id": id,
            "ok": false,
            "error": {
                "code": "peer_handshake_required",
                "message": "herdr-keepd connect requires frame 1 to be peer_hello"
            }
        });
        let mut msg = serde_json::to_string(&err).unwrap_or_default();
        msg.push('\n');
        let _ = stdout.write_all(msg.as_bytes()).await;
        let _ = stdout.flush().await;
        return 1;
    }

    let stream = match platform::connect_local(&paths.daemon_sock_path).await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("connect error: {}", e);
            return 1;
        }
    };
    let (sock_r, mut sock_w) = platform::split_client(stream);
    if sock_w.write_all(first_line.as_bytes()).await.is_err() || sock_w.flush().await.is_err() {
        return 1;
    }
    let mut sock_reader = BufReader::new(sock_r);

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
    let sock_ok = platform::connect_local(&paths.daemon_sock_path)
        .await
        .is_ok();
    let pid: Option<u32> = ws_val
        .as_ref()
        .and_then(|v| v.get("pid").and_then(|x| x.as_u64()))
        .map(|n| n as u32)
        .or_else(|| {
            fs::read_to_string(&paths.pid_path)
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
        });

    let managed_by_app = ws_val
        .as_ref()
        .and_then(|v| v.get("managed_by_app").and_then(|x| x.as_bool()))
        .unwrap_or(false);

    let payload = json!({
        "running": sock_ok,
        "session": paths.session,
        "version": SERVER_RELEASE_VERSION,
        "schema_range": { "min": range.min, "max": range.max },
        "pid": pid,
        "managed_by_app": managed_by_app,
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

#[cfg(any(debug_assertions, feature = "ui-bridge"))]
fn resolve_ui_bridge_enabled(flag: bool) -> bool {
    if flag {
        return true;
    }
    std::env::var("HERDR_KEEP_UI_BRIDGE").ok().is_some_and(|v| {
        let s = v.trim();
        s == "1" || s.eq_ignore_ascii_case("true") || s.eq_ignore_ascii_case("yes")
    })
}

#[cfg(any(debug_assertions, feature = "ui-bridge"))]
async fn run_ui_cli(paths: &DaemonPaths, action: UiAction) -> i32 {
    let (method, params) = match action {
        UiAction::Instances => ("ui.instances", json!({})),
        UiAction::Snapshot {
            mods,
            instances,
            all_items,
            timeout_ms,
        } => {
            let mut p = serde_json::Map::new();
            if !mods.is_empty() {
                p.insert("mods".to_string(), json!(mods));
            }
            if !instances.is_empty() {
                p.insert("instances".to_string(), json!(instances));
            }
            if all_items {
                p.insert("allItems".to_string(), json!(true));
            }
            if let Some(ms) = timeout_ms {
                p.insert("timeoutMs".to_string(), json!(ms));
            }
            ("ui.snapshot", Value::Object(p))
        }
        UiAction::Query {
            mods,
            instances,
            id,
            role,
            text_contains,
            state,
            visible,
            enabled,
            limit,
        } => {
            let mut p = serde_json::Map::new();
            if !mods.is_empty() {
                p.insert("mods".to_string(), json!(mods));
            }
            if !instances.is_empty() {
                p.insert("instances".to_string(), json!(instances));
            }
            if let Some(v) = id {
                p.insert("id".to_string(), json!(v));
            }
            if let Some(v) = role {
                p.insert("role".to_string(), json!(v));
            }
            if let Some(v) = text_contains {
                p.insert("textContains".to_string(), json!(v));
            }
            if let Some(v) = state {
                p.insert("state".to_string(), json!(v));
            }
            if let Some(v) = visible {
                p.insert("visible".to_string(), json!(v));
            }
            if let Some(v) = enabled {
                p.insert("enabled".to_string(), json!(v));
            }
            if let Some(v) = limit {
                p.insert("limit".to_string(), json!(v));
            }
            ("ui.query", Value::Object(p))
        }
        UiAction::Act {
            node_ref,
            instance,
            id,
            action,
            text,
            key,
            value,
            index,
            item_key,
            force_stale,
            allow_confirm,
            reveal_hover,
            timeout_ms,
        } => {
            let mut p = serde_json::Map::new();
            if let Some(v) = node_ref {
                p.insert("ref".to_string(), json!(v));
            }
            if let Some(v) = instance {
                p.insert("instance".to_string(), json!(v));
            }
            if let Some(v) = id {
                p.insert("id".to_string(), json!(v));
            }
            p.insert("action".to_string(), json!(action));
            if let Some(v) = text {
                p.insert("text".to_string(), json!(v));
            }
            if let Some(v) = key {
                p.insert("key".to_string(), json!(v));
            }
            if let Some(v) = value {
                p.insert("value".to_string(), json!(v));
            }
            if let Some(v) = index {
                p.insert("index".to_string(), json!(v));
            }
            if let Some(v) = item_key {
                p.insert("itemKey".to_string(), json!(v));
            }
            if force_stale {
                p.insert("forceStale".to_string(), json!(true));
            }
            if allow_confirm {
                p.insert("allowConfirm".to_string(), json!(true));
            }
            if reveal_hover {
                p.insert("revealHover".to_string(), json!(true));
            }
            if let Some(v) = timeout_ms {
                p.insert("timeoutMs".to_string(), json!(v));
            }
            ("ui.act", Value::Object(p))
        }
        UiAction::Wait {
            mods,
            instances,
            expect_id,
            expect_absent,
            expect_text,
            quiet_ms,
            timeout_ms,
        } => {
            let mut p = serde_json::Map::new();
            if !mods.is_empty() {
                p.insert("mods".to_string(), json!(mods));
            }
            if !instances.is_empty() {
                p.insert("instances".to_string(), json!(instances));
            }
            if let Some(v) = expect_id {
                p.insert("expectId".to_string(), json!(v));
            }
            if let Some(v) = expect_absent {
                p.insert("expectAbsent".to_string(), json!(v));
            }
            if let Some(v) = expect_text {
                p.insert("expectText".to_string(), json!(v));
            }
            if let Some(v) = quiet_ms {
                p.insert("quietMs".to_string(), json!(v));
            }
            if let Some(v) = timeout_ms {
                p.insert("timeoutMs".to_string(), json!(v));
            }
            ("ui.wait_settle", Value::Object(p))
        }
        UiAction::Events { since_seq, limit } => {
            let mut p = serde_json::Map::new();
            if let Some(v) = since_seq {
                p.insert("sinceSeq".to_string(), json!(v));
            }
            if let Some(v) = limit {
                p.insert("limit".to_string(), json!(v));
            }
            ("ui.events", Value::Object(p))
        }
    };

    let stream = match platform::connect_local(&paths.daemon_sock_path).await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Failed to connect to daemon socket: {}", e);
            return 1;
        }
    };
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);

    let hello = json!({
        "type": "hello",
        "id": "ui-hello",
        "client": {
            "kind": "cli",
            "name": "herdr-keepd-ui",
            "version": SERVER_RELEASE_VERSION,
            "schema_version": server_schema_range().max,
            "subscribe_events": false,
        },
    });
    let mut hello_line = serde_json::to_string(&hello).unwrap_or_default();
    hello_line.push('\n');
    if write_half.write_all(hello_line.as_bytes()).await.is_err()
        || write_half.flush().await.is_err()
    {
        eprintln!("Failed to send hello frame");
        return 1;
    }

    let mut welcome_line = String::new();
    match tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut welcome_line)).await {
        Ok(Ok(n)) if n > 0 => {
            let val: Value = serde_json::from_str(welcome_line.trim()).unwrap_or(Value::Null);
            if val.get("ok").and_then(|x| x.as_bool()) != Some(true) {
                eprintln!("{}", welcome_line.trim());
                return 1;
            }
        }
        _ => {
            eprintln!("Timed out waiting for daemon welcome frame");
            return 1;
        }
    }

    let req = json!({
        "type": "req",
        "id": "ui-1",
        "method": method,
        "params": params,
    });
    let mut req_line = serde_json::to_string(&req).unwrap_or_default();
    req_line.push('\n');
    if write_half.write_all(req_line.as_bytes()).await.is_err() || write_half.flush().await.is_err()
    {
        eprintln!("Failed to send {} request", method);
        return 1;
    }

    loop {
        let mut resp_line = String::new();
        match tokio::time::timeout(Duration::from_secs(35), reader.read_line(&mut resp_line)).await
        {
            Ok(Ok(n)) if n > 0 => {
                let Ok(val) = serde_json::from_str::<Value>(resp_line.trim()) else {
                    continue;
                };
                if val.get("id").and_then(|x| x.as_str()) != Some("ui-1") {
                    continue;
                }
                if val.get("ok").and_then(|x| x.as_bool()) == Some(true) {
                    let result = val.get("result").cloned().unwrap_or(Value::Null);
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&result)
                            .unwrap_or_else(|_| "null".to_string())
                    );
                    return 0;
                }
                eprintln!("{}", resp_line.trim());
                return 1;
            }
            _ => {
                eprintln!("Timed out waiting for {} response", method);
                return 1;
            }
        }
    }
}

async fn run_stop(paths: &DaemonPaths) -> i32 {
    platform::stop_daemon(
        &paths.daemon_sock_path,
        &paths.ws_json_path,
        &paths.pid_path,
    )
    .await
}

fn main() {
    let cli = Cli::parse();
    let sync_exit: Option<i32> = match &cli.command {
        Commands::Version { json: as_json } => {
            let range = server_schema_range();
            if *as_json {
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
            Some(0)
        }
        Commands::Hook { agent, event } => Some(run_hook_cli(agent, event.as_deref())),
        Commands::GitHook { event, args } => {
            Some(workers::pending_prs::run_git_hook_cli(event, args))
        }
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
                (*offset).unwrap_or(0),
                (*limit).unwrap_or(100),
                query.as_deref().unwrap_or(""),
            );
            print!("{}", format_dirs_tsv(&res));
            Some(if res.error.is_some() { 2 } else { 0 })
        }
        Commands::Files {
            path,
            offset,
            limit,
            query,
        } => {
            let res = list_files(
                path.as_deref().unwrap_or("~"),
                (*offset).unwrap_or(0),
                (*limit).unwrap_or(120),
                query.as_deref().unwrap_or(""),
            );
            print!("{}", format_files_tsv(&res));
            Some(if res.error.is_some() { 2 } else { 0 })
        }
        Commands::Repos { limit, specs } => {
            let repos = discover_repos((*limit).unwrap_or(40), specs);
            for r in repos {
                println!("REPO\t{}\t{}\t{}\t{}", r.path, r.name, r.branch, r.mtime_ms);
            }
            Some(0)
        }
        Commands::Session { agent, cwd } => {
            let res = discover_session(agent, cwd.as_deref().unwrap_or(""));
            println!(
                "{{\"sessionId\":{},\"sessionFile\":{}}}",
                serde_json::to_string(&res.session_id).unwrap_or_else(|_| "\"\"".into()),
                serde_json::to_string(&res.session_file).unwrap_or_else(|_| "\"\"".into()),
            );
            Some(0)
        }
        Commands::StreamRecv { token, session } => {
            let paths = config::DaemonPaths::resolve(session.as_deref(), None);
            match workers::handoff::stream::run_stream_recv_cli(&paths, token) {
                Ok(v) => {
                    println!("{}", v);
                    Some(0)
                }
                Err(e) => {
                    eprintln!("herdr-keepd stream-recv failed: {}", e);
                    Some(1)
                }
            }
        }
        Commands::Serve { .. }
        | Commands::Connect { .. }
        | Commands::Status { .. }
        | Commands::Stop { .. } => None,
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        Commands::Ui { .. } => None,
    };

    if let Some(code) = sync_exit {
        std::process::exit(code);
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    let code = rt.block_on(async move {
        let mut telemetry_guard = telemetry::init_telemetry();
        let code = match cli.command {
            Commands::Serve {
                session,
                port,
                daemon,
                managed_by_app,
                idle_exit_secs,
                watch_pid,
                #[cfg(any(debug_assertions, feature = "ui-bridge"))]
                ui_bridge,
            } => {
                let paths = DaemonPaths::resolve(session.as_deref(), port);
                #[cfg(any(debug_assertions, feature = "ui-bridge"))]
                let ui_bridge_resolved = resolve_ui_bridge_enabled(ui_bridge);
                let opts = ServeLifecycleOpts {
                    managed_by_app,
                    idle_exit_secs,
                    watch_pid,
                    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
                    ui_bridge: ui_bridge_resolved,
                };
                if daemon {
                    let no_daemon_paths = DaemonPaths {
                        bind_port: port,
                        ..paths.clone()
                    };
                    match ensure_daemon_running(&no_daemon_paths, true, &opts).await {
                        Ok(()) => 0,
                        Err(e) => {
                            eprintln!("{}", e);
                            1
                        }
                    }
                } else {
                    run_serve(paths, opts).await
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
                run_stop(&paths).await
            }
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Commands::Ui { session, action } => {
                let paths = DaemonPaths::resolve(session.as_deref(), None);
                run_ui_cli(&paths, action).await
            }
            Commands::Version { .. }
            | Commands::Hook { .. }
            | Commands::GitHook { .. }
            | Commands::Dirs { .. }
            | Commands::Files { .. }
            | Commands::Repos { .. }
            | Commands::Session { .. }
            | Commands::StreamRecv { .. } => unreachable!(),
        };
        telemetry_guard.shutdown();
        code
    });
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn transient_wrapper_comms_are_filtered_out() {
        assert!(is_transient_wrapper_comm("sh"));
        assert!(is_transient_wrapper_comm("/bin/zsh"));
        assert!(is_transient_wrapper_comm("-bash"));
        assert!(is_transient_wrapper_comm("herdr-keepd"));
        assert!(!is_transient_wrapper_comm("herdr-app"));
        assert!(!is_transient_wrapper_comm(
            "/Applications/Herdr.app/Contents/MacOS/herdr-app"
        ));
    }

    #[tokio::test]
    async fn daemon_is_ready_requires_both_local_socket_and_ws_json() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let mut paths = DaemonPaths::resolve(Some("ready-test"), None);
        paths.state_dir = tmp.path().to_path_buf();
        paths.db_path = paths.state_dir.join("state.db");
        paths.daemon_sock_path = platform::test_local_endpoint(tmp.path(), "daemon.sock");
        paths.daemon_lock_path = paths.state_dir.join("daemon.lock");
        paths.ws_json_path = paths.state_dir.join("ws.json");
        paths.pid_path = paths.state_dir.join("daemon.pid");

        let mut listener = platform::LocalListener::bind(&paths.daemon_sock_path).expect("bind");
        let accept_connections =
            tokio::spawn(async move { while listener.accept().await.is_ok() {} });
        assert!(!daemon_is_ready(&paths).await);

        std::fs::write(&paths.ws_json_path, b"{\"port\":1234}\n").expect("write ws.json");
        assert!(daemon_is_ready(&paths).await);
        accept_connections.abort();
    }

    #[test]
    fn connect_frame1_requires_peer_hello() {
        assert_eq!(
            classify_connect_frame1(r#"{"type":"peer_hello","id":"p1"}"#),
            ConnectFrame1Check::PeerHello
        );
        assert_eq!(
            classify_connect_frame1(
                r#"{"type":"hello","id":"spoof-1","client":{"kind":"ui-cli"}}"#
            ),
            ConnectFrame1Check::Rejected {
                id: json!("spoof-1")
            }
        );
        assert_eq!(
            classify_connect_frame1("not-json"),
            ConnectFrame1Check::Rejected { id: Value::Null }
        );
    }
}
