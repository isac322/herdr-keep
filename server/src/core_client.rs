use crate::platform::{LocalClientReadHalf, LocalClientWriteHalf, connect_local, split_client};
#[cfg(test)]
use crate::platform::{LocalListener, split_server};
use crate::store::DocRevision;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, RwLock, broadcast, mpsc};
use tracing::Instrument;

const CORE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CORE_RPC_TIMEOUT: Duration = Duration::from_secs(10);
/// Well below the 15 s a client waits for its request.
const TERMINALS_READ_TIMEOUT: Duration = Duration::from_secs(4);
pub(crate) const MAX_CORE_LINE_BYTES: usize = 16 * 1024 * 1024;
const PUSH_COMMAND_RETENTION_MS: i64 = 15 * 60 * 1000;

pub(crate) async fn read_bounded_line<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    let mut buf = Vec::new();
    loop {
        let avail = reader.fill_buf().await.map_err(|e| e.to_string())?;
        if avail.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
        if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
            let take_len = pos + 1;
            if buf.len() + take_len > max_bytes {
                return Err(format!("herdr-core frame exceeded {max_bytes} bytes"));
            }
            buf.extend_from_slice(&avail[..take_len]);
            reader.consume(take_len);
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
        let avail_len = avail.len();
        if buf.len() + avail_len > max_bytes {
            return Err(format!("herdr-core frame exceeded {max_bytes} bytes"));
        }
        buf.extend_from_slice(avail);
        reader.consume(avail_len);
    }
}

fn is_idempotent_core_rpc(method: &str) -> bool {
    matches!(
        method,
        "hello" | "machine.list" | "terminal.list" | "terminal.get" | "terminal.read" | "doc.get"
    )
}

#[derive(Default)]
struct TermBgState {
    need_all: bool,
    need_machines: bool,
    fetch_addrs: BTreeMap<String, (u64, u64)>,
    closed: bool,
}

/// Lossless coalescing background work queue for `run_terminal_subscription`.
/// Unlike a bounded channel that drops `RefreshAll` when `try_send` overflows, full refreshes and
/// per-terminal fetches coalesce in state and cap `fetch_addrs` by upgrading to `need_all`.
type TermBgWork = (bool, bool, Vec<(String, (u64, u64))>);

struct TermBgQueue {
    state: std::sync::Mutex<TermBgState>,
    notify: tokio::sync::Notify,
}

impl TermBgQueue {
    const MAX_PENDING_FETCHES: usize = 128;

    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: std::sync::Mutex::new(TermBgState::default()),
            notify: tokio::sync::Notify::new(),
        })
    }

    fn enqueue_refresh_all(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.need_all = true;
        st.fetch_addrs.clear();
        drop(st);
        self.notify.notify_one();
    }

    fn enqueue_refresh_machines(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.need_machines = true;
        drop(st);
        self.notify.notify_one();
    }

    fn enqueue_fetch_terminal(&self, addr: &str, rev: (u64, u64)) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.need_all {
            return;
        }
        if st.fetch_addrs.len() >= Self::MAX_PENDING_FETCHES && !st.fetch_addrs.contains_key(addr) {
            st.need_all = true;
            st.fetch_addrs.clear();
        } else {
            st.fetch_addrs.insert(addr.to_string(), rev);
        }
        drop(st);
        self.notify.notify_one();
    }

    fn close(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        drop(st);
        self.notify.notify_waiters();
    }

    fn poll_take(&self) -> Result<Option<TermBgWork>, ()> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.need_all && !st.need_machines && st.fetch_addrs.is_empty() {
            return if st.closed { Err(()) } else { Ok(None) };
        }
        let need_all = std::mem::take(&mut st.need_all);
        let need_machines = std::mem::take(&mut st.need_machines);
        let fetches: Vec<(String, (u64, u64))> =
            std::mem::take(&mut st.fetch_addrs).into_iter().collect();
        Ok(Some((need_all, need_machines, fetches)))
    }

    async fn take_next(&self) -> Option<TermBgWork> {
        loop {
            let notified = self.notify.notified();
            match self.poll_take() {
                Ok(Some(work)) => return Some(work),
                Ok(None) => notified.await,
                Err(()) => return None,
            }
        }
    }

    async fn wait_closed_or_sleep(&self, dur: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + dur;
        loop {
            let notified = self.notify.notified();
            if self.state.lock().unwrap_or_else(|e| e.into_inner()).closed {
                return true;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return false;
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }
}

struct TermBgCloseGuard(Arc<TermBgQueue>);

impl Drop for TermBgCloseGuard {
    fn drop(&mut self) {
        self.0.close();
    }
}

async fn apply_fetched_terminal_if_current(
    client: &CoreClient,
    addr: &str,
    mut term: CoreTerminal,
    expected_rev: (u64, u64),
) -> bool {
    let mut guard = client.snapshot.write().await;
    if client.terminal_rev(addr) != expected_rev {
        return false;
    }
    let snap = Arc::make_mut(&mut *guard);
    if let Some(prev) = snap.terminals.get(&term.address) {
        carry_status_since(&mut term, prev);
    }
    snap.terminals.insert(term.address.clone(), term);
    true
}

fn spawn_core_line_reader(
    mut reader: BufReader<LocalClientReadHalf>,
) -> mpsc::Receiver<Result<String, String>> {
    let (tx, rx) = mpsc::channel(256);
    tokio::spawn(async move {
        loop {
            match read_bounded_line(&mut reader, MAX_CORE_LINE_BYTES).await {
                Ok(Some(line)) => {
                    if tx.send(Ok(line)).await.is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    let _ = tx.send(Err(err)).await;
                    break;
                }
            }
        }
    });
    rx
}

#[derive(Clone, Debug, Default, PartialEq)]
#[allow(dead_code)]
pub struct CoreTerminal {
    pub address: String,
    pub status: String,
    pub status_kind: String,
    pub status_msg: Option<String>,
    pub status_progress: Option<u8>,
    pub reported: bool,
    pub ever_reported: bool,
    pub has_root_agent_report: bool,
    pub reported_by_spawn: bool,
    pub agent_at_exit: bool,
    pub has_live_agent_status: bool,
    pub term_state: String,
    pub exit_code: Option<i32>,
    pub turn: i64,
    pub title: String,
    pub program: String,
    pub program_is_shell: Option<bool>,
    pub program_is_agent: Option<bool>,
    pub foreground_pid: Option<u32>,
    pub spawn_pid: Option<u32>,
    pub app: String,
    pub cwd: String,
    pub agent: String,
    pub agent_title: String,
    pub agent_status: String,
    pub first_message: Option<String>,
    pub records: Vec<Value>,
    pub keep: Option<bool>,
    pub labels: BTreeMap<String, String>,
    pub fg_argv: Vec<String>,
    pub spawn_argv: Vec<String>,
    /// When `status` (for a blocked agent also its kind) began; `None` when core has not said.
    pub status_since: Option<i64>,
    pub working_since: Option<i64>,
    pub created_ms: Option<i64>,
    pub finished_ms: Option<i64>,
    pub parent: Option<String>,
    pub name: String,
    pub reason: Option<String>,
    pub signal: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[allow(dead_code)]
pub struct CorePane {
    pub pane: String,
    pub tab: String,
    pub space: String,
    pub terminal: Option<String>,
    pub mod_name: Option<String>,
    pub props: Option<Value>,
    pub cwd: String,
    pub program: String,
    pub program_is_shell: Option<bool>,
    pub program_is_agent: Option<bool>,
    pub app: String,
    pub title: String,
    pub status: String,
    pub branch: Option<String>,
    pub focused: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[allow(dead_code)]
pub struct CoreTab {
    pub id: String,
    pub space_id: String,
    pub index: usize,
    pub name: String,
    pub active: bool,
    pub changed_at: Option<i64>,
    pub working_since: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[allow(dead_code)]
pub struct CoreSpace {
    pub id: String,
    pub name: String,
    pub folder: String,
    pub machine: Option<String>,
    pub branch: Option<String>,
    pub active: bool,
    pub tabs: Vec<CoreTab>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CoreSnapshot {
    pub core_id: Option<String>,
    pub core_name: Option<String>,
    pub connected: bool,
    pub doc_loaded: bool,
    pub doc_version: Option<u64>,
    pub terminals_loaded: bool,
    pub terminals: BTreeMap<String, CoreTerminal>,
    pub spaces: Vec<CoreSpace>,
    pub panes: Vec<CorePane>,
    pub machines: Vec<Value>,
    pub raw_doc: Option<Arc<Value>>,
}

impl CoreSnapshot {
    /// `None` until the document of the current Core is read; `spaces` can be older until then.
    pub fn doc_revision(&self) -> Option<DocRevision<'_>> {
        self.doc_version.map(|version| DocRevision {
            core_id: self.core_id.as_deref(),
            version,
        })
    }

    /// Whether an answer of the Core `read_from` describes the Core this snapshot names. A Core
    /// without an id cannot be told apart.
    fn is_from_same_core(&self, read_from: Option<&str>) -> bool {
        read_from.is_none() || self.core_id.is_none() || self.core_id.as_deref() == read_from
    }

    /// Makes `read_from` the Core this snapshot names and forgets what it knew of another one.
    /// `seen` is the Core it named before `read_from` was asked: if it was switched to another one
    /// since, that switch is newer, so the snapshot stays as it is and this is `false`.
    fn switch_core(&mut self, seen: Option<&str>, read_from: Option<&str>) -> bool {
        if read_from.is_none() || self.core_id.as_deref() == read_from {
            return true;
        }
        if self.core_id.as_deref() != seen {
            return false;
        }
        self.core_id = read_from.map(str::to_string);
        self.doc_loaded = false;
        self.doc_version = None;
        self.raw_doc = None;
        self.terminals_loaded = false;
        true
    }

    /// Whether herdr-app has a local tab open, `None` while its document is not known. A write
    /// that depends on it asks the current snapshot under the tab lock: Core can change, or the
    /// tab can open or close, after an earlier snapshot was taken.
    pub fn tab_open(&self, tab_id: &str) -> Option<bool> {
        let known = self.connected && self.doc_loaded && self.doc_version.is_some_and(|v| v > 0);
        known.then(|| self.lists_tab(tab_id))
    }

    /// Whether `spaces` has this local tab.
    pub fn lists_tab(&self, tab_id: &str) -> bool {
        self.spaces
            .iter()
            .any(|sp| sp.machine.is_none() && sp.tabs.iter().any(|t| t.id == tab_id))
    }
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub enum CoreUpdate {
    Synced,
    Disconnected { reason: String },
    MachinesChanged(Vec<Value>),
    TerminalChanged { address: String },
    DocChanged,
    DocWriteStarting,
    DocWriteCompleted { version: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DocSetError {
    Conflict(String),
    Uncertain(String),
    Other(String),
}

impl std::fmt::Display for DocSetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Conflict(msg) | Self::Uncertain(msg) | Self::Other(msg) => f.write_str(msg),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CoreScopedRpcError {
    CoreMismatch {
        expected: String,
        actual: Option<String>,
    },
    Transport(String),
    Protocol(String),
}

impl std::fmt::Display for CoreScopedRpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::CoreMismatch { expected, actual } => write!(
                f,
                "herdr-core identity mismatch (expected {expected}, got {:?})",
                actual.as_deref()
            ),
            Self::Transport(msg) | Self::Protocol(msg) => f.write_str(msg),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DocUpdateError {
    Definitive(String),
    Uncertain {
        pre_write_version: u64,
        message: String,
    },
}

impl DocUpdateError {
    pub fn into_message(self) -> String {
        match self {
            Self::Definitive(msg) | Self::Uncertain { message: msg, .. } => msg,
        }
    }
}

impl std::fmt::Display for DocUpdateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Definitive(msg) | Self::Uncertain { message: msg, .. } => f.write_str(msg),
        }
    }
}

#[derive(Clone, Debug, Default)]
#[allow(dead_code)]
pub struct TerminalRunOpts {
    pub argv: Option<Vec<String>>,
    pub line: Option<String>,
    pub cwd: Option<String>,
    pub keep: bool,
    pub rm: bool,
    pub no_parent: bool,
    pub outlive_parent: bool,
    pub wait: Option<bool>,
    pub labels: BTreeMap<String, String>,
    pub name: Option<String>,
}

pub struct CoreClient {
    sock_path: PathBuf,
    snapshot: RwLock<Arc<CoreSnapshot>>,
    rpc_conn: Mutex<Option<RpcConn>>,
    doc_write_lock: Mutex<()>,
    updates: broadcast::Sender<CoreUpdate>,
    control_updates: broadcast::Sender<CoreUpdate>,
    /// The latest push command (`git push`, `gh pr create`) each terminal showed as its foreground program or
    /// shell title: when it started and, once the terminal showed something else, when it ended. Pushes seen in
    /// git reflogs use it to tell apart tabs that share a worktree.
    push_commands: std::sync::Mutex<HashMap<String, (i64, Option<i64>)>>,
    /// Last title each terminal reported: a repeated title (a reconnect replaying state) is not a new command.
    last_titles: std::sync::Mutex<HashMap<String, String>>,
    /// Monotonic `(epoch, mutation_seq, per_address_rev)` incremented whenever `snapshot.terminals` is
    /// replaced wholesale or updated for a terminal so delayed fetches or superseded `refresh_all`
    /// results cannot resurrect stale state.
    terminal_revs: std::sync::Mutex<(u64, u64, HashMap<String, u64>)>,
    /// Wakes the dedicated orphan cleanup background loop when new deferred cleanups are stored.
    orphan_cleanup_notify: Arc<tokio::sync::Notify>,
    /// Terminals whose initial post-attach placement labeling failed and must be retried by reconciler.
    pending_placement_labels: std::sync::Mutex<std::collections::HashSet<(Option<String>, String)>>,
}

/// Whether a foreground argv or the words of a shell title (the typed command line, with `;` standing for any
/// command separator) run `git push` or `gh pr create`. Only words in command position count, so
/// `echo git push` or `git commit -m "git push"` do not.
pub fn is_push_command(words: &[&str]) -> bool {
    let base = |w: &str| w.rsplit(['/', '\\']).next().unwrap_or(w).to_string();
    let mut at_start = true;
    for (i, w) in words.iter().enumerate() {
        if *w == ";" {
            at_start = true;
            continue;
        }
        if !at_start {
            continue;
        }
        // `VAR=value git push` still runs git.
        if w.contains('=') && !w.starts_with('-') {
            continue;
        }
        at_start = false;
        let rest = words[i + 1..].split(|x| *x == ";").next().unwrap_or(&[]);
        let hit = match base(w).as_str() {
            "git" => {
                let mut it = rest.iter();
                let mut sub = None;
                while let Some(arg) = it.next() {
                    match *arg {
                        "-C" | "-c" => {
                            it.next();
                        }
                        a if a.starts_with('-') => {}
                        a => {
                            sub = Some(a);
                            break;
                        }
                    }
                }
                sub == Some("push")
            }
            "gh" => rest.starts_with(&["pr", "create"]),
            _ => false,
        };
        if hit {
            return true;
        }
    }
    false
}

/// Words of a shell title, each unquoted command separator (`;`, `&&`, `||`, `|`, `&`, parentheses) as `;`.
/// Quoted or backslash-escaped text stays inside its word, so `git commit -m "a; git push"` and
/// `echo a\; git push` have no second command.
fn title_words(title: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let flush = |cur: &mut String, words: &mut Vec<String>| {
        if !cur.is_empty() {
            words.push(std::mem::take(cur));
        }
    };
    for c in title.chars() {
        if escaped {
            escaped = false;
            // An escaped separator is a literal character, never the `;` word that marks a separator.
            if ";&|()".contains(c) {
                cur.push('\u{0}');
            }
            cur.push(c);
            continue;
        }
        match quote {
            Some(q) if c == q => quote = None,
            // Inside double quotes a backslash escapes the next character; inside single quotes nothing does.
            Some('"') if c == '\\' => escaped = true,
            Some(_) => cur.push(c),
            None if c == '\\' => escaped = true,
            None if c == '\'' || c == '"' => {
                quote = Some(c);
                // Mark the word as quoted so it never reads as a command name.
                cur.push('\u{0}');
            }
            None if c.is_whitespace() => flush(&mut cur, &mut words),
            None if ";&|()".contains(c) => {
                flush(&mut cur, &mut words);
                words.push(";".into());
            }
            None => cur.push(c),
        }
    }
    flush(&mut cur, &mut words);
    words
}

enum ScopedCallError {
    CoreMismatch {
        expected: String,
        actual: Option<String>,
    },
    Transport(String),
    Protocol {
        core_id: Option<String>,
        message: String,
    },
}

enum RpcCallError {
    Transport(String),
    Protocol(String),
}

impl RpcCallError {
    fn into_message(self) -> String {
        match self {
            Self::Transport(s) | Self::Protocol(s) => s,
        }
    }
}

struct RpcConn {
    reader: BufReader<LocalClientReadHalf>,
    writer: LocalClientWriteHalf,
    next_id: u64,
    hello_res: Value,
}

impl RpcConn {
    fn core_id(&self) -> Option<&str> {
        self.hello_res
            .pointer("/core/id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
    }

    async fn connect(sock_path: &Path) -> Result<Self, String> {
        let stream = tokio::time::timeout(CORE_CONNECT_TIMEOUT, connect_local(sock_path))
            .await
            .map_err(|_| format!("connect {}: timed out", sock_path.display()))?
            .map_err(|e| format!("connect {}: {}", sock_path.display(), e))?;
        let (read_half, write_half) = split_client(stream);
        let mut conn = Self {
            reader: BufReader::new(read_half),
            writer: write_half,
            next_id: 1,
            hello_res: Value::Null,
        };
        let hello_res = conn
            .call("hello", json!({}))
            .await
            .map_err(RpcCallError::into_message)?;
        conn.hello_res = hello_res;
        Ok(conn)
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, RpcCallError> {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line =
            serde_json::to_string(&payload).map_err(|e| RpcCallError::Protocol(e.to_string()))?;
        line.push('\n');
        tokio::time::timeout(CORE_RPC_TIMEOUT, async {
            self.writer
                .write_all(line.as_bytes())
                .await
                .map_err(|e| RpcCallError::Transport(e.to_string()))?;
            self.writer
                .flush()
                .await
                .map_err(|e| RpcCallError::Transport(e.to_string()))?;
            Ok::<(), RpcCallError>(())
        })
        .await
        .map_err(|_| RpcCallError::Transport(format!("write timeout for herdr-core {method}")))??;

        let read_fut = async {
            loop {
                let raw = match read_bounded_line(&mut self.reader, MAX_CORE_LINE_BYTES)
                    .await
                    .map_err(RpcCallError::Transport)?
                {
                    Some(s) => s,
                    None => return Err(RpcCallError::Transport("EOF from herdr-core".to_string())),
                };
                let parsed: Value = match serde_json::from_str(raw.trim()) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if parsed.get("id").and_then(|v| v.as_u64()) == Some(id) {
                    if let Some(err) = parsed.get("error") {
                        return Err(RpcCallError::Protocol(err.to_string()));
                    }
                    return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        };
        tokio::time::timeout(CORE_RPC_TIMEOUT, read_fut)
            .await
            .map_err(|_| {
                RpcCallError::Transport(format!("timeout waiting for herdr-core {method}"))
            })?
    }
}

impl CoreClient {
    pub fn new(sock_path: PathBuf) -> Arc<Self> {
        let (updates, _) = broadcast::channel(256);
        let (control_updates, _) = broadcast::channel(128);
        Arc::new(Self {
            sock_path,
            snapshot: RwLock::new(Arc::new(CoreSnapshot::default())),
            rpc_conn: Mutex::new(None),
            doc_write_lock: Mutex::new(()),
            updates,
            control_updates,
            push_commands: std::sync::Mutex::new(HashMap::new()),
            last_titles: std::sync::Mutex::new(HashMap::new()),
            terminal_revs: std::sync::Mutex::new((0, 0, HashMap::new())),
            orphan_cleanup_notify: Arc::new(tokio::sync::Notify::new()),
            pending_placement_labels: std::sync::Mutex::new(std::collections::HashSet::new()),
        })
    }

    pub(crate) fn mark_terminal_needs_placement_label(
        &self,
        core_id: Option<String>,
        terminal: String,
    ) {
        if let Ok(mut g) = self.pending_placement_labels.lock() {
            g.insert((core_id, terminal));
        }
    }

    pub(crate) fn terminal_needs_placement_label(
        &self,
        core_id: Option<&str>,
        terminal: &str,
    ) -> bool {
        self.pending_placement_labels
            .lock()
            .map(|g| {
                g.contains(&(core_id.map(str::to_string), terminal.to_string()))
                    || g.contains(&(None, terminal.to_string()))
            })
            .unwrap_or(false)
    }

    pub(crate) fn clear_terminal_needs_placement_label(
        &self,
        core_id: Option<&str>,
        terminal: &str,
    ) {
        if let Ok(mut g) = self.pending_placement_labels.lock() {
            g.remove(&(core_id.map(str::to_string), terminal.to_string()));
            g.remove(&(None, terminal.to_string()));
        }
    }

    pub fn notify_orphan_cleanup(&self) {
        self.orphan_cleanup_notify.notify_one();
    }

    pub fn orphan_cleanup_notifier(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.orphan_cleanup_notify)
    }

    fn bump_terminal_epoch(&self) {
        let mut revs = self.terminal_revs.lock().unwrap_or_else(|e| e.into_inner());
        revs.0 = revs.0.saturating_add(1);
        revs.1 = revs.1.saturating_add(1);
        revs.2.clear();
    }

    fn bump_terminal_rev(&self, addr: &str) {
        let mut revs = self.terminal_revs.lock().unwrap_or_else(|e| e.into_inner());
        revs.1 = revs.1.saturating_add(1);
        let entry = revs.2.entry(addr.to_string()).or_insert(0);
        *entry = entry.saturating_add(1);
    }

    fn terminal_rev(&self, addr: &str) -> (u64, u64) {
        let revs = self.terminal_revs.lock().unwrap_or_else(|e| e.into_inner());
        (revs.0, revs.2.get(addr).copied().unwrap_or(0))
    }

    fn terminal_mutation_seq(&self) -> u64 {
        self.terminal_revs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .1
    }

    fn send_update(&self, update: CoreUpdate) {
        if !matches!(update, CoreUpdate::TerminalChanged { .. }) {
            let _ = self.control_updates.send(update.clone());
        }
        let _ = self.updates.send(update);
    }

    /// `(start, end)` of the latest push command terminal `addr` showed; `end` is `None` while it still runs.
    pub fn last_push_command(&self, addr: &str) -> Option<(i64, Option<i64>)> {
        self.push_commands
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(addr)
            .copied()
    }

    fn note_push_command(&self, addr: &str, kind: &str, data: Option<&Value>) {
        let words: Vec<String> = match kind {
            // An argv holds no shell syntax: a literal `;` argument (`echo ; git push`) separates nothing.
            "foreground" => data
                .and_then(|d| d.get("argv"))
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str())
                        .map(|s| if s == ";" { "\\;" } else { s }.to_string())
                        .collect()
                })
                .unwrap_or_default(),
            "title" => {
                let Some(title) = data.and_then(|d| d.get("title")).and_then(|v| v.as_str()) else {
                    return;
                };
                let mut last = self.last_titles.lock().unwrap();
                if last.get(addr).map(String::as_str) == Some(title) {
                    return;
                }
                last.insert(addr.to_string(), title.to_string());
                title_words(title)
            }
            // The terminal ended: whatever it ran is over.
            "finished" | "removed" | "lost" => Vec::new(),
            _ => return,
        };
        let refs: Vec<&str> = words.iter().map(String::as_str).collect();
        let now = crate::store::now_ms();
        let mut seen = self.push_commands.lock().unwrap_or_else(|e| e.into_inner());
        if seen.len() > 256 {
            seen.retain(|_, (_, end)| end.is_none_or(|t| now - t < PUSH_COMMAND_RETENTION_MS));
        }
        if is_push_command(&refs) {
            seen.insert(addr.to_string(), (now, None));
        } else if let Some((_, end @ None)) = seen.get_mut(addr) {
            *end = Some(now);
        }
    }

    /// After a resync, events may have been missed: no push command is assumed to still be running, and the
    /// titles the terminals show now are the baseline (replaying them is not a new command).
    fn close_push_commands<'a>(&self, titles: impl Iterator<Item = (&'a str, &'a str)>) {
        let now = crate::store::now_ms();
        {
            let mut seen = self.push_commands.lock().unwrap_or_else(|e| e.into_inner());
            for (_, end) in seen.values_mut() {
                end.get_or_insert(now);
            }
            seen.retain(|_, (_, end)| end.is_none_or(|t| now - t < PUSH_COMMAND_RETENTION_MS));
        }
        let mut last = self.last_titles.lock().unwrap_or_else(|e| e.into_inner());
        last.clear();
        last.extend(titles.map(|(a, t)| (a.to_string(), t.to_string())));
    }

    pub fn subscribe_updates(&self) -> broadcast::Receiver<CoreUpdate> {
        self.updates.subscribe()
    }

    pub fn subscribe_control_updates(&self) -> broadcast::Receiver<CoreUpdate> {
        self.control_updates.subscribe()
    }

    pub async fn snapshot(&self) -> Arc<CoreSnapshot> {
        self.snapshot.read().await.clone()
    }

    #[cfg(test)]
    pub(crate) async fn set_snapshot_for_test(&self, next: CoreSnapshot) {
        *self.snapshot.write().await = Arc::new(next);
    }

    async fn call_rpc_with_core_check(
        &self,
        expected_core_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<(Option<String>, Value), ScopedCallError> {
        let span = tracing::info_span!("core_client.call_rpc", rpc.method = method);
        async move {
            let mut guard = self.rpc_conn.lock().await;
            // Take ownership before awaiting so an external future abort drops the socket cleanly instead of
            // leaving a half-read/half-written stream in `self.rpc_conn`.
            let (mut conn, was_cached) = match guard.take() {
                Some(c) => (c, true),
                None => (
                    RpcConn::connect(&self.sock_path)
                        .await
                        .map_err(ScopedCallError::Transport)?,
                    false,
                ),
            };
            if let Some(expected) = expected_core_id
                && conn.core_id() != Some(expected)
            {
                if was_cached {
                    drop(conn);
                    conn = RpcConn::connect(&self.sock_path)
                        .await
                        .map_err(ScopedCallError::Transport)?;
                }
                if conn.core_id() != Some(expected) {
                    let actual = conn.core_id().map(str::to_string);
                    *guard = Some(conn);
                    return Err(ScopedCallError::CoreMismatch {
                        expected: expected.to_string(),
                        actual,
                    });
                }
            }
            let conn_cid = conn.core_id().map(str::to_string);
            match conn.call(method, params.clone()).await {
                Ok(val) => {
                    *guard = Some(conn);
                    Ok((conn_cid, val))
                }
                Err(RpcCallError::Protocol(message)) => {
                    *guard = Some(conn);
                    Err(ScopedCallError::Protocol {
                        core_id: conn_cid,
                        message,
                    })
                }
                Err(RpcCallError::Transport(msg)) => {
                    drop(conn);
                    if !is_idempotent_core_rpc(method) {
                        return Err(ScopedCallError::Transport(msg));
                    }
                    let mut fresh = RpcConn::connect(&self.sock_path)
                        .await
                        .map_err(ScopedCallError::Transport)?;
                    let fresh_cid = fresh.core_id().map(str::to_string);
                    if let Some(expected) = expected_core_id
                        && fresh_cid.as_deref() != Some(expected)
                    {
                        *guard = Some(fresh);
                        return Err(ScopedCallError::CoreMismatch {
                            expected: expected.to_string(),
                            actual: fresh_cid,
                        });
                    }
                    match fresh.call(method, params).await {
                        Ok(val) => {
                            *guard = Some(fresh);
                            Ok((fresh_cid, val))
                        }
                        Err(RpcCallError::Protocol(message)) => {
                            *guard = Some(fresh);
                            Err(ScopedCallError::Protocol {
                                core_id: fresh_cid,
                                message,
                            })
                        }
                        Err(RpcCallError::Transport(err_msg)) => {
                            Err(ScopedCallError::Transport(err_msg))
                        }
                    }
                }
            }
        }
        .instrument(span)
        .await
    }

    /// Also returns the id of the Core that answered.
    async fn call_rpc_for_core(
        &self,
        expected_core_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<(Option<String>, Value), RpcCallError> {
        match self
            .call_rpc_with_core_check(expected_core_id, method, params)
            .await
        {
            Ok(answer) => Ok(answer),
            Err(ScopedCallError::Transport(msg)) => Err(RpcCallError::Transport(msg)),
            Err(ScopedCallError::Protocol { message, .. }) => Err(RpcCallError::Protocol(message)),
            Err(ScopedCallError::CoreMismatch { expected, actual }) => {
                Err(RpcCallError::Transport(format!(
                    "herdr-core identity mismatch (expected {expected}, got {:?})",
                    actual.as_deref()
                )))
            }
        }
    }

    pub async fn call_rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        self.call_rpc_for_core(None, method, params)
            .await
            .map(|(_, val)| val)
            .map_err(RpcCallError::into_message)
    }

    pub async fn refresh_all(&self) -> Result<(), String> {
        self.refresh_all_checked().await.map(|_| ())
    }

    /// Refreshes metadata, doc, and terminals, rejecting a `terminal.list` snapshot if
    /// subscription events mutated `terminals` while the list read was in flight. Returns
    /// `Ok(true)` when terminals were applied (or not returned), `Ok(false)` when superseded.
    pub async fn refresh_all_checked(&self) -> Result<bool, String> {
        self.refresh_all_inner().await.map(|(_, terms_ok)| terms_ok)
    }

    /// Strict refresh for safety-critical paths: fails unless BOTH `doc.get` and `terminal.list`
    /// succeeded cleanly without stale fallbacks or concurrent mutation races.
    pub async fn refresh_live_state_strict(&self) -> Result<(), String> {
        let (doc_ok, terms_ok) = self.refresh_all_inner().await?;
        if doc_ok && terms_ok {
            Ok(())
        } else {
            Err("incomplete core refresh".into())
        }
    }

    /// Reads only the terminals, for a request that has to know which of them run right now. Fails instead of
    /// keeping cached terminals, when Core was replaced, and after [`TERMINALS_READ_TIMEOUT`]. Unlike a resync it
    /// loses no events, so push commands stay open.
    pub async fn refresh_terminals_strict(&self) -> Result<(), String> {
        let core_id = self.snapshot().await.core_id.clone();
        let read = async {
            for _ in 0..3 {
                let seq_before = self.terminal_mutation_seq();
                let (_, res) = self
                    .call_rpc_with_core_check(
                        core_id.as_deref(),
                        "terminal.list",
                        json!({ "all": false }),
                    )
                    .await
                    .map_err(|e| match e {
                        ScopedCallError::CoreMismatch { .. } => {
                            "herdr-core was replaced during the read".to_string()
                        }
                        ScopedCallError::Transport(msg) => msg,
                        ScopedCallError::Protocol { message, .. } => message,
                    })?;
                let items = res
                    .get("terminals")
                    .and_then(|v| v.as_array())
                    .ok_or("terminal.list returned no terminals")?;
                let terminals = items
                    .iter()
                    .filter_map(parse_terminal)
                    .map(|t| (t.address.clone(), t))
                    .collect();
                let mut guard = self.snapshot.write().await;
                if guard.core_id != core_id || !guard.connected {
                    return Err("herdr-core reconnected during the read".to_string());
                }
                if self.terminal_mutation_seq() == seq_before {
                    let snap = Arc::make_mut(&mut *guard);
                    replace_terminals(snap, terminals);
                    snap.terminals_loaded = true;
                    self.bump_terminal_epoch();
                    return Ok(());
                }
            }
            Err("terminals kept changing during the read".to_string())
        };
        tokio::time::timeout(TERMINALS_READ_TIMEOUT, read)
            .await
            .map_err(|_| "terminal.list timed out".to_string())?
    }

    async fn refresh_all_inner(&self) -> Result<(bool, bool), String> {
        let span = tracing::info_span!("core_client.refresh_all");
        async move {
            let mut seen_core_id = self.snapshot().await.core_id.clone();
            let (core_id, hello_res) = self
                .call_rpc_for_core(None, "hello", json!({}))
                .await
                .map_err(RpcCallError::into_message)?;
            let core_name = hello_res
                .pointer("/core/name")
                .and_then(|v| v.as_str())
                .map(str::to_string);

            let machines_opt = match self
                .call_rpc_for_core(core_id.as_deref(), "machine.list", json!({}))
                .await
                .map_err(RpcCallError::into_message)
            {
                Ok((_, res)) => Some(
                    res.get("machines")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|m| {
                            !m.get("temporary")
                                .and_then(|b| b.as_bool())
                                .unwrap_or(false)
                        })
                        .collect::<Vec<_>>(),
                ),
                Err(err) => {
                    tracing::warn!(%err, "refresh_all machine.list failed; keeping previous machines");
                    None
                }
            };

            let doc_res = self
                .doc_get_raw_for_core("herdr-app", core_id.as_deref())
                .await;
            let doc_ok = doc_res.is_ok();

            let mut applied_clean = true;
            let mut applied_meta_and_doc = false;
            let mut machines_changed: Option<Vec<Value>> = None;

            for attempt in 0..3usize {
                let seq_before = self.terminal_mutation_seq();
                let mut term_map_opt: Option<BTreeMap<String, CoreTerminal>> =
                    match self
                        .call_rpc_for_core(core_id.as_deref(), "terminal.list", json!({ "all": false }))
                        .await
                        .map_err(RpcCallError::into_message)
                    {
                        Ok((_, res)) => {
                        let mut term_map = BTreeMap::new();
                        if let Some(arr) = res.get("terminals").and_then(|v| v.as_array()) {
                            for item in arr {
                                if let Some(t) = parse_terminal(item) {
                                    term_map.insert(t.address.clone(), t);
                                }
                            }
                        }
                        Some(term_map)
                    }
                    Err(err) => {
                        tracing::warn!(%err, "refresh_all terminal.list failed; keeping previous terminals");
                        None
                    }
                };

                let mut guard = self.snapshot.write().await;
                let snap = Arc::make_mut(&mut *guard);
                if !snap.switch_core(seen_core_id.as_deref(), core_id.as_deref()) {
                    return Err(REPLACED_CORE.to_string());
                }
                seen_core_id = core_id.clone();
                if !applied_meta_and_doc {
                    snap.core_name = core_name.clone().or_else(|| snap.core_name.take());
                    snap.connected = true;
                    match &doc_res {
                        Ok((_, Some((val, ver)))) => {
                            let _ = apply_doc_value_to_snapshot(
                                snap,
                                core_id.as_deref(),
                                val,
                                Some(*ver),
                                true,
                            );
                        }
                        Ok((_, None)) => {
                            snap.spaces.clear();
                            snap.panes.clear();
                            snap.doc_loaded = true;
                            snap.doc_version = Some(snap.doc_version.unwrap_or(0));
                        }
                        Err(err) => {
                            tracing::warn!(%err, "refresh_all doc.get failed; keeping previous doc state");
                        }
                    }
                    if let Some(ref machines) = machines_opt
                        && snap.machines != *machines {
                            snap.machines = machines.clone();
                            machines_changed = Some(machines.clone());
                        }
                    applied_meta_and_doc = true;
                }

                if let Some(term_map) = term_map_opt.take() {
                    if self.terminal_mutation_seq() == seq_before {
                        replace_terminals(snap, term_map);
                        snap.terminals_loaded = true;
                        self.bump_terminal_epoch();
                        self.close_push_commands(
                            snap.terminals
                                .values()
                                .map(|t| (t.address.as_str(), t.title.as_str())),
                        );
                        applied_clean = true;
                        break;
                    }
                    applied_clean = false;
                    drop(guard);
                    if attempt + 1 < 3 {
                        tokio::task::yield_now().await;
                    }
                } else {
                    applied_clean = false;
                    break;
                }
            }

            if let Some(m) = machines_changed {
                self.send_update(CoreUpdate::MachinesChanged(m));
            }
            self.send_update(CoreUpdate::Synced);
            Ok((doc_ok, applied_clean))
        }
        .instrument(span)
        .await
    }

    /// The machines that Core has now, with offline and short-lived ones. The snapshot does not tell
    /// an empty list from one that is not loaded; this is an error then.
    pub async fn read_machines(&self) -> Result<Vec<Value>, String> {
        let (_, res) = self
            .call_rpc_for_core(None, "machine.list", json!({}))
            .await
            .map_err(RpcCallError::into_message)?;
        res.get("machines")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| "machine.list answered without machines".into())
    }

    pub async fn refresh_machines(&self) -> Result<(Vec<Value>, bool), String> {
        let span = tracing::info_span!(
            "core_client.list_machines",
            machines_count = tracing::field::Empty,
            changed = tracing::field::Empty
        );
        async move {
            let (read_from, res) = self
                .call_rpc_for_core(None, "machine.list", json!({}))
                .await
                .map_err(RpcCallError::into_message)?;
            let list = res
                .get("machines")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|m| {
                    !m.get("temporary")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false)
                })
                .collect::<Vec<_>>();
            tracing::Span::current().record("machines_count", list.len() as i64);
            let changed = {
                let mut guard = self.snapshot.write().await;
                let snap = Arc::make_mut(&mut *guard);
                let ch = snap.is_from_same_core(read_from.as_deref()) && snap.machines != list;
                if ch {
                    snap.machines = list.clone();
                }
                ch
            };
            tracing::Span::current().record("changed", changed);
            if changed {
                self.send_update(CoreUpdate::MachinesChanged(list.clone()));
            }
            Ok((list, changed))
        }
        .instrument(span)
        .await
    }

    pub async fn doc_get_raw(&self, name: &str) -> Result<Option<(Value, u64)>, String> {
        self.doc_get_raw_for_core(name, None)
            .await
            .map(|(_, doc)| doc)
    }

    /// The id of the Core that answered, and its document with the version.
    async fn doc_get_raw_for_core(
        &self,
        name: &str,
        expected_core_id: Option<&str>,
    ) -> Result<(Option<String>, Option<(Value, u64)>), String> {
        match self
            .call_rpc_with_core_check(expected_core_id, "doc.get", json!({ "name": name }))
            .await
        {
            Ok((read_from, res)) => {
                let Some(val) = res.get("value").filter(|v| !v.is_null()).cloned() else {
                    return Ok((read_from, None));
                };
                let ver = res.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
                Ok((read_from, Some((val, ver))))
            }
            Err(ScopedCallError::CoreMismatch { expected, actual }) => Err(format!(
                "core_mismatch: expected core {}, connected to {:?}",
                expected, actual
            )),
            Err(ScopedCallError::Transport(err)) => Err(err),
            Err(ScopedCallError::Protocol { core_id, message }) => {
                let low = message.to_ascii_lowercase();
                if low.contains("not found")
                    || low.contains("not_found")
                    || low.contains("does not exist")
                    || low.contains("unknown doc")
                    || low.contains("no such doc")
                    || low.contains("missing")
                {
                    Ok((core_id, None))
                } else {
                    Err(message)
                }
            }
        }
    }

    async fn doc_set_for_core(
        &self,
        name: &str,
        value: Value,
        version: u64,
        expected_core_id: Option<&str>,
    ) -> Result<u64, DocSetError> {
        match self
            .call_rpc_with_core_check(
                expected_core_id,
                "doc.set",
                json!({
                    "name": name,
                    "value": value,
                    "version": version,
                }),
            )
            .await
        {
            Ok((_, res)) => Ok(res
                .get("version")
                .and_then(|v| v.as_u64())
                .unwrap_or_else(|| version.saturating_add(1))),
            Err(ScopedCallError::CoreMismatch { expected, actual }) => {
                Err(DocSetError::Other(format!(
                    "core_mismatch: expected core {}, connected to {:?}",
                    expected, actual
                )))
            }
            Err(ScopedCallError::Transport(err)) => Err(DocSetError::Uncertain(err)),
            Err(ScopedCallError::Protocol { message, .. }) => {
                let low = message.to_ascii_lowercase();
                if low.contains("conflict")
                    || low.contains("version")
                    || low.contains("stale")
                    || low.contains("mismatch")
                    || low.contains("already modified")
                {
                    Err(DocSetError::Conflict(message))
                } else {
                    Err(DocSetError::Other(message))
                }
            }
        }
    }

    pub async fn referenced_doc_terminals_with_core(
        &self,
        expected_core_id: Option<&str>,
    ) -> Result<
        (
            Option<String>,
            Option<u64>,
            std::collections::HashSet<String>,
        ),
        CoreScopedRpcError,
    > {
        match self
            .call_rpc_with_core_check(expected_core_id, "doc.get", json!({ "name": "herdr-app" }))
            .await
        {
            Ok((conn_cid, res)) => {
                let Some(val) = res.get("value").filter(|v| !v.is_null()).cloned() else {
                    return Ok((conn_cid, None, std::collections::HashSet::new()));
                };
                let ver = res.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
                let (_, panes) = parse_herdr_app_doc(&val);
                Ok((
                    conn_cid,
                    Some(ver),
                    panes.into_iter().filter_map(|p| p.terminal).collect(),
                ))
            }
            Err(ScopedCallError::Protocol { core_id, message }) => {
                let low = message.to_ascii_lowercase();
                if low.contains("not found")
                    || low.contains("not_found")
                    || low.contains("does not exist")
                    || low.contains("unknown doc")
                    || low.contains("no such doc")
                    || low.contains("missing")
                {
                    Ok((core_id, None, std::collections::HashSet::new()))
                } else {
                    Err(CoreScopedRpcError::Protocol(message))
                }
            }
            Err(ScopedCallError::CoreMismatch { expected, actual }) => {
                Err(CoreScopedRpcError::CoreMismatch { expected, actual })
            }
            Err(ScopedCallError::Transport(msg)) => Err(CoreScopedRpcError::Transport(msg)),
        }
    }

    #[cfg(test)]
    pub(crate) async fn referenced_doc_terminals_with_version(
        &self,
    ) -> Result<(Option<u64>, std::collections::HashSet<String>), String> {
        let (_, ver, set) = self
            .referenced_doc_terminals_with_core(None)
            .await
            .map_err(|e| e.to_string())?;
        Ok((ver, set))
    }

    pub async fn update_herdr_app_doc<F, R>(&self, mutator: F) -> Result<R, String>
    where
        F: FnMut(bool, &mut Value) -> Result<(R, bool), String>,
    {
        self.update_herdr_app_doc_detailed_for_core(None, mutator)
            .await
            .map_err(DocUpdateError::into_message)
    }

    pub async fn update_herdr_app_doc_for_core<F, R>(
        &self,
        expected_core_id: Option<&str>,
        mutator: F,
    ) -> Result<R, String>
    where
        F: FnMut(bool, &mut Value) -> Result<(R, bool), String>,
    {
        self.update_herdr_app_doc_detailed_for_core(expected_core_id, mutator)
            .await
            .map_err(DocUpdateError::into_message)
    }

    pub async fn update_herdr_app_doc_detailed<F, R>(&self, mutator: F) -> Result<R, DocUpdateError>
    where
        F: FnMut(bool, &mut Value) -> Result<(R, bool), String>,
    {
        self.update_herdr_app_doc_detailed_for_core(None, mutator)
            .await
    }

    pub async fn update_herdr_app_doc_detailed_for_core<F, R>(
        &self,
        expected_core_id: Option<&str>,
        mutator: F,
    ) -> Result<R, DocUpdateError>
    where
        F: FnMut(bool, &mut Value) -> Result<(R, bool), String>,
    {
        self.update_herdr_app_doc_versioned(expected_core_id, mutator)
            .await
            .map(|(res, _)| res)
    }

    /// Also returns the version of the document that holds the result of `mutator`.
    pub async fn update_herdr_app_doc_versioned<F, R>(
        &self,
        expected_core_id: Option<&str>,
        mut mutator: F,
    ) -> Result<(R, u64), DocUpdateError>
    where
        F: FnMut(bool, &mut Value) -> Result<(R, bool), String>,
    {
        let _guard = self.doc_write_lock.lock().await;
        for attempt in 0..8usize {
            let (read_from, doc) = self
                .doc_get_raw_for_core("herdr-app", expected_core_id)
                .await
                .map_err(DocUpdateError::Definitive)?;
            // The edit is only valid in the Core whose document it started from.
            let core_id = read_from.as_deref();
            let (existed, mut val, version) = match doc {
                Some((v, ver)) => (true, v, ver),
                None => (false, json!({ "spaces": [] }), 0),
            };
            let (res, changed) = mutator(existed, &mut val).map_err(DocUpdateError::Definitive)?;
            if !changed {
                if existed {
                    let applied = {
                        let mut guard = self.snapshot.write().await;
                        apply_doc_value_to_snapshot(
                            Arc::make_mut(&mut *guard),
                            core_id,
                            &val,
                            Some(version),
                            false,
                        )
                    };
                    if applied {
                        self.send_update(CoreUpdate::DocChanged);
                    }
                }
                return Ok((res, version));
            }
            self.send_update(CoreUpdate::DocWriteStarting);
            tokio::task::yield_now().await;
            match self
                .doc_set_for_core("herdr-app", val.clone(), version, core_id)
                .await
            {
                Ok(new_ver) => {
                    {
                        let mut guard = self.snapshot.write().await;
                        let _ = apply_doc_value_to_snapshot(
                            Arc::make_mut(&mut *guard),
                            core_id,
                            &val,
                            Some(new_ver),
                            true,
                        );
                    }
                    self.send_update(CoreUpdate::DocChanged);
                    self.send_update(CoreUpdate::DocWriteCompleted { version: new_ver });
                    return Ok((res, new_ver));
                }
                Err(DocSetError::Conflict(_)) if attempt < 7 => continue,
                Err(DocSetError::Uncertain(msg)) => {
                    if let Ok((_, Some((actual_val, actual_ver)))) =
                        self.doc_get_raw_for_core("herdr-app", core_id).await
                        && actual_ver > version
                    {
                        if actual_val == val {
                            {
                                let mut guard = self.snapshot.write().await;
                                let _ = apply_doc_value_to_snapshot(
                                    Arc::make_mut(&mut *guard),
                                    core_id,
                                    &actual_val,
                                    Some(actual_ver),
                                    true,
                                );
                            }
                            self.send_update(CoreUpdate::DocChanged);
                            self.send_update(CoreUpdate::DocWriteCompleted {
                                version: actual_ver,
                            });
                            return Ok((res, actual_ver));
                        }
                        return Err(DocUpdateError::Definitive(msg));
                    }
                    return Err(DocUpdateError::Uncertain {
                        pre_write_version: version,
                        message: msg,
                    });
                }
                Err(e) => return Err(DocUpdateError::Definitive(e.to_string())),
            }
        }
        Err(DocUpdateError::Definitive(
            "herdr-app doc.set exhausted CAS retries".to_string(),
        ))
    }

    #[cfg(test)]
    pub(crate) async fn terminal_run(&self, opts: TerminalRunOpts) -> Result<String, String> {
        self.terminal_run_with_core(opts, None)
            .await
            .map(|(tid, _)| tid)
    }

    pub async fn terminal_run_with_core(
        &self,
        opts: TerminalRunOpts,
        expected_core_id: Option<&str>,
    ) -> Result<(String, Option<String>), String> {
        let mut params = serde_json::Map::new();
        if let Some(ref argv) = opts.argv
            && !argv.is_empty()
        {
            params.insert("argv".into(), json!(argv));
        }
        if let Some(ref line) = opts.line
            && !line.trim().is_empty()
        {
            params.insert("line".into(), json!(line));
        }
        if let Some(ref cwd) = opts.cwd
            && !cwd.trim().is_empty()
        {
            params.insert("cwd".into(), json!(cwd));
        }
        params.insert("keep".into(), json!(opts.keep));
        params.insert("rm".into(), json!(opts.rm));
        if opts.no_parent {
            params.insert("no_parent".into(), json!(true));
        }
        if opts.outlive_parent {
            params.insert("outlive_parent".into(), json!(true));
        }
        if let Some(w) = opts.wait {
            params.insert("wait".into(), json!(w));
        }
        if !opts.labels.is_empty() {
            params.insert("labels".into(), json!(opts.labels));
        }
        if let Some(ref name) = opts.name
            && !name.trim().is_empty()
        {
            params.insert("name".into(), json!(name));
        }

        let (conn_cid, res) = self
            .call_rpc_with_core_check(expected_core_id, "terminal.run", Value::Object(params))
            .await
            .map_err(|e| match e {
                ScopedCallError::CoreMismatch { expected, actual } => {
                    CoreScopedRpcError::CoreMismatch { expected, actual }.to_string()
                }
                ScopedCallError::Transport(msg)
                | ScopedCallError::Protocol { message: msg, .. } => msg,
            })?;
        let address = res
            .get("terminal")
            .and_then(|v| v.as_str())
            .or_else(|| res.pointer("/record/address").and_then(|v| v.as_str()))
            .or_else(|| res.get("address").and_then(|v| v.as_str()))
            .or_else(|| res.get("id").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        if address.is_empty() {
            return Err("terminal.run returned no terminal address".to_string());
        }

        let parsed = res
            .get("record")
            .and_then(parse_terminal)
            .or_else(|| parse_terminal(&res))
            .unwrap_or_else(|| {
                let fallback_prog = opts
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        opts.labels
                            .get("keep.agent")
                            .map(String::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .or_else(|| {
                        opts.argv
                            .as_ref()
                            .and_then(|a| a.first())
                            .and_then(|s| s.rsplit(['/', '\\']).next())
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or("shell")
                    .to_string();
                let prog_is_shell = is_shell_program(&fallback_prog);
                CoreTerminal {
                    address: address.clone(),
                    status: "idle".to_string(),
                    term_state: "live".to_string(),
                    cwd: opts.cwd.unwrap_or_default(),
                    keep: Some(opts.keep),
                    labels: opts.labels.clone(),
                    spawn_argv: opts.argv.unwrap_or_default(),
                    program_is_shell: Some(prog_is_shell),
                    agent: fallback_prog.clone(),
                    program: fallback_prog,
                    ..Default::default()
                }
            });
        {
            let mut guard = self.snapshot.write().await;
            Arc::make_mut(&mut *guard)
                .terminals
                .insert(address.clone(), parsed);
            self.bump_terminal_rev(&address);
        }
        let _ = self.updates.send(CoreUpdate::TerminalChanged {
            address: address.clone(),
        });
        Ok((address, conn_cid))
    }

    pub async fn list_machines(&self) -> Result<Vec<Value>, String> {
        Ok(self.refresh_machines().await?.0)
    }

    pub async fn get_terminal(&self, terminal: &str) -> Result<Value, String> {
        self.call_rpc("terminal.get", json!({ "terminal": terminal }))
            .await
    }

    pub async fn read_terminal(&self, terminal: &str, lines: usize) -> Result<String, String> {
        let res = self
            .call_rpc(
                "terminal.read",
                json!({ "terminal": terminal, "lines": lines }),
            )
            .await?;
        if let Some(s) = res.as_str() {
            return Ok(s.to_string());
        }
        if let Some(s) = res.get("text").and_then(|v| v.as_str()) {
            return Ok(s.to_string());
        }
        if let Some(s) = res.get("screen").and_then(|v| v.as_str()) {
            return Ok(s.to_string());
        }
        Ok(String::new())
    }

    pub async fn kill_terminal(&self, terminal: &str) -> Result<(), String> {
        self.kill_terminal_for_core(terminal, None)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn kill_terminal_for_core(
        &self,
        terminal: &str,
        expected_core_id: Option<&str>,
    ) -> Result<(), CoreScopedRpcError> {
        self.call_rpc_with_core_check(
            expected_core_id,
            "terminal.kill",
            json!({ "terminal": terminal }),
        )
        .await
        .map_err(|e| match e {
            ScopedCallError::CoreMismatch { expected, actual } => {
                CoreScopedRpcError::CoreMismatch { expected, actual }
            }
            ScopedCallError::Transport(msg) => CoreScopedRpcError::Transport(msg),
            ScopedCallError::Protocol { message, .. } => CoreScopedRpcError::Protocol(message),
        })?;
        {
            let mut guard = self.snapshot.write().await;
            if let Some(entry) = Arc::make_mut(&mut *guard).terminals.get_mut(terminal) {
                entry.term_state = "finished".to_string();
                entry.status = "idle".to_string();
                entry.reason = Some("killed".to_string());
                entry.status_since = Some(crate::store::now_ms());
                entry.working_since = None;
                entry.reported = false;
                entry.has_live_agent_status = false;
                if terminal_program_is_shell(entry) {
                    entry.app.clear();
                    entry.agent = entry.program.clone();
                }
                self.bump_terminal_rev(terminal);
            }
        }
        let _ = self.updates.send(CoreUpdate::TerminalChanged {
            address: terminal.to_string(),
        });
        Ok(())
    }

    pub async fn terminal_keep(&self, terminal: &str, keep: bool) -> Result<Value, String> {
        let res = self
            .call_rpc(
                "terminal.keep",
                json!({ "terminal": terminal, "keep": keep }),
            )
            .await?;
        {
            let mut guard = self.snapshot.write().await;
            if let Some(t) = Arc::make_mut(&mut *guard).terminals.get_mut(terminal) {
                t.keep = Some(keep);
                self.bump_terminal_rev(terminal);
            }
        }
        let _ = self.updates.send(CoreUpdate::TerminalChanged {
            address: terminal.to_string(),
        });
        Ok(res)
    }

    pub async fn rm_terminal(&self, terminal: &str) -> Result<(), String> {
        self.rm_terminal_for_core(terminal, None)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn rm_terminal_for_core(
        &self,
        terminal: &str,
        expected_core_id: Option<&str>,
    ) -> Result<(), CoreScopedRpcError> {
        self.call_rpc_with_core_check(
            expected_core_id,
            "terminal.rm",
            json!({ "terminal": terminal }),
        )
        .await
        .map_err(|e| match e {
            ScopedCallError::CoreMismatch { expected, actual } => {
                CoreScopedRpcError::CoreMismatch { expected, actual }
            }
            ScopedCallError::Transport(msg) => CoreScopedRpcError::Transport(msg),
            ScopedCallError::Protocol { message, .. } => CoreScopedRpcError::Protocol(message),
        })?;
        {
            let mut guard = self.snapshot.write().await;
            Arc::make_mut(&mut *guard).terminals.remove(terminal);
            self.bump_terminal_rev(terminal);
        }
        let _ = self.updates.send(CoreUpdate::TerminalChanged {
            address: terminal.to_string(),
        });
        Ok(())
    }

    pub async fn label_terminal(
        &self,
        terminal: &str,
        labels: BTreeMap<String, String>,
    ) -> Result<(), String> {
        self.label_terminal_for_core(terminal, labels, None)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn label_terminal_for_core(
        &self,
        terminal: &str,
        labels: BTreeMap<String, String>,
        expected_core_id: Option<&str>,
    ) -> Result<(), CoreScopedRpcError> {
        let label_map: serde_json::Map<String, Value> = labels
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        self.call_rpc_with_core_check(
            expected_core_id,
            "terminal.label",
            json!({ "terminal": terminal, "labels": label_map }),
        )
        .await
        .map_err(|e| match e {
            ScopedCallError::CoreMismatch { expected, actual } => {
                CoreScopedRpcError::CoreMismatch { expected, actual }
            }
            ScopedCallError::Transport(msg) => CoreScopedRpcError::Transport(msg),
            ScopedCallError::Protocol { message, .. } => CoreScopedRpcError::Protocol(message),
        })?;
        {
            let mut guard = self.snapshot.write().await;
            if let Some(entry) = Arc::make_mut(&mut *guard).terminals.get_mut(terminal) {
                merge_labels(&mut entry.labels, &label_map, false);
                self.bump_terminal_rev(terminal);
            }
        }
        let _ = self.updates.send(CoreUpdate::TerminalChanged {
            address: terminal.to_string(),
        });
        Ok(())
    }

    /// Clears stale agent labels on `terminal` only if both `CoreClient`'s latest snapshot
    /// (checked after acquiring `rpc_conn` serialization, with the snapshot lock dropped
    /// before any socket I/O) and a live `terminal.get` probe still confirm `still_eligible`
    /// and unchanged values for `expected_stale_labels`.
    pub async fn clear_terminal_labels_if_current<F>(
        &self,
        terminal: &str,
        clear_labels: BTreeMap<String, String>,
        expected_stale_labels: &BTreeMap<String, Option<String>>,
        still_eligible: F,
    ) -> Result<bool, String>
    where
        F: Fn(&CoreTerminal, Option<&CorePane>) -> bool,
    {
        self.update_terminal_labels_if_current_inner(
            terminal,
            clear_labels,
            expected_stale_labels,
            still_eligible,
            true,
        )
        .await
    }

    /// Applies `patch_labels` onto `terminal` only if both `CoreClient`'s latest snapshot
    /// and a live `terminal.get` probe still satisfy `still_eligible` and match `expected_labels`.
    pub async fn update_terminal_labels_if_current<F>(
        &self,
        terminal: &str,
        patch_labels: BTreeMap<String, String>,
        expected_labels: &BTreeMap<String, Option<String>>,
        still_eligible: F,
    ) -> Result<bool, String>
    where
        F: Fn(&CoreTerminal, Option<&CorePane>) -> bool,
    {
        self.update_terminal_labels_if_current_inner(
            terminal,
            patch_labels,
            expected_labels,
            still_eligible,
            false,
        )
        .await
    }

    async fn update_terminal_labels_if_current_inner<F>(
        &self,
        terminal: &str,
        patch_labels: BTreeMap<String, String>,
        expected_labels: &BTreeMap<String, Option<String>>,
        still_eligible: F,
        require_idle_shell_if_unparsed: bool,
    ) -> Result<bool, String>
    where
        F: Fn(&CoreTerminal, Option<&CorePane>) -> bool,
    {
        if patch_labels.is_empty() {
            return Ok(false);
        }
        let label_map: serde_json::Map<String, Value> = patch_labels
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        let labels_match_expected = |labels: &BTreeMap<String, String>| -> bool {
            expected_labels
                .iter()
                .all(|(k, expected)| labels.get(k) == expected.as_ref())
        };
        let snapshot_matches_expected = |snap: &CoreSnapshot| -> bool {
            let pane = snap
                .panes
                .iter()
                .find(|p| p.terminal.as_deref() == Some(terminal));
            snap.connected
                && snap
                    .terminals
                    .get(terminal)
                    .is_some_and(|t| still_eligible(t, pane) && labels_match_expected(&t.labels))
        };

        let mut guard = self.rpc_conn.lock().await;
        // Revalidate against the latest snapshot without holding the snapshot RwLock across I/O.
        let (snap_ok, cur_pane) = {
            let snap = self.snapshot.read().await;
            let pane = snap
                .panes
                .iter()
                .find(|p| p.terminal.as_deref() == Some(terminal))
                .cloned();
            (snapshot_matches_expected(&snap), pane)
        };
        if !snap_ok {
            return Ok(false);
        }

        let mut conn = match guard.take() {
            Some(c) => c,
            None => RpcConn::connect(&self.sock_path)
                .await
                .map_err(|e| format!("herdr-core {}: {e}", self.sock_path.display()))?,
        };

        // Revalidate live state on herdr-core (e.g. a replacement SessionStart hook writing
        // through a separate connection before the push event reaches CoreClient).
        let get_params = json!({ "terminal": terminal });
        let live_val = match conn.call("terminal.get", get_params.clone()).await {
            Ok(v) => v,
            Err(RpcCallError::Protocol(msg)) => {
                *guard = Some(conn);
                return Err(msg);
            }
            Err(RpcCallError::Transport(_)) => {
                drop(conn);
                let mut fresh = RpcConn::connect(&self.sock_path)
                    .await
                    .map_err(|e| format!("herdr-core {}: {e}", self.sock_path.display()))?;
                match fresh.call("terminal.get", get_params).await {
                    Ok(v) => {
                        conn = fresh;
                        v
                    }
                    Err(RpcCallError::Protocol(msg)) => {
                        *guard = Some(fresh);
                        return Err(msg);
                    }
                    Err(RpcCallError::Transport(msg)) => return Err(msg),
                }
            }
        };

        let raw = live_val.get("terminal").unwrap_or(&live_val);
        if let Some(obj) = raw.get("labels").and_then(|v| v.as_object()) {
            let mut live_labels = BTreeMap::new();
            merge_labels(&mut live_labels, obj, true);
            if !labels_match_expected(&live_labels) {
                *guard = Some(conn);
                return Ok(false);
            }
        }
        if let Some(live_term) = parse_terminal(raw) {
            if !still_eligible(&live_term, cur_pane.as_ref()) {
                *guard = Some(conn);
                return Ok(false);
            }
        } else {
            // Minimal mocks may omit address/program on terminal.get; always reject finished terminals,
            // and enforce idle-shell guards when clearing stale agent labels.
            if raw.get("state").and_then(|v| v.as_str()) == Some("finished") {
                *guard = Some(conn);
                return Ok(false);
            }
            if require_idle_shell_if_unparsed {
                if let Some(st) = raw.get("status") {
                    let st_str = st
                        .as_str()
                        .or_else(|| st.get("state").and_then(|v| v.as_str()))
                        .unwrap_or("");
                    if matches!(st_str, "working" | "pending_approval" | "awaiting_input") {
                        *guard = Some(conn);
                        return Ok(false);
                    }
                }
                if let Some(fg) = raw.get("foreground").filter(|v| !v.is_null()) {
                    let (fg_prog, fg_sh, fg_ag) =
                        parse_program_value(fg.get("program").or_else(|| fg.get("name")));
                    if fg_ag == Some(true)
                        || (fg_sh != Some(true)
                            && !fg_prog.is_empty()
                            && !is_shell_program(&fg_prog))
                    {
                        *guard = Some(conn);
                        return Ok(false);
                    }
                }
            }
        }

        match conn
            .call(
                "terminal.label",
                json!({ "terminal": terminal, "labels": label_map }),
            )
            .await
        {
            Ok(_) => {
                *guard = Some(conn);
            }
            Err(RpcCallError::Protocol(msg)) => {
                *guard = Some(conn);
                return Err(msg);
            }
            Err(RpcCallError::Transport(msg)) => {
                drop(conn);
                return Err(msg);
            }
        }
        drop(guard);

        let updated_cache = {
            let mut snap_guard = self.snapshot.write().await;
            if snapshot_matches_expected(&snap_guard) {
                if let Some(entry) = Arc::make_mut(&mut *snap_guard).terminals.get_mut(terminal) {
                    merge_labels(&mut entry.labels, &label_map, false);
                    self.bump_terminal_rev(terminal);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if !updated_cache {
            return Ok(false);
        }
        let _ = self.updates.send(CoreUpdate::TerminalChanged {
            address: terminal.to_string(),
        });
        Ok(true)
    }

    pub fn spawn_listeners(self: &Arc<Self>, shutdown: tokio::sync::watch::Receiver<bool>) {
        // Subscription 1: terminals & status changes
        let client1 = Arc::clone(self);
        let mut stop1 = shutdown.clone();
        tokio::spawn(async move {
            let mut backoff_ms = 500u64;
            loop {
                if *stop1.borrow() {
                    break;
                }
                match run_terminal_subscription(&client1, &mut stop1, &mut backoff_ms).await {
                    Ok(()) => break,
                    Err(reason) => {
                        {
                            let mut guard = client1.snapshot.write().await;
                            let s = Arc::make_mut(&mut *guard);
                            s.connected = false;
                            s.terminals_loaded = false;
                        }
                        client1.send_update(CoreUpdate::Disconnected { reason });
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                            _ = stop1.changed() => { break; }
                        }
                        backoff_ms = (backoff_ms * 2).min(5000);
                    }
                }
            }
        });

        // Subscription 2: herdr-app doc (spaces / tabs / panes) + periodic machine sync fallback
        let client2 = Arc::clone(self);
        let mut stop2 = shutdown;
        tokio::spawn(async move {
            let mut backoff_ms = 500u64;
            loop {
                if *stop2.borrow() {
                    break;
                }
                match run_doc_subscription(&client2, &mut stop2, &mut backoff_ms).await {
                    Ok(()) => break,
                    Err(_) => {
                        {
                            let mut guard = client2.snapshot.write().await;
                            let s = Arc::make_mut(&mut *guard);
                            s.doc_loaded = false;
                            s.doc_version = None;
                            s.raw_doc = None;
                        }
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                            _ = stop2.changed() => { break; }
                        }
                        backoff_ms = (backoff_ms * 2).min(5000);
                    }
                }
            }
        });
    }

    /// `false` means that the document has to be read again: the read failed, or Core was replaced
    /// around it and the answer is not from the Core that the snapshot names.
    pub async fn refresh_herdr_app_doc(&self) -> bool {
        match self.doc_get_raw_for_core("herdr-app", None).await {
            Ok((read_from, Some((val, ver)))) => {
                let applied = {
                    let mut guard = self.snapshot.write().await;
                    if !guard.is_from_same_core(read_from.as_deref()) {
                        return false;
                    }
                    apply_doc_value_to_snapshot(
                        Arc::make_mut(&mut *guard),
                        read_from.as_deref(),
                        &val,
                        Some(ver),
                        true,
                    )
                };
                if applied {
                    self.send_update(CoreUpdate::DocChanged);
                }
                true
            }
            Ok((read_from, None)) => {
                let mut guard = self.snapshot.write().await;
                if !guard.is_from_same_core(read_from.as_deref()) {
                    return false;
                }
                let snap = Arc::make_mut(&mut *guard);
                snap.spaces.clear();
                snap.panes.clear();
                snap.raw_doc = None;
                snap.doc_loaded = true;
                snap.doc_version = Some(snap.doc_version.unwrap_or(0));
                drop(guard);
                self.send_update(CoreUpdate::DocChanged);
                true
            }
            Err(_) => {
                let mut guard = self.snapshot.write().await;
                let snap = Arc::make_mut(&mut *guard);
                snap.doc_loaded = false;
                snap.doc_version = None;
                snap.raw_doc = None;
                false
            }
        }
    }
}

/// Ends a subscription whose Core is no longer the one the snapshot names. The next connection
/// reads everything again.
const REPLACED_CORE: &str = "herdr-core was replaced";

async fn run_terminal_subscription(
    client: &Arc<CoreClient>,
    stop: &mut tokio::sync::watch::Receiver<bool>,
    backoff_ms: &mut u64,
) -> Result<(), String> {
    let seen_core_id = client.snapshot().await.core_id.clone();
    let mut conn = RpcConn::connect(&client.sock_path).await?;
    let hello_res = conn.hello_res.clone();
    let core_id = conn.core_id().map(str::to_string);
    let core_name = hello_res
        .pointer("/core/name")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let sub_res = conn
        .call("events.subscribe", json!({}))
        .await
        .map_err(RpcCallError::into_message)?;
    let mut parsed_terminals: Option<BTreeMap<String, CoreTerminal>> = None;
    if let Some(arr) = sub_res.get("terminals").and_then(|v| v.as_array()) {
        let mut term_map = BTreeMap::new();
        for item in arr {
            if let Some(t) = parse_terminal(item) {
                term_map.insert(t.address.clone(), t);
            }
        }
        parsed_terminals = Some(term_map);
    } else if let Ok((_, terms_res)) = client
        .call_rpc_for_core(core_id.as_deref(), "terminal.list", json!({ "all": false }))
        .await
        && let Some(arr) = terms_res.get("terminals").and_then(|v| v.as_array())
    {
        let mut term_map = BTreeMap::new();
        for item in arr {
            if let Some(t) = parse_terminal(item) {
                term_map.insert(t.address.clone(), t);
            }
        }
        parsed_terminals = Some(term_map);
    }

    let machines_opt = match client
        .call_rpc_for_core(core_id.as_deref(), "machine.list", json!({}))
        .await
        .map_err(RpcCallError::into_message)
    {
        Ok((_, res)) => Some(
            res.get("machines")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|m| {
                    !m.get("temporary")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false)
                })
                .collect::<Vec<_>>(),
        ),
        Err(err) => {
            tracing::warn!(%err, "terminal subscription machine.list failed; keeping previous machines");
            None
        }
    };

    let mut machines_changed: Option<Vec<Value>> = None;
    let mut need_initial_terminal_sync = false;
    {
        let mut guard = client.snapshot.write().await;
        let snap = Arc::make_mut(&mut *guard);
        if !snap.switch_core(seen_core_id.as_deref(), core_id.as_deref()) {
            return Err(REPLACED_CORE.to_string());
        }
        if core_name.is_some() {
            snap.core_name = core_name;
        }
        snap.connected = true;
        if let Some(term_map) = parsed_terminals {
            replace_terminals(snap, term_map);
            snap.terminals_loaded = true;
            client.bump_terminal_epoch();
            // A (re)connect may have missed events and replays the current titles: rebaseline.
            client.close_push_commands(
                snap.terminals
                    .values()
                    .map(|t| (t.address.as_str(), t.title.as_str())),
            );
        } else {
            need_initial_terminal_sync = true;
        }
        if let Some(machines) = machines_opt
            && snap.machines != machines
        {
            snap.machines = machines.clone();
            machines_changed = Some(machines);
        }
    }
    *backoff_ms = 500;
    if let Some(m) = machines_changed {
        client.send_update(CoreUpdate::MachinesChanged(m));
    }
    client.send_update(CoreUpdate::Synced);

    let bg_queue = TermBgQueue::new();
    if need_initial_terminal_sync {
        bg_queue.enqueue_refresh_all();
    }
    let _bg_close_guard = TermBgCloseGuard(Arc::clone(&bg_queue));
    let bg_worker_queue = Arc::clone(&bg_queue);
    let bg_client = Arc::clone(client);
    tokio::spawn(async move {
        let mut refresh_backoff_ms = 100u64;
        while let Some((need_all, need_machines, fetch_reqs)) = bg_worker_queue.take_next().await {
            if need_all {
                match bg_client.refresh_all_checked().await {
                    Ok(true) => {
                        refresh_backoff_ms = 100;
                    }
                    Ok(false) | Err(_) => {
                        let wait_ms = refresh_backoff_ms;
                        refresh_backoff_ms = (refresh_backoff_ms * 2).min(5_000);
                        if bg_worker_queue
                            .wait_closed_or_sleep(Duration::from_millis(wait_ms))
                            .await
                        {
                            break;
                        }
                        bg_worker_queue.enqueue_refresh_all();
                    }
                }
            } else if need_machines {
                let _ = bg_client.refresh_machines().await;
            }
            for (addr, expected_rev) in fetch_reqs {
                if let Ok(tval) = bg_client.get_terminal(&addr).await {
                    let raw = tval.get("terminal").unwrap_or(&tval);
                    if let Some(t) = parse_terminal(raw)
                        && apply_fetched_terminal_if_current(&bg_client, &addr, t, expected_rev)
                            .await
                    {
                        bg_client.send_update(CoreUpdate::TerminalChanged { address: addr });
                    }
                }
            }
        }
    });

    let mut machine_poll = tokio::time::interval(Duration::from_secs(10));
    machine_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    machine_poll.tick().await;
    let mut line_rx = spawn_core_line_reader(conn.reader);

    loop {
        tokio::select! {
            _ = stop.changed() => {
                if *stop.borrow() {
                    return Ok(());
                }
            }
            _ = machine_poll.tick() => {
                bg_queue.enqueue_refresh_machines();
            }
            maybe_line = line_rx.recv() => {
                let raw = match maybe_line {
                    Some(Ok(l)) => l,
                    Some(Err(e)) => return Err(e),
                    None => return Err("terminal subscription EOF".to_string()),
                };
                let parsed: Value = match serde_json::from_str(raw.trim()) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let method = parsed.get("method").and_then(|v| v.as_str()).unwrap_or("");
                if !client.snapshot().await.is_from_same_core(core_id.as_deref()) {
                    return Err(REPLACED_CORE.to_string());
                }
                if method == "event" {
                    if let Some(params) = parsed.get("params") {
                        let kind = params
                            .get("type")
                            .or_else(|| params.get("kind"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if kind == "heartbeat" {
                            continue;
                        }
                        if kind == "missed" {
                            bg_queue.enqueue_refresh_all();
                            continue;
                        }
                        if apply_terminal_event_to_snapshot_with_fetcher(client, params, Some(&|addr: &str| {
                            bg_queue.enqueue_fetch_terminal(addr, client.terminal_rev(addr));
                        })).await {
                            continue;
                        }
                        if kind == "machine" || kind.starts_with("machine.") {
                            bg_queue.enqueue_refresh_machines();
                        }
                    }
                } else if method == "missed" {
                    if let Some(arr) = parsed.pointer("/params/terminals").and_then(|v| v.as_array()) {
                        let mut term_map = BTreeMap::new();
                        for item in arr {
                            if let Some(t) = parse_terminal(item) {
                                term_map.insert(t.address.clone(), t);
                            }
                        }
                        {
                            let mut guard = client.snapshot.write().await;
                            let snap = Arc::make_mut(&mut *guard);
                            replace_terminals(snap, term_map);
                            snap.terminals_loaded = true;
                            client.bump_terminal_epoch();
                            client.close_push_commands(
                                snap.terminals
                                    .values()
                                    .map(|t| (t.address.as_str(), t.title.as_str())),
                            );
                        }
                        client.send_update(CoreUpdate::Synced);
                    } else {
                        bg_queue.enqueue_refresh_all();
                    }
                }
            }
        }
    }
}

pub fn parse_program_value(v: Option<&Value>) -> (String, Option<bool>, Option<bool>) {
    let Some(raw) = v else {
        return (String::new(), None, None);
    };
    if let Some(s) = raw.as_str() {
        let t = s.trim();
        if t.is_empty() {
            return (String::new(), None, None);
        }
        return (t.to_string(), Some(is_shell_program(t)), None);
    }
    if let Some(obj) = raw.as_object() {
        let shell_flag = obj.get("shell").and_then(|x| x.as_bool());
        let agent_flag = obj.get("agent").and_then(|x| x.as_bool());
        let key = obj
            .get("key")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let name = obj
            .get("name")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let prog = key.or(name).map(str::to_string).unwrap_or_else(|| {
            if shell_flag == Some(true) {
                "shell".to_string()
            } else {
                String::new()
            }
        });
        let is_sh = shell_flag.or_else(|| (!prog.is_empty()).then(|| is_shell_program(&prog)));
        return (prog, is_sh, agent_flag);
    }
    (String::new(), None, None)
}

pub fn terminal_program_is_shell(term: &CoreTerminal) -> bool {
    if term.program_is_shell == Some(true) {
        return true;
    }
    if term.program_is_agent == Some(true) {
        return false;
    }
    if term.program_is_shell == Some(false) {
        return !term.program.is_empty() && is_shell_program(&term.program);
    }
    is_shell_program(&term.program)
}

pub fn is_shell_program(raw: &str) -> bool {
    let leaf = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim_start_matches('-')
        .to_ascii_lowercase();
    matches!(
        leaf.strip_suffix(".exe").unwrap_or(&leaf),
        "zsh"
            | "bash"
            | "sh"
            | "dash"
            | "ash"
            | "ksh"
            | "mksh"
            | "csh"
            | "tcsh"
            | "xonsh"
            | "elvish"
            | "fish"
            | "pwsh"
            | "powershell"
            | "cmd"
            | "nu"
            | "shell"
            | "login"
            | "tmux"
    )
}

fn parse_first_message_text(v: Option<&Value>) -> Option<String> {
    let raw = v?;
    if let Some(s) = raw.as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_string());
    }
    if let Some(obj) = raw.as_object() {
        for k in ["text", "prompt", "message", "content"] {
            if let Some(s) = obj.get(k).and_then(|x| x.as_str()) {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
    }
    None
}

fn parse_records(v: Option<&Value>) -> Vec<Value> {
    match v {
        Some(Value::Array(arr)) => arr.clone(),
        Some(Value::Object(map)) => map
            .iter()
            .map(|(k, val)| {
                if let Some(obj) = val.as_object() {
                    let mut cloned = obj.clone();
                    cloned
                        .entry("id".to_string())
                        .or_insert_with(|| Value::String(k.clone()));
                    Value::Object(cloned)
                } else {
                    json!({ "id": k, "value": val })
                }
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn normalize_core_status(raw_state: &str, status_kind: &str) -> String {
    let low = raw_state.trim().to_ascii_lowercase();
    let kind = status_kind.trim().to_ascii_lowercase();
    match low.as_str() {
        "blocked" | "pending_approval" | "approval" => match kind.as_str() {
            "question" => "awaiting_input".to_string(),
            "plan" | "plan_ready" => "plan_ready".to_string(),
            _ => "pending_approval".to_string(),
        },
        "plan_ready" | "plan" => "plan_ready".to_string(),
        "error" => "failed".to_string(),
        _ => raw_state.to_string(),
    }
}

fn terminal_has_agent_identity(term: &CoreTerminal) -> bool {
    term.program_is_agent == Some(true)
        || (term.reported && term.has_root_agent_report)
        || term.reported_by_spawn
}

fn track_spawn_agent_report(term: &mut CoreTerminal) {
    // Core clears OSC status before sending its finish event. Remember a root report
    // only while the foreground is still the directly spawned non-shell workload.
    if terminal_program_is_shell(term)
        || (term.foreground_pid.is_some() && term.foreground_pid != term.spawn_pid)
    {
        term.reported_by_spawn = false;
    } else if term.spawn_pid.is_some()
        && term.foreground_pid == term.spawn_pid
        && term.reported
        && term.has_root_agent_report
    {
        term.reported_by_spawn = true;
    }
}

fn is_blocked_status(status: &str) -> bool {
    matches!(status, "pending_approval" | "awaiting_input" | "plan_ready")
}

/// Dates `term`'s status against what was known before. Core's `status_ms` moves only with the raw
/// state, so a blocked agent that asks for something else is dated when that is first seen.
fn date_status(
    term: &mut CoreTerminal,
    prev_status: &str,
    prev_kind: &str,
    prev_since: Option<i64>,
    status_ms: Option<i64>,
    seen_at: Option<i64>,
) {
    let blocked = is_blocked_status(&term.status);
    term.status_since = if term.status == prev_status && (!blocked || term.status_kind == prev_kind)
    {
        prev_since.max(status_ms)
    } else if blocked && is_blocked_status(prev_status) {
        status_ms
            .filter(|ms| Some(*ms) > prev_since)
            .or_else(|| Some(crate::store::now_ms()))
    } else {
        status_ms.or(seen_at)
    };
}

/// Keeps the known start of a status when a full record of the same terminal replaces `prev`.
fn carry_status_since(term: &mut CoreTerminal, prev: &CoreTerminal) {
    if term.created_ms == prev.created_ms {
        let status_ms = term.status_since;
        date_status(
            term,
            &prev.status,
            &prev.status_kind,
            prev.status_since,
            status_ms,
            None,
        );
    }
}

fn replace_terminals(snap: &mut CoreSnapshot, mut terminals: BTreeMap<String, CoreTerminal>) {
    for (addr, term) in &mut terminals {
        if let Some(prev) = snap.terminals.get(addr) {
            carry_status_since(term, prev);
        }
    }
    snap.terminals = terminals;
}

fn apply_status_value(
    entry: &mut CoreTerminal,
    v: &Value,
    status_ms: Option<i64>,
    fallback_now: bool,
) {
    let prev_status = entry.status.clone();
    entry.has_root_agent_report = v
        .get("app")
        .and_then(Value::as_str)
        .is_some_and(|app| !app.trim().is_empty());
    match v {
        Value::String(s) => {
            entry.status_kind.clear();
            entry.status_msg = None;
            entry.status_progress = None;
            let trimmed = s.trim();
            let active = !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("idle");
            entry.reported = active;
            entry.has_live_agent_status = active;
            entry.status = normalize_core_status(s, "");
        }
        Value::Object(m) => {
            let active = !m.is_empty();
            entry.reported = active;
            entry.has_live_agent_status = active;
            let raw_state = m.get("state").and_then(|x| x.as_str()).unwrap_or("idle");
            let kind = m.get("kind").and_then(|x| x.as_str()).unwrap_or("");
            entry.status_kind = kind.to_string();
            entry.status_msg = m
                .get("msg")
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            entry.status_progress = m
                .get("progress")
                .and_then(|x| x.as_u64())
                .and_then(|n| u8::try_from(n.min(100)).ok());
            let norm = normalize_core_status(raw_state, kind);
            entry.status = norm.clone();
            entry.agent_status = norm;
            if let Some(app) = m.get("app").and_then(|x| x.as_str()) {
                if !app.is_empty() {
                    entry.app = app.to_string();
                    if entry.agent.is_empty() || is_shell_program(&entry.agent) {
                        entry.agent = app.to_string();
                    }
                } else {
                    entry.app.clear();
                    entry.agent = entry.program.clone();
                }
            }
            if let Some(title) = m.get("title").and_then(|x| x.as_str()) {
                entry.agent_title = title.to_string();
            }
        }
        Value::Null => {
            entry.status = "idle".to_string();
            entry.status_kind.clear();
            entry.status_msg = None;
            entry.status_progress = None;
            entry.agent_status.clear();
            entry.agent_title.clear();
            entry.reported = false;
            entry.has_live_agent_status = false;
            entry.app.clear();
            entry.agent = entry.program.clone();
        }
        _ => {}
    }
    entry.ever_reported |= entry.reported;
    if !entry.has_live_agent_status && terminal_program_is_shell(entry) {
        entry.app.clear();
        entry.agent = entry.program.clone();
    }
    if entry.status == "working" {
        if prev_status != "working" || entry.working_since.is_none() {
            entry.working_since = if fallback_now {
                status_ms.or_else(|| Some(crate::store::now_ms()))
            } else {
                status_ms
            };
        }
    } else {
        entry.working_since = None;
    }
}

fn merge_labels(
    dst: &mut BTreeMap<String, String>,
    obj: &serde_json::Map<String, Value>,
    replace: bool,
) {
    if replace {
        dst.clear();
    }
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            if s.is_empty() {
                dst.remove(k);
            } else {
                dst.insert(k.clone(), s.to_string());
            }
        } else if v.is_null() {
            dst.remove(k);
        }
    }
}

async fn apply_terminal_event_to_snapshot_with_fetcher(
    client: &Arc<CoreClient>,
    params: &Value,
    fetch_unknown: Option<&(dyn Fn(&str) + Sync)>,
) -> bool {
    let kind = params
        .get("type")
        .or_else(|| params.get("kind"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if kind == "heartbeat" || kind == "doc" || kind == "size" {
        return false;
    }
    if matches!(
        kind,
        "foreground" | "title" | "finished" | "removed" | "lost"
    ) {
        let addr = params.get("terminal").and_then(|t| {
            t.as_str()
                .or_else(|| t.get("address").and_then(|a| a.as_str()))
        });
        if let Some(addr) = addr {
            client.note_push_command(addr, kind, params.get("data"));
        }
    }

    if let Some(term_val) = params.get("terminal") {
        let data = params.get("data");
        if term_val.is_object() {
            if let Some(mut t) = parse_terminal(term_val) {
                let addr = t.address.clone();
                let title_cmp: Option<(String, String, String)> = {
                    let mut guard = client.snapshot.write().await;
                    let snap = Arc::make_mut(&mut *guard);
                    if kind == "removed" || kind == "lost" {
                        snap.terminals.remove(&addr);
                        client.bump_terminal_rev(&addr);
                        None
                    } else {
                        if kind != "created"
                            && kind != "restarted"
                            && let Some(prev) = snap.terminals.get(&addr)
                        {
                            t.ever_reported |= prev.ever_reported;
                            carry_status_since(&mut t, prev);
                            if t.term_state == "finished" {
                                t.agent_at_exit |= if prev.term_state == "finished" {
                                    prev.agent_at_exit && t.finished_ms == prev.finished_ms
                                } else {
                                    terminal_has_agent_identity(prev)
                                };
                            }
                        }
                        let cmp = if kind == "title" {
                            snap.terminals.get(&addr).and_then(|prev| {
                                let mut prev_with_new_title = prev.clone();
                                prev_with_new_title.title = t.title.clone();
                                (prev_with_new_title == t)
                                    .then(|| (prev.title.clone(), t.title.clone(), t.cwd.clone()))
                            })
                        } else {
                            None
                        };
                        snap.terminals.insert(addr.clone(), t);
                        client.bump_terminal_rev(&addr);
                        cmp
                    }
                };
                let skip_title_notify = title_cmp.is_some_and(|(prev_t, cur_t, cwd)| {
                    prev_t == cur_t
                        || crate::workers::sessions::clean_harness_title_lexical(&prev_t, &cwd, "")
                            == crate::workers::sessions::clean_harness_title_lexical(
                                &cur_t, &cwd, "",
                            )
                });
                if !skip_title_notify {
                    let _ = client
                        .updates
                        .send(CoreUpdate::TerminalChanged { address: addr });
                }
                return !skip_title_notify;
            }
        } else if let Some(addr) = term_val.as_str() {
            if kind == "removed" || kind == "lost" {
                {
                    let mut guard = client.snapshot.write().await;
                    Arc::make_mut(&mut *guard).terminals.remove(addr);
                    client.bump_terminal_rev(addr);
                }
                let _ = client.updates.send(CoreUpdate::TerminalChanged {
                    address: addr.to_string(),
                });
                return true;
            }

            if kind == "created" || kind == "restarted" {
                let rec_val = data
                    .and_then(|d| d.get("record"))
                    .or(data)
                    .filter(|v| v.is_object());
                if let Some(v) = rec_val.and_then(parse_terminal) {
                    let mut guard = client.snapshot.write().await;
                    Arc::make_mut(&mut *guard)
                        .terminals
                        .insert(addr.to_string(), v);
                    client.bump_terminal_rev(addr);
                    drop(guard);
                    let _ = client.updates.send(CoreUpdate::TerminalChanged {
                        address: addr.to_string(),
                    });
                    return true;
                }
            }

            let mut guard = client.snapshot.write().await;
            let snap = Arc::make_mut(&mut *guard);
            if let Some(entry) = snap.terminals.get_mut(addr) {
                let payload = data.filter(|d| d.is_object()).unwrap_or(params);
                let status_ms = payload
                    .get("status_ms")
                    .or_else(|| params.get("status_ms"))
                    .and_then(|x| x.as_i64());

                let prev_status = entry.status.clone();
                let prev_kind = entry.status_kind.clone();
                // Core may clear the report in the same message that ends the terminal.
                let was_agent = kind == "finished" && terminal_has_agent_identity(entry);
                if let Some(st_val) = payload.get("status") {
                    apply_status_value(entry, st_val, status_ms, true);
                }
                if kind == "finished" {
                    let exit_code = payload
                        .get("exit_code")
                        .or_else(|| params.get("exit_code"))
                        .and_then(|v| v.as_i64())
                        .map(|n| n as i32);
                    let reason = payload
                        .get("reason")
                        .or_else(|| params.get("reason"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    let signal = payload
                        .get("signal")
                        .or_else(|| params.get("signal"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    if let Some(r) = reason {
                        entry.reason = Some(r);
                    }
                    if let Some(sig) = signal {
                        entry.signal = Some(sig);
                    }
                    let is_killed = entry
                        .reason
                        .as_deref()
                        .is_some_and(|r| r.eq_ignore_ascii_case("killed"));
                    entry.term_state = "finished".to_string();
                    entry.exit_code = exit_code;
                    entry.finished_ms = payload
                        .get("finished_ms")
                        .or_else(|| params.get("finished_ms"))
                        .and_then(Value::as_i64)
                        .or(entry.finished_ms);
                    entry.agent_at_exit |= was_agent || terminal_has_agent_identity(entry);
                    entry.status_kind.clear();
                    entry.status_msg = None;
                    entry.status_progress = None;
                    entry.reported = false;
                    entry.has_live_agent_status = false;
                    entry.foreground_pid = None;
                    entry.status = if !is_killed && exit_code.is_some_and(|c| c != 0) {
                        "failed".to_string()
                    } else {
                        "idle".to_string()
                    };
                    entry.working_since = None;
                    if terminal_program_is_shell(entry) {
                        entry.app.clear();
                        entry.agent = entry.program.clone();
                    }
                } else if kind == "turn"
                    && payload.get("status").is_none()
                    && let Some(st) = payload.get("state").and_then(|v| v.as_str())
                {
                    let explicit_kind = payload.get("kind").and_then(|v| v.as_str());
                    let is_blocked_state = st.trim().eq_ignore_ascii_case("blocked");
                    let already_blocked = is_blocked_status(&prev_status);
                    // herdr-core emits a `status` event (e.g. `state=blocked, kind=question, msg=...`)
                    // followed immediately by a `turn` event (`state=blocked, turn=N`) that omits `kind`/`msg`.
                    // Preserve existing blocked sub-metadata when `turn` stays in the blocked family without
                    // an explicit `kind` field; clear it on state transitions or when `kind` is explicit.
                    let preserve_blocked_meta =
                        is_blocked_state && already_blocked && explicit_kind.is_none();
                    if let Some(k) = explicit_kind {
                        entry.status_kind = k.to_string();
                    } else if !preserve_blocked_meta {
                        entry.status_kind.clear();
                    }
                    if let Some(msg_v) = payload.get("msg") {
                        entry.status_msg = msg_v
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                    } else if !preserve_blocked_meta {
                        entry.status_msg = None;
                    }
                    if let Some(prog_v) = payload.get("progress") {
                        entry.status_progress =
                            prog_v.as_u64().and_then(|n| u8::try_from(n.min(100)).ok());
                    } else if !preserve_blocked_meta {
                        entry.status_progress = None;
                    }
                    let norm = normalize_core_status(st, &entry.status_kind);
                    entry.status = norm;
                    entry.has_live_agent_status = entry.status != "idle";
                    if entry.status == "working" {
                        if prev_status != "working" || entry.working_since.is_none() {
                            entry.working_since =
                                status_ms.or_else(|| Some(crate::store::now_ms()));
                        }
                    } else {
                        entry.working_since = None;
                    }
                }

                let status_began = status_ms
                    .or_else(|| (kind == "finished").then_some(entry.finished_ms).flatten());
                let prev_since = entry.status_since;
                date_status(
                    entry,
                    &prev_status,
                    &prev_kind,
                    prev_since,
                    status_began,
                    Some(crate::store::now_ms()),
                );
                let payload_status_is_null = matches!(payload.get("status"), Some(Value::Null));
                if let Some(rep) = payload.get("reported").and_then(|v| v.as_bool()) {
                    entry.ever_reported |= rep;
                    if !(rep && payload_status_is_null) {
                        entry.reported = rep;
                        if !rep && entry.status == "idle" {
                            entry.has_live_agent_status = false;
                        }
                    }
                }
                if let Some(rec_v) = payload.get("records") {
                    entry.records = parse_records(Some(rec_v));
                }
                if let Some(fm_v) = payload.get("first_message") {
                    entry.first_message = parse_first_message_text(Some(fm_v));
                }
                if let Some(keep_v) = payload.get("keep").and_then(|v| v.as_bool()) {
                    entry.keep = Some(keep_v);
                }
                let had_non_title_mutation = payload.get("status").is_some()
                    || payload.get("reported").is_some()
                    || payload.get("records").is_some()
                    || payload.get("first_message").is_some()
                    || payload.get("keep").is_some()
                    || payload.get("name").is_some()
                    || payload.get("parent").is_some()
                    || payload.get("reason").is_some()
                    || payload.get("signal").is_some()
                    || payload.get("turn").is_some()
                    || payload.get("created_ms").is_some()
                    || payload.get("program").is_some()
                    || payload.get("labels").is_some()
                    || kind != "title";
                let prev_title = if !had_non_title_mutation {
                    Some(entry.title.clone())
                } else {
                    None
                };

                if let Some(title) = payload.get("title").and_then(|v| v.as_str()) {
                    entry.title = title.to_string();
                }
                if kind != "foreground"
                    && let Some(name) = payload.get("name").and_then(|v| v.as_str())
                {
                    entry.name = name.trim().to_string();
                }
                if let Some(p_val) = payload.get("parent") {
                    entry.parent = p_val
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                }
                if let Some(r_val) = payload.get("reason") {
                    entry.reason = r_val
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                }
                if let Some(s_val) = payload.get("signal") {
                    entry.signal = s_val
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                }
                if let Some(turn) = payload.get("turn").and_then(|v| v.as_i64()) {
                    entry.turn = turn;
                }
                if let Some(created_ms) = payload.get("created_ms").and_then(|v| v.as_i64()) {
                    entry.created_ms = Some(created_ms);
                }
                if kind == "foreground" {
                    entry.foreground_pid = payload
                        .get("pid")
                        .and_then(|v| v.as_u64())
                        .and_then(|n| u32::try_from(n).ok())
                        .filter(|&n| n > 0);
                    let (fg_prog, fg_sh, fg_ag) =
                        parse_program_value(payload.get("program").or_else(|| payload.get("name")));
                    if !fg_prog.is_empty() {
                        entry.program = fg_prog;
                        entry.program_is_shell = fg_sh;
                        entry.program_is_agent = fg_ag;
                        if fg_sh == Some(true) && !entry.has_live_agent_status {
                            entry.app.clear();
                            entry.agent = entry.program.clone();
                        } else if entry.agent.is_empty() || is_shell_program(&entry.agent) {
                            entry.agent = entry.program.clone();
                        }
                    }
                    if let Some(cwd) = payload.get("cwd").and_then(|v| v.as_str())
                        && !cwd.is_empty()
                    {
                        entry.cwd = cwd.to_string();
                    }
                    if let Some(arr) = payload.get("argv").and_then(|v| v.as_array()) {
                        entry.fg_argv = arr
                            .iter()
                            .filter_map(|x| x.as_str().map(str::to_string))
                            .collect();
                    }
                } else if payload.get("program").is_some() {
                    let (prog, p_sh, p_ag) = parse_program_value(payload.get("program"));
                    if !prog.is_empty() {
                        entry.program = prog;
                        entry.program_is_shell = p_sh;
                        entry.program_is_agent = p_ag;
                    }
                }
                if kind == "finished" {
                    entry.agent_at_exit |= entry.program_is_agent == Some(true);
                    entry.reported = false;
                    entry.has_live_agent_status = false;
                    entry.has_root_agent_report = false;
                } else {
                    track_spawn_agent_report(entry);
                }
                if let Some(labels) = payload.get("labels").and_then(|v| v.as_object()) {
                    merge_labels(&mut entry.labels, labels, kind == "labels");
                }
                if !entry.has_live_agent_status && terminal_program_is_shell(entry) {
                    entry.app.clear();
                    entry.agent = entry.program.clone();
                }
                let title_cmp =
                    prev_title.map(|prev_t| (prev_t, entry.title.clone(), entry.cwd.clone()));
                client.bump_terminal_rev(addr);
                drop(guard);
                let skip_title_notify = title_cmp.is_some_and(|(prev_t, cur_t, cwd)| {
                    cur_t == prev_t
                        || crate::workers::sessions::clean_harness_title_lexical(&prev_t, &cwd, "")
                            == crate::workers::sessions::clean_harness_title_lexical(
                                &cur_t, &cwd, "",
                            )
                });
                if !skip_title_notify {
                    let _ = client.updates.send(CoreUpdate::TerminalChanged {
                        address: addr.to_string(),
                    });
                }
                return !skip_title_notify;
            }
            drop(guard);

            if let Some(rec) = data.and_then(|d| d.get("record")).and_then(parse_terminal) {
                let mut guard = client.snapshot.write().await;
                let rec_addr = rec.address.clone();
                Arc::make_mut(&mut *guard)
                    .terminals
                    .insert(rec_addr.clone(), rec);
                client.bump_terminal_rev(&rec_addr);
                drop(guard);
                let _ = client.updates.send(CoreUpdate::TerminalChanged {
                    address: addr.to_string(),
                });
                return true;
            }

            if let Some(enqueue_fetch) = fetch_unknown {
                enqueue_fetch(addr);
                return true;
            }
            let expected_rev = client.terminal_rev(addr);
            let mut applied = false;
            if let Ok(tval) = client.get_terminal(addr).await {
                let raw = tval.get("terminal").unwrap_or(&tval);
                if let Some(t) = parse_terminal(raw) {
                    applied =
                        apply_fetched_terminal_if_current(client, addr, t, expected_rev).await;
                }
            }
            if applied {
                client.send_update(CoreUpdate::TerminalChanged {
                    address: addr.to_string(),
                });
            }
            return applied;
        }
    }

    false
}

#[cfg_attr(not(test), allow(dead_code))]
async fn apply_terminal_event_to_snapshot(client: &Arc<CoreClient>, params: &Value) -> bool {
    apply_terminal_event_to_snapshot_with_fetcher(client, params, None).await
}

#[allow(dead_code)]
async fn apply_terminal_event(client: &Arc<CoreClient>, params: &Value) {
    let kind = params
        .get("type")
        .or_else(|| params.get("kind"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if kind == "heartbeat" {
        return;
    }
    let span = tracing::info_span!("core_client.apply_event", event.kind = kind);
    async move {
        if kind == "missed" {
            let _ = client.refresh_all().await;
            return;
        }
        if apply_terminal_event_to_snapshot(client, params).await {
            return;
        }
        if kind == "machine" || kind.starts_with("machine.") {
            let _ = client.refresh_machines().await;
        }
    }
    .instrument(span)
    .await
}

fn apply_doc_value_to_snapshot(
    snap: &mut CoreSnapshot,
    read_from: Option<&str>,
    doc_val: &Value,
    new_version: Option<u64>,
    force_equal_version: bool,
) -> bool {
    if !snap.is_from_same_core(read_from) {
        return false;
    }
    if let Some(nv) = new_version
        && snap.doc_loaded
        && let Some(cv) = snap.doc_version
        && (nv < cv || (nv == cv && !force_equal_version))
    {
        return false;
    }
    let (spaces, panes) = parse_herdr_app_doc(doc_val);
    snap.spaces = spaces;
    snap.panes = panes;
    snap.raw_doc = Some(Arc::new(doc_val.clone()));
    snap.doc_loaded = true;
    if let Some(nv) = new_version {
        snap.doc_version = Some(snap.doc_version.map_or(nv, |cv| cv.max(nv)));
    }
    true
}

async fn run_doc_subscription(
    client: &Arc<CoreClient>,
    stop: &mut tokio::sync::watch::Receiver<bool>,
    backoff_ms: &mut u64,
) -> Result<(), String> {
    let seen_core_id = client.snapshot().await.core_id.clone();
    let mut conn = RpcConn::connect(&client.sock_path).await?;
    let conn_core_id = conn.core_id().map(str::to_string);
    // Subscribe BEFORE initial doc.get so no edit between subscribe and get is missed,
    // and query doc.get over the separate RPC socket because
    // herdr-core turns the subscribed socket into a push-only stream.
    let _ = conn
        .call("events.subscribe", json!({ "docs": ["herdr-app"] }))
        .await
        .map_err(RpcCallError::into_message)?;

    match client
        .doc_get_raw_for_core("herdr-app", conn_core_id.as_deref())
        .await
    {
        Ok((_, Some((val, ver)))) => {
            let applied = {
                let mut guard = client.snapshot.write().await;
                let snap = Arc::make_mut(&mut *guard);
                if !snap.switch_core(seen_core_id.as_deref(), conn_core_id.as_deref()) {
                    return Err(REPLACED_CORE.to_string());
                }
                apply_doc_value_to_snapshot(snap, conn_core_id.as_deref(), &val, Some(ver), true)
            };
            if applied {
                client.send_update(CoreUpdate::DocChanged);
            }
        }
        Ok((_, None)) => {
            let changed = {
                let mut guard = client.snapshot.write().await;
                let snap = Arc::make_mut(&mut *guard);
                if !snap.switch_core(seen_core_id.as_deref(), conn_core_id.as_deref()) {
                    return Err(REPLACED_CORE.to_string());
                }
                let had_content =
                    !snap.spaces.is_empty() || !snap.panes.is_empty() || !snap.doc_loaded;
                snap.spaces.clear();
                snap.panes.clear();
                snap.raw_doc = None;
                snap.doc_loaded = true;
                snap.doc_version = Some(snap.doc_version.unwrap_or(0));
                had_content
            };
            if changed {
                client.send_update(CoreUpdate::DocChanged);
            }
        }
        Err(err) => {
            return Err(err);
        }
    }

    *backoff_ms = 500;
    let (doc_bg_tx, mut doc_bg_rx) = mpsc::channel::<()>(16);
    let doc_bg_client = Arc::clone(client);
    tokio::spawn(async move {
        let mut retry_backoff_ms = 100u64;
        while doc_bg_rx.recv().await.is_some() {
            while doc_bg_rx.try_recv().is_ok() {}
            loop {
                if doc_bg_client.refresh_herdr_app_doc().await {
                    retry_backoff_ms = 100;
                    break;
                }
                let wait = Duration::from_millis(retry_backoff_ms);
                retry_backoff_ms = (retry_backoff_ms * 2).min(5_000);
                tokio::select! {
                    res = doc_bg_rx.recv() => {
                        if res.is_none() {
                            return;
                        }
                        while doc_bg_rx.try_recv().is_ok() {}
                    }
                    _ = tokio::time::sleep(wait) => {}
                }
            }
        }
    });
    let mut line_rx = spawn_core_line_reader(conn.reader);

    loop {
        tokio::select! {
            _ = stop.changed() => {
                if *stop.borrow() {
                    return Ok(());
                }
            }
            maybe_line = line_rx.recv() => {
                let raw = match maybe_line {
                    Some(Ok(l)) => l,
                    Some(Err(e)) => return Err(e),
                    None => return Err("doc subscription EOF".to_string()),
                };
                let parsed: Value = match serde_json::from_str(raw.trim()) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let method = parsed.get("method").and_then(|v| v.as_str()).unwrap_or("");
                if method == "missed" {
                    let _ = doc_bg_tx.try_send(());
                    continue;
                }
                if method == "event"
                    && let Some(params) = parsed.get("params") {
                        let remote_machine = params
                            .get("machine")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        if remote_machine.is_some() {
                            continue;
                        }
                        let doc_val = params
                            .get("value")
                            .or_else(|| params.pointer("/doc/value"))
                            .or_else(|| params.pointer("/data/value"));
                        let doc_ver = params
                            .get("version")
                            .or_else(|| params.pointer("/doc/version"))
                            .or_else(|| params.pointer("/data/version"))
                            .and_then(|v| v.as_u64());
                        if let (Some(val), Some(ver)) = (doc_val, doc_ver) {
                            let applied = {
                                let mut guard = client.snapshot.write().await;
                                if !guard.is_from_same_core(conn_core_id.as_deref()) {
                                    return Err(REPLACED_CORE.to_string());
                                }
                                apply_doc_value_to_snapshot(Arc::make_mut(&mut *guard), conn_core_id.as_deref(), val, Some(ver), false)
                            };
                            if applied {
                                client.send_update(CoreUpdate::DocChanged);
                            }
                        } else {
                            let ev_kind = params
                                .get("type")
                                .or_else(|| params.get("kind"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let doc_name = params
                                .pointer("/data/name")
                                .or_else(|| params.get("name"))
                                .and_then(|v| v.as_str());
                            if ev_kind == "missed"
                                || doc_val.is_some()
                                || (ev_kind == "doc" && doc_name.is_none_or(|n| n == "herdr-app"))
                            {
                                let _ = doc_bg_tx.try_send(());
                            }
                        }
                    }
            }
        }
    }
}

pub fn parse_terminal(v: &Value) -> Option<CoreTerminal> {
    let address = v
        .get("address")
        .or_else(|| v.get("id"))
        .and_then(|x| x.as_str())?
        .to_string();
    let mut labels = BTreeMap::new();
    if let Some(obj) = v.get("labels").and_then(|x| x.as_object()) {
        merge_labels(&mut labels, obj, true);
    }
    let read_argv = |ptr: Option<&Value>| -> Vec<String> {
        ptr.and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };
    let fg_argv = read_argv(v.pointer("/foreground/argv"));
    let spawn_argv = read_argv(v.get("argv"));

    let (mut program, mut program_is_shell, mut program_is_agent) =
        parse_program_value(v.get("program"));
    if program.is_empty() {
        let (fp, fsh, fag) = parse_program_value(
            v.pointer("/foreground/program")
                .or_else(|| v.pointer("/foreground/name")),
        );
        program = fp;
        program_is_shell = fsh;
        program_is_agent = fag;
    }
    let app = v
        .get("app")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            v.pointer("/status/app")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("")
        .to_string();
    let agent = v
        .get("agent")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            v.pointer("/status/app")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| (!program.is_empty()).then_some(program.as_str()))
        .or_else(|| {
            v.pointer("/foreground/name")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("")
        .to_string();
    let cwd = v
        .pointer("/foreground/cwd")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            v.get("cwd")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("")
        .to_string();

    let term_state = v
        .get("state")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("live")
        .to_string();
    let exit_code = v
        .get("exit_code")
        .and_then(|x| x.as_i64())
        .map(|n| n as i32);
    let parent = v
        .get("parent")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let name = v
        .get("name")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let reason = v
        .get("reason")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let signal = v
        .get("signal")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let is_killed = reason
        .as_deref()
        .is_some_and(|r| r.eq_ignore_ascii_case("killed"));
    let init_status = if term_state == "finished" && !is_killed && exit_code.is_some_and(|c| c != 0)
    {
        "failed".to_string()
    } else {
        "idle".to_string()
    };

    let foreground_pid = v
        .pointer("/foreground/pid")
        .and_then(|x| x.as_u64())
        .or_else(|| v.get("pid").and_then(|x| x.as_u64()))
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&n| n > 0);
    let explicit_reported = v.get("reported").and_then(|x| x.as_bool());

    let mut term = CoreTerminal {
        address,
        status: init_status,
        status_kind: v
            .pointer("/status/kind")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        status_msg: v
            .pointer("/status/msg")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        status_progress: v
            .pointer("/status/progress")
            .and_then(|x| x.as_u64())
            .and_then(|n| u8::try_from(n.min(100)).ok()),
        reported: explicit_reported.unwrap_or(false),
        ever_reported: explicit_reported.unwrap_or(false),
        has_root_agent_report: false,
        reported_by_spawn: false,
        agent_at_exit: false,
        has_live_agent_status: false,
        term_state,
        exit_code,
        turn: v.get("turn").and_then(|x| x.as_i64()).unwrap_or(0),
        title: v
            .get("title")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        program,
        program_is_shell,
        program_is_agent,
        foreground_pid,
        spawn_pid: v
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|pid| u32::try_from(pid).ok())
            .filter(|&pid| pid > 0),
        app,
        cwd,
        agent,
        agent_title: v
            .pointer("/agent/title")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        agent_status: v
            .pointer("/agent/status")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        first_message: parse_first_message_text(v.get("first_message")),
        records: parse_records(v.get("records")),
        keep: v.get("keep").and_then(|x| x.as_bool()),
        labels,
        fg_argv,
        spawn_argv,
        status_since: v
            .get("status_ms")
            .and_then(Value::as_i64)
            .or_else(|| v.get("finished_ms").and_then(Value::as_i64)),
        working_since: v.get("working_since").and_then(|x| x.as_i64()),
        created_ms: v.get("created_ms").and_then(|x| x.as_i64()),
        finished_ms: v.get("finished_ms").and_then(Value::as_i64),
        parent,
        name,
        reason,
        signal,
    };
    let status_ms = v
        .get("status_ms")
        .or_else(|| v.get("working_since"))
        .and_then(|x| x.as_i64());
    let status_is_null = matches!(v.get("status"), Some(Value::Null));
    if let Some(st_val) = v.get("status") {
        apply_status_value(&mut term, st_val, status_ms, false);
    }
    if is_killed && term.status == "failed" {
        term.status = "idle".to_string();
    }
    if let Some(rep) = explicit_reported
        && !(rep && status_is_null)
    {
        term.reported = rep;
        if !rep && term.status == "idle" {
            term.has_live_agent_status = false;
        }
    }
    if term.term_state == "finished" {
        term.agent_at_exit = terminal_has_agent_identity(&term);
        term.has_root_agent_report = false;
        term.has_live_agent_status = false;
        term.reported = false;
        if terminal_program_is_shell(&term) {
            term.app.clear();
            term.agent = term.program.clone();
        }
    } else if !term.has_live_agent_status && terminal_program_is_shell(&term) {
        term.app.clear();
        term.agent = term.program.clone();
    }
    track_spawn_agent_report(&mut term);
    Some(term)
}

pub fn parse_herdr_app_doc(doc_val: &Value) -> (Vec<CoreSpace>, Vec<CorePane>) {
    let mut spaces = Vec::new();
    let mut panes = Vec::new();
    let Some(sp_arr) = doc_val.get("spaces").and_then(|v| v.as_array()) else {
        return (spaces, panes);
    };
    let focused_tab = doc_val
        .get("focused_tab")
        .or_else(|| doc_val.get("focusedTab"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let _focused_map: HashMap<String, bool> = HashMap::new();

    for sp in sp_arr {
        let sp_id = sp
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if sp_id.is_empty() {
            continue;
        }
        let sp_name = sp
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let sp_folder = sp
            .get("folder")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let sp_machine = sp
            .get("machine")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "local")
            .map(str::to_string);
        let sp_branch = sp
            .get("branch")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let sp_active = sp.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
        let mut tabs = Vec::new();

        if let Some(t_arr) = sp.get("tabs").and_then(|v| v.as_array()) {
            for (idx, tb) in t_arr.iter().enumerate() {
                let tid = tb
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if tid.is_empty() {
                    continue;
                }
                let tname = tb
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let active = if let Some(ft) = focused_tab.as_deref() {
                    ft == tid.as_str()
                } else {
                    sp_active && tb.get("active").and_then(|v| v.as_bool()).unwrap_or(false)
                };
                let changed_at = tb.get("changed_at").and_then(|v| v.as_i64());
                let working_since = tb.get("working_since").and_then(|v| v.as_i64());

                if let Some(root) = tb.get("root") {
                    collect_panes(root, &sp_id, &tid, &sp_folder, &mut panes);
                }

                tabs.push(CoreTab {
                    id: tid,
                    space_id: sp_id.clone(),
                    index: idx + 1,
                    name: tname,
                    active,
                    changed_at,
                    working_since,
                });
            }
        }

        spaces.push(CoreSpace {
            id: sp_id,
            name: sp_name,
            folder: sp_folder,
            machine: sp_machine,
            branch: sp_branch,
            active: sp_active,
            tabs,
        });
    }
    (spaces, panes)
}

fn leaf_field<'a>(
    obj: &'a serde_json::Map<String, Value>,
    content: Option<&'a serde_json::Map<String, Value>>,
    key: &str,
) -> Option<&'a Value> {
    obj.get(key).or_else(|| content.and_then(|c| c.get(key)))
}

fn collect_panes(
    node: &Value,
    space_id: &str,
    tab_id: &str,
    space_folder: &str,
    out: &mut Vec<CorePane>,
) {
    let Some(obj) = node.as_object() else {
        return;
    };
    if let Some(children) = obj.get("children").and_then(|v| v.as_array()) {
        for ch in children {
            collect_panes(ch, space_id, tab_id, space_folder, out);
        }
    }
    let content = obj.get("content").and_then(|v| v.as_object());
    let node_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let is_container = matches!(node_type, "row" | "column" | "col" | "split");
    let is_leaf = !is_container
        && (matches!(node_type, "pane" | "leaf" | "block")
            || obj.contains_key("terminal")
            || obj.contains_key("mod")
            || content.is_some()
            || !obj.contains_key("children"));
    if !is_leaf {
        return;
    }
    let pane_id = obj
        .get("id")
        .or_else(|| obj.get("pane"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if pane_id.is_empty() {
        return;
    }
    let terminal = leaf_field(obj, content, "terminal")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let mod_name = leaf_field(obj, content, "mod")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let props = leaf_field(obj, content, "props").cloned();
    let cwd = leaf_field(obj, content, "cwd")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(space_folder)
        .to_string();
    let get_s = |k: &str| {
        leaf_field(obj, content, k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let (program, program_is_shell, program_is_agent) =
        parse_program_value(leaf_field(obj, content, "program"));
    out.push(CorePane {
        pane: pane_id,
        tab: tab_id.to_string(),
        space: space_id.to_string(),
        terminal,
        mod_name,
        props,
        cwd,
        program,
        program_is_shell,
        program_is_agent,
        app: get_s("app"),
        title: get_s("title"),
        status: get_s("status"),
        branch: leaf_field(obj, content, "branch")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        focused: leaf_field(obj, content, "focused")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    });
}

#[cfg(test)]
pub(crate) mod test_mock {
    use super::*;
    use std::sync::Mutex as StdMutex;

    pub(crate) struct MockCoreState {
        pub doc: Value,
        pub doc_version: u64,
        pub terminals: BTreeMap<String, Value>,
        pub screens: HashMap<String, String>,
        pub machines: Vec<Value>,
        pub calls: Vec<(String, Value)>,
        pub next_term_seq: u64,
        pub fail_on_run_call: Option<usize>,
        pub force_next_doc_set_conflict: bool,
        pub fail_kill_terminals: bool,
        pub fail_terminal_list: bool,
        pub fail_rm_terminals: HashMap<String, String>,
        pub fail_label_terminals: HashMap<String, String>,
        pub inject_on_next_terminal_get: Option<(String, Value)>,
        pub gate_next_terminal_label: Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
        /// Holds the answer of the next `doc.get` after it was read.
        pub gate_next_doc_get: Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
        /// Another id is another Core: it closes the connections made before.
        pub hello_core_id: String,
        pub drop_conn_on_kill_then_core_id: Option<String>,
        run_call_count: usize,
    }

    pub(crate) struct MockCore {
        pub state: Arc<StdMutex<MockCoreState>>,
        pub sock_path: PathBuf,
    }

    impl MockCore {
        pub fn start(
            dir: &Path,
            initial_doc: Value,
            terminals: Vec<Value>,
        ) -> (Arc<Self>, Arc<CoreClient>) {
            let sock_path = crate::platform::test_local_endpoint(dir, "mock-core.sock");
            let mut listener = LocalListener::bind(&sock_path).expect("bind mock core listener");
            let mut tmap = BTreeMap::new();
            for t in terminals {
                if let Some(addr) = t
                    .get("address")
                    .or_else(|| t.get("id"))
                    .and_then(|v| v.as_str())
                {
                    tmap.insert(addr.to_string(), t);
                }
            }
            let state = Arc::new(StdMutex::new(MockCoreState {
                doc: initial_doc,
                doc_version: 1,
                terminals: tmap,
                screens: HashMap::new(),
                machines: Vec::new(),
                calls: Vec::new(),
                next_term_seq: 1,
                fail_on_run_call: None,
                force_next_doc_set_conflict: false,
                fail_kill_terminals: false,
                fail_terminal_list: false,
                fail_rm_terminals: HashMap::new(),
                fail_label_terminals: HashMap::new(),
                inject_on_next_terminal_get: None,
                gate_next_terminal_label: None,
                gate_next_doc_get: None,
                hello_core_id: "core-test".into(),
                drop_conn_on_kill_then_core_id: None,
                run_call_count: 0,
            }));
            let st_loop = Arc::clone(&state);
            tokio::spawn(async move {
                while let Ok(stream) = listener.accept().await {
                    let st = Arc::clone(&st_loop);
                    tokio::spawn(async move {
                        let (r, mut w) = split_server(stream);
                        let mut br = BufReader::new(r);
                        let mut line = String::new();
                        let mut subscribed = false;
                        let mut conn_core_id: Option<String> = None;
                        'conn_loop: while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                            let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                                line.clear();
                                continue;
                            };
                            line.clear();
                            if subscribed {
                                // Match herdr-core 0.1.23: once events.subscribe succeeds,
                                // this socket only emits server-push events and ignores RPCs.
                                continue;
                            }
                            let id = req.get("id").cloned().unwrap_or(json!(1));
                            let method = req
                                .get("method")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let params = req.get("params").cloned().unwrap_or(json!({}));

                            let mut pending_gate: Option<(
                                tokio::sync::oneshot::Sender<()>,
                                tokio::sync::oneshot::Receiver<()>,
                            )> = None;
                            let resp = {
                                let mut guard = st.lock().unwrap();
                                if *conn_core_id.get_or_insert_with(|| guard.hello_core_id.clone())
                                    != guard.hello_core_id
                                {
                                    break 'conn_loop;
                                }
                                guard.calls.push((method.clone(), params.clone()));
                                match method.as_str() {
                                    "hello" => Ok(
                                        json!({ "core": { "id": guard.hello_core_id, "name": "qa-mock" } }),
                                    ),
                                    "machine.list" => Ok(json!({ "machines": guard.machines })),
                                    "terminal.list" if guard.fail_terminal_list => Err(
                                        json!({ "code": -32000, "message": "mock terminal.list failed" }),
                                    ),
                                    "terminal.list" => Ok(json!({
                                        "terminals": guard.terminals.values().cloned().collect::<Vec<_>>()
                                    })),
                                    "events.subscribe" => {
                                        subscribed = true;
                                        Ok(json!({
                                            "seq": 1,
                                            "terminals": guard.terminals.values().cloned().collect::<Vec<_>>()
                                        }))
                                    }
                                    "doc.get" => {
                                        pending_gate = guard.gate_next_doc_get.take();
                                        if guard.doc.is_null() {
                                            Err(
                                                json!({ "code": -32004, "message": "doc not found" }),
                                            )
                                        } else {
                                            Ok(
                                                json!({ "value": guard.doc, "version": guard.doc_version }),
                                            )
                                        }
                                    }
                                    "doc.set" => {
                                        let req_ver = params
                                            .get("version")
                                            .and_then(|v| v.as_u64())
                                            .unwrap_or(0);
                                        if guard.force_next_doc_set_conflict
                                            || (!guard.doc.is_null()
                                                && req_ver != guard.doc_version)
                                        {
                                            guard.force_next_doc_set_conflict = false;
                                            Err(
                                                json!({ "code": -32001, "message": "version conflict" }),
                                            )
                                        } else {
                                            guard.doc =
                                                params.get("value").cloned().unwrap_or(json!({}));
                                            guard.doc_version += 1;
                                            Ok(json!({ "version": guard.doc_version }))
                                        }
                                    }
                                    "terminal.run" => {
                                        guard.run_call_count += 1;
                                        if guard.fail_on_run_call == Some(guard.run_call_count) {
                                            Err(
                                                json!({ "code": -32002, "message": "mock terminal.run failed" }),
                                            )
                                        } else {
                                            let seq = guard.next_term_seq;
                                            guard.next_term_seq += 1;
                                            let addr = format!("t-spawn-{}", seq);
                                            let cwd = params
                                                .get("cwd")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("/tmp")
                                                .to_string();
                                            let labels = params
                                                .get("labels")
                                                .cloned()
                                                .unwrap_or_else(|| json!({}));
                                            let rec = json!({
                                                "address": addr,
                                                "cwd": cwd,
                                                "state": "live",
                                                "status": "idle",
                                                "program": { "key": "shell", "shell": true, "agent": false },
                                                "labels": labels,
                                                "keep": params.get("keep").cloned().unwrap_or(json!(true)),
                                            });
                                            guard.terminals.insert(addr.clone(), rec.clone());
                                            Ok(json!({ "terminal": addr, "record": rec }))
                                        }
                                    }
                                    "terminal.get" => {
                                        let addr = params
                                            .get("terminal")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        if let Some((target, replacement)) =
                                            guard.inject_on_next_terminal_get.take()
                                        {
                                            if target == addr {
                                                guard.terminals.insert(target, replacement);
                                            } else {
                                                guard.inject_on_next_terminal_get =
                                                    Some((target, replacement));
                                            }
                                        }
                                        match guard.terminals.get(addr) {
                                            Some(t) if t["get_error"].is_string() => {
                                                Err(json!({ "message": t["get_error"] }))
                                            }
                                            Some(t) => Ok(t.clone()),
                                            None => Ok(json!({ "address": addr, "labels": {} })),
                                        }
                                    }
                                    "terminal.read" => {
                                        let screen = params["terminal"]
                                            .as_str()
                                            .and_then(|a| guard.screens.get(a))
                                            .map_or("line 1\nline 2\n", String::as_str);
                                        Ok(json!({ "text": screen }))
                                    }
                                    "terminal.kill" => {
                                        if let Some(next_cid) =
                                            guard.drop_conn_on_kill_then_core_id.take()
                                        {
                                            guard.hello_core_id = next_cid;
                                            drop(guard);
                                            break 'conn_loop;
                                        }
                                        let addr = params
                                            .get("terminal")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        if guard.fail_kill_terminals {
                                            Err(
                                                json!({ "code": -32000, "message": "mock terminal.kill failed" }),
                                            )
                                        } else {
                                            if let Some(t) = guard.terminals.get_mut(addr) {
                                                t["state"] = json!("finished");
                                                t["status"] = json!("idle");
                                            }
                                            Ok(json!({ "ok": true }))
                                        }
                                    }
                                    "terminal.rm" => {
                                        let addr = params
                                            .get("terminal")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        if let Some(err_msg) = guard.fail_rm_terminals.get(addr) {
                                            Err(json!({ "code": -32000, "message": err_msg }))
                                        } else {
                                            guard.terminals.remove(addr);
                                            Ok(json!({ "ok": true }))
                                        }
                                    }
                                    "terminal.label" => {
                                        let addr = params
                                            .get("terminal")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        if let Some(err_msg) = guard.fail_label_terminals.get(addr)
                                        {
                                            Err(json!({ "code": -32000, "message": err_msg }))
                                        } else {
                                            if let Some(t) = guard.terminals.get_mut(addr) {
                                                if !t.get("labels").is_some_and(|v| v.is_object()) {
                                                    t["labels"] = json!({});
                                                }
                                                if let (Some(dst), Some(src)) = (
                                                    t.get_mut("labels")
                                                        .and_then(|v| v.as_object_mut()),
                                                    params
                                                        .get("labels")
                                                        .and_then(|v| v.as_object()),
                                                ) {
                                                    for (k, v) in src {
                                                        if v.as_str() == Some("") || v.is_null() {
                                                            dst.remove(k);
                                                        } else {
                                                            dst.insert(k.clone(), v.clone());
                                                        }
                                                    }
                                                }
                                            }
                                            pending_gate = guard.gate_next_terminal_label.take();
                                            Ok(json!({ "ok": true }))
                                        }
                                    }
                                    "terminal.keep" => {
                                        let addr = params
                                            .get("terminal")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        let keep = params
                                            .get("keep")
                                            .and_then(|v| v.as_bool())
                                            .unwrap_or(false);
                                        if let Some(t) = guard.terminals.get_mut(addr) {
                                            t["keep"] = json!(keep);
                                        }
                                        Ok(json!({ "ok": true }))
                                    }
                                    _ => Ok(json!({ "ok": true })),
                                }
                            };
                            if let Some((entered_tx, release_rx)) = pending_gate {
                                let _ = entered_tx.send(());
                                let _ = release_rx.await;
                            }
                            let frame = match resp {
                                Ok(result) => {
                                    json!({ "jsonrpc": "2.0", "id": id, "result": result })
                                }
                                Err(err) => json!({ "jsonrpc": "2.0", "id": id, "error": err }),
                            };
                            if w.write_all(format!("{}\n", frame).as_bytes())
                                .await
                                .is_err()
                            {
                                break;
                            }
                        }
                    });
                }
            });
            let client = CoreClient::new(sock_path.clone());
            (Arc::new(Self { state, sock_path }), client)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_list_equality_suppresses_redundant_changes() {
        let a = vec![json!({"id": "m1", "name": "box", "state": "connected"})];
        let b = vec![json!({"id": "m1", "name": "box", "state": "connected"})];
        let c = vec![json!({"id": "m1", "name": "box", "state": "reconnecting"})];
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn parses_real_herdr_app_block_docs_and_terminal_shapes() {
        let doc = json!({
            "spaces": [{
                "id": "sp1",
                "name": "demo-app",
                "folder": "/workspace/demo-app",
                "tabs": [
                    {
                        "id": "tb1",
                        "name": "Thread 1",
                        "root": {
                            "type": "row",
                            "id": "tb1",
                            "children": [
                                { "id": "p1", "type": "block", "content": { "terminal": "t3w" } },
                                { "id": "p2", "type": "block", "content": { "mod": "keep-dormant", "props": { "tabId": "tb1" } } },
                                { "id": "p2_old", "type": "block", "content": { "mod": "t3-dormant", "props": { "snapshot": { "agent": "omp", "cwd": "/tmp/old" } } } }
                            ]
                        }
                    },
                    {
                        "id": "tb2",
                        "name": "",
                        "root": {
                            "type": "row",
                            "id": "tb2",
                            "children": [
                                { "id": "p3", "type": "block", "content": { "terminal": "t4v" } }
                            ]
                        }
                    }
                ]
            }]
        });
        let (spaces, panes) = parse_herdr_app_doc(&doc);
        assert_eq!(spaces.len(), 1);
        assert_eq!(spaces[0].tabs.len(), 2);
        assert_eq!(panes.len(), 4);
        assert_eq!(panes[0].terminal.as_deref(), Some("t3w"));
        assert_eq!(panes[0].cwd, "/workspace/demo-app");
        assert_eq!(panes[1].terminal, None);
        assert_eq!(panes[1].mod_name.as_deref(), Some("keep-dormant"));
        assert_eq!(panes[2].mod_name.as_deref(), Some("t3-dormant"));
        assert_eq!(
            panes[2]
                .props
                .as_ref()
                .and_then(|p| p.pointer("/snapshot/agent"))
                .and_then(|v| v.as_str()),
            Some("omp")
        );
        assert_eq!(panes[3].tab, "tb2");
        assert_eq!(panes[3].terminal.as_deref(), Some("t4v"));

        let term = parse_terminal(&json!({
            "address": "t4v",
            "cwd": "/home/alice",
            "foreground": { "name": "agy", "cwd": "/private/workspace/demo-app", "argv": ["agy"] },
            "status": { "app": "antigravity", "state": "working", "title": "⚙ demo-app" },
            "status_ms": 1795951024892i64,
            "turn": 3,
            "title": "⚙ demo-app",
            "labels": { "keep.agent": "agy", "keep.session_id": "11111111-2222-4333-8444-555555555555" }
        }))
        .expect("parse real terminal");
        assert_eq!(term.status, "working");
        assert_eq!(term.working_since, Some(1795951024892i64));
        assert_eq!(term.program, "agy");
        assert_eq!(term.app, "antigravity");
        assert_eq!(term.agent, "antigravity");
        assert_eq!(term.cwd, "/private/workspace/demo-app");
        assert_eq!(term.agent_title, "⚙ demo-app");
        assert_eq!(
            term.labels.get("keep.session_id").map(String::as_str),
            Some("11111111-2222-4333-8444-555555555555")
        );
    }

    #[tokio::test]
    async fn applies_real_herdr_core_nested_data_events() {
        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "created",
                    "terminal": "t9z",
                    "data": {
                        "address": "t9z",
                        "cwd": "/tmp/repo",
                        "labels": { "stale": "1" },
                        "title": "zsh",
                        "turn": 0
                    }
                }),
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "labels",
                    "terminal": "t9z",
                    "data": {
                        "labels": { "keep.agent": "agy", "keep.session_id": "sid-123" }
                    }
                }),
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "status",
                    "terminal": "t9z",
                    "data": {
                        "status": { "app": "antigravity", "state": "working" },
                        "status_ms": 424242,
                        "turn": 1
                    }
                }),
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "foreground",
                    "terminal": "t9z",
                    "data": { "name": "agy", "cwd": "/tmp/repo/sub", "argv": ["agy"] }
                }),
            )
            .await
        );
        let snap = client.snapshot().await;
        let t = snap.terminals.get("t9z").expect("t9z present");
        assert_eq!(t.labels.get("stale"), None);
        assert_eq!(
            t.labels.get("keep.session_id").map(String::as_str),
            Some("sid-123")
        );
        assert_eq!(t.status, "working");
        assert_eq!(t.app, "antigravity");
        assert_eq!(t.program, "agy");
        assert_eq!(t.cwd, "/tmp/repo/sub");
        assert_eq!(t.turn, 1);
    }

    #[tokio::test]
    async fn status_since_follows_status_and_blocked_kind_changes() {
        let client = CoreClient::new(PathBuf::from("/nonexistent"));
        let record = |status: Value, status_ms: Value| {
            parse_terminal(&json!({
                "address": "t1", "created_ms": 50, "status": status, "status_ms": status_ms, "turn": 1
            }))
            .expect("parse terminal")
        };
        let asks = |kind: &str| json!({ "app": "claude", "state": "blocked", "kind": kind });
        async fn since(client: &CoreClient) -> Option<i64> {
            client.snapshot().await.terminals["t1"].status_since
        }
        async fn event(client: &Arc<CoreClient>, kind: &str, data: Value) {
            let ev = json!({ "type": kind, "terminal": "t1", "data": data });
            assert!(apply_terminal_event_to_snapshot(client, &ev).await);
        }
        {
            let mut guard = client.snapshot.write().await;
            let working = record(json!({ "app": "claude", "state": "working" }), json!(100));
            Arc::make_mut(&mut *guard)
                .terminals
                .insert("t1".into(), working);
        }

        event(
            &client,
            "status",
            json!({ "status": asks("permission"), "status_ms": 200 }),
        )
        .await;
        event(&client, "turn", json!({ "state": "blocked", "turn": 2 })).await;
        assert_eq!(since(&client).await, Some(200));
        assert_eq!(
            client.snapshot().await.terminals["t1"].working_since,
            None,
            "a wait is not work"
        );

        // Core keeps `status_ms` when only the kind changes, in events and in full records alike.
        let before = crate::store::now_ms();
        event(
            &client,
            "status",
            json!({ "status": asks("question"), "status_ms": 200 }),
        )
        .await;
        let switched = since(&client).await;
        assert!(switched >= Some(before));
        event(
            &client,
            "status",
            json!({ "status": asks("question"), "status_ms": 200 }),
        )
        .await;
        assert_eq!(since(&client).await, switched);
        let replace = |term: CoreTerminal| {
            let client = client.clone();
            async move {
                let mut guard = client.snapshot.write().await;
                let terms = BTreeMap::from([("t1".to_string(), term)]);
                replace_terminals(Arc::make_mut(&mut *guard), terms);
            }
        };
        replace(record(asks("question"), json!(200))).await;
        assert_eq!(since(&client).await, switched);

        // Another program at the same address inherits nothing.
        let mut reused = record(asks("question"), json!(300));
        reused.created_ms = Some(60);
        replace(reused).await;
        assert_eq!(since(&client).await, Some(300));

        // A wait that ended and began again while events were missed.
        let mut again = record(asks("question"), json!(400));
        again.created_ms = Some(60);
        replace(again).await;
        assert_eq!(since(&client).await, Some(400));

        event(
            &client,
            "finished",
            json!({ "exit_code": 3, "finished_ms": 500 }),
        )
        .await;
        assert_eq!(since(&client).await, Some(500));
        assert_eq!(record(asks("question"), Value::Null).status_since, None);
    }

    #[test]
    fn parse_terminal_working_without_status_ms_keeps_working_since_none() {
        let without_ms = parse_terminal(&json!({
            "address": "t-noms",
            "status": { "app": "claude", "state": "working" },
            "turn": 2
        }))
        .expect("parse terminal without status_ms");
        assert_eq!(without_ms.status, "working");
        assert_eq!(without_ms.working_since, None);
        assert_eq!(without_ms.created_ms, None);

        let with_ms = parse_terminal(&json!({
            "address": "t-withms",
            "status": { "app": "claude", "state": "working" },
            "status_ms": 999_888i64,
            "created_ms": 1_795_951_000_123i64,
            "turn": 2
        }))
        .expect("parse terminal with status_ms");
        assert_eq!(with_ms.status, "working");
        assert_eq!(with_ms.working_since, Some(999_888i64));
        assert_eq!(with_ms.created_ms, Some(1_795_951_000_123i64));
    }

    #[tokio::test]
    async fn applies_created_ms_from_record_event_payload() {
        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "created",
                    "terminal": "t-rec",
                    "data": {
                        "record": {
                            "address": "t-rec",
                            "cwd": "/tmp/repo",
                            "created_ms": 1_796_000_111_222i64,
                            "turn": 0
                        }
                    }
                }),
            )
            .await
        );
        let snap = client.snapshot().await;
        let t = snap.terminals.get("t-rec").expect("t-rec present");
        assert_eq!(t.created_ms, Some(1_796_000_111_222i64));
    }

    #[tokio::test]
    async fn status_null_and_turn_events_clear_stale_status_and_login_shells_recognized() {
        assert!(is_shell_program("-zsh"));
        assert!(is_shell_program("/bin/-bash"));
        assert!(is_shell_program("-fish"));
        assert!(!is_shell_program("claude"));

        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        let term = parse_terminal(&json!({
            "address": "t-clear",
            "foreground": { "pid": 4242, "name": "-zsh", "cwd": "/repo", "argv": ["-zsh"] },
            "status": {
                "app": "claude",
                "state": "blocked",
                "kind": "permission",
                "msg": "Allow edit?",
                "progress": 60
            },
            "first_message": { "text": "Fix login bug", "sent": true },
            "records": { "sub1": { "state": "working", "msg": "linting" } },
            "keep": true,
            "turn": 1
        }))
        .expect("parse terminal");
        assert!(term.reported);
        assert_eq!(term.status, "pending_approval");
        assert_eq!(term.status_kind, "permission");
        assert_eq!(term.status_msg.as_deref(), Some("Allow edit?"));
        assert_eq!(term.status_progress, Some(60));
        assert_eq!(term.foreground_pid, Some(4242));
        assert_eq!(term.first_message.as_deref(), Some("Fix login bug"));
        assert_eq!(term.records.len(), 1);
        assert_eq!(term.keep, Some(true));

        {
            let mut guard = client.snapshot.write().await;
            Arc::make_mut(&mut *guard)
                .terminals
                .insert("t-clear".into(), term);
        }

        let question_term = parse_terminal(&json!({
            "address": "t-question",
            "status": {
                "app": "omp",
                "state": "blocked",
                "kind": "question",
                "msg": "Choose option?",
                "progress": 60
            },
            "program": "-zsh",
            "turn": 1
        }))
        .expect("parse question terminal");
        {
            let mut guard = client.snapshot.write().await;
            Arc::make_mut(&mut *guard)
                .terminals
                .insert("t-question".into(), question_term);
        }

        // Real herdr-core sequence: `status(blocked, kind=question)` is followed by `turn(state=blocked)`
        // without `kind`/`msg`. Blocked metadata and `awaiting_input` status MUST be preserved.
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "turn",
                    "terminal": "t-question",
                    "data": { "state": "blocked", "turn": 2 }
                })
            )
            .await
        );
        {
            let snap = client.snapshot.read().await;
            let t = snap.terminals.get("t-question").unwrap();
            assert_eq!(t.status, "awaiting_input");
            assert_eq!(t.status_kind, "question");
            assert_eq!(t.status_msg.as_deref(), Some("Choose option?"));
            assert_eq!(t.status_progress, Some(60));
        }

        // Transitioning out of blocked via `turn(state=working)` clears blocked metadata.
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "turn",
                    "terminal": "t-question",
                    "data": { "state": "working", "turn": 2 }
                })
            )
            .await
        );
        {
            let snap = client.snapshot.read().await;
            let t = snap.terminals.get("t-question").unwrap();
            assert_eq!(t.status, "working");
            assert_eq!(t.status_kind, "");
            assert_eq!(t.status_msg, None);
            assert_eq!(t.status_progress, None);
        }

        assert_eq!(normalize_core_status("blocked", "plan"), "plan_ready");
        assert_eq!(normalize_core_status("plan_ready", ""), "plan_ready");

        // Turn event WITH explicit empty `kind` resets `status_kind`/`msg`/`progress` even within `blocked`.
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "turn",
                    "terminal": "t-clear",
                    "data": { "state": "blocked", "kind": "", "msg": "", "turn": 2 }
                })
            )
            .await
        );
        {
            let snap = client.snapshot.read().await;
            let t = snap.terminals.get("t-clear").unwrap();
            assert_eq!(t.status, "pending_approval");
            assert_eq!(t.status_kind, "");
            assert_eq!(t.status_msg, None);
            assert_eq!(t.status_progress, None);
        }

        // Transitioning status -> null clears reported, app, status_kind, and resets agent to program
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "status",
                    "terminal": "t-clear",
                    "data": { "status": null }
                })
            )
            .await
        );
        let snap = client.snapshot().await;
        let cleared = snap.terminals.get("t-clear").unwrap();
        assert!(!cleared.reported);
        assert!(!cleared.has_live_agent_status);
        assert_eq!(cleared.status, "idle");
        assert_eq!(cleared.status_kind, "");
        assert_eq!(cleared.app, "");
        assert_eq!(cleared.agent, "-zsh");
    }

    #[tokio::test]
    async fn structured_program_objects_fg_argv_and_finished_semantics() {
        // Object program for shell clears app/agent and ignores explicit reported=true when status=null
        let shell_term = parse_terminal(&json!({
            "address": "t-obj-sh",
            "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
            "argv": ["/bin/zsh", "-c", "codex"],
            "foreground": { "pid": 9001, "name": "zsh", "argv": ["-zsh"], "cwd": "/repo" },
            "app": "codex",
            "agent": "codex",
            "reported": true,
            "status": null,
        }))
        .expect("parse structured shell terminal");
        assert!(terminal_program_is_shell(&shell_term));
        assert!(!shell_term.reported);
        assert!(!shell_term.has_live_agent_status);
        assert_eq!(shell_term.fg_argv, vec!["-zsh"]);
        assert_eq!(shell_term.spawn_argv, vec!["/bin/zsh", "-c", "codex"]);
        assert_eq!(shell_term.app, "");
        assert_eq!(shell_term.agent, "shell");

        // Collect panes also parses object program
        let (_spaces, panes) = parse_herdr_app_doc(&json!({
            "spaces": [{
                "id": "sp1",
                "name": "repo",
                "folder": "/repo",
                "tabs": [{
                    "id": "tb1",
                    "name": "1",
                    "root": {
                        "id": "p1",
                        "terminal": "t-direct-codex",
                        "program": { "key": "codex", "name": "Codex", "shell": false, "agent": true }
                    }
                }]
            }]
        }));
        assert_eq!(panes.len(), 1);
        assert_eq!(panes[0].program, "codex");
        assert_eq!(panes[0].program_is_shell, Some(false));
        assert_eq!(panes[0].program_is_agent, Some(true));

        // Crashed directly-spawned non-shell agent preserves agent identity on finished event
        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        let direct = parse_terminal(&json!({
            "address": "t-direct-codex",
            "program": { "key": "codex", "name": "Codex", "shell": false, "agent": true },
            "status": { "app": "codex", "state": "working" },
        }))
        .unwrap();
        assert!(direct.has_live_agent_status);
        {
            let mut guard = client.snapshot.write().await;
            Arc::make_mut(&mut *guard)
                .terminals
                .insert("t-direct-codex".into(), direct);
        }
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "finished",
                    "terminal": "t-direct-codex",
                    "data": { "exit_code": 1 }
                })
            )
            .await
        );
        let snap = client.snapshot().await;
        let crashed = snap.terminals.get("t-direct-codex").unwrap();
        assert_eq!(crashed.term_state, "finished");
        assert_eq!(crashed.status, "failed");
        assert!(!crashed.has_live_agent_status);
        assert_eq!(crashed.agent, "codex");
        assert!(crashed.agent_at_exit);
    }

    #[tokio::test]
    async fn finish_attributes_core_status_clear_only_to_the_same_spawned_agent() {
        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        for (address, fallback_to_shell) in [("t-agent", false), ("t-shell", true)] {
            let live = parse_terminal(&json!({
                "address": address, "pid": 7, "foreground": { "pid": 7, "name": "python3" },
                "reported": true, "status": { "app": "claude", "state": "working" }
            }))
            .unwrap();
            Arc::make_mut(&mut *client.snapshot.write().await)
                .terminals
                .insert(address.into(), live);
            let mut events = vec![
                json!({"type":"status", "terminal": address, "data":{"status":null, "reported":true}}),
                json!({"type":"turn", "terminal":address, "data":{"state":null,"turn":1}}),
            ];
            if fallback_to_shell {
                events.push(
                    json!({"type":"foreground", "terminal":address, "data":{"pid":8,"name":"sh"}}),
                );
            }
            events.push(json!({
                "type":"finished", "terminal":address, "data":{"exit_code":1,"finished_ms":123}
            }));
            for ev in events {
                assert!(apply_terminal_event_to_snapshot(&client, &ev).await);
            }
            let snap = client.snapshot().await;
            let term = &snap.terminals[address];
            assert_eq!(term.agent_at_exit, !fallback_to_shell);
            assert!(!term.reported);
            assert!(term.ever_reported);
            assert_eq!(term.finished_ms, Some(123));
        }
        let cold = parse_terminal(&json!({
            "address":"t-cold", "state":"finished", "exit_code":1,
            "reported":true, "status":null
        }))
        .unwrap();
        assert!(!cold.agent_at_exit);
    }

    #[tokio::test]
    async fn foreground_event_preserves_terminal_name_while_updating_program() {
        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        let named = parse_terminal(&json!({
            "address": "t-named",
            "name": "worker-codex",
            "title": "CODEX: Worker Codex",
            "cwd": "/tmp/repo",
            "program": { "key": "codex", "name": "Codex", "shell": false, "agent": true }
        }))
        .unwrap();
        let unnamed = parse_terminal(&json!({
            "address": "t-unnamed",
            "title": "CODEX: Unnamed Worker",
            "cwd": "/tmp/repo"
        }))
        .unwrap();
        {
            let mut guard = client.snapshot.write().await;
            let snap = Arc::make_mut(&mut *guard);
            snap.terminals.insert("t-named".into(), named);
            snap.terminals.insert("t-unnamed".into(), unnamed);
        }

        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "foreground",
                    "terminal": "t-named",
                    "data": {
                        "pid": 641,
                        "name": "python3",
                        "cwd": "/tmp/repo/sub",
                        "argv": ["python3", "/usr/local/bin/codex"]
                    }
                }),
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "foreground",
                    "terminal": "t-unnamed",
                    "data": {
                        "pid": 642,
                        "name": "python3",
                        "cwd": "/tmp/repo/sub",
                        "argv": ["python3", "/usr/local/bin/codex"]
                    }
                }),
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "renamed",
                    "terminal": "t-unnamed",
                    "data": { "name": "renamed-worker" }
                }),
            )
            .await
        );

        let snap = client.snapshot().await;
        let t_named = snap.terminals.get("t-named").expect("t-named present");
        assert_eq!(t_named.name, "worker-codex");
        assert_eq!(t_named.program, "python3");
        assert_eq!(t_named.cwd, "/tmp/repo/sub");

        let t_unnamed = snap.terminals.get("t-unnamed").expect("t-unnamed present");
        assert_eq!(t_unnamed.name, "renamed-worker");

        // Also ensure unnamed stays empty right after foreground if not renamed
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "created",
                    "terminal": "t-unnamed-2",
                    "data": {
                        "address": "t-unnamed-2",
                        "title": "CODEX: Worker Two",
                        "cwd": "/tmp/repo"
                    }
                }),
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "foreground",
                    "terminal": "t-unnamed-2",
                    "data": { "pid": 643, "name": "python3", "cwd": "/tmp/repo", "argv": ["python3"] }
                }),
            )
            .await
        );
        let snap2 = client.snapshot().await;
        assert_eq!(snap2.terminals.get("t-unnamed-2").unwrap().name, "");
    }

    #[tokio::test]
    async fn doc_cas_updates_snapshot_synchronously_and_enforces_monotonic_version() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mock, client) = test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": "/repo",
                    "tabs": [{ "id": "tb1", "name": "Tab 1", "root": { "id": "p1", "terminal": "t1" } }]
                }]
            }),
            vec![],
        );
        {
            let mut st = mock.state.lock().unwrap();
            st.doc_version = 5;
        }
        client.refresh_all().await.unwrap();
        let snap0 = client.snapshot().await;
        assert!(snap0.doc_loaded);
        assert_eq!(snap0.doc_version, Some(5));
        assert_eq!(snap0.panes.len(), 1);

        // Stale lower version must be rejected cleanly
        {
            let mut guard = client.snapshot.write().await;
            let snap = Arc::make_mut(&mut *guard);
            assert!(!apply_doc_value_to_snapshot(
                snap,
                None,
                &json!({"spaces": []}),
                Some(3),
                false
            ));
            assert_eq!(snap.doc_version, Some(5));
            assert_eq!(snap.panes.len(), 1);
        }

        // CAS retry after forced conflict still succeeds without reconnecting
        {
            mock.state.lock().unwrap().force_next_doc_set_conflict = true;
        }
        let tid = client
            .terminal_run(TerminalRunOpts {
                cwd: Some("/repo".into()),
                keep: true,
                rm: false,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(tid, "t-spawn-1");
        assert!(client.snapshot().await.terminals.contains_key("t-spawn-1"));

        client
            .update_herdr_app_doc(|_, val| {
                val["spaces"][0]["tabs"][0]["name"] = json!("Renamed");
                Ok(((), true))
            })
            .await
            .unwrap();
        let snap1 = client.snapshot().await;
        assert_eq!(snap1.doc_version, Some(6));
        assert_eq!(snap1.spaces[0].tabs[0].name, "Renamed");
    }

    #[tokio::test]
    async fn answer_of_a_previous_core_is_not_applied_to_the_next_one() {
        let doc = |tab: &str| {
            json!({ "spaces": [{ "id": "sp", "name": "S", "folder": "/tmp/s", "tabs": [{
                "id": tab, "name": "T",
                "root": { "id": "p", "type": "block", "content": { "terminal": "t" } }
            }] }] })
        };
        let dir = tempfile::tempdir().unwrap();
        let (mock, client) = test_mock::MockCore::start(dir.path(), doc("tb-a"), vec![]);
        mock.state.lock().unwrap().doc_version = 5;
        client.refresh_all().await.unwrap();
        let in_a = (*client.snapshot().await).clone();
        let mut in_b = in_a.clone();
        in_b.core_id = Some("core-b".into());
        (in_b.spaces, in_b.panes) = parse_herdr_app_doc(&doc("tb-b"));
        in_b.raw_doc = Some(Arc::new(doc("tb-b")));
        in_b.doc_version = Some(1);

        for op in ["refresh doc", "refresh all", "update", "unchanged update"] {
            client.set_snapshot_for_test(in_a.clone()).await;
            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            mock.state.lock().unwrap().gate_next_doc_get = Some((entered_tx, release_rx));
            let (needs_new_read, ()) = tokio::join!(
                async {
                    match op {
                        "refresh doc" => !client.refresh_herdr_app_doc().await,
                        "refresh all" => client.refresh_all().await.is_err(),
                        _ => {
                            client
                                .update_herdr_app_doc(|_, val| {
                                    val["spaces"][0]["name"] = json!("Renamed");
                                    Ok(((), op == "update"))
                                })
                                .await
                                .unwrap();
                            true
                        }
                    }
                },
                async {
                    entered_rx.await.unwrap();
                    client.set_snapshot_for_test(in_b.clone()).await;
                    release_tx.send(()).unwrap();
                }
            );
            assert_eq!(*client.snapshot().await, in_b, "{op}");
            assert!(needs_new_read, "{op}");
        }

        // Without a switch in between, a read of a new Core replaces the old state.
        mock.state.lock().unwrap().hello_core_id = "core-c".into();
        client.refresh_all().await.unwrap();
        let snap = client.snapshot().await;
        assert_eq!(snap.core_id.as_deref(), Some("core-c"));
        assert_eq!(snap.tab_open("tb-a"), Some(true));
    }

    #[test]
    fn parse_terminal_and_finished_event_normalize_killed_with_failed_status_to_idle() {
        let term = parse_terminal(&json!({
            "address": "t-k1",
            "state": "finished",
            "exit_code": 137,
            "reason": "killed",
            "status": "failed"
        }))
        .unwrap();
        assert_eq!(term.status, "idle");

        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            {
                let mut guard = client.snapshot.write().await;
                Arc::make_mut(&mut *guard).terminals.insert(
                    "t-k2".into(),
                    CoreTerminal {
                        address: "t-k2".into(),
                        term_state: "live".into(),
                        status: "working".into(),
                        ..Default::default()
                    },
                );
            }
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "finished",
                    "terminal": "t-k2",
                    "status": "failed",
                    "exit_code": 137,
                    "reason": "killed"
                }),
            )
            .await;
            let got = client.snapshot().await;
            let t = got.terminals.get("t-k2").unwrap();
            assert_eq!(t.term_state, "finished");
            assert_eq!(t.status, "idle");
        });
    }

    #[test]
    fn a_literal_semicolon_argument_is_not_a_command_separator() {
        let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
        let argv = |a: &[&str]| json!({ "argv": a });
        client.note_push_command(
            "t1",
            "foreground",
            Some(&argv(&["echo", ";", "git", "push"])),
        );
        assert_eq!(client.last_push_command("t1"), None);
        client.note_push_command("t1", "foreground", Some(&argv(&["git", "push", "-q"])));
        assert!(client.last_push_command("t1").is_some());
    }

    #[test]
    fn push_commands_are_recognized_from_argv_and_titles() {
        for words in [
            vec!["git", "push"],
            vec![
                "/usr/bin/git",
                "-C",
                "../wt",
                "-c",
                "x=y",
                "push",
                "-u",
                "origin",
                "feat",
            ],
            vec!["gh", "pr", "create", "--fill"],
        ] {
            assert!(is_push_command(&words), "{words:?}");
        }
        for title in [
            "cd ../wt && git push -q",
            "GIT_TRACE=1 git push",
            "make test; gh pr create --fill",
        ] {
            let words = title_words(title);
            let refs: Vec<&str> = words.iter().map(String::as_str).collect();
            assert!(is_push_command(&refs), "{title}");
        }
        for words in [
            vec!["git", "commit", "-m", "push", "it"],
            vec!["git", "-C", "push", "status"],
            vec!["gh", "pr", "view"],
            vec!["zsh", "-l"],
            vec!["echo", "git", "push"],
        ] {
            assert!(!is_push_command(&words), "{words:?}");
        }
        for title in [
            "git commit -m 'fix: git push hook' && echo done",
            r"echo a\; git push",
            r"echo \; git push",
            r#"echo "a\"; git push""#,
        ] {
            let words = title_words(title);
            let refs: Vec<&str> = words.iter().map(String::as_str).collect();
            assert!(!is_push_command(&refs), "not a command: {title}");
        }
        let words = title_words(r"echo a\\; git push");
        let refs: Vec<&str> = words.iter().map(String::as_str).collect();
        assert!(
            is_push_command(&refs),
            "an escaped backslash does not escape `;`"
        );
    }

    #[test]
    fn noop_spinner_title_event_skips_terminal_changed_broadcast() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let client = CoreClient::new(PathBuf::from("/nonexistent/herdr-core.sock"));
            let mut rx = client.subscribe_updates();
            Arc::make_mut(&mut *client.snapshot.write().await)
                .terminals
                .insert(
                    "t-spin".into(),
                    CoreTerminal {
                        address: "t-spin".into(),
                        title: "π ⠸ Fix bug".into(),
                        cwd: "/tmp/repo".into(),
                        ..Default::default()
                    },
                );

            let notified1 = apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "title",
                    "terminal": "t-spin",
                    "title": "π ⠋ Fix bug"
                }),
            )
            .await;
            assert!(!notified1, "spinner-only title change should be suppressed");
            assert!(rx.try_recv().is_err());

            let notified2 = apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "title",
                    "terminal": "t-spin",
                    "title": "π ⠋ New Real Title"
                }),
            )
            .await;
            assert!(notified2, "semantic title change must broadcast");
            assert!(matches!(
                rx.try_recv(),
                Ok(CoreUpdate::TerminalChanged { address }) if address == "t-spin"
            ));
        });
    }

    #[tokio::test]
    async fn transient_machine_list_error_preserves_existing_machines() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "flaky-core.sock");
        let fail_machines = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fail_flag = Arc::clone(&fail_machines);
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let fail_c = Arc::clone(&fail_flag);
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let frame = match method {
                            "hello" => {
                                json!({ "id": id, "ok": true, "result": { "core": { "id": "core-flaky" } } })
                            }
                            "machine.list" => {
                                if fail_c.load(std::sync::atomic::Ordering::Relaxed) {
                                    json!({ "id": id, "ok": false, "error": { "code": -32000, "message": "transient error" } })
                                } else {
                                    json!({ "id": id, "ok": true, "result": { "machines": [{ "id": "peer-1", "name": "mbp", "target": "mbp" }] } })
                                }
                            }
                            "terminal.list" => {
                                json!({ "id": id, "ok": true, "result": { "terminals": [] } })
                            }
                            "doc.get" => {
                                json!({ "id": id, "ok": true, "result": { "value": { "spaces": [] }, "version": 1 } })
                            }
                            _ => json!({ "id": id, "ok": true, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        client.refresh_all().await.unwrap();
        assert_eq!(client.snapshot().await.machines.len(), 1);

        fail_machines.store(true, std::sync::atomic::Ordering::Relaxed);
        client.refresh_all().await.unwrap();
        assert_eq!(
            client.snapshot().await.machines.len(),
            1,
            "transient machine.list error must preserve previously known machines"
        );
        srv.abort();
    }

    #[tokio::test]
    async fn non_idempotent_rpc_not_replayed_while_idempotent_read_retries() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "rpc-retry.sock");
        let calls: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
        let drop_first_read = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let calls_srv = Arc::clone(&calls);
        let drop_read_srv = Arc::clone(&drop_first_read);
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let calls_c = Arc::clone(&calls_srv);
                let drop_c = Arc::clone(&drop_read_srv);
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        calls_c.lock().unwrap().push(method.to_string());
                        if method == "terminal.run" {
                            // Simulate server having received `terminal.run` and then dying before replying.
                            break;
                        }
                        if method == "machine.list"
                            && drop_c.swap(false, std::sync::atomic::Ordering::Relaxed)
                        {
                            break;
                        }
                        let frame = match method {
                            "hello" => {
                                json!({ "id": id, "ok": true, "result": { "core": { "id": "core-retry" } } })
                            }
                            "machine.list" => {
                                json!({ "id": id, "ok": true, "result": { "machines": [] } })
                            }
                            _ => json!({ "id": id, "ok": true, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        // Idempotent read must reconnect and retry once.
        let read_res = client.call_rpc("machine.list", json!({})).await;
        assert!(read_res.is_ok(), "idempotent read should succeed on retry");
        // Non-idempotent mutation must NOT be replayed after transport failure.
        let run_err = client
            .call_rpc("terminal.run", json!({ "line": "echo hi" }))
            .await
            .expect_err("terminal.run EOF must fail without replay");
        assert!(run_err.contains("EOF"));

        let recorded = calls.lock().unwrap().clone();
        assert_eq!(
            recorded
                .iter()
                .filter(|m| m.as_str() == "machine.list")
                .count(),
            2,
            "idempotent read should have been attempted twice: {recorded:?}"
        );
        assert_eq!(
            recorded
                .iter()
                .filter(|m| m.as_str() == "terminal.run")
                .count(),
            1,
            "non-idempotent terminal.run must never be replayed: {recorded:?}"
        );
        srv.abort();
    }

    #[tokio::test]
    async fn stale_terminal_fetch_discarded_after_removal_and_queue_preserves_resync() {
        let dir = tempfile::tempdir().unwrap();
        let client = CoreClient::new(dir.path().join("unused.sock"));

        // 1. Capture revision before removal, then remove via subscription event.
        let rev_before = client.terminal_rev("t-race");
        let removed_ev = json!({
            "type": "removed",
            "terminal": "t-race"
        });
        assert!(apply_terminal_event_to_snapshot_with_fetcher(&client, &removed_ev, None).await);
        let stale_term = CoreTerminal {
            address: "t-race".into(),
            title: "stale".into(),
            ..Default::default()
        };
        assert!(
            !apply_fetched_terminal_if_current(&client, "t-race", stale_term, rev_before).await,
            "delayed terminal.get must not resurrect concurrently removed terminal"
        );
        assert!(!client.snapshot().await.terminals.contains_key("t-race"));

        // 2. Same check across wholesale snapshot epoch replacement.
        let rev_epoch0 = client.terminal_rev("t-ep");
        {
            let mut guard = client.snapshot.write().await;
            Arc::make_mut(&mut *guard).terminals.clear();
            client.bump_terminal_epoch();
        }
        let stale_epoch_term = CoreTerminal {
            address: "t-ep".into(),
            ..Default::default()
        };
        assert!(
            !apply_fetched_terminal_if_current(&client, "t-ep", stale_epoch_term, rev_epoch0).await
        );

        // 3. Coalescing queue must never drop RefreshAll under >64 pending fetches.
        let q = TermBgQueue::new();
        for i in 0..80 {
            q.enqueue_fetch_terminal(&format!("t-{i}"), (0, 0));
        }
        q.enqueue_refresh_all();
        let (need_all, need_machines, fetches) = q.take_next().await.unwrap();
        assert!(need_all, "RefreshAll must never be dropped");
        assert!(!need_machines);
        assert!(fetches.is_empty());
    }

    #[tokio::test]
    async fn uncertain_doc_set_recovers_committed_write_and_lists_referenced_terminals() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "uncertain-doc.sock");
        let committed_doc = Arc::new(std::sync::Mutex::new((json!({ "spaces": [] }), 1u64)));
        let drop_doc_set_reply = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let doc_srv = Arc::clone(&committed_doc);
        let drop_srv = Arc::clone(&drop_doc_set_reply);
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let doc_c = Arc::clone(&doc_srv);
                let drop_c = Arc::clone(&drop_srv);
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let frame = match method {
                            "hello" => {
                                json!({ "id": id, "ok": true, "result": { "core": { "id": "c-doc" } } })
                            }
                            "doc.get" => {
                                let g = doc_c.lock().unwrap();
                                json!({ "id": id, "ok": true, "result": { "value": g.0, "version": g.1 } })
                            }
                            "doc.set" => {
                                let new_val = req.pointer("/params/value").cloned().unwrap();
                                let mut g = doc_c.lock().unwrap();
                                g.0 = new_val;
                                g.1 += 1;
                                drop(g);
                                if drop_c.swap(false, std::sync::atomic::Ordering::Relaxed) {
                                    // Commit succeeded on Core, then connection dropped before reply reached keepd.
                                    break;
                                }
                                let g2 = doc_c.lock().unwrap();
                                json!({ "id": id, "ok": true, "result": { "version": g2.1 } })
                            }
                            _ => json!({ "id": id, "ok": true, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        client
            .update_herdr_app_doc(|_, doc| {
                doc["spaces"] = json!([{
                    "id": "sp-1",
                    "name": "s",
                    "folder": "/tmp",
                    "tabs": [{
                        "id": "tb-1",
                        "title": "t",
                        "root": { "type": "pane", "id": "p-1", "terminal": "t-committed-1" }
                    }]
                }]);
                Ok(((), true))
            })
            .await
            .expect("uncertain doc.set should verify committed write via doc.get");

        let (observed_ver, referenced) = client
            .referenced_doc_terminals_with_version()
            .await
            .unwrap();
        assert_eq!(observed_ver, Some(2));
        assert!(referenced.contains("t-committed-1"));
        assert_eq!(client.snapshot().await.doc_version, Some(2));
        srv.abort();
    }

    #[tokio::test]
    async fn uncertain_doc_set_preserves_uncertainty_when_readback_still_at_pre_write_version() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "uncertain-prever.sock");
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        if method == "doc.set" {
                            // Drop connection while version stays at 1 (inflight commit undetermined).
                            break;
                        }
                        let frame = match method {
                            "hello" => {
                                json!({ "id": id, "ok": true, "result": { "core": { "id": "c-pre" } } })
                            }
                            "doc.get" => {
                                json!({ "id": id, "ok": true, "result": { "value": { "spaces": [] }, "version": 1 } })
                            }
                            _ => json!({ "id": id, "ok": true, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        let err = client
            .update_herdr_app_doc_detailed(|_, doc| {
                doc["spaces"] = json!([{ "id": "sp-1", "tabs": [] }]);
                Ok(((), true))
            })
            .await
            .expect_err("pre-write readback must preserve Uncertain outcome");
        assert!(matches!(
            err,
            DocUpdateError::Uncertain {
                pre_write_version: 1,
                ..
            }
        ));
        srv.abort();
    }

    #[tokio::test]
    async fn refresh_all_checked_rejects_terminal_list_superseded_by_removal() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "superseded-refresh.sock");
        let list_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count_srv = Arc::clone(&list_count);
        let client_slot: Arc<std::sync::Mutex<Option<Arc<CoreClient>>>> =
            Arc::new(std::sync::Mutex::new(None));
        let client_srv = Arc::clone(&client_slot);
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let count_c = Arc::clone(&count_srv);
                let client_c = Arc::clone(&client_srv);
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let frame = match method {
                            "hello" => {
                                json!({ "id": id, "ok": true, "result": { "core": { "id": "c-sup" } } })
                            }
                            "machine.list" => {
                                json!({ "id": id, "ok": true, "result": { "machines": [] } })
                            }
                            "doc.get" => {
                                json!({ "id": id, "ok": true, "result": { "value": { "spaces": [] }, "version": 1 } })
                            }
                            "terminal.list" => {
                                let n = count_c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                if n == 0 {
                                    // First attempt sees stale "t-vanishing" BEFORE event removes it.
                                    let client_opt = client_c.lock().unwrap().clone();
                                    if let Some(c) = client_opt {
                                        let removed_ev = json!({
                                            "type": "removed",
                                            "terminal": "t-vanishing"
                                        });
                                        let _ = apply_terminal_event_to_snapshot_with_fetcher(
                                            &c,
                                            &removed_ev,
                                            None,
                                        )
                                        .await;
                                    }
                                    json!({ "id": id, "ok": true, "result": { "terminals": [{ "address": "t-vanishing", "title": "old", "status": "idle", "term_state": "running" }] } })
                                } else {
                                    // Retry sees authoritative post-removal empty list.
                                    json!({ "id": id, "ok": true, "result": { "terminals": [] } })
                                }
                            }
                            _ => json!({ "id": id, "ok": true, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        *client_slot.lock().unwrap() = Some(Arc::clone(&client));
        assert!(client.refresh_all_checked().await.unwrap());
        assert!(
            !client
                .snapshot()
                .await
                .terminals
                .contains_key("t-vanishing"),
            "superseded terminal.list must be rejected and retried without restoring removed terminal"
        );
        assert!(list_count.load(std::sync::atomic::Ordering::Relaxed) >= 2);
        srv.abort();
    }

    #[tokio::test]
    async fn refresh_all_checked_returns_false_when_terminal_list_fails() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "fail-termlist.sock");
        let fail_list = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let fail_srv = Arc::clone(&fail_list);
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let fail_c = Arc::clone(&fail_srv);
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let frame = match method {
                            "hello" => {
                                json!({ "id": id, "ok": true, "result": { "core": { "id": "c-tl" } } })
                            }
                            "machine.list" => {
                                json!({ "id": id, "ok": true, "result": { "machines": [] } })
                            }
                            "doc.get" => {
                                json!({ "id": id, "ok": true, "result": { "value": { "spaces": [] }, "version": 1 } })
                            }
                            "terminal.list" => {
                                if fail_c.load(std::sync::atomic::Ordering::Relaxed) {
                                    json!({ "id": id, "ok": false, "error": { "code": -32000, "message": "temporary list failure" } })
                                } else {
                                    json!({ "id": id, "ok": true, "result": { "terminals": [] } })
                                }
                            }
                            _ => json!({ "id": id, "ok": true, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        assert!(
            !client.refresh_all_checked().await.unwrap(),
            "failed terminal.list must report Ok(false) so subscription worker retries"
        );
        {
            let snap = client.snapshot().await;
            assert!(snap.connected);
            assert!(snap.doc_loaded);
            assert_eq!(snap.doc_version, Some(1));
            assert!(
                !snap.terminals_loaded,
                "failed terminal.list must leave terminals_loaded=false even when connected and doc_loaded"
            );
        }
        fail_list.store(false, std::sync::atomic::Ordering::Relaxed);
        assert!(
            client.refresh_all_checked().await.unwrap(),
            "recovery terminal.list must report Ok(true)"
        );
        assert!(
            client.snapshot().await.terminals_loaded,
            "successful terminal.list must set terminals_loaded=true"
        );
        srv.abort();
    }

    #[tokio::test]
    async fn doc_subscription_cold_start_picks_up_initial_doc_events_without_blocking() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "cold-doc-sub.sock");
        let doc_state: Arc<std::sync::Mutex<Option<(Value, u64)>>> =
            Arc::new(std::sync::Mutex::new(None));
        let doc_srv = Arc::clone(&doc_state);
        let (doc_push_tx, _) = broadcast::channel::<String>(16);
        let push_srv = doc_push_tx.clone();
        let ready_bits = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let ready_bits_srv = Arc::clone(&ready_bits);
        let sub_ready = Arc::new(tokio::sync::Notify::new());
        let sub_ready_srv = Arc::clone(&sub_ready);
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let doc_c = Arc::clone(&doc_srv);
                let mut push_rx = push_srv.subscribe();
                let ready_bits_c = Arc::clone(&ready_bits_srv);
                let sub_ready_c = Arc::clone(&sub_ready_srv);
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    let mut subscribed = false;
                    let mut is_doc_sub = false;
                    loop {
                        tokio::select! {
                            read_res = br.read_line(&mut line) => {
                                if read_res.unwrap_or(0) == 0 {
                                    break;
                                }
                                let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                                    line.clear();
                                    continue;
                                };
                                line.clear();
                                if subscribed {
                                    // Simulate herdr-core 0.1.23: subscribed sockets never answer RPCs.
                                    continue;
                                }
                                let id = req.get("id").cloned().unwrap_or(json!(1));
                                let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                                let mut set_bit = 0u8;
                                let frame = match method {
                                    "hello" => json!({ "jsonrpc": "2.0", "id": id, "result": { "core": { "id": "c-cold", "name": "cold" } } }),
                                    "machine.list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "machines": [] } }),
                                    "terminal.list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "terminals": [] } }),
                                    "events.subscribe" => {
                                        subscribed = true;
                                        is_doc_sub = req
                                            .pointer("/params/docs")
                                            .and_then(|v| v.as_array())
                                            .is_some_and(|a| a.iter().any(|x| x == "herdr-app"));
                                        if is_doc_sub {
                                            set_bit |= 0b01;
                                        }
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "seq": 0, "terminals": [] } })
                                    }
                                    "doc.get" => {
                                        set_bit |= 0b10;
                                        if let Some((ref val, ver)) = *doc_c.lock().unwrap() {
                                            json!({ "jsonrpc": "2.0", "id": id, "result": { "value": val, "version": ver } })
                                        } else {
                                            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32004, "message": "doc not found" } })
                                        }
                                    }
                                    _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                                };
                                let s = format!("{frame}\n");
                                if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                                if set_bit != 0
                                    && (ready_bits_c.fetch_or(set_bit, std::sync::atomic::Ordering::AcqRel)
                                        | set_bit)
                                        == 0b11
                                {
                                    sub_ready_c.notify_waiters();
                                }
                            }
                            Ok(ev_line) = push_rx.recv(), if subscribed && is_doc_sub => {
                                if w.write_all(ev_line.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        let _ = client.refresh_all().await;
        // Clear the bit from refresh_all()'s doc.get so sub_ready fires only after
        // run_doc_subscription finishes BOTH events.subscribe({"docs":["herdr-app"]})
        // AND its own initial doc.get(-32004).
        ready_bits.store(0, std::sync::atomic::Ordering::Release);
        let sub_notified = sub_ready.notified();
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        client.spawn_listeners(stop_rx);

        tokio::time::timeout(Duration::from_secs(5), sub_notified)
            .await
            .expect(
                "doc subscription did not complete events.subscribe + initial doc.get within 5s",
            );
        assert!(client.snapshot().await.doc_loaded);
        assert!(client.snapshot().await.spaces.is_empty());

        // Now herdr-app creates the doc and Core emits a valueless type="doc" event.
        *doc_state.lock().unwrap() = Some((
            json!({
                "spaces": [{
                    "id": "sp-cold",
                    "name": "Cold",
                    "folder": "/tmp/cold",
                    "tabs": [{
                        "id": "tb-cold",
                        "name": "ColdParent",
                        "root": { "id": "p-cold", "type": "block", "content": { "terminal": "t-cold" } }
                    }]
                }]
            }),
            1,
        ));
        let _ = doc_push_tx.send(format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "event",
                "params": { "seq": 1, "type": "doc", "data": { "name": "herdr-app", "version": 1 } }
            })
        ));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let snap = client.snapshot().await;
            if snap.doc_loaded && snap.doc_version == Some(1) && snap.spaces.len() == 1 {
                assert_eq!(snap.spaces[0].tabs.len(), 1);
                assert_eq!(snap.spaces[0].tabs[0].id, "tb-cold");
                assert_eq!(snap.panes.len(), 1);
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "cold-start doc subscription failed to pick up initial doc event within 5s (doc_loaded={}, doc_version={:?}, spaces={})",
                snap.doc_loaded,
                snap.doc_version,
                snap.spaces.len()
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let _ = stop_tx.send(true);
        srv.abort();
    }

    #[tokio::test]
    async fn terminal_subscription_retries_initial_terminal_snapshot_until_loaded_and_ratchets_baseline()
     {
        let dir = tempfile::tempdir().unwrap();
        let sock_path =
            crate::platform::test_local_endpoint(dir.path(), "sub-retry-terminals.sock");
        let allow_terminal_list = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let allow_srv = Arc::clone(&allow_terminal_list);
        let list_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let list_calls_srv = Arc::clone(&list_calls);
        let (term_push_tx, _) = broadcast::channel::<String>(16);
        let term_push_srv = term_push_tx.clone();
        let doc_val = json!({
            "spaces": [{
                "id": "sp1",
                "name": "Repo",
                "folder": "/tmp/repo",
                "tabs": [{
                    "id": "tb1",
                    "name": "Parent",
                    "root": { "id": "p1", "type": "block", "content": { "terminal": "t-lead" } }
                }]
            }]
        });
        let doc_srv = doc_val.clone();
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let allow_c = Arc::clone(&allow_srv);
                let calls_c = Arc::clone(&list_calls_srv);
                let mut push_rx = term_push_srv.subscribe();
                let d = doc_srv.clone();
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    let mut subscribed = false;
                    let mut is_term_sub = false;
                    loop {
                        tokio::select! {
                            read_res = br.read_line(&mut line) => {
                                if read_res.unwrap_or(0) == 0 {
                                    break;
                                }
                                let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                                    line.clear();
                                    continue;
                                };
                                line.clear();
                                if subscribed {
                                    continue;
                                }
                                let id = req.get("id").cloned().unwrap_or(json!(1));
                                let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                                let frame = match method {
                                    "hello" => json!({ "jsonrpc": "2.0", "id": id, "result": { "core": { "id": "c-sub-retry", "name": "retry" } } }),
                                    "machine.list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "machines": [] } }),
                                    "doc.get" => json!({ "jsonrpc": "2.0", "id": id, "result": { "value": d, "version": 1 } }),
                                    "events.subscribe" => {
                                        subscribed = true;
                                        is_term_sub = req.pointer("/params/docs").is_none();
                                        // Simulate herdr-core setup without an inline `terminals` payload.
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "seq": 0 } })
                                    }
                                    "terminal.list" => {
                                        calls_c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                        if !allow_c.load(std::sync::atomic::Ordering::Acquire) {
                                            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "terminal list unavailable" } })
                                        } else {
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": {
                                                    "terminals": [
                                                        { "address": "t-lead", "status": "idle", "term_state": "live", "cwd": "/tmp/repo", "program": "claude" },
                                                        { "address": "t-sub-1", "parent": "t-lead", "status": "awaiting_input", "term_state": "live", "cwd": "/tmp/repo", "program": "codex" }
                                                    ]
                                                }
                                            })
                                        }
                                    }
                                    _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                                };
                                let s = format!("{frame}\n");
                                if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                            Ok(ev_line) = push_rx.recv(), if is_term_sub => {
                                if w.write_all(ev_line.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        // Startup refresh loads doc, while terminal.list fails.
        assert!(!client.refresh_all_checked().await.unwrap());
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        client.spawn_listeners(stop_rx);

        // Wait until startup + subscription fallback + background retry have all called terminal.list
        // and doc subscription has loaded the app doc while terminals remain unloaded.
        let retry_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let snap_before = loop {
            let s = client.snapshot().await;
            if list_calls.load(std::sync::atomic::Ordering::Relaxed) >= 3
                && s.connected
                && s.doc_loaded
            {
                break s;
            }
            assert!(
                tokio::time::Instant::now() < retry_deadline,
                "expected subscription retry + doc load before recovery (calls={}, connected={}, doc_loaded={})",
                list_calls.load(std::sync::atomic::Ordering::Relaxed),
                s.connected,
                s.doc_loaded
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };

        let mut forest = crate::domain::terminal_tree::LiveTerminalForest::default();
        let mut baseline = BTreeMap::from([("t-sub-1".to_string(), "awaiting_input".to_string())]);
        assert!(snap_before.connected);
        assert!(snap_before.doc_loaded);
        assert!(!snap_before.terminals_loaded);
        forest.rebuild(
            &snap_before,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
            1_000,
        );
        let sig_before = forest.child_signals_for_tab(
            "tb1",
            Some(&baseline),
            snap_before.doc_loaded && snap_before.terminals_loaded,
        );
        if let Some(next) = sig_before.ratcheted_baseline {
            baseline = next;
        }
        assert_eq!(
            baseline.get("t-sub-1"),
            Some(&"awaiting_input".to_string()),
            "imported baseline must be preserved while terminal subscription retries"
        );

        // Allow terminal.list recovery; the scheduled background refresh must populate terminals_loaded=true.
        allow_terminal_list.store(true, std::sync::atomic::Ordering::Release);
        let recover_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let snap = client.snapshot().await;
            if snap.terminals_loaded {
                assert!(snap.terminals.contains_key("t-sub-1"));
                forest.rebuild(
                    &snap,
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    2_000,
                );
                let sig = forest.child_signals_for_tab(
                    "tb1",
                    Some(&baseline),
                    snap.doc_loaded && snap.terminals_loaded,
                );
                assert!(
                    !sig.has_attention_children,
                    "pre-existing blocked child stays suppressed after snapshot recovery"
                );
                if let Some(next) = sig.ratcheted_baseline {
                    baseline = next;
                }
                break;
            }
            assert!(
                tokio::time::Instant::now() < recover_deadline,
                "terminal subscription did not recover terminals_loaded=true within 3s"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        // Child resolves to idle, ratcheting/clearing the baseline cleanly.
        let _ = term_push_tx.send(format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "terminal",
                    "terminal": {
                        "address": "t-sub-1",
                        "parent": "t-lead",
                        "status": "idle",
                        "term_state": "live",
                        "cwd": "/tmp/repo",
                        "program": "codex"
                    }
                }
            })
        ));
        let idle_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let snap = client.snapshot().await;
            if snap
                .terminals
                .get("t-sub-1")
                .is_some_and(|t| t.status == "idle")
            {
                forest.rebuild(
                    &snap,
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    3_000,
                );
                let sig = forest.child_signals_for_tab(
                    "tb1",
                    Some(&baseline),
                    snap.doc_loaded && snap.terminals_loaded,
                );
                if let Some(next) = sig.ratcheted_baseline {
                    baseline = next;
                }
                assert!(
                    baseline.is_empty(),
                    "baseline must ratchet/clear once resolved child becomes idle"
                );
                break;
            }
            assert!(tokio::time::Instant::now() < idle_deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // Re-escalating back to awaiting_input triggers a fresh attention signal.
        let _ = term_push_tx.send(format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "terminal",
                    "terminal": {
                        "address": "t-sub-1",
                        "parent": "t-lead",
                        "status": "awaiting_input",
                        "term_state": "live",
                        "cwd": "/tmp/repo",
                        "program": "codex"
                    }
                }
            })
        ));
        let wake_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let snap = client.snapshot().await;
            if snap
                .terminals
                .get("t-sub-1")
                .is_some_and(|t| t.status == "awaiting_input")
            {
                forest.rebuild(
                    &snap,
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    4_000,
                );
                let sig = forest.child_signals_for_tab(
                    "tb1",
                    Some(&baseline),
                    snap.doc_loaded && snap.terminals_loaded,
                );
                assert!(
                    sig.has_attention_children,
                    "re-escalation after recovery and idle ratchet must trigger new attention"
                );
                break;
            }
            assert!(tokio::time::Instant::now() < wake_deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let _ = stop_tx.send(true);
        srv.abort();
    }

    #[tokio::test]
    async fn refresh_all_checked_preserves_doc_state_when_background_doc_get_fails_during_terminal_recovery()
     {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "doc-fail-term-ok.sock");
        let allow_terminal_list = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let allow_srv = Arc::clone(&allow_terminal_list);
        let fail_doc_get = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fail_doc_srv = Arc::clone(&fail_doc_get);
        let (term_push_tx, _) = broadcast::channel::<String>(16);
        let term_push_srv = term_push_tx.clone();
        let doc_val = json!({
            "spaces": [{
                "id": "sp1",
                "name": "Repo",
                "folder": "/tmp/repo",
                "tabs": [{
                    "id": "tb1",
                    "name": "Parent",
                    "root": { "id": "p1", "type": "block", "content": { "terminal": "t-lead" } }
                }]
            }]
        });
        let doc_srv = doc_val.clone();
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let allow_c = Arc::clone(&allow_srv);
                let fail_doc_c = Arc::clone(&fail_doc_srv);
                let mut push_rx = term_push_srv.subscribe();
                let d = doc_srv.clone();
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    let mut subscribed = false;
                    let mut is_term_sub = false;
                    loop {
                        tokio::select! {
                            read_res = br.read_line(&mut line) => {
                                if read_res.unwrap_or(0) == 0 {
                                    break;
                                }
                                let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                                    line.clear();
                                    continue;
                                };
                                line.clear();
                                if subscribed {
                                    continue;
                                }
                                let id = req.get("id").cloned().unwrap_or(json!(1));
                                let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                                let frame = match method {
                                    "hello" => json!({ "jsonrpc": "2.0", "id": id, "result": { "core": { "id": "c-doc-preserve", "name": "preserve" } } }),
                                    "machine.list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "machines": [] } }),
                                    "doc.get" => {
                                        if fail_doc_c.load(std::sync::atomic::Ordering::Acquire) {
                                            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "transient doc.get failure" } })
                                        } else {
                                            json!({ "jsonrpc": "2.0", "id": id, "result": { "value": d, "version": 1 } })
                                        }
                                    }
                                    "events.subscribe" => {
                                        subscribed = true;
                                        is_term_sub = req.pointer("/params/docs").is_none();
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "seq": 0 } })
                                    }
                                    "terminal.list" => {
                                        if !allow_c.load(std::sync::atomic::Ordering::Acquire) {
                                            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "terminal.list unavailable" } })
                                        } else {
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": {
                                                    "terminals": [
                                                        { "address": "t-lead", "status": "idle", "term_state": "live", "cwd": "/tmp/repo", "program": "claude" },
                                                        { "address": "t-sub-1", "parent": "t-lead", "status": "awaiting_input", "term_state": "live", "cwd": "/tmp/repo", "program": "codex" }
                                                    ]
                                                }
                                            })
                                        }
                                    }
                                    _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                                };
                                let s = format!("{frame}\n");
                                if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                            Ok(ev_line) = push_rx.recv(), if is_term_sub => {
                                if w.write_all(ev_line.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        let mut updates = client.updates.subscribe();
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        client.spawn_listeners(stop_rx);

        // Wait until doc subscription finishes its initial doc.get (which emits DocChanged)
        // while terminal.list still fails, so fail_doc_get does not race doc subscription startup.
        let doc_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut doc_sub_synced = false;
        loop {
            loop {
                match updates.try_recv() {
                    Ok(CoreUpdate::DocChanged) => {
                        doc_sub_synced = true;
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
                    Err(
                        tokio::sync::broadcast::error::TryRecvError::Empty
                        | tokio::sync::broadcast::error::TryRecvError::Closed,
                    ) => break,
                }
            }
            let s = client.snapshot().await;
            if doc_sub_synced
                && s.connected
                && s.doc_loaded
                && s.doc_version == Some(1)
                && !s.terminals_loaded
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < doc_deadline,
                "expected doc_loaded=true before terminal recovery"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let mut forest = crate::domain::terminal_tree::LiveTerminalForest::default();
        let mut baseline = BTreeMap::from([("t-sub-1".to_string(), "awaiting_input".to_string())]);

        // Now terminal recovery succeeds while doc.get fails in that background refresh_all_checked.
        fail_doc_get.store(true, std::sync::atomic::Ordering::Release);
        allow_terminal_list.store(true, std::sync::atomic::Ordering::Release);
        let recover_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let s = client.snapshot().await;
            if s.terminals_loaded {
                assert!(
                    s.doc_loaded && s.doc_version == Some(1),
                    "failed doc.get during terminal recovery must preserve valid doc state"
                );
                forest.rebuild(
                    &s,
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    1_000,
                );
                let sig = forest.child_signals_for_tab(
                    "tb1",
                    Some(&baseline),
                    s.doc_loaded && s.terminals_loaded,
                );
                assert!(!sig.has_attention_children);
                if let Some(next) = sig.ratcheted_baseline {
                    baseline = next;
                }
                break;
            }
            assert!(tokio::time::Instant::now() < recover_deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // Child becomes idle -> baseline ratchets down because doc_loaded + terminals_loaded are both preserved.
        let _ = term_push_tx.send(format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "terminal",
                    "terminal": {
                        "address": "t-sub-1",
                        "parent": "t-lead",
                        "status": "idle",
                        "term_state": "live",
                        "cwd": "/tmp/repo",
                        "program": "codex"
                    }
                }
            })
        ));
        let idle_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let s = client.snapshot().await;
            if s.terminals
                .get("t-sub-1")
                .is_some_and(|t| t.status == "idle")
            {
                forest.rebuild(
                    &s,
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    2_000,
                );
                let sig = forest.child_signals_for_tab(
                    "tb1",
                    Some(&baseline),
                    s.doc_loaded && s.terminals_loaded,
                );
                if let Some(next) = sig.ratcheted_baseline {
                    baseline = next;
                }
                assert!(baseline.is_empty());
                break;
            }
            assert!(tokio::time::Instant::now() < idle_deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // Re-escalating back to awaiting_input wakes attention cleanly.
        let _ = term_push_tx.send(format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "type": "terminal",
                    "terminal": {
                        "address": "t-sub-1",
                        "parent": "t-lead",
                        "status": "awaiting_input",
                        "term_state": "live",
                        "cwd": "/tmp/repo",
                        "program": "codex"
                    }
                }
            })
        ));
        let wake_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let s = client.snapshot().await;
            if s.terminals
                .get("t-sub-1")
                .is_some_and(|t| t.status == "awaiting_input")
            {
                forest.rebuild(
                    &s,
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    &BTreeMap::new(),
                    3_000,
                );
                let sig = forest.child_signals_for_tab(
                    "tb1",
                    Some(&baseline),
                    s.doc_loaded && s.terminals_loaded,
                );
                assert!(sig.has_attention_children);
                break;
            }
            assert!(tokio::time::Instant::now() < wake_deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let _ = stop_tx.send(true);
        srv.abort();
    }

    #[tokio::test]
    async fn doc_subscription_loads_preexisting_doc_over_rpc_without_clobbering() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "preexist-doc-sub.sock");
        let doc_val = json!({
            "spaces": [{
                "id": "sp1",
                "name": "Existing",
                "folder": "/tmp/ex",
                "tabs": [{ "id": "tb1", "name": "Tab1", "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } } }]
            }]
        });
        let doc_srv = doc_val.clone();
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let d = doc_srv.clone();
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    let mut subscribed = false;
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        if subscribed {
                            continue;
                        }
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let frame = match method {
                            "hello" => {
                                json!({ "jsonrpc": "2.0", "id": id, "result": { "core": { "id": "c-pre" } } })
                            }
                            "events.subscribe" => {
                                subscribed = true;
                                json!({ "jsonrpc": "2.0", "id": id, "result": { "seq": 1, "terminals": [] } })
                            }
                            "doc.get" => {
                                json!({ "jsonrpc": "2.0", "id": id, "result": { "value": d, "version": 1 } })
                            }
                            _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        let (_stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let mut backoff = 500u64;
        let client_clone = Arc::clone(&client);
        let sub_task = tokio::spawn(async move {
            let _ = run_doc_subscription(&client_clone, &mut stop_rx, &mut backoff).await;
        });

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let snap = client.snapshot().await;
            if snap.doc_loaded && snap.doc_version == Some(1) && snap.spaces.len() == 1 {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "run_doc_subscription blocked/failed loading preexisting doc over RPC"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        sub_task.abort();
        srv.abort();
    }

    #[tokio::test]
    async fn doc_subscription_returns_error_on_initial_doc_get_failure() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "err-doc-sub.sock");
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    let mut subscribed = false;
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        if subscribed {
                            continue;
                        }
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let frame = match method {
                            "hello" => {
                                json!({ "jsonrpc": "2.0", "id": id, "result": { "core": { "id": "c-err" } } })
                            }
                            "events.subscribe" => {
                                subscribed = true;
                                json!({ "jsonrpc": "2.0", "id": id, "result": { "seq": 1 } })
                            }
                            "doc.get" => {
                                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "transient backend failure" } })
                            }
                            _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                        };
                        let s = format!("{frame}\n");
                        if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        let (_stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let mut backoff = 500u64;
        let res = tokio::time::timeout(
            Duration::from_secs(2),
            run_doc_subscription(&client, &mut stop_rx, &mut backoff),
        )
        .await
        .expect("run_doc_subscription must return promptly instead of hanging");
        assert!(
            res.is_err(),
            "initial doc.get error must return Err for retry"
        );
        srv.abort();
    }

    #[tokio::test]
    async fn doc_subscription_handles_missed_event_and_recovers_after_transient_doc_get_failure() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "missed-doc-sub.sock");
        let doc_get_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls_srv = Arc::clone(&doc_get_calls);
        let (push_tx, _) = broadcast::channel::<String>(16);
        let push_srv = push_tx.clone();
        let ready_bits = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let ready_bits_srv = Arc::clone(&ready_bits);
        let sub_ready = Arc::new(tokio::sync::Notify::new());
        let sub_ready_srv = Arc::clone(&sub_ready);
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let calls_c = Arc::clone(&calls_srv);
                let mut push_rx = push_srv.subscribe();
                let ready_bits_c = Arc::clone(&ready_bits_srv);
                let sub_ready_c = Arc::clone(&sub_ready_srv);
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    let mut subscribed = false;
                    let mut is_doc_sub = false;
                    loop {
                        tokio::select! {
                            read_res = br.read_line(&mut line) => {
                                if read_res.unwrap_or(0) == 0 {
                                    break;
                                }
                                let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                                    line.clear();
                                    continue;
                                };
                                line.clear();
                                if subscribed {
                                    continue;
                                }
                                let id = req.get("id").cloned().unwrap_or(json!(1));
                                let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                                let mut set_bit = 0u8;
                                let frame = match method {
                                    "hello" => json!({ "jsonrpc": "2.0", "id": id, "result": { "core": { "id": "c-miss" } } }),
                                    "terminal.list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "terminals": [] } }),
                                    "events.subscribe" => {
                                        subscribed = true;
                                        is_doc_sub = req
                                            .pointer("/params/docs")
                                            .and_then(|v| v.as_array())
                                            .is_some_and(|a| a.iter().any(|x| x == "herdr-app"));
                                        if is_doc_sub {
                                            set_bit |= 0b01;
                                        }
                                        // Include `terminals: []` so the terminal listener does not schedule
                                        // an unrelated initial refresh_all() that races doc.get(n == 0).
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "seq": 0, "terminals": [] } })
                                    }
                                    "doc.get" => {
                                        let n = calls_c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                        if n == 0 {
                                            set_bit |= 0b10;
                                            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32004, "message": "doc not found" } })
                                        } else if n == 1 {
                                            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "transient error" } })
                                        } else {
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": {
                                                    "value": { "spaces": [{ "id": "sp-m", "name": "Missed", "folder": "/tmp/m", "tabs": [{ "id": "tb-m", "name": "M", "root": { "id": "p-m", "type": "block", "content": { "terminal": "t-m" } } }] }] },
                                                    "version": 2
                                                }
                                            })
                                        }
                                    }
                                    _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                                };
                                let s = format!("{frame}\n");
                                if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                                if set_bit != 0
                                    && (ready_bits_c.fetch_or(set_bit, std::sync::atomic::Ordering::AcqRel)
                                        | set_bit)
                                        == 0b11
                                {
                                    sub_ready_c.notify_waiters();
                                }
                            }
                            Ok(ev_line) = push_rx.recv(), if subscribed && is_doc_sub => {
                                if w.write_all(ev_line.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        let sub_notified = sub_ready.notified();
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        client.spawn_listeners(stop_rx);
        tokio::time::timeout(Duration::from_secs(5), sub_notified)
            .await
            .expect(
                "doc subscription did not complete events.subscribe + initial doc.get within 5s",
            );

        // Emit event-wrapped missed (as herdr-core can send inside method="event").
        let _ = push_tx.send(format!(
            "{}\n",
            json!({ "jsonrpc": "2.0", "method": "event", "params": { "type": "missed", "seq": 1 } })
        ));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let snap = client.snapshot().await;
            if snap.doc_loaded && snap.doc_version == Some(2) && snap.spaces.len() == 1 {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "event-wrapped missed + transient doc.get retry did not recover within 5s"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let _ = stop_tx.send(true);
        srv.abort();
    }

    #[tokio::test]
    async fn doc_and_terminal_subscriptions_coordinate_core_id_reconnect() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(dir.path(), "coreid-reconnect.sock");
        let generation = Arc::new(std::sync::atomic::AtomicUsize::new(1));
        let gen_srv = Arc::clone(&generation);
        let (drop_tx, _) = broadcast::channel::<()>(8);
        let drop_srv = drop_tx.clone();
        let mut listener = LocalListener::bind(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let gen_c = Arc::clone(&gen_srv);
                let mut drop_rx = drop_srv.subscribe();
                tokio::spawn(async move {
                    let (r, mut w) = split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    let mut subscribed = false;
                    loop {
                        tokio::select! {
                            read_res = br.read_line(&mut line) => {
                                if read_res.unwrap_or(0) == 0 {
                                    break;
                                }
                                let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                                    line.clear();
                                    continue;
                                };
                                line.clear();
                                if subscribed {
                                    continue;
                                }
                                let g = gen_c.load(std::sync::atomic::Ordering::SeqCst);
                                let cid = if g == 1 { "core-gen-1" } else { "core-gen-2" };
                                let ver = if g == 1 { 5 } else { 1 };
                                let tab_id = if g == 1 { "tb-gen1" } else { "tb-gen2" };
                                let id = req.get("id").cloned().unwrap_or(json!(1));
                                let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                                let frame = match method {
                                    "hello" => json!({ "jsonrpc": "2.0", "id": id, "result": { "core": { "id": cid, "name": cid } } }),
                                    "machine.list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "machines": [] } }),
                                    "terminal.list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "terminals": [] } }),
                                    "events.subscribe" => {
                                        // Delay terminal subscription slightly in gen 2 so doc subscription reconnects first.
                                        let is_doc_sub = req.pointer("/params/docs").is_some();
                                        if g == 2 && !is_doc_sub {
                                            tokio::time::sleep(Duration::from_millis(80)).await;
                                        }
                                        subscribed = true;
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "seq": 1, "terminals": [] } })
                                    }
                                    "doc.get" => json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": {
                                            "value": { "spaces": [{ "id": "sp", "name": "S", "folder": "/tmp/s", "tabs": [{ "id": tab_id, "name": "T", "root": { "id": "p", "type": "block", "content": { "terminal": "t" } } }] }] },
                                            "version": ver
                                        }
                                    }),
                                    _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                                };
                                let s = format!("{frame}\n");
                                if w.write_all(s.as_bytes()).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                            _ = drop_rx.recv() => {
                                break;
                            }
                        }
                    }
                });
            }
        });

        let client = CoreClient::new(sock_path);
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        client.spawn_listeners(stop_rx);

        let dl1 = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let snap = client.snapshot().await;
            if snap.core_id.as_deref() == Some("core-gen-1")
                && snap.doc_loaded
                && snap.doc_version == Some(5)
            {
                break;
            }
            assert!(tokio::time::Instant::now() < dl1, "gen 1 did not sync");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // Simulate herdr-core restart with new core_id="core-gen-2" and doc_version=1.
        generation.store(2, std::sync::atomic::Ordering::SeqCst);
        let _ = drop_tx.send(());

        let dl2 = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let snap = client.snapshot().await;
            if snap.core_id.as_deref() == Some("core-gen-2")
                && snap.doc_loaded
                && snap.doc_version == Some(1)
                && snap
                    .spaces
                    .iter()
                    .flat_map(|s| &s.tabs)
                    .any(|t| t.id == "tb-gen2")
            {
                // Stay stable briefly so slower terminal subscription cannot clobber doc_loaded.
                tokio::time::sleep(Duration::from_millis(150)).await;
                let stable = client.snapshot().await;
                assert!(
                    stable.doc_loaded,
                    "terminal subscription must not clobber doc_loaded"
                );
                assert_eq!(stable.doc_version, Some(1));
                assert!(
                    stable
                        .spaces
                        .iter()
                        .flat_map(|s| &s.tabs)
                        .any(|t| t.id == "tb-gen2")
                );
                break;
            }
            assert!(
                tokio::time::Instant::now() < dl2,
                "gen 2 did not converge without clobbering (snap={:?})",
                (snap.core_id.as_deref(), snap.doc_loaded, snap.doc_version)
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let _ = stop_tx.send(true);
        srv.abort();
    }

    #[tokio::test]
    async fn c4_clear_terminal_labels_skips_when_snapshot_updates_under_rpc_lock() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mock, client) = test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "Proj",
                    "folder": "/tmp/synthetic/proj",
                    "tabs": [{
                        "id": "tb-1",
                        "name": "Tab",
                        "root": { "id": "p-1", "type": "block", "content": { "terminal": "t-1" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-1",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "foreground": { "name": "zsh", "argv": ["-zsh"] },
                "status": null,
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-old",
                    "keep.session_file": "/tmp/synthetic/old.jsonl"
                }
            })],
        );
        client.refresh_all().await.unwrap();
        mock.state.lock().unwrap().calls.clear();

        let mut clear_labels = BTreeMap::new();
        clear_labels.insert("keep.agent".into(), String::new());
        clear_labels.insert("keep.session_id".into(), String::new());
        clear_labels.insert("keep.session_file".into(), String::new());
        let expected: BTreeMap<String, Option<String>> = [
            ("keep.agent", Some("codex")),
            ("keep.session_id", Some("sid-old")),
            ("keep.session_file", Some("/tmp/synthetic/old.jsonl")),
            ("t3.agent", None),
            ("t3.session_id", None),
            ("t3.session_file", None),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.map(str::to_string)))
        .collect();

        // Hold RPC serialization while a replacement agent + session start updates CoreClient's snapshot.
        let rpc_hold = client.rpc_conn.lock().await;
        let client_task = Arc::clone(&client);
        let fut = tokio::spawn(async move {
            client_task
                .clear_terminal_labels_if_current("t-1", clear_labels, &expected, |t, _| {
                    t.term_state != "finished"
                        && !t.has_live_agent_status
                        && terminal_program_is_shell(t)
                })
                .await
        });
        tokio::task::yield_now().await;

        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "foreground",
                    "terminal": "t-1",
                    "data": {
                        "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                        "argv": ["codex"]
                    }
                })
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "labels",
                    "terminal": "t-1",
                    "data": {
                        "labels": {
                            "keep.agent": "codex",
                            "keep.session_id": "sid-new",
                            "keep.session_file": "/tmp/synthetic/new.jsonl"
                        }
                    }
                })
            )
            .await
        );
        drop(rpc_hold);

        let ran = fut.await.unwrap().unwrap();
        assert!(
            !ran,
            "cleanup must skip once snapshot reflects replacement session"
        );
        assert!(
            mock.state.lock().unwrap().calls.is_empty(),
            "snapshot revalidation must skip before issuing terminal.get or terminal.label"
        );
        let snap = client.snapshot().await;
        assert_eq!(
            snap.terminals["t-1"]
                .labels
                .get("keep.session_id")
                .map(String::as_str),
            Some("sid-new")
        );
        drop(mock);
    }

    #[tokio::test]
    async fn c4_clear_terminal_labels_skips_when_live_terminal_get_sees_external_session_start() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mock, client) = test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "Proj",
                    "folder": "/tmp/synthetic/proj",
                    "tabs": [{
                        "id": "tb-1",
                        "name": "Tab",
                        "root": { "id": "p-1", "type": "block", "content": { "terminal": "t-1" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-1",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "foreground": { "name": "zsh", "argv": ["-zsh"] },
                "status": null,
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-old",
                    "keep.session_file": "/tmp/synthetic/old.jsonl"
                }
            })],
        );
        client.refresh_all().await.unwrap();
        mock.state.lock().unwrap().calls.clear();

        // Simulate SessionStart hook writing fresh labels directly to herdr-core via external socket
        // before the push event reaches CoreClient's snapshot.
        mock.state.lock().unwrap().terminals.insert(
            "t-1".into(),
            json!({
                "address": "t-1",
                "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                "foreground": { "name": "codex", "argv": ["codex"] },
                "status": "idle",
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-new",
                    "keep.session_file": "/tmp/synthetic/new.jsonl"
                }
            }),
        );

        let mut clear_labels = BTreeMap::new();
        clear_labels.insert("keep.agent".into(), String::new());
        clear_labels.insert("keep.session_id".into(), String::new());
        clear_labels.insert("keep.session_file".into(), String::new());
        let expected: BTreeMap<String, Option<String>> = [
            ("keep.agent", Some("codex")),
            ("keep.session_id", Some("sid-old")),
            ("keep.session_file", Some("/tmp/synthetic/old.jsonl")),
            ("t3.agent", None),
            ("t3.session_id", None),
            ("t3.session_file", None),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.map(str::to_string)))
        .collect();

        let ran = client
            .clear_terminal_labels_if_current("t-1", clear_labels, &expected, |t, _| {
                t.term_state != "finished"
                    && !t.has_live_agent_status
                    && terminal_program_is_shell(t)
            })
            .await
            .unwrap();
        assert!(
            !ran,
            "cleanup must skip when live terminal.get observes replacement session"
        );
        let st = mock.state.lock().unwrap();
        assert!(
            !st.calls.iter().any(|(m, _)| m == "terminal.label"),
            "must not issue terminal.label when live terminal.get sees replacement session"
        );
        assert_eq!(
            st.terminals["t-1"]["labels"]["keep.session_id"].as_str(),
            Some("sid-new")
        );
    }

    #[tokio::test]
    async fn c4_clear_terminal_labels_preserves_replacement_snapshot_while_rpc_pending() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mock, client) = test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "Proj",
                    "folder": "/tmp/synthetic/proj",
                    "tabs": [{
                        "id": "tb-1",
                        "name": "Tab",
                        "root": { "id": "p-1", "type": "block", "content": { "terminal": "t-1" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-1",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "foreground": { "name": "zsh", "argv": ["-zsh"] },
                "status": null,
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-old",
                    "keep.session_file": "/tmp/synthetic/old.jsonl"
                }
            })],
        );
        client.refresh_all().await.unwrap();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        mock.state.lock().unwrap().gate_next_terminal_label = Some((entered_tx, release_rx));

        let mut clear_labels = BTreeMap::new();
        clear_labels.insert("keep.agent".into(), String::new());
        clear_labels.insert("keep.session_id".into(), String::new());
        clear_labels.insert("keep.session_file".into(), String::new());
        let expected: BTreeMap<String, Option<String>> = [
            ("keep.agent", Some("codex")),
            ("keep.session_id", Some("sid-old")),
            ("keep.session_file", Some("/tmp/synthetic/old.jsonl")),
            ("t3.agent", None),
            ("t3.session_id", None),
            ("t3.session_file", None),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.map(str::to_string)))
        .collect();

        let client_task = Arc::clone(&client);
        let fut = tokio::spawn(async move {
            client_task
                .clear_terminal_labels_if_current("t-1", clear_labels, &expected, |t, _| {
                    t.term_state != "finished"
                        && !t.has_live_agent_status
                        && terminal_program_is_shell(t)
                })
                .await
        });

        // Wait deterministically until herdr-core applied terminal.label and its response is pending.
        entered_rx.await.unwrap();

        // While the terminal.label response / cache update is pending, a replacement SessionStart
        // updates CoreClient's snapshot with fresh foreground & session labels.
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "foreground",
                    "terminal": "t-1",
                    "data": {
                        "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                        "argv": ["codex"]
                    }
                })
            )
            .await
        );
        assert!(
            apply_terminal_event_to_snapshot(
                &client,
                &json!({
                    "type": "labels",
                    "terminal": "t-1",
                    "data": {
                        "labels": {
                            "keep.agent": "codex",
                            "keep.session_id": "sid-replacement",
                            "keep.session_file": "/tmp/synthetic/replacement.jsonl"
                        }
                    }
                })
            )
            .await
        );

        let _ = release_tx.send(());
        let ran = fut.await.unwrap().unwrap();
        assert!(
            !ran,
            "post-RPC cache update must skip when replacement events already updated snapshot"
        );
        let snap = client.snapshot().await;
        let labels = &snap.terminals["t-1"].labels;
        assert_eq!(labels.get("keep.agent").map(String::as_str), Some("codex"));
        assert_eq!(
            labels.get("keep.session_id").map(String::as_str),
            Some("sid-replacement")
        );
        assert_eq!(
            labels.get("keep.session_file").map(String::as_str),
            Some("/tmp/synthetic/replacement.jsonl")
        );
        drop(mock);
    }
}
