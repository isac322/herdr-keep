//! One machine = one SSH connection carrying herdr-core and (when installed) herdr-keepd.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};

use crate::hc::{Hc, StreamMsg};
use crate::keepd::Keepd;
use crate::ssh::{self, SshHandle, Target};
use crate::term::{AttachStream, TermTheme, TerminalListener, TerminalSession};
use crate::{CoreError, KeySigner, runtime};

#[derive(uniffi::Record, Clone)]
pub struct MachineConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    /// `SHA256:…` fingerprint accepted earlier; None on first contact.
    pub pinned_host_key: Option<String>,
    pub client_version: String,
}

#[derive(uniffi::Record)]
pub struct ConnectInfo {
    pub host_key_fingerprint: String,
    pub used_legacy_key: bool,
    pub core_id: String,
    pub core_name: String,
    pub core_version: String,
    pub hc_features: Vec<String>,
    pub keepd_available: bool,
    pub keepd_version: Option<String>,
    /// Why Keep features are off on this machine, if they are.
    pub keepd_error: Option<String>,
}

#[derive(uniffi::Record)]
pub struct AttachRequest {
    /// `t7`, a name, or `machine/t7`.
    pub terminal: String,
    pub cols: u16,
    pub rows: u16,
    /// Watch only: never type or resize.
    pub observe: bool,
    /// Join passively: take the size only if nobody leads.
    pub resumed: bool,
}

#[derive(uniffi::Record)]
pub struct ExecOutput {
    pub code: Option<u32>,
    pub stdout: String,
    pub stderr: String,
}

#[uniffi::export(with_foreign)]
pub trait MachineListener: Send + Sync {
    /// herdr-core notification (`event`, `heartbeat`, `missed`, or the
    /// synthetic `snapshot` sent right after subscribing), as JSON.
    fn on_hc_event(&self, json: String);
    /// herdr-keepd push event (`{"type":"event","event":…,"data":…}`), as JSON.
    fn on_keep_event(&self, json: String);
    fn on_disconnected(&self, reason: String);
}

struct Conn {
    ssh: Arc<SshHandle>,
    hc: Arc<Hc>,
    keepd: Option<Arc<Keepd>>,
}

#[derive(uniffi::Object)]
pub struct Machine {
    cfg: MachineConfig,
    listener: Arc<dyn MachineListener>,
    conn: Mutex<Option<Conn>>,
    down: Arc<AtomicBool>,
}

/// Run a future on the core runtime (UniFFI polls it from the foreign side).
async fn on_rt<F>(f: F) -> F::Output
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    runtime().spawn(f).await.expect("core task panicked")
}

/// Command variants tried in order: a plain PATH lookup, then a login shell
/// (macOS/nix PATH set in profiles), then the installer's default location.
fn command_variants(cmd: &str) -> Vec<String> {
    vec![
        cmd.to_owned(),
        format!("exec \"${{SHELL:-/bin/sh}}\" -lc '{cmd}'"),
        format!("exec ~/.local/bin/{cmd}"),
    ]
}

const RPC_TIMEOUT: Duration = Duration::from_secs(45);

impl Machine {
    fn target(&self) -> Target<'_> {
        Target {
            host: &self.cfg.host,
            port: self.cfg.port,
            user: &self.cfg.user,
            pinned_host_key: self.cfg.pinned_host_key.as_deref(),
        }
    }

    async fn open_hc(&self, ssh: &SshHandle, down: Arc<AtomicBool>) -> Result<Arc<Hc>, CoreError> {
        let mut last = CoreError::Unavailable {
            detail: "herdr-core (hc) not found on this machine".into(),
        };
        for cmd in command_variants("hc connect") {
            let ch = ssh.channel_open_session().await.map_err(CoreError::other)?;
            ch.exec(true, cmd.as_str())
                .await
                .map_err(CoreError::other)?;
            let listener = self.listener.clone();
            let on_event = Arc::new(move |v: Value| listener.on_hc_event(v.to_string()));
            let listener = self.listener.clone();
            let d = down.clone();
            let on_close = Arc::new(move |reason: String| {
                if !d.swap(true, Ordering::SeqCst) {
                    listener.on_disconnected(reason);
                }
            });
            match Hc::start(ch.into_stream(), on_event, on_close).await {
                Ok(hc) => return Ok(hc),
                Err(e @ CoreError::Unavailable { .. }) => last = e,
                Err(e) => return Err(e),
            }
        }
        Err(last)
    }

    async fn keepd_socket(ssh: &SshHandle) -> Result<(String, String), CoreError> {
        let mut last = "herdr-keepd is not installed on this machine".to_string();
        for cmd in command_variants("herdr-keepd status --json") {
            let out = ssh::exec(ssh, &cmd, Duration::from_secs(20)).await?;
            let Ok(v) = serde_json::from_slice::<Value>(&out.stdout) else {
                if !out.stderr.is_empty() {
                    last = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                }
                continue;
            };
            if v.get("running").and_then(Value::as_bool) != Some(true) {
                return Err(CoreError::Unavailable {
                    detail: "herdr-keepd is installed but not running".into(),
                });
            }
            let sock =
                v.get("socket")
                    .and_then(Value::as_str)
                    .ok_or_else(|| CoreError::Unavailable {
                        detail: "herdr-keepd did not report its socket".into(),
                    })?;
            let version = v
                .get("version")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            return Ok((sock.to_owned(), version));
        }
        Err(CoreError::Unavailable { detail: last })
    }

    async fn open_keepd(
        &self,
        ssh: &SshHandle,
        down: Arc<AtomicBool>,
    ) -> Result<(Arc<Keepd>, String), CoreError> {
        let (sock, version) = Self::keepd_socket(ssh).await?;
        let listener = self.listener.clone();
        let on_event = Arc::new(move |v: Value| listener.on_keep_event(v.to_string()));
        let listener = self.listener.clone();
        let on_close = Arc::new(move |reason: String| {
            if !down.swap(true, Ordering::SeqCst) {
                listener.on_disconnected(format!("herdr-keepd: {reason}"));
            }
        });
        // Prefer a direct Unix-socket channel; fall back to `nc -U` when the
        // server forbids stream-local forwarding.
        let stream = match ssh.channel_open_direct_streamlocal(sock.clone()).await {
            Ok(ch) => ch.into_stream(),
            Err(e) => {
                log::warn!("streamlocal refused ({e}); falling back to nc -U");
                let ch = ssh.channel_open_session().await.map_err(CoreError::other)?;
                ch.exec(true, format!("exec nc -U '{sock}'").as_str())
                    .await
                    .map_err(CoreError::other)?;
                ch.into_stream()
            }
        };
        let kd = Keepd::start(stream, &self.cfg.client_version, on_event, on_close).await?;
        Ok((kd, version))
    }

    async fn subscribe_events(&self, hc: &Arc<Hc>) -> Result<(), CoreError> {
        let res = hc.call("events.subscribe", json!({}), RPC_TIMEOUT).await?;
        self.listener
            .on_hc_event(json!({"method":"snapshot","params":res}).to_string());
        if let Some(ch) = res.get("channel").and_then(Value::as_u64) {
            let ch = ch as u32;
            let (tx, mut rx) = mpsc::unbounded_channel();
            hc.register(ch, tx);
            let listener = self.listener.clone();
            let hc2 = hc.clone();
            tokio::spawn(async move {
                let mut buf: Vec<u8> = Vec::new();
                while let Some(msg) = rx.recv().await {
                    match msg {
                        StreamMsg::Data(bytes) => {
                            hc2.credit(ch, bytes.len());
                            buf.extend_from_slice(&bytes);
                            // One JSON message per frame, or newline-delimited.
                            if let Ok(v) = serde_json::from_slice::<Value>(&buf) {
                                listener.on_hc_event(v.to_string());
                                buf.clear();
                                continue;
                            }
                            while let Some(nl) = buf.iter().position(|&b| b == b'\n') {
                                let line: Vec<u8> = buf.drain(..=nl).collect();
                                if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                                    listener.on_hc_event(v.to_string());
                                }
                            }
                        }
                        StreamMsg::Close(_) => break,
                        StreamMsg::Resize(..) => {}
                    }
                }
            });
        }
        Ok(())
    }

    async fn current(&self) -> Result<(Arc<Hc>, Option<Arc<Keepd>>, Arc<SshHandle>), CoreError> {
        let g = self.conn.lock().await;
        let c = g.as_ref().ok_or(CoreError::Closed)?;
        Ok((c.hc.clone(), c.keepd.clone(), c.ssh.clone()))
    }
}

#[uniffi::export]
impl Machine {
    #[uniffi::constructor]
    pub fn new(cfg: MachineConfig, listener: Arc<dyn MachineListener>) -> Arc<Self> {
        Arc::new(Machine {
            cfg,
            listener,
            conn: Mutex::new(None),
            down: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Dial, authenticate, open herdr-core (required) and herdr-keepd (optional),
    /// and start the herdr-core event subscription.
    pub async fn connect(
        self: Arc<Self>,
        signer: Arc<dyn KeySigner>,
        legacy_private_key: Option<String>,
    ) -> Result<ConnectInfo, CoreError> {
        on_rt(async move {
            let (ssh, fp, used_legacy_key) =
                ssh::connect(self.target(), signer, legacy_private_key.as_deref()).await?;
            drop(legacy_private_key);
            let ssh = Arc::new(ssh);
            self.down.store(false, Ordering::SeqCst);
            let hc = self.open_hc(&ssh, self.down.clone()).await?;
            let (keepd, keepd_version, keepd_error) =
                match self.open_keepd(&ssh, self.down.clone()).await {
                    Ok((k, v)) => (Some(k), Some(v), None),
                    Err(e) => (None, None, Some(e.to_string())),
                };
            let core = hc.hello.get("core").cloned().unwrap_or(Value::Null);
            let info = ConnectInfo {
                host_key_fingerprint: fp,
                used_legacy_key,
                core_id: core
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                core_name: core
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                core_version: hc
                    .hello
                    .get("version")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                hc_features: hc
                    .hello
                    .get("features")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default(),
                keepd_available: keepd.is_some(),
                keepd_version,
                keepd_error,
            };
            *self.conn.lock().await = Some(Conn {
                ssh,
                hc: hc.clone(),
                keepd,
            });
            self.subscribe_events(&hc).await?;
            Ok(info)
        })
        .await
    }

    /// Replace the pre-upgrade key without interrupting the live session.
    pub async fn switch_key(
        self: Arc<Self>,
        signer: Arc<dyn KeySigner>,
        legacy_public_key: String,
    ) -> Result<(), CoreError> {
        on_rt(async move {
            let (_, _, live) = self.current().await?;
            ssh::switch_key(&live, self.target(), signer, &legacy_public_key).await
        })
        .await
    }

    /// herdr-core JSON-RPC call; params and result are JSON text.
    pub async fn hc_call(
        self: Arc<Self>,
        method: String,
        params_json: String,
    ) -> Result<String, CoreError> {
        on_rt(async move {
            let (hc, _, _) = self.current().await?;
            let params: Value = serde_json::from_str(&params_json).map_err(CoreError::other)?;
            Ok(hc.call(&method, params, RPC_TIMEOUT).await?.to_string())
        })
        .await
    }

    /// herdr-keepd v3 request; params and result are JSON text.
    pub async fn keep_call(
        self: Arc<Self>,
        method: String,
        params_json: String,
    ) -> Result<String, CoreError> {
        on_rt(async move {
            let (_, keepd, _) = self.current().await?;
            let keepd = keepd.ok_or_else(|| CoreError::Unavailable {
                detail: "herdr-keepd is not connected on this machine".into(),
            })?;
            let params: Value = serde_json::from_str(&params_json).map_err(CoreError::other)?;
            Ok(keepd.call(&method, params, RPC_TIMEOUT).await?.to_string())
        })
        .await
    }

    /// Run a command over SSH (no terminal).
    pub async fn exec(self: Arc<Self>, command: String) -> Result<ExecOutput, CoreError> {
        on_rt(async move {
            let (_, _, ssh) = self.current().await?;
            let out = ssh::exec(&ssh, &command, Duration::from_secs(60)).await?;
            Ok(ExecOutput {
                code: out.code,
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            })
        })
        .await
    }

    /// Attach to a live terminal.
    pub async fn attach(
        self: Arc<Self>,
        request: AttachRequest,
        theme: TermTheme,
        listener: Arc<dyn TerminalListener>,
    ) -> Result<Arc<TerminalSession>, CoreError> {
        on_rt(async move {
            let (hc, _, _) = self.current().await?;
            let AttachRequest {
                terminal,
                cols,
                rows,
                observe,
                resumed,
            } = request;
            let hex = |c: u32| format!("#{:06x}", c & 0xff_ffff);
            let params = json!({
                "terminal": terminal,
                "cols": cols,
                "rows": rows,
                "observe": observe,
                "resumed": resumed,
                "history": 2000,
                "display": {"fg": hex(theme.fg), "bg": hex(theme.bg), "cursor": hex(theme.cursor)},
            });
            let res = hc.call("terminal.attach", params, RPC_TIMEOUT).await?;
            let channel = res
                .get("channel")
                .and_then(Value::as_u64)
                .ok_or_else(|| CoreError::other("attach reply without channel"))?
                as u32;
            let automatic = hc.has_feature("automatic_input")
                && res.get("automatic_input").and_then(Value::as_bool) == Some(true);
            let address = res
                .pointer("/terminal/address")
                .and_then(Value::as_str)
                .unwrap_or(&terminal)
                .to_owned();
            let (tcols, trows) = (
                res.pointer("/terminal/cols")
                    .and_then(Value::as_u64)
                    .unwrap_or(cols as u64) as u16,
                res.pointer("/terminal/rows")
                    .and_then(Value::as_u64)
                    .unwrap_or(rows as u64) as u16,
            );
            let (c, r) = if observe || resumed {
                (tcols, trows)
            } else {
                (cols, rows)
            };
            let stream = AttachStream {
                hc,
                channel,
                address,
                automatic_input: automatic,
            };
            Ok(TerminalSession::start(stream, c, r, theme, listener))
        })
        .await
    }

    /// Prove the connection still answers (after a network change or resume).
    /// On no answer within `timeout_ms`, drop it so the caller reconnects now
    /// instead of waiting for SSH keepalives to time out.
    pub async fn ping(self: Arc<Self>, timeout_ms: u32) -> bool {
        on_rt(async move {
            let Ok((hc, _, ssh)) = self.current().await else {
                return false;
            };
            let ok = hc
                .call(
                    "server.status",
                    json!({}),
                    Duration::from_millis(timeout_ms as u64),
                )
                .await
                .is_ok();
            if !ok {
                if !self.down.swap(true, Ordering::SeqCst) {
                    self.listener
                        .on_disconnected("no answer after network change".into());
                }
                self.conn.lock().await.take();
                ssh::disconnect(&ssh).await;
            }
            ok
        })
        .await
    }

    pub fn is_connected(&self) -> bool {
        !self.down.load(Ordering::SeqCst)
            && self.conn.try_lock().map(|g| g.is_some()).unwrap_or(true)
    }

    pub async fn disconnect(self: Arc<Self>) {
        on_rt(async move {
            self.down.store(true, Ordering::SeqCst);
            if let Some(c) = self.conn.lock().await.take() {
                ssh::disconnect(&c.ssh).await;
            }
        })
        .await
    }
}
