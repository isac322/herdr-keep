//! One machine = one SSH connection carrying herdr-core and (when installed) herdr-keepd.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, OwnedRwLockReadGuard, RwLock, mpsc, watch};
use tokio::task::{AbortHandle, JoinSet};

use crate::hc::{Hc, StreamMsg};
use crate::keepd::Keepd;
use crate::lines::MAX_LINE;
use crate::model::Json;
use crate::ssh::{self, SshHandle, Target};
use crate::state::{DocTarget, MachineState};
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
    pub keepd: KeepdInfo,
}

#[derive(uniffi::Record)]
pub struct KeepdInfo {
    pub available: bool,
    pub version: Option<String>,
    /// Why Keep features are off on this machine, if they are.
    pub error: Option<String>,
    /// No `herdr-keepd` command answered: it is probably not installed.
    pub missing: bool,
}

impl From<Result<String, KeepdDown>> for KeepdInfo {
    fn from(opened: Result<String, KeepdDown>) -> Self {
        let (version, error, missing) = match opened {
            Ok(version) => (Some(version), None, false),
            Err(down) => (None, Some(down.error.to_string()), down.missing),
        };
        KeepdInfo {
            available: version.is_some(),
            version,
            error,
            missing,
        }
    }
}

struct KeepdDown {
    error: CoreError,
    missing: bool,
}

impl From<CoreError> for KeepdDown {
    fn from(error: CoreError) -> Self {
        KeepdDown {
            error,
            missing: false,
        }
    }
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

/// How long to wait before connection attempt `failures` + 1.
#[uniffi::export]
pub fn reconnect_delay_ms(failures: u32) -> i64 {
    (1_000 << failures.min(5)).min(30_000)
}

const KEEPD_RETRY_MAX: Duration = Duration::from_secs(30);
const KEEPD_IDLE_RETRY: Duration = Duration::from_secs(5 * 60);

/// How long to wait before looking for herdr-keepd again on a connected machine.
/// One that was `seen` is probably restarting. A machine that never had it is only
/// checked now and then, in case it gets installed.
fn keepd_retry_delay(attempt: u32, seen: bool, missing: bool) -> Duration {
    if missing && !seen {
        return KEEPD_IDLE_RETRY;
    }
    let max = if seen && !missing {
        KEEPD_RETRY_MAX
    } else {
        KEEPD_IDLE_RETRY
    };
    Duration::from_secs(1 << attempt.min(10)).min(max)
}

/// Time since the device started. Unlike `Instant`, it goes on while the phone sleeps.
fn awake_or_asleep() -> Duration {
    use rustix::time::{ClockId, clock_gettime};
    #[cfg(any(target_os = "android", target_os = "linux"))]
    let clock = ClockId::Boottime;
    #[cfg(not(any(target_os = "android", target_os = "linux")))]
    let clock = ClockId::Monotonic;
    let now = clock_gettime(clock);
    Duration::new(now.tv_sec as u64, now.tv_nsec as u32)
}

#[uniffi::export(with_foreign)]
pub trait MachineListener: Send + Sync {
    /// herdr-keepd went away or came back; the SSH connection and its terminals live on.
    fn on_keepd(&self, info: KeepdInfo);
    fn on_disconnected(&self, reason: String);
}

struct Conn {
    ssh: Arc<SshHandle>,
    hc: Arc<Hc>,
    keepd: Option<Arc<Keepd>>,
}

/// An open herdr-keepd connection.
struct OpenKeepd {
    keepd: Arc<Keepd>,
    version: String,
    /// Why it ended, once it did.
    closed: mpsc::UnboundedReceiver<String>,
}

/// Brings what the machine sends into its state until another connection takes over.
struct Feed {
    state: Arc<MachineState>,
    retired: AtomicBool,
    docs: mpsc::UnboundedSender<DocTarget>,
}

impl Feed {
    fn hc_event(&self, v: &Value) {
        if !self.retired.load(Ordering::SeqCst)
            && let Some(target) = self.state.apply_hc_event(v)
        {
            let _ = self.docs.send(target);
        }
    }

    fn keep_event(&self, v: Value) {
        if !self.retired.load(Ordering::SeqCst) {
            self.state.on_keep_event(v);
        }
    }
}

/// Lets events through again if the task that reads a snapshot is stopped.
struct SnapshotRead<'a> {
    state: &'a MachineState,
    follower: u64,
}

impl Drop for SnapshotRead<'_> {
    fn drop(&mut self) {
        self.state.end_snapshot(self.follower, None);
    }
}

/// What `connect` leaves for `activate`.
struct Pending {
    core_id: String,
    keepd_closed: Option<mpsc::UnboundedReceiver<String>>,
    keepd_missing: bool,
    docs: mpsc::UnboundedReceiver<DocTarget>,
}

#[derive(uniffi::Object)]
pub struct Machine {
    cfg: MachineConfig,
    listener: Arc<dyn MachineListener>,
    conn: Mutex<Option<Conn>>,
    down: Arc<AtomicBool>,
    /// Set for good by `disconnect`, also while `connect` is still running.
    closed: watch::Sender<bool>,
    pub(crate) state: Arc<MachineState>,
    feed: Arc<Feed>,
    docs: StdMutex<Option<mpsc::UnboundedReceiver<DocTarget>>>,
    pending: StdMutex<Option<Pending>>,
    /// The tasks `activate` started. They hold this machine, so `disconnect` ends them.
    tasks: StdMutex<Vec<AbortHandle>>,
    keepd_wake: Notify,
    /// Read by each step of a longer operation while it uses this connection.
    steps: Arc<RwLock<()>>,
}

/// Run a future on the core runtime (UniFFI polls it from the foreign side).
pub(crate) async fn on_rt<F>(f: F) -> F::Output
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    runtime().spawn(f).await.expect("core task panicked")
}

/// Like `on_rt`, but stops the future when the caller gives up.
pub(crate) async fn on_rt_while_wanted<F>(f: F) -> F::Output
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    let mut tasks = JoinSet::new(); // Dropping it aborts its tasks.
    tasks.spawn_on(f, runtime().handle());
    let done = tasks.join_next().await.expect("just spawned");
    done.expect("core task panicked")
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
            let feed = self.feed.clone();
            let on_event = Arc::new(move |v: Value| feed.hc_event(&v));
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

    async fn keepd_socket(ssh: &SshHandle) -> Result<(String, String), KeepdDown> {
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
                }
                .into());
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
        Err(KeepdDown {
            error: CoreError::Unavailable { detail: last },
            missing: true,
        })
    }

    async fn open_keepd(&self, ssh: &SshHandle) -> Result<OpenKeepd, KeepdDown> {
        let (sock, version) = Self::keepd_socket(ssh).await?;
        let feed = self.feed.clone();
        let on_event = Arc::new(move |v: Value| feed.keep_event(v));
        let (ended, closed) = mpsc::unbounded_channel();
        let on_close = Arc::new(move |reason: String| {
            let _ = ended.send(reason);
        });
        // Prefer a direct Unix-socket channel; fall back to `nc -U` when the
        // server forbids stream-local forwarding.
        let stream = match ssh.channel_open_direct_streamlocal(sock.clone()).await {
            Ok(ch) => ch.into_stream(),
            Err(_) => {
                log::warn!("streamlocal refused; falling back to nc -U");
                let ch = ssh.channel_open_session().await.map_err(CoreError::other)?;
                ch.exec(
                    true,
                    format!("exec nc -U {}", ssh::shell_quote(&sock)).as_str(),
                )
                .await
                .map_err(CoreError::other)?;
                ch.into_stream()
            }
        };
        let keepd = Keepd::start(stream, &self.cfg.client_version, on_event, on_close).await?;
        Ok(OpenKeepd {
            keepd,
            version,
            closed,
        })
    }

    async fn subscribe_events(&self, hc: &Arc<Hc>) -> Result<(), CoreError> {
        let res = hc.call("events.subscribe", json!({}), RPC_TIMEOUT).await?;
        let channel = res.get("channel").and_then(Value::as_u64);
        self.feed
            .hc_event(&json!({"method": "snapshot", "params": res}));
        if let Some(ch) = channel {
            let ch = ch as u32;
            let (tx, mut rx) = mpsc::unbounded_channel();
            hc.register(ch, tx);
            let feed = self.feed.clone();
            let hc2 = hc.clone();
            tokio::spawn(async move {
                let mut buf: Vec<u8> = Vec::new();
                while let Some(msg) = rx.recv().await {
                    match msg {
                        StreamMsg::Data(bytes) => {
                            hc2.credit(ch, bytes.len());
                            if buf.len() + bytes.len() > MAX_LINE {
                                buf.clear(); // Not a line we could use; resume at the next one.
                            }
                            buf.extend_from_slice(&bytes);
                            // One JSON message per frame, or newline-delimited.
                            if let Ok(v) = serde_json::from_slice::<Value>(&buf) {
                                feed.hc_event(&v);
                                buf.clear();
                                continue;
                            }
                            while let Some(nl) = buf.iter().position(|&b| b == b'\n') {
                                let line: Vec<u8> = buf.drain(..=nl).collect();
                                if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                                    feed.hc_event(&v);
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

    /// Open herdr-core and herdr-keepd on a fresh SSH connection.
    async fn open(
        &self,
        ssh: &Arc<SshHandle>,
        host_key_fingerprint: String,
        used_legacy_key: bool,
    ) -> Result<ConnectInfo, CoreError> {
        self.down.store(false, Ordering::SeqCst);
        let hc = self.open_hc(ssh, self.down.clone()).await?;
        let (keepd, keepd_closed, opened) = match self.open_keepd(ssh).await {
            Ok(k) => (Some(k.keepd), Some(k.closed), Ok(k.version)),
            Err(e) => (None, None, Err(e)),
        };
        let core = hc.hello.get("core").cloned().unwrap_or(Value::Null);
        let info = ConnectInfo {
            host_key_fingerprint,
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
            keepd: opened.into(),
        };
        *self.conn.lock().await = Some(Conn {
            ssh: ssh.clone(),
            hc: hc.clone(),
            keepd,
        });
        self.subscribe_events(&hc).await?;
        if let Some(docs) = self.docs.lock().unwrap().take() {
            *self.pending.lock().unwrap() = Some(Pending {
                core_id: info.core_id.clone(),
                keepd_closed,
                keepd_missing: info.keepd.missing,
                docs,
            });
        }
        Ok(info)
    }

    /// herdr-core JSON-RPC.
    pub(crate) async fn hc(&self, method: &str, params: Value) -> Result<Value, CoreError> {
        let (hc, _, _) = self.current().await?;
        hc.call(method, params, RPC_TIMEOUT).await
    }

    /// A herdr-keepd v3 request.
    pub(crate) async fn keep(&self, method: &str, params: Value) -> Result<Value, CoreError> {
        let (_, keepd, _) = self.current().await?;
        let keepd = keepd.ok_or_else(|| CoreError::Unavailable {
            detail: "herdr-keepd is not connected on this machine".into(),
        })?;
        keepd.call(method, params, RPC_TIMEOUT).await
    }

    /// Read a core's herdr-app document into the state.
    pub(crate) async fn read_doc(&self, core: &str, alias: Option<&str>) {
        let mut params = json!({"name": "herdr-app"});
        if let Some(alias) = alias {
            params["on"] = json!(alias);
        }
        let began = self.state.unnamed_changes();
        match self.hc("doc.get", params).await {
            Ok(doc) => {
                self.state.set_doc(core, doc.at("value"));
                if let Some(alias) = alias {
                    self.state.doc_was_read(alias, began);
                }
            }
            Err(_) => log::info!("cannot read a herdr-app document"),
        }
    }

    /// Read each document that changed. One that changes while it is read is read again.
    async fn follow_docs(self: Arc<Self>, mut changed: mpsc::UnboundedReceiver<DocTarget>) {
        let mut reads = JoinSet::new();
        let mut again: HashMap<DocTarget, bool> = HashMap::new();
        loop {
            let target = tokio::select! {
                Some(target) = changed.recv() => {
                    if let Some(again) = again.get_mut(&target) {
                        *again = true;
                        continue;
                    }
                    target
                }
                Some(Ok(target)) = reads.join_next() => {
                    if again.remove(&target) != Some(true) {
                        continue;
                    }
                    target
                }
                else => return,
            };
            again.insert(target.clone(), false);
            let machine = self.clone();
            reads.spawn(async move {
                machine
                    .read_doc(&target.core_id, target.alias.as_deref())
                    .await;
                target
            });
        }
    }

    /// Read a snapshot now and after each request for one.
    async fn follow_snapshots(&self) -> Infallible {
        let refresh = &self.state.refresh;
        let Some(follower) = self.state.follow(&self.feed.retired) else {
            // `retire` ends this task.
            match std::future::pending::<Infallible>().await {}
        };
        loop {
            // This snapshot answers a request that is already waiting.
            tokio::select! {
                biased;
                _ = refresh.notified() => {}
                _ = std::future::ready(()) => {}
            }
            self.state.begin_snapshot(follower);
            let read = SnapshotRead {
                state: &self.state,
                follower,
            };
            let answer = self.keep("state.snapshot", json!({"machine": "all"})).await;
            if answer.is_err() {
                log::warn!("cannot read state.snapshot");
            }
            let answer = answer.ok();
            let ok = answer.is_some();
            self.state.end_snapshot(follower, answer);
            drop(read);
            if ok {
                for target in self.state.unread_docs() {
                    let _ = self.feed.docs.send(target);
                }
            }
            refresh.notified().await;
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// Follow herdr-keepd, and reopen it whenever it goes away, on the SSH connection the
    /// terminals keep using.
    async fn follow_keepd(
        self: Arc<Self>,
        mut closed: Option<mpsc::UnboundedReceiver<String>>,
        mut missing: bool,
    ) {
        let mut attempt = 0;
        loop {
            if let Some(mut closed) = closed.take() {
                self.state.keepd_seen.store(true, Ordering::SeqCst);
                let since = awake_or_asleep();
                let reason = tokio::select! {
                    reason = closed.recv() => reason,
                    never = self.follow_snapshots() => match never {},
                };
                missing = false;
                self.listener.on_keepd(KeepdInfo {
                    available: false,
                    version: None,
                    error: reason,
                    missing,
                });
                // One that keeps dying right after it starts must not reset the backoff.
                if awake_or_asleep() - since >= KEEPD_RETRY_MAX {
                    attempt = 0;
                }
            }
            let seen = self.state.keepd_seen.load(Ordering::SeqCst);
            let delay = keepd_retry_delay(attempt, seen, missing);
            attempt += 1;
            let woken = tokio::time::timeout(delay, self.keepd_wake.notified()).await;
            if woken.is_ok() {
                attempt = 0;
            }
            let info: KeepdInfo = match self.reopen_keepd().await {
                Ok((version, ended)) => {
                    closed = Some(ended);
                    Ok(version)
                }
                Err(down) => Err(down),
            }
            .into();
            missing = info.missing;
            self.listener.on_keepd(info);
        }
    }

    /// Look for herdr-keepd again over the live SSH connection, without a new
    /// login and without touching open terminals.
    async fn reopen_keepd(&self) -> Result<(String, mpsc::UnboundedReceiver<String>), KeepdDown> {
        let (_, _, ssh) = self.current().await?;
        let opened = self.open_keepd(&ssh).await?;
        match self.conn.lock().await.as_mut() {
            Some(conn) if Arc::ptr_eq(&conn.ssh, &ssh) => conn.keepd = Some(opened.keepd),
            _ => return Err(CoreError::Closed.into()),
        }
        Ok((opened.version, opened.closed))
    }

    /// The connection that serves this machine now: this one, or the one that took over. It stays
    /// open for the guard's life, even if the phone moves on: see `finish`.
    pub(crate) async fn latest(
        self: &Arc<Self>,
    ) -> Result<(Arc<Machine>, OwnedRwLockReadGuard<()>), CoreError> {
        let latest = || {
            let active = self.state.active.lock().unwrap();
            let machine = active.upgrade().unwrap_or_else(|| self.clone());
            let retired = machine.feed.retired.load(Ordering::SeqCst);
            if retired {
                Err(CoreError::Closed)
            } else {
                Ok(machine)
            }
        };
        loop {
            let machine = latest()?;
            let step = machine.steps.clone().read_owned().await;
            if Arc::ptr_eq(&machine, &latest()?) {
                return Ok((machine, step));
            }
        }
    }

    fn stop_tasks(&self) {
        for task in self.tasks.lock().unwrap().drain(..) {
            task.abort();
        }
    }

    /// Resolves once `disconnect` was called.
    async fn disconnected(&self) {
        let _ = self.closed.subscribe().wait_for(|closed| *closed).await;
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
    pub fn new(
        cfg: MachineConfig,
        state: Arc<MachineState>,
        listener: Arc<dyn MachineListener>,
    ) -> Arc<Self> {
        let (docs, docs_rx) = mpsc::unbounded_channel();
        Arc::new(Machine {
            cfg,
            listener,
            conn: Mutex::new(None),
            down: Arc::new(AtomicBool::new(false)),
            closed: watch::Sender::new(false),
            feed: Arc::new(Feed {
                state: state.clone(),
                retired: AtomicBool::new(false),
                docs,
            }),
            state,
            docs: StdMutex::new(Some(docs_rx)),
            pending: StdMutex::new(None),
            tasks: StdMutex::default(),
            keepd_wake: Notify::new(),
            steps: Arc::default(),
        })
    }

    /// Make this connected machine the one that keeps the state current: follow herdr-keepd
    /// and the herdr-app documents until `retire` or `disconnect`. The last one retires.
    pub fn activate(self: Arc<Self>) {
        let Some(p) = self.pending.lock().unwrap().take() else {
            return;
        };
        {
            // In one step, so that `latest` always finds a connection.
            let mut active = self.state.active.lock().unwrap();
            if let Some(old) = active.upgrade().filter(|old| !Arc::ptr_eq(old, &self)) {
                old.retire();
            }
            *active = Arc::downgrade(&self);
        }
        self.state.set_local_core(&p.core_id);
        let _ = self.feed.docs.send(DocTarget {
            core_id: p.core_id,
            alias: None,
        });
        let docs = runtime().spawn(self.clone().follow_docs(p.docs));
        let keepd = self.clone().follow_keepd(p.keepd_closed, p.keepd_missing);
        let keepd = runtime().spawn(keepd);
        self.tasks
            .lock()
            .unwrap()
            .extend([docs.abort_handle(), keepd.abort_handle()]);
        if *self.closed.borrow() {
            self.stop_tasks();
        }
    }

    /// Stop reporting: the connection is lost, or another one was activated. Terminals attached
    /// here stay until `disconnect`.
    pub fn retire(&self) {
        self.feed.retired.store(true, Ordering::SeqCst);
        self.stop_tasks();
    }

    /// Look for a lost herdr-keepd now instead of waiting for the next attempt.
    pub fn check_keepd(&self) {
        self.keepd_wake.notify_one();
    }

    /// Ask the daemon for its whole state again.
    pub fn refresh(&self) {
        self.state.refresh.notify_one();
    }

    /// Dial, authenticate, open herdr-core (required) and herdr-keepd (optional),
    /// and start the herdr-core event subscription.
    pub async fn connect(
        self: Arc<Self>,
        signer: Arc<dyn KeySigner>,
        legacy_private_key: Option<String>,
    ) -> Result<ConnectInfo, CoreError> {
        on_rt(async move {
            let dial = ssh::connect(self.target(), signer, legacy_private_key.as_deref());
            let (ssh, host_key_fingerprint, used_legacy_key) = tokio::select! {
                dialed = dial => dialed?,
                _ = self.disconnected() => return Err(CoreError::Closed),
            };
            drop(legacy_private_key);
            let ssh = Arc::new(ssh);
            let mut opened = tokio::select! {
                opened = self.open(&ssh, host_key_fingerprint, used_legacy_key) => opened,
                _ = self.disconnected() => Err(CoreError::Closed),
            };
            if *self.closed.borrow() {
                opened = Err(CoreError::Closed);
            }
            if opened.is_err() {
                self.conn.lock().await.take();
                ssh::disconnect(&ssh).await;
            }
            opened
        })
        .await
    }

    /// Replace the pre-upgrade key without interrupting the live session. Succeeds
    /// only once the server no longer accepts the old key.
    pub async fn switch_key(
        self: Arc<Self>,
        signer: Arc<dyn KeySigner>,
        legacy_private_key: String,
    ) -> Result<(), CoreError> {
        on_rt(async move {
            let (_, _, live) = self.current().await?;
            ssh::switch_key(&live, self.target(), signer, &legacy_private_key).await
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

    /// `disconnect` once the steps that run on this connection are done.
    pub async fn finish(self: Arc<Self>) {
        let _done = self.steps.write().await;
        self.clone().disconnect().await;
    }

    /// Close the connection, or give up on a `connect` in progress. Final: dial again with a
    /// new `Machine`.
    pub async fn disconnect(self: Arc<Self>) {
        on_rt(async move {
            self.closed.send_replace(true);
            self.stop_tasks();
            self.down.store(true, Ordering::SeqCst);
            if let Some(c) = self.conn.lock().await.take() {
                ssh::disconnect(&c.ssh).await;
            }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::keys::ssh_key::{LineEnding, private::Ed25519Keypair};
    use russh::keys::{HashAlg, PrivateKey};
    use russh::server::{self, Auth, Msg, Session};
    use tokio::net::TcpListener;

    /// Lets the phone in and then never answers a command.
    struct SilentServer(mpsc::UnboundedSender<()>);

    impl server::Handler for SilentServer {
        type Error = russh::Error;

        async fn auth_publickey(
            &mut self,
            _user: &str,
            _key: server::VerifiedPublicKey<'_>,
        ) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn auth_publickey_offered(
            &mut self,
            _user: &str,
            offer: server::PublicKeyOffer<'_>,
        ) -> Result<Auth, Self::Error> {
            Ok(match offer.algorithm {
                russh::keys::Algorithm::Ed25519 => Auth::Accept,
                _ => Auth::reject(),
            })
        }

        async fn channel_open_session(
            &mut self,
            _channel: russh::Channel<Msg>,
            reply: server::ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            let _ = self.0.send(());
            Ok(())
        }
    }

    struct Signer;

    impl KeySigner for Signer {
        fn public_key_openssh(&self) -> Result<String, CoreError> {
            // SEC 2's P-256 generator point.
            let point = concat!(
                "046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296",
                "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5",
            );
            let bytes = (0..point.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&point[i..i + 2], 16).unwrap())
                .collect();
            crate::encode_device_public_key(bytes, "phone".into())
        }

        fn sign(&self, _data: Vec<u8>) -> Result<Vec<u8>, CoreError> {
            Ok(Vec::new())
        }
    }

    struct Ignore;

    impl MachineListener for Ignore {
        fn on_keepd(&self, _info: KeepdInfo) {}
        fn on_disconnected(&self, _reason: String) {}
    }

    #[test]
    fn reconnects_wait_longer_up_to_half_a_minute() {
        let delays: Vec<_> = (0..200).map(reconnect_delay_ms).collect();
        assert_eq!(delays[..6], [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
        assert_eq!(delays[199], 30_000);
    }

    #[test]
    fn a_restarted_keepd_is_retried_soon_and_then_less_often() {
        let delays: Vec<_> = (0..200)
            .map(|n| keepd_retry_delay(n, true, false))
            .collect();
        assert_eq!(delays[0], Duration::from_secs(1));
        assert!(delays.is_sorted());
        assert_eq!(delays[199], KEEPD_RETRY_MAX);
        // The binary can be gone for a moment during an upgrade.
        assert_eq!(keepd_retry_delay(0, true, true), Duration::from_secs(1));
    }

    #[test]
    fn a_machine_without_keepd_is_rarely_polled() {
        assert!((0..200).all(|n| keepd_retry_delay(n, false, true) == KEEPD_IDLE_RETRY));
        assert_eq!(keepd_retry_delay(200, false, false), KEEPD_IDLE_RETRY);
        assert_eq!(keepd_retry_delay(200, true, true), KEEPD_IDLE_RETRY);
    }

    fn offline(state: &Arc<MachineState>) -> Arc<Machine> {
        let config = MachineConfig {
            host: String::new(),
            port: 0,
            user: String::new(),
            pinned_host_key: None,
            client_version: String::new(),
        };
        Machine::new(config, state.clone(), Arc::new(Ignore))
    }

    #[tokio::test]
    async fn a_step_keeps_the_connection_that_took_over_open() {
        let state = crate::state::tests::state();
        let (first, second, third) = (offline(&state), offline(&state), offline(&state));
        *state.active.lock().unwrap() = Arc::downgrade(&second);
        let (machine, step) = first.latest().await.unwrap();
        assert!(Arc::ptr_eq(&machine, &second));

        // The phone moves on once more while the step waits for its answer.
        *state.active.lock().unwrap() = Arc::downgrade(&third);
        let finish = tokio::spawn(second.clone().finish());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!*second.closed.borrow());
        assert!(Arc::ptr_eq(&first.latest().await.unwrap().0, &third));
        drop(step);
        finish.await.unwrap();
        assert!(*second.closed.borrow());

        // The one that took over is gone: the first is not used again.
        third.retire();
        assert!(matches!(first.latest().await, Err(CoreError::Closed)));
        first.retire();
        drop(third);
        assert!(matches!(first.latest().await, Err(CoreError::Closed)));
    }

    #[tokio::test]
    async fn work_stops_when_the_caller_gives_up() {
        let (alive, mut ended) = mpsc::unbounded_channel::<()>();
        let work = on_rt_while_wanted(async move {
            let _alive = alive;
            std::future::pending::<()>().await;
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(20), work)
                .await
                .is_err()
        );
        let end = tokio::time::timeout(Duration::from_secs(3), ended.recv()).await;
        assert_eq!(end, Ok(None));
    }

    #[tokio::test]
    async fn disconnect_during_connect_leaves_no_ssh_connection() {
        let host_key = PrivateKey::from(Ed25519Keypair::from_seed(&[7; 32]));
        let pinned = host_key.fingerprint(HashAlg::Sha256).to_string();
        let mut config = server::Config::default();
        config.keys = vec![host_key];
        config.auth_rejection_time = Duration::ZERO;
        let config = Arc::new(config);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (opened, mut command) = mpsc::unbounded_channel();
        let served = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let session = server::run_stream(config, stream, SilentServer(opened));
            let _ = session.await.unwrap().await;
        });

        let machine = Machine::new(
            MachineConfig {
                host: "127.0.0.1".into(),
                port,
                user: "me".into(),
                pinned_host_key: Some(pinned),
                client_version: "0".into(),
            },
            crate::state::tests::state(),
            Arc::new(Ignore),
        );
        let phone_key = PrivateKey::from(Ed25519Keypair::from_seed(&[8; 32]))
            .to_openssh(LineEnding::LF)
            .unwrap()
            .to_string();
        let connect = tokio::spawn(machine.clone().connect(Arc::new(Signer), Some(phone_key)));
        command.recv().await.expect("the phone logs in");
        machine.disconnect().await;

        let soon = Duration::from_secs(3);
        let result = tokio::time::timeout(soon, connect).await;
        assert!(matches!(result, Ok(Ok(Err(CoreError::Closed)))));
        let closed = tokio::time::timeout(soon, served).await;
        assert!(closed.is_ok(), "the server still has the connection");
    }
}
