use crate::platform::{connect_local, split_client, LocalClientReadHalf, LocalClientWriteHalf};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex, RwLock};
use tracing::Instrument;

#[derive(Clone, Debug, Default)]
#[allow(dead_code)]
pub struct CoreTerminal {
    pub address: String,
    pub status: String,
    pub turn: i64,
    pub title: String,
    pub program: String,
    pub app: String,
    pub cwd: String,
    pub agent: String,
    pub agent_title: String,
    pub agent_status: String,
    pub labels: BTreeMap<String, String>,
    pub argv: Vec<String>,
    pub changed_at: Option<i64>,
    pub working_since: Option<i64>,
}

#[derive(Clone, Debug, Default)]
#[allow(dead_code)]
pub struct CorePane {
    pub pane: String,
    pub tab: String,
    pub space: String,
    pub terminal: Option<String>,
    pub cwd: String,
    pub program: String,
    pub app: String,
    pub title: String,
    pub status: String,
    pub branch: Option<String>,
    pub focused: bool,
}

#[derive(Clone, Debug, Default)]
#[allow(dead_code)]
pub struct CoreTab {
    pub id: String,
    pub space_id: String,
    pub index: usize,
    pub name: String,
    pub named: bool,
    pub active: bool,
    pub settled: bool,
    pub settled_at: Option<i64>,
    pub changed_at: Option<i64>,
    pub working_since: Option<i64>,
}

#[derive(Clone, Debug, Default)]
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

#[derive(Clone, Debug, Default)]
pub struct CoreSnapshot {
    pub core_id: Option<String>,
    pub core_name: Option<String>,
    pub connected: bool,
    pub terminals: BTreeMap<String, CoreTerminal>,
    pub spaces: Vec<CoreSpace>,
    pub panes: Vec<CorePane>,
    pub machines: Vec<Value>,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub enum CoreUpdate {
    Synced,
    Disconnected { reason: String },
    MachinesChanged,
    TerminalChanged { address: String },
    DocChanged,
}

pub struct CoreClient {
    sock_path: PathBuf,
    snapshot: RwLock<CoreSnapshot>,
    rpc_conn: Mutex<Option<RpcConn>>,
    updates: broadcast::Sender<CoreUpdate>,
}

struct RpcConn {
    reader: BufReader<LocalClientReadHalf>,
    writer: LocalClientWriteHalf,
    next_id: u64,
}

impl RpcConn {
    async fn connect(sock_path: &Path) -> Result<Self, String> {
        let stream = connect_local(sock_path)
            .await
            .map_err(|e| format!("connect {}: {}", sock_path.display(), e))?;
        let (read_half, write_half) = split_client(stream);
        let mut conn = Self {
            reader: BufReader::new(read_half),
            writer: write_half,
            next_id: 1,
        };
        let _ = conn.call("hello", json!({})).await?;
        Ok(conn)
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        line.push('\n');
        self.writer
            .write_all(line.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        self.writer.flush().await.map_err(|e| e.to_string())?;

        loop {
            let mut buf = String::new();
            let n = self
                .reader
                .read_line(&mut buf)
                .await
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("EOF from herdr-core".to_string());
            }
            let parsed: Value = match serde_json::from_str(buf.trim()) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if parsed.get("id").and_then(|v| v.as_u64()) == Some(id) {
                if let Some(err) = parsed.get("error") {
                    return Err(err.to_string());
                }
                return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }
}

impl CoreClient {
    pub fn new(sock_path: PathBuf) -> Arc<Self> {
        let (updates, _) = broadcast::channel(256);
        Arc::new(Self {
            sock_path,
            snapshot: RwLock::new(CoreSnapshot::default()),
            rpc_conn: Mutex::new(None),
            updates,
        })
    }

    pub fn subscribe_updates(&self) -> broadcast::Receiver<CoreUpdate> {
        self.updates.subscribe()
    }

    pub async fn snapshot(&self) -> CoreSnapshot {
        self.snapshot.read().await.clone()
    }

    pub async fn call_rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let span = tracing::info_span!("core_client.call_rpc", rpc.method = method);
        async move {
            let mut guard = self.rpc_conn.lock().await;
            if guard.is_none() {
                *guard = Some(RpcConn::connect(&self.sock_path).await?);
            }
            let res = match guard.as_mut() {
                Some(c) => c.call(method, params.clone()).await,
                None => Err("no rpc conn".to_string()),
            };
            match res {
                Ok(val) => Ok(val),
                Err(_) => {
                    // Single transparent reconnect attempt
                    *guard = None;
                    let mut fresh = RpcConn::connect(&self.sock_path).await?;
                    let val = fresh.call(method, params).await?;
                    *guard = Some(fresh);
                    Ok(val)
                }
            }
        }
        .instrument(span)
        .await
    }

    pub async fn refresh_all(&self) -> Result<(), String> {
        let span = tracing::info_span!("core_client.refresh_all");
        async move {
            let hello_res = self.call_rpc("hello", json!({})).await?;
            let core_id = hello_res
                .pointer("/core/id")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let core_name = hello_res
                .pointer("/core/name")
                .and_then(|v| v.as_str())
                .map(str::to_string);

            let machines_res = self.call_rpc("machine.list", json!({})).await.ok();
            let machines = machines_res
                .as_ref()
                .and_then(|v| v.get("machines"))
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

            let terms_res = self
                .call_rpc("terminal.list", json!({ "all": false }))
                .await
                .ok();
            let mut term_map = BTreeMap::new();
            if let Some(arr) = terms_res
                .as_ref()
                .and_then(|v| v.get("terminals"))
                .and_then(|v| v.as_array())
            {
                for item in arr {
                    if let Some(t) = parse_terminal(item) {
                        term_map.insert(t.address.clone(), t);
                    }
                }
            }

            let doc_res = self
                .call_rpc("doc.get", json!({ "name": "herdr-app" }))
                .await
                .ok();
            let (spaces, panes) = doc_res
                .as_ref()
                .and_then(|v| v.get("value"))
                .map(parse_herdr_app_doc)
                .unwrap_or_default();

            {
                let mut snap = self.snapshot.write().await;
                snap.core_id = core_id.or(snap.core_id.take());
                snap.core_name = core_name.or(snap.core_name.take());
                snap.connected = true;
                snap.terminals = term_map;
                snap.spaces = spaces;
                snap.panes = panes;
                snap.machines = machines;
            }
            let _ = self.updates.send(CoreUpdate::Synced);
            Ok(())
        }
        .instrument(span)
        .await
    }

    pub async fn refresh_machines(&self) -> Result<(Vec<Value>, bool), String> {
        let span = tracing::info_span!(
            "core_client.list_machines",
            machines_count = tracing::field::Empty,
            changed = tracing::field::Empty
        );
        async move {
            let res = self.call_rpc("machine.list", json!({})).await?;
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
                let mut snap = self.snapshot.write().await;
                let ch = snap.machines != list;
                if ch {
                    snap.machines = list.clone();
                }
                ch
            };
            tracing::Span::current().record("changed", changed);
            Ok((list, changed))
        }
        .instrument(span)
        .await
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
        let _ = self
            .call_rpc("terminal.kill", json!({ "terminal": terminal }))
            .await?;
        Ok(())
    }

    pub async fn rm_terminal(&self, terminal: &str) -> Result<(), String> {
        let _ = self
            .call_rpc("terminal.rm", json!({ "terminal": terminal }))
            .await?;
        Ok(())
    }

    #[allow(dead_code)]
    pub async fn label_terminal(
        &self,
        terminal: &str,
        labels: BTreeMap<String, String>,
    ) -> Result<(), String> {
        let _ = self
            .call_rpc(
                "terminal.label",
                json!({ "terminal": terminal, "labels": labels }),
            )
            .await?;
        Ok(())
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
                match run_terminal_subscription(&client1, &mut stop1).await {
                    Ok(()) => break,
                    Err(reason) => {
                        {
                            let mut s = client1.snapshot.write().await;
                            s.connected = false;
                        }
                        let _ = client1.updates.send(CoreUpdate::Disconnected { reason });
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
                match run_doc_subscription(&client2, &mut stop2).await {
                    Ok(()) => break,
                    Err(_) => {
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
}

async fn run_terminal_subscription(
    client: &Arc<CoreClient>,
    stop: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let mut conn = RpcConn::connect(&client.sock_path).await?;
    let hello_res = conn.call("hello", json!({})).await?;
    let core_id = hello_res
        .pointer("/core/id")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let core_name = hello_res
        .pointer("/core/name")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let sub_res = conn.call("events.subscribe", json!({})).await?;
    let mut term_map = BTreeMap::new();
    if let Some(arr) = sub_res.get("terminals").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(t) = parse_terminal(item) {
                term_map.insert(t.address.clone(), t);
            }
        }
    }
    let machines_res = client.call_rpc("machine.list", json!({})).await.ok();
    let machines = machines_res
        .as_ref()
        .and_then(|v| v.get("machines"))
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

    {
        let mut snap = client.snapshot.write().await;
        if core_id.is_some() {
            snap.core_id = core_id;
        }
        if core_name.is_some() {
            snap.core_name = core_name;
        }
        snap.connected = true;
        snap.terminals = term_map;
        snap.machines = machines;
    }
    let _ = client.updates.send(CoreUpdate::Synced);

    let mut machine_poll = tokio::time::interval(Duration::from_secs(10));
    machine_poll.tick().await;

    loop {
        let mut line = String::new();
        tokio::select! {
            _ = stop.changed() => {
                if *stop.borrow() {
                    return Ok(());
                }
            }
            _ = machine_poll.tick() => {
                if let Ok(list) = client.list_machines().await {
                    let _ = list;
                    let _ = client.updates.send(CoreUpdate::MachinesChanged);
                }
            }
            read_res = conn.reader.read_line(&mut line) => {
                let n = read_res.map_err(|e| e.to_string())?;
                if n == 0 {
                    return Err("terminal subscription EOF".to_string());
                }
                let parsed: Value = match serde_json::from_str(line.trim()) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if parsed.get("method").and_then(|v| v.as_str()) == Some("event") {
                    if let Some(params) = parsed.get("params") {
                        apply_terminal_event(client, params).await;
                    }
                }
            }
        }
    }
}

async fn apply_terminal_event(client: &Arc<CoreClient>, params: &Value) {
    let kind = params
        .get("kind")
        .or_else(|| params.get("type"))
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

        if let Some(term_val) = params.get("terminal") {
            if term_val.is_object() {
                if let Some(t) = parse_terminal(term_val) {
                    let addr = t.address.clone();
                    {
                        let mut snap = client.snapshot.write().await;
                        if kind == "removed" || kind == "lost" {
                            snap.terminals.remove(&addr);
                        } else {
                            snap.terminals.insert(addr.clone(), t);
                        }
                    }
                    let _ = client
                        .updates
                        .send(CoreUpdate::TerminalChanged { address: addr });
                    return;
                }
            } else if let Some(addr) = term_val.as_str() {
                let mut snap = client.snapshot.write().await;
                if kind == "removed" || kind == "lost" {
                    snap.terminals.remove(addr);
                    drop(snap);
                    let _ = client.updates.send(CoreUpdate::TerminalChanged {
                        address: addr.to_string(),
                    });
                    return;
                }
                if let Some(entry) = snap.terminals.get_mut(addr) {
                    if let Some(st) = params.get("status").and_then(|v| v.as_str()) {
                        entry.status = st.to_string();
                    }
                    if let Some(title) = params.get("title").and_then(|v| v.as_str()) {
                        entry.title = title.to_string();
                    }
                    if let Some(turn) = params.get("turn").and_then(|v| v.as_i64()) {
                        entry.turn = turn;
                    }
                    if let Some(labels) = params.get("labels").and_then(|v| v.as_object()) {
                        for (k, v) in labels {
                            if let Some(s) = v.as_str() {
                                entry.labels.insert(k.clone(), s.to_string());
                            } else if v.is_null() {
                                entry.labels.remove(k);
                            }
                        }
                    }
                    drop(snap);
                    let _ = client.updates.send(CoreUpdate::TerminalChanged {
                        address: addr.to_string(),
                    });
                    return;
                }
                drop(snap);
                // Unknown terminal patch -> fetch full info
                if let Ok(tval) = client.get_terminal(addr).await {
                    if let Some(t) = parse_terminal(&tval) {
                        let mut snap = client.snapshot.write().await;
                        snap.terminals.insert(t.address.clone(), t);
                    }
                }
                let _ = client.updates.send(CoreUpdate::TerminalChanged {
                    address: addr.to_string(),
                });
                return;
            }
        }

        if kind == "machine" || kind.starts_with("machine.") {
            if let Ok((_, true)) = client.refresh_machines().await {
                let _ = client.updates.send(CoreUpdate::MachinesChanged);
            }
        }
    }
    .instrument(span)
    .await
}

async fn run_doc_subscription(
    client: &Arc<CoreClient>,
    stop: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let mut conn = RpcConn::connect(&client.sock_path).await?;
    let doc_res = conn
        .call("doc.get", json!({ "name": "herdr-app" }))
        .await
        .ok();
    if let Some(val) = doc_res.as_ref().and_then(|v| v.get("value")) {
        let (spaces, panes) = parse_herdr_app_doc(val);
        let mut snap = client.snapshot.write().await;
        snap.spaces = spaces;
        snap.panes = panes;
        drop(snap);
        let _ = client.updates.send(CoreUpdate::DocChanged);
    }

    let _ = conn
        .call("events.subscribe", json!({ "docs": ["herdr-app"] }))
        .await?;

    loop {
        let mut line = String::new();
        tokio::select! {
            _ = stop.changed() => {
                if *stop.borrow() {
                    return Ok(());
                }
            }
            read_res = conn.reader.read_line(&mut line) => {
                let n = read_res.map_err(|e| e.to_string())?;
                if n == 0 {
                    return Err("doc subscription EOF".to_string());
                }
                let parsed: Value = match serde_json::from_str(line.trim()) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if parsed.get("method").and_then(|v| v.as_str()) == Some("event") {
                    if let Some(params) = parsed.get("params") {
                        let doc_val = params
                            .get("value")
                            .or_else(|| params.pointer("/doc/value"));
                        if let Some(val) = doc_val {
                            let (spaces, panes) = parse_herdr_app_doc(val);
                            let mut snap = client.snapshot.write().await;
                            snap.spaces = spaces;
                            snap.panes = panes;
                            drop(snap);
                            let _ = client.updates.send(CoreUpdate::DocChanged);
                        } else if params.get("kind").and_then(|v| v.as_str()) == Some("doc") {
                            if let Ok(fresh) = client.call_rpc("doc.get", json!({ "name": "herdr-app" })).await {
                                if let Some(val) = fresh.get("value") {
                                    let (spaces, panes) = parse_herdr_app_doc(val);
                                    let mut snap = client.snapshot.write().await;
                                    snap.spaces = spaces;
                                    snap.panes = panes;
                                    drop(snap);
                                    let _ = client.updates.send(CoreUpdate::DocChanged);
                                }
                            }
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
    let status = match v.get("status") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(m)) => m
            .get("state")
            .and_then(|x| x.as_str())
            .unwrap_or("idle")
            .to_string(),
        _ => "idle".to_string(),
    };
    let mut labels = BTreeMap::new();
    if let Some(obj) = v.get("labels").and_then(|x| x.as_object()) {
        for (k, val) in obj {
            if let Some(s) = val.as_str() {
                labels.insert(k.clone(), s.to_string());
            }
        }
    }
    let argv = v
        .get("argv")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    Some(CoreTerminal {
        address,
        status,
        turn: v.get("turn").and_then(|x| x.as_i64()).unwrap_or(0),
        title: v
            .get("title")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        program: v
            .get("program")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        app: v
            .get("app")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        cwd: v
            .get("cwd")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        agent: v
            .get("agent")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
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
        labels,
        argv,
        changed_at: v.get("changed_at").and_then(|x| x.as_i64()),
        working_since: v.get("working_since").and_then(|x| x.as_i64()),
    })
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
                let named = tb
                    .get("named")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(!tname.trim().is_empty());
                let active = tb
                    .get("active")
                    .and_then(|v| v.as_bool())
                    .unwrap_or_else(|| focused_tab.as_deref() == Some(tid.as_str()));
                let settled = tb.get("settled").and_then(|v| v.as_bool()).unwrap_or(false);
                let settled_at = tb.get("settled_at").and_then(|v| v.as_i64());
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
                    named,
                    active,
                    settled,
                    settled_at,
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
    let is_leaf = obj
        .get("type")
        .and_then(|v| v.as_str())
        .map(|s| {
            s == "pane" || s == "leaf" || obj.contains_key("terminal") || obj.contains_key("mod")
        })
        .unwrap_or_else(|| !obj.contains_key("children"));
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
    let terminal = obj
        .get("terminal")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let cwd = obj
        .get("cwd")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(space_folder)
        .to_string();
    out.push(CorePane {
        pane: pane_id,
        tab: tab_id.to_string(),
        space: space_id.to_string(),
        terminal,
        cwd,
        program: obj
            .get("program")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        app: obj
            .get("app")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        title: obj
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        status: obj
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        branch: obj
            .get("branch")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        focused: obj
            .get("focused")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    });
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
}
