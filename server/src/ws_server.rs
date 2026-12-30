use crate::config::write_atomic_private;
use crate::hub::{ConnContext, Hub};
use crate::platform::{LocalListener, LocalServerStream, split_server};
use crate::protocol::domain::{DomainEvent, DomainRequest};
use crate::protocol::{
    BroadcastEnvelope, HandshakeFrame, RpcResult, SERVER_RELEASE_VERSION, WireCodec, codec_for,
    negotiate_client, negotiate_peer, parse_handshake_frame, server_schema_range,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, watch};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tracing::Instrument;

/// What this daemon tells every client and peer that it can do.
const CAPABILITIES: [&str; 6] = [
    "ssh-hub",
    "peer-handoffs",
    "session-in-front",
    "fs-rpc",
    "sqlite-wal",
    "protocol-describe",
];

const WS_MAX_BATCH_FRAMES: usize = 4;
const WS_INTER_BATCH_PACE: std::time::Duration = std::time::Duration::from_millis(60);
const LOCAL_MAX_BATCH_FRAMES: usize = 32;
const MAX_BATCH_BYTES: usize = 256 * 1024;
const MAX_EV_DRAIN_PER_PASS: usize = 64;
const MAX_NDJSON_LINE_BYTES: usize = 16 * 1024 * 1024;
const TCP_NDJSON_HEARTBEAT_SECS: u64 = 12;

type SlotRegistry = Arc<std::sync::Mutex<HashMap<String, (u64, watch::Sender<bool>)>>>;
static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);

struct SlotGuard {
    registry: SlotRegistry,
    slot: String,
    conn_id: u64,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.registry.lock()
            && let Some((cur_id, _)) = map.get(&self.slot)
            && *cur_id == self.conn_id
        {
            map.remove(&self.slot);
        }
    }
}

/// Waits until the local Core's id is no longer the `welcomed` one. A peer and an app name this
/// machine by the id of their welcome, so their connection ends then: the next welcome has the new id.
async fn local_core_replaced(rx: &mut Option<watch::Receiver<String>>, welcomed: &str) {
    if let Some(rx) = rx
        && rx.wait_for(|id| id != welcomed).await.is_ok()
    {
        return;
    }
    std::future::pending().await
}

fn register_slot_if_requested(
    slots: &SlotRegistry,
    replace_slot: bool,
    slot_id: Option<&str>,
    subscribe_events: bool,
    client_kind: &str,
) -> (Option<SlotGuard>, Option<watch::Receiver<bool>>) {
    let Some(sid) = slot_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None);
    };
    if !replace_slot || !subscribe_events || client_kind != "herdr-app" {
        return (None, None);
    }
    let (evict_tx, evict_rx) = watch::channel(false);
    let conn_id = NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed);
    let slot = format!("{}:{}", client_kind, sid);
    let prev_tx = {
        let mut map = slots.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(slot.clone(), (conn_id, evict_tx))
            .map(|(_, tx)| tx)
    };
    if let Some(prev) = prev_tx {
        let _ = prev.send(true);
    }
    (
        Some(SlotGuard {
            registry: Arc::clone(slots),
            slot,
            conn_id,
        }),
        Some(evict_rx),
    )
}

async fn read_bounded_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    let mut buf = Vec::new();
    loop {
        let avail = reader.fill_buf().await?;
        if avail.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
        if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
            if buf.len().saturating_add(pos) > max_bytes {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "NDJSON line exceeds maximum frame size",
                ));
            }
            buf.extend_from_slice(&avail[..pos]);
            reader.consume(pos + 1);
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
        let len = avail.len();
        if buf.len().saturating_add(len) > max_bytes {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "NDJSON line exceeds maximum frame size",
            ));
        }
        buf.extend_from_slice(avail);
        reader.consume(len);
    }
}

enum OutFrame {
    Rpc(String),
    Event(Arc<BroadcastEnvelope>),
}

fn should_deliver_event(_schema_version: u32, _ev: &DomainEvent) -> bool {
    true
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CoalesceKey<'a> {
    SessionLive {
        core_id: &'a str,
        machine: Option<&'a str>,
        tab_id: &'a str,
    },
    MachinesUpdated(&'a str),
    CleanupStatus(&'a str),
    PeerStatus(&'a str, &'a str),
}

fn event_coalesce_key(ev: &DomainEvent) -> Option<CoalesceKey<'_>> {
    match ev {
        DomainEvent::SessionUpserted {
            core_id,
            machine,
            seq: None,
            session,
        } => Some(CoalesceKey::SessionLive {
            core_id: core_id.as_str(),
            machine: machine.as_deref(),
            tab_id: session.id.as_str(),
        }),
        DomainEvent::MachinesUpdated { core_id, .. } => {
            Some(CoalesceKey::MachinesUpdated(core_id.as_str()))
        }
        DomainEvent::CleanupStatus { core_id, .. } => {
            Some(CoalesceKey::CleanupStatus(core_id.as_str()))
        }
        DomainEvent::PeerStatusChanged(peer) => Some(CoalesceKey::PeerStatus(
            peer.core_id.as_str(),
            peer.name.as_str(),
        )),
        DomainEvent::HandoffUpdated { .. } => None,
        // Never coalesce sequenced events, removals, snapshots, or notifications.
        DomainEvent::SessionUpserted { seq: Some(_), .. }
        | DomainEvent::SessionRemoved { .. }
        | DomainEvent::StatePatch { .. }
        | DomainEvent::StateSnapshot { .. }
        | DomainEvent::SyncResetRequired { .. }
        | DomainEvent::DocSynced { .. }
        | DomainEvent::GitPrUpdated { .. }
        | DomainEvent::CoreDisconnected { .. } => None,
    }
}

fn approx_event_bytes(ev: &DomainEvent) -> usize {
    match ev {
        DomainEvent::SessionUpserted { .. } => 512,
        DomainEvent::SessionRemoved { .. } => 192,
        DomainEvent::StateSnapshot { snapshot, .. } => snapshot
            .sessions
            .len()
            .saturating_add(snapshot.projects.len())
            .saturating_mul(256)
            .max(256),
        DomainEvent::MachinesUpdated { machines, .. } => {
            machines.len().saturating_mul(256).max(128)
        }
        _ => 256,
    }
}

fn push_coalesced_staged(
    staged: &mut std::collections::VecDeque<Arc<BroadcastEnvelope>>,
    env: Arc<BroadcastEnvelope>,
    local_cid: &str,
) {
    if let Some(key) = event_coalesce_key(&env.event)
        && let Some(pos) = staged
            .iter()
            .position(|prev| event_coalesce_key(&prev.event) == Some(key))
    {
        staged.remove(pos);
    }
    if staged.len() >= 512 {
        staged.clear();
        staged.push_back(Arc::new(BroadcastEnvelope::new(
            DomainEvent::SyncResetRequired {
                core_id: local_cid.to_string(),
                reason: "ws_pace_overflow".to_string(),
            },
        )));
        return;
    }
    staged.push_back(env);
}

fn drain_ev_rx_into_staged(
    ev_rx: &mut Option<broadcast::Receiver<Arc<BroadcastEnvelope>>>,
    ev_closed: &mut bool,
    staged_events: &mut std::collections::VecDeque<Arc<BroadcastEnvelope>>,
    schema_version: u32,
    cid_ev: &str,
) {
    if *ev_closed {
        return;
    }
    let Some(rx) = ev_rx.as_mut() else {
        *ev_closed = true;
        return;
    };
    for _ in 0..MAX_EV_DRAIN_PER_PASS {
        match rx.try_recv() {
            Ok(env) => {
                if should_deliver_event(schema_version, &env.event) {
                    push_coalesced_staged(staged_events, env, cid_ev);
                }
            }
            Err(broadcast::error::TryRecvError::Lagged(n)) => {
                tracing::info_span!("ws.broadcast_lagged", lagged = n as i64).in_scope(|| {});
                push_coalesced_staged(
                    staged_events,
                    Arc::new(BroadcastEnvelope::new(DomainEvent::SyncResetRequired {
                        core_id: cid_ev.to_string(),
                        reason: format!("broadcast_lagged:{n}"),
                    })),
                    cid_ev,
                );
            }
            Err(broadcast::error::TryRecvError::Closed) => {
                *ev_closed = true;
                break;
            }
            Err(broadcast::error::TryRecvError::Empty) => break,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn fill_coalesced_batch(
    batch: &mut Vec<OutFrame>,
    initial_bytes: usize,
    out_rx: &mut mpsc::Receiver<String>,
    mut ev_rx: Option<&mut broadcast::Receiver<Arc<BroadcastEnvelope>>>,
    out_closed: &mut bool,
    ev_closed: &mut bool,
    schema_version: u32,
    lagged_span_name: &'static str,
    local_cid: &str,
    local_cid_filter: Option<&str>,
    max_frames: usize,
) {
    let mut batch_bytes = initial_bytes;
    let mut ev_reads = 0usize;
    while batch.len() < max_frames && batch_bytes < MAX_BATCH_BYTES {
        let mut progressed = false;
        if !*out_closed && batch.len() < max_frames && batch_bytes < MAX_BATCH_BYTES {
            match out_rx.try_recv() {
                Ok(txt) => {
                    batch_bytes = batch_bytes.saturating_add(txt.len());
                    batch.push(OutFrame::Rpc(txt));
                    progressed = true;
                }
                Err(mpsc::error::TryRecvError::Empty) => {}
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    *out_closed = true;
                }
            }
        }
        if !*ev_closed
            && ev_reads < MAX_EV_DRAIN_PER_PASS
            && batch.len() < max_frames
            && batch_bytes < MAX_BATCH_BYTES
            && let Some(rx) = ev_rx.as_deref_mut()
        {
            while ev_reads < MAX_EV_DRAIN_PER_PASS {
                ev_reads += 1;
                match rx.try_recv() {
                    Ok(env) if !should_deliver_event(schema_version, &env.event) => continue,
                    Ok(env) if local_cid_filter.is_some_and(|cid| env.event.core_id() != cid) => {
                        continue;
                    }
                    Ok(env) => {
                        let approx = approx_event_bytes(&env.event);
                        if let Some(key) = event_coalesce_key(&env.event)
                            && let Some(prev_idx) = batch.iter().position(|f| match f {
                                OutFrame::Event(prev) => {
                                    event_coalesce_key(&prev.event) == Some(key)
                                }
                                _ => false,
                            })
                            && let OutFrame::Event(prev_env) = batch.remove(prev_idx)
                        {
                            let prev_bytes = approx_event_bytes(&prev_env.event);
                            batch_bytes = batch_bytes.saturating_sub(prev_bytes);
                        }
                        batch_bytes = batch_bytes.saturating_add(approx);
                        batch.push(OutFrame::Event(env));
                        progressed = true;
                        break;
                    }
                    Err(broadcast::error::TryRecvError::Empty) => break,
                    Err(broadcast::error::TryRecvError::Lagged(n)) => {
                        if lagged_span_name == "ws.broadcast_lagged" {
                            tracing::info_span!("ws.broadcast_lagged", lagged = n as i64)
                                .in_scope(|| {});
                        } else if lagged_span_name == "tcp.broadcast_lagged" {
                            tracing::info_span!("tcp.broadcast_lagged", lagged = n as i64)
                                .in_scope(|| {});
                        } else {
                            tracing::info_span!("unix.broadcast_lagged", lagged = n as i64)
                                .in_scope(|| {});
                        }
                        let rst =
                            Arc::new(BroadcastEnvelope::new(DomainEvent::SyncResetRequired {
                                core_id: local_cid.to_string(),
                                reason: format!("broadcast_lagged:{n}"),
                            }));
                        batch.push(OutFrame::Event(rst));
                        return;
                    }
                    Err(broadcast::error::TryRecvError::Closed) => {
                        *ev_closed = true;
                        break;
                    }
                }
            }
        }
        if !progressed {
            break;
        }
    }
}

fn encode_ws_event<'a>(codec: &dyn WireCodec, env: &'a BroadcastEnvelope) -> Cow<'a, str> {
    if codec.schema_version() == 3 {
        Cow::Borrowed(env.encode_v3_ws_text())
    } else {
        let enc_span = tracing::info_span!(
            "ws.broadcast_encode",
            event.kind = domain_event_kind(&env.event),
            schema_version = codec.schema_version() as i64,
            bytes = tracing::field::Empty
        );
        let _g = enc_span.enter();
        let val = codec.encode_event(&env.event);
        let s = serde_json::to_string(&val).unwrap_or_default();
        enc_span.record("bytes", s.len() as i64);
        Cow::Owned(s)
    }
}

fn encode_unix_event<'a>(codec: &dyn WireCodec, env: &'a BroadcastEnvelope) -> Cow<'a, str> {
    if codec.schema_version() == 3 {
        Cow::Borrowed(env.encode_v3_line())
    } else {
        let enc_span = tracing::info_span!(
            "unix.broadcast_encode",
            event.kind = domain_event_kind(&env.event),
            schema_version = codec.schema_version() as i64,
            bytes = tracing::field::Empty
        );
        let _g = enc_span.enter();
        let val = codec.encode_event(&env.event);
        let mut s = serde_json::to_string(&val).unwrap_or_default();
        s.push('\n');
        enc_span.record("bytes", s.len() as i64);
        Cow::Owned(s)
    }
}

fn domain_event_kind(ev: &DomainEvent) -> &'static str {
    match ev {
        DomainEvent::SessionUpserted { .. } => "session_upserted",
        DomainEvent::SessionRemoved { .. } => "session_removed",
        DomainEvent::StatePatch { .. } => "state_patch",
        DomainEvent::StateSnapshot { .. } => "state_snapshot",
        DomainEvent::PeerStatusChanged(_) => "peer_status",
        DomainEvent::GitPrUpdated { .. } => "git_pr_updated",
        DomainEvent::CleanupStatus { .. } => "cleanup_status",
        DomainEvent::MachinesUpdated { .. } => "machines_updated",
        DomainEvent::DocSynced { .. } => "doc_synced",
        DomainEvent::CoreDisconnected { .. } => "core_disconnected",
        DomainEvent::SyncResetRequired { .. } => "sync_reset_required",
        DomainEvent::HandoffUpdated { .. } => "handoff_updated",
    }
}

pub fn generate_hex_token() -> String {
    let mut bytes = [0u8; 32];
    rand::Rng::fill_bytes(&mut rand::rng(), &mut bytes);
    hex::encode(bytes)
}

pub async fn start_servers(hub: Arc<Hub>) -> Result<u16, String> {
    let bind_port = hub.paths.bind_port.unwrap_or(0);
    let tcp_listener = TcpListener::bind(("127.0.0.1", bind_port))
        .await
        .map_err(|e| format!("Failed to bind WebSocket on 127.0.0.1:{}: {}", bind_port, e))?;
    let actual_port = tcp_listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = generate_hex_token();
    let local_cid = hub.local_core_id().await;
    let range = server_schema_range();

    #[allow(unused_mut)]
    let mut ws_meta = json!({
        "host": "127.0.0.1",
        "port": actual_port,
        "url": format!("ws://127.0.0.1:{}/ws", actual_port),
        "token": token,
        "pid": std::process::id(),
        "version": SERVER_RELEASE_VERSION,
        "core_id": local_cid,
        "session": hub.paths.session,
        "managed_by_app": hub.is_managed_by_app(),
        "schema_range": { "min": range.min, "max": range.max },
    });
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    if hub.ui_bridge.is_enabled()
        && let Some(obj) = ws_meta.as_object_mut()
    {
        obj.insert("ui_bridge".to_string(), json!(true));
    }
    // Write ws.json + pid BEFORE binding daemon.sock so any client observing daemon.sock
    // ready can immediately read ws.json without an ENOENT race.
    write_atomic_private(
        &hub.paths.ws_json_path,
        format!(
            "{}\n",
            serde_json::to_string_pretty(&ws_meta).unwrap_or_default()
        )
        .as_bytes(),
    )
    .map_err(|e| format!("Failed to write ws.json: {}", e))?;
    let _ = write_atomic_private(
        &hub.paths.pid_path,
        format!("{}\n", std::process::id()).as_bytes(),
    );

    let mut local_listener = match LocalListener::bind(&hub.paths.daemon_sock_path) {
        Ok(l) => l,
        Err(e) => {
            let _ = std::fs::remove_file(&hub.paths.ws_json_path);
            let _ = std::fs::remove_file(&hub.paths.pid_path);
            return Err(format!(
                "Failed to bind {}: {}",
                hub.paths.daemon_sock_path.display(),
                e
            ));
        }
    };

    let hub_ws = Arc::clone(&hub);
    let expected_token = token.clone();
    let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
    tokio::spawn(async move {
        loop {
            match tcp_listener.accept().await {
                Ok((stream, _)) => {
                    let _ = stream.set_nodelay(true);
                    let h = Arc::clone(&hub_ws);
                    let tok = expected_token.clone();
                    let reg = Arc::clone(&slots);
                    tokio::spawn(async move {
                        let mut peek_buf = [0u8; 1];
                        let peek_res = tokio::time::timeout(
                            std::time::Duration::from_secs(10),
                            stream.peek(&mut peek_buf),
                        )
                        .await;
                        match peek_res {
                            Ok(Ok(0)) => {}
                            Ok(Ok(1)) if peek_buf[0] == b'{' => {
                                handle_tcp_ndjson_conn(h, stream, tok, reg).await;
                            }
                            Ok(Ok(_)) => {
                                handle_ws_conn(h, stream, tok, reg).await;
                            }
                            _ => {}
                        }
                    });
                }
                Err(e) => {
                    tracing::warn!(error = %e, "tcp listener accept error; retrying");
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
    });

    let hub_local = Arc::clone(&hub);
    tokio::spawn(async move {
        loop {
            match local_listener.accept().await {
                Ok(stream) => {
                    let h = Arc::clone(&hub_local);
                    tokio::spawn(async move {
                        handle_local_conn(h, stream).await;
                    });
                }
                Err(e) => {
                    tracing::warn!(error = %e, "local listener accept error; retrying");
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
    });

    Ok(actual_port)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

struct AppClientGuard(Option<Arc<Hub>>);

impl AppClientGuard {
    fn maybe_track(hub: &Arc<Hub>, client_kind: &str) -> Self {
        if client_kind == "herdr-app" {
            hub.on_app_client_connected();
            Self(Some(Arc::clone(hub)))
        } else {
            Self(None)
        }
    }
}

impl Drop for AppClientGuard {
    fn drop(&mut self) {
        if let Some(hub) = self.0.take() {
            hub.on_app_client_disconnected();
        }
    }
}

type NegotiatedHandshake = (
    Arc<dyn WireCodec>,
    Value,
    String,
    bool,
    String,
    bool,
    Option<String>,
);

async fn negotiate_first_frame(
    hub: &Hub,
    raw: &str,
    expected_token: Option<&str>,
    allow_peer_hello: bool,
) -> Result<NegotiatedHandshake, (Value, u16)> {
    let range = server_schema_range();
    let local_cid = hub.local_core_id().await;

    match parse_handshake_frame(raw) {
        Ok(HandshakeFrame::Hello {
            id,
            token,
            client,
            replace_slot,
            slot_id,
        }) => {
            let span = tracing::Span::current();
            span.record("client.schema", client.schema_version as i64);
            span.record("client.kind", client.kind.as_str());
            if let Some(exp) = expected_token {
                let valid = token
                    .as_deref()
                    .is_some_and(|t| ct_eq(t.as_bytes(), exp.as_bytes()));
                if !valid {
                    let err = json!({
                        "type": "hello_error",
                        "id": id,
                        "ok": false,
                        "code": "unauthorized",
                        "message": "Invalid or missing daemon authentication token",
                        "client_schema": client.schema_version,
                        "server_schema_range": { "min": range.min, "max": range.max },
                        "server_version": SERVER_RELEASE_VERSION,
                    });
                    return Err((err, 4403));
                }
            }

            if client.kind == "ui-bridge" {
                #[cfg(not(any(debug_assertions, feature = "ui-bridge")))]
                {
                    let err = json!({
                        "type": "hello_error",
                        "id": id,
                        "ok": false,
                        "code": "ui_bridge_disabled",
                        "message": "UI bridge is not compiled into release builds",
                        "client_schema": client.schema_version,
                        "server_schema_range": { "min": range.min, "max": range.max },
                        "server_version": SERVER_RELEASE_VERSION,
                    });
                    return Err((err, 4403));
                }
                #[cfg(any(debug_assertions, feature = "ui-bridge"))]
                if !hub.ui_bridge.is_enabled() {
                    let err = json!({
                        "type": "hello_error",
                        "id": id,
                        "ok": false,
                        "code": "ui_bridge_disabled",
                        "message": "UI bridge is disabled; restart daemon with --ui-bridge or HERDR_KEEP_UI_BRIDGE=1",
                        "client_schema": client.schema_version,
                        "server_schema_range": { "min": range.min, "max": range.max },
                        "server_version": SERVER_RELEASE_VERSION,
                    });
                    return Err((err, 4403));
                }
            }

            match negotiate_client(client.schema_version, range) {
                Ok(ver) => {
                    let codec = codec_for(ver).ok_or_else(|| {
                        (
                            json!({
                                "type": "hello_error",
                                "id": id,
                                "ok": false,
                                "code": "internal_error",
                                "message": "Missing codec for negotiated version",
                            }),
                            4500,
                        )
                    })?;
                    #[allow(unused_mut)]
                    let mut caps = CAPABILITIES.to_vec();
                    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
                    if hub.ui_bridge.is_enabled() {
                        caps.push("ui-bridge");
                    }
                    let welcome = json!({
                        "type": "welcome",
                        "id": id,
                        "ok": true,
                        "negotiated_schema": ver,
                        "server_schema_range": { "min": range.min, "max": range.max },
                        "server_version": SERVER_RELEASE_VERSION,
                        "local_core_id": local_cid,
                        "session": hub.paths.session,
                        "managed_by_app": hub.is_managed_by_app(),
                        "capabilities": caps,
                    });
                    Ok((
                        codec,
                        welcome,
                        client.kind,
                        client.subscribe_events,
                        local_cid,
                        replace_slot,
                        slot_id,
                    ))
                }
                Err(ne) => {
                    let err = json!({
                        "type": "hello_error",
                        "id": id,
                        "ok": false,
                        "code": ne.code(),
                        "message": ne.to_string(),
                        "client_schema": client.schema_version,
                        "server_schema_range": { "min": range.min, "max": range.max },
                        "server_version": SERVER_RELEASE_VERSION,
                    });
                    Err((err, ne.ws_close_code()))
                }
            }
        }
        Ok(HandshakeFrame::PeerHello {
            id,
            peer_core_id: _,
            peer_version: _,
            schema_range,
        }) if allow_peer_hello => {
            tracing::Span::current().record("client.kind", "peer");
            tracing::Span::current().record("client.schema", schema_range.max as i64);
            match negotiate_peer(range, schema_range) {
                Ok(ver) => {
                    let codec = codec_for(ver).ok_or_else(|| {
                        (
                            json!({
                                "type": "peer_welcome",
                                "id": id,
                                "ok": false,
                                "error": { "code": "internal_error", "message": "Missing codec" },
                            }),
                            4500,
                        )
                    })?;
                    let welcome = json!({
                        "type": "peer_welcome",
                        "id": id,
                        "ok": true,
                        "negotiated_schema": ver,
                        "local_core_id": local_cid,
                        "local_version": SERVER_RELEASE_VERSION,
                        "schema_range": { "min": range.min, "max": range.max },
                        "os": crate::workers::handoff::agents::current_os_name(),
                        "arch": crate::workers::handoff::agents::current_arch_name(),
                        "installed_agents": crate::workers::handoff::agents::probe_installed_agents_fast(),
                        "keeps_running_after_logout": crate::workers::handoff::check_keeps_running_after_logout(),
                        "gh_authenticated": crate::workers::handoff::agents::check_gh_authenticated_fast(),
                        "capabilities": CAPABILITIES,
                    });
                    Ok((
                        codec,
                        welcome,
                        "peer".to_string(),
                        true,
                        local_cid,
                        false,
                        None,
                    ))
                }
                Err(ne) => {
                    let err = json!({
                        "type": "peer_welcome",
                        "id": id,
                        "ok": false,
                        "local_core_id": local_cid,
                        "local_version": SERVER_RELEASE_VERSION,
                        "schema_range": { "min": range.min, "max": range.max },
                        "error": { "code": ne.code(), "message": ne.to_string() },
                    });
                    Err((err, ne.ws_close_code()))
                }
            }
        }
        Ok(HandshakeFrame::PeerHello { id, .. }) => {
            let err = json!({
                "type": "hello_error",
                "id": id,
                "ok": false,
                "code": "handshake_required",
                "message": "WebSocket clients must send hello first",
                "server_schema_range": { "min": range.min, "max": range.max },
                "server_version": SERVER_RELEASE_VERSION,
            });
            Err((err, 4408))
        }
        Err((id, code, message)) => {
            let err = json!({
                "type": "hello_error",
                "id": id.unwrap_or_else(|| "0".to_string()),
                "ok": false,
                "code": code,
                "message": message,
                "server_schema_range": { "min": range.min, "max": range.max },
                "server_version": SERVER_RELEASE_VERSION,
            });
            Err((err, 4408))
        }
    }
}

enum DecodedFrame {
    Ready {
        id: String,
        method: String,
        req: Box<DomainRequest>,
    },
    ErrReply {
        method: String,
        reply: String,
    },
}

fn decode_request_text(codec: &dyn WireCodec, raw: &str) -> DecodedFrame {
    let parsed: Value = match serde_json::from_str(raw.trim()) {
        Ok(v) => v,
        Err(e) => {
            let v =
                codec.encode_error("0", "invalid_params", &format!("Invalid JSON: {}", e), None);
            return DecodedFrame::ErrReply {
                method: String::new(),
                reply: serde_json::to_string(&v).unwrap_or_default(),
            };
        }
    };
    let id = parsed
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("0")
        .to_string();
    let method = parsed
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let params = parsed.get("params").cloned().unwrap_or_else(|| json!({}));

    match codec.decode_request(&method, params) {
        Ok(req) => DecodedFrame::Ready {
            id,
            method,
            req: Box::new(req),
        },
        Err(e) => {
            let code = match e {
                crate::protocol::ProtocolError::UnknownMethod(_) => "unknown_method",
                crate::protocol::ProtocolError::InvalidParams(_) => "invalid_params",
            };
            let v = codec.encode_error(&id, code, &e.to_string(), None);
            DecodedFrame::ErrReply {
                method,
                reply: serde_json::to_string(&v).unwrap_or_default(),
            }
        }
    }
}

async fn execute_decoded_request(
    hub: &Arc<Hub>,
    codec: &dyn WireCodec,
    id: &str,
    req: DomainRequest,
    ctx: &ConnContext,
) -> String {
    match hub.handle_local_request_with_ctx(codec, req, ctx).await {
        Ok(RpcResult::Json(res)) => {
            let val = codec.encode_response(id, res);
            serde_json::to_string(&val).unwrap_or_default()
        }
        Ok(RpcResult::Raw(raw)) => {
            if let Some(encoded) = codec.encode_response_raw(id, &raw) {
                encoded
            } else {
                let res_val: Value = serde_json::from_str(raw.get()).unwrap_or(Value::Null);
                let val = codec.encode_response(id, res_val);
                serde_json::to_string(&val).unwrap_or_default()
            }
        }
        Err(e) => {
            let val = codec.encode_error(id, &e.code, &e.message, e.details);
            serde_json::to_string(&val).unwrap_or_default()
        }
    }
}

struct ConnRequestDispatcher {
    hub: Arc<Hub>,
    codec: Arc<dyn WireCodec>,
    out_tx: mpsc::Sender<String>,
    inflight: Arc<tokio::sync::Semaphore>,
    scopes: HashMap<String, mpsc::Sender<(String, DomainRequest, tracing::Span)>>,
    ctx: ConnContext,
}

impl ConnRequestDispatcher {
    fn new(
        hub: Arc<Hub>,
        codec: Arc<dyn WireCodec>,
        out_tx: mpsc::Sender<String>,
        ctx: ConnContext,
    ) -> Self {
        Self {
            hub,
            codec,
            out_tx,
            inflight: Arc::new(tokio::sync::Semaphore::new(32)),
            scopes: HashMap::new(),
            ctx,
        }
    }

    fn spawn_scope_worker(&self) -> mpsc::Sender<(String, DomainRequest, tracing::Span)> {
        let (scope_tx, mut scope_rx) =
            mpsc::channel::<(String, DomainRequest, tracing::Span)>(1024);
        let h = Arc::clone(&self.hub);
        let c = Arc::clone(&self.codec);
        let out = self.out_tx.clone();
        let sem = Arc::clone(&self.inflight);
        let ctx = self.ctx.clone();
        tokio::spawn(async move {
            while let Ok(Some((item_id, item_req, item_span))) =
                tokio::time::timeout(std::time::Duration::from_secs(30), scope_rx.recv()).await
            {
                if out.is_closed() {
                    break;
                }
                let Ok(_permit) = Arc::clone(&sem).acquire_owned().await else {
                    break;
                };
                if out.is_closed() {
                    break;
                }
                let resp_str = async {
                    let s = execute_decoded_request(&h, c.as_ref(), &item_id, item_req, &ctx).await;
                    tracing::Span::current().record("res.bytes", s.len() as i64);
                    s
                }
                .instrument(item_span)
                .await;
                if out.send(resp_str).await.is_err() {
                    break;
                }
            }
        });
        scope_tx
    }

    fn dispatch(&mut self, raw: &str, transport_span_name: &'static str) {
        let req_len = raw.len() as i64;
        let req_span = if transport_span_name == "ws.request" {
            tracing::info_span!(
                "ws.request",
                rpc.method = tracing::field::Empty,
                req.bytes = req_len,
                res.bytes = tracing::field::Empty
            )
        } else if transport_span_name == "tcp.request" {
            tracing::info_span!(
                "tcp.request",
                rpc.method = tracing::field::Empty,
                req.bytes = req_len,
                res.bytes = tracing::field::Empty
            )
        } else {
            tracing::info_span!(
                "unix.request",
                rpc.method = tracing::field::Empty,
                req.bytes = req_len,
                res.bytes = tracing::field::Empty
            )
        };
        match decode_request_text(self.codec.as_ref(), raw) {
            DecodedFrame::ErrReply { method, reply } => {
                if !method.is_empty() {
                    req_span.record("rpc.method", method.as_str());
                }
                req_span.record("res.bytes", reply.len() as i64);
                let _ = self.out_tx.try_send(reply);
            }
            DecodedFrame::Ready { id, method, req } => {
                req_span.record("rpc.method", method.as_str());
                if let Some(scope) = req.mutation_scope() {
                    let mut item = Some((id, *req, req_span));
                    if let Some(tx) = self.scopes.get(&scope) {
                        match tx.try_send(item.take().unwrap()) {
                            Ok(()) => return,
                            Err(mpsc::error::TrySendError::Full((item_id, _, _))) => {
                                let err = self.codec.encode_error(
                                    &item_id,
                                    "overloaded",
                                    "Too many queued requests for scope",
                                    None,
                                );
                                let _ = self
                                    .out_tx
                                    .try_send(serde_json::to_string(&err).unwrap_or_default());
                                return;
                            }
                            Err(mpsc::error::TrySendError::Closed(returned)) => {
                                item = Some(returned);
                            }
                        }
                    }
                    self.scopes.retain(|_, tx| !tx.is_closed());
                    let scope_tx = self.spawn_scope_worker();
                    if let Some(pending_item) = item {
                        let _ = scope_tx.try_send(pending_item);
                    }
                    self.scopes.insert(scope, scope_tx);
                } else {
                    let h = Arc::clone(&self.hub);
                    let c = Arc::clone(&self.codec);
                    let out = self.out_tx.clone();
                    let sem = Arc::clone(&self.inflight);
                    let ctx = self.ctx.clone();
                    tokio::spawn(
                        async move {
                            if out.is_closed() {
                                return;
                            }
                            let Ok(_permit) = sem.acquire_owned().await else {
                                return;
                            };
                            if out.is_closed() {
                                return;
                            }
                            let s = execute_decoded_request(&h, c.as_ref(), &id, *req, &ctx).await;
                            tracing::Span::current().record("res.bytes", s.len() as i64);
                            let _ = out.send(s).await;
                        }
                        .instrument(req_span),
                    );
                }
            }
        }
    }
}

#[cfg(any(debug_assertions, feature = "ui-bridge"))]
fn handle_ui_bridge_incoming_frame(
    hub: &Arc<Hub>,
    raw: &str,
    out_tx: &mpsc::Sender<String>,
    guard: &mut Option<crate::ui_bridge::UiBridgeGuard>,
    evict_rx: &mut Option<watch::Receiver<bool>>,
) {
    let Ok(val) = serde_json::from_str::<Value>(raw.trim()) else {
        return;
    };
    let Some(kind) = val.get("type").and_then(|v| v.as_str()) else {
        return;
    };
    match kind {
        "ui_register" => {
            if let Ok(info) = serde_json::from_value::<crate::ui_bridge::UiBridgePeerInfo>(val) {
                let (new_guard, new_evict_rx) = hub.ui_bridge.register_peer(info, out_tx.clone());
                *guard = Some(new_guard);
                *evict_rx = Some(new_evict_rx);
            }
        }
        "ui_state" => {
            if let Some(g) = guard.as_ref() {
                g.update_state(&val);
            }
        }
        "ui_res" => {
            if let Some(req_id) = val.get("id").and_then(|v| v.as_str()) {
                let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                let result = val.get("result").cloned();
                let error = val.get("error").cloned();
                hub.ui_bridge.complete_reply(req_id, ok, result, error);
            }
        }
        "ui_event" => {
            let inst = val
                .get("instanceId")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .or_else(|| guard.as_ref().map(|g| g.instance_id().to_string()));
            if let (Some(instance_id), Some(ev_kind)) =
                (inst, val.get("kind").and_then(|v| v.as_str()))
            {
                let data = val.get("data").cloned().unwrap_or(Value::Null);
                hub.ui_bridge
                    .record_client_event(&instance_id, ev_kind, data);
            }
        }
        "hb" => {
            let _ = out_tx.try_send("{\"type\":\"hb_ack\"}".to_string());
        }
        _ => {}
    }
}

#[cfg(any(debug_assertions, feature = "ui-bridge"))]
async fn handle_ui_bridge_tcp_conn(
    hub: Arc<Hub>,
    mut reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
    write_half: tokio::net::tcp::OwnedWriteHalf,
) {
    let mut writer = BufWriter::with_capacity(8 * 1024, write_half);
    let (out_tx, mut out_rx) = mpsc::channel::<String>(32);
    let mut guard: Option<crate::ui_bridge::UiBridgeGuard> = None;
    let mut evict_rx: Option<watch::Receiver<bool>> = None;

    loop {
        if evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
            break;
        }
        tokio::select! {
            biased;
            evict_res = async {
                match evict_rx.as_mut() {
                    Some(rx) => rx.changed().await,
                    None => std::future::pending().await,
                }
            } => {
                if evict_res.is_ok() && evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
                    break;
                }
            }
            maybe_out = out_rx.recv() => {
                let Some(line) = maybe_out else {
                    break;
                };
                let ok = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    writer.write_all(line.as_bytes()).await?;
                    writer.write_all(b"\n").await?;
                    writer.flush().await
                })
                .await
                .is_ok_and(|r| r.is_ok());
                if !ok {
                    break;
                }
            }
            read_res = read_bounded_line(&mut reader, MAX_NDJSON_LINE_BYTES) => {
                match read_res {
                    Ok(Some(line)) => {
                        handle_ui_bridge_incoming_frame(&hub, &line, &out_tx, &mut guard, &mut evict_rx);
                    }
                    _ => break,
                }
            }
        }
    }
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), writer.shutdown()).await;
}

#[cfg(any(debug_assertions, feature = "ui-bridge"))]
async fn handle_ui_bridge_ws_conn(
    hub: Arc<Hub>,
    mut ws_tx: futures_util::stream::SplitSink<
        tokio_tungstenite::WebSocketStream<TcpStream>,
        Message,
    >,
    mut ws_rx: futures_util::stream::SplitStream<tokio_tungstenite::WebSocketStream<TcpStream>>,
) {
    let (out_tx, mut out_rx) = mpsc::channel::<String>(32);
    let mut guard: Option<crate::ui_bridge::UiBridgeGuard> = None;
    let mut evict_rx: Option<watch::Receiver<bool>> = None;

    loop {
        if evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
            break;
        }
        tokio::select! {
            biased;
            evict_res = async {
                match evict_rx.as_mut() {
                    Some(rx) => rx.changed().await,
                    None => std::future::pending().await,
                }
            } => {
                if evict_res.is_ok() && evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
                    break;
                }
            }
            maybe_out = out_rx.recv() => {
                let Some(line) = maybe_out else {
                    break;
                };
                let ok = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    ws_tx.send(Message::Text(line.into())),
                )
                .await
                .is_ok_and(|r| r.is_ok());
                if !ok {
                    break;
                }
            }
            msg_res = ws_rx.next() => {
                match msg_res {
                    Some(Ok(Message::Text(txt))) => {
                        handle_ui_bridge_incoming_frame(&hub, txt.as_str(), &out_tx, &mut guard, &mut evict_rx);
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws_tx.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), ws_tx.close()).await;
}

async fn handle_tcp_ndjson_conn(
    hub: Arc<Hub>,
    stream: TcpStream,
    expected_token: String,
    slots: SlotRegistry,
) {
    let (read_half, write_half) = stream.into_split();
    let mut reader = BufReader::with_capacity(64 * 1024, read_half);
    let mut writer = BufWriter::with_capacity(64 * 1024, write_half);

    let first_line = match tokio::time::timeout(
        std::time::Duration::from_secs(10),
        read_bounded_line(&mut reader, MAX_NDJSON_LINE_BYTES),
    )
    .await
    {
        Ok(Ok(Some(line))) => line,
        _ => {
            let range = server_schema_range();
            let err = json!({
                "type": "hello_error",
                "id": "0",
                "ok": false,
                "code": "handshake_required",
                "message": "First TCP NDJSON line must be a hello handshake within 10s",
                "server_schema_range": { "min": range.min, "max": range.max },
                "server_version": SERVER_RELEASE_VERSION,
            });
            let mut msg = serde_json::to_string(&err).unwrap_or_default();
            msg.push('\n');
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                writer.write_all(msg.as_bytes()).await?;
                writer.flush().await
            })
            .await;
            return;
        }
    };

    let hs_span = tracing::info_span!(
        "tcp.handshake",
        transport = "tcp_ndjson",
        client.schema = tracing::field::Empty,
        client.kind = tracing::field::Empty
    );
    let (codec, client_kind, subscribe_events, local_cid, _app_guard, _slot_guard, mut evict_rx) =
        match negotiate_first_frame(&hub, first_line.trim(), Some(&expected_token), false)
            .instrument(hs_span)
            .await
        {
            Ok((
                codec,
                welcome,
                client_kind,
                subscribe_events,
                local_cid,
                replace_slot,
                slot_id,
            )) => {
                let app_guard = AppClientGuard::maybe_track(&hub, &client_kind);
                let (slot_guard, evict_rx) = register_slot_if_requested(
                    &slots,
                    replace_slot,
                    slot_id.as_deref(),
                    subscribe_events,
                    &client_kind,
                );
                let mut msg = serde_json::to_string(&welcome).unwrap_or_default();
                msg.push('\n');
                let write_ok = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    writer.write_all(msg.as_bytes()).await?;
                    writer.flush().await
                })
                .await
                .is_ok_and(|r| r.is_ok());
                if !write_ok {
                    return;
                }
                (
                    codec,
                    client_kind,
                    subscribe_events,
                    local_cid,
                    app_guard,
                    slot_guard,
                    evict_rx,
                )
            }
            Err((err_json, _)) => {
                let mut msg = serde_json::to_string(&err_json).unwrap_or_default();
                msg.push('\n');
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    writer.write_all(msg.as_bytes()).await?;
                    writer.flush().await
                })
                .await;
                return;
            }
        };

    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    if client_kind == "ui-bridge" {
        handle_ui_bridge_tcp_conn(hub, reader, writer.into_inner()).await;
        return;
    }

    let (out_tx, mut out_rx) = mpsc::channel::<String>(1024);
    let mut ev_rx = subscribe_events.then(|| hub.events.subscribe());
    let codec_ev = Arc::clone(&codec);
    let cid_ev = local_cid.clone();
    let peer_cid_filter = (client_kind == "peer").then(|| cid_ev.clone());
    let mut writer_evict_rx = evict_rx.clone();
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let mut writer_shutdown_rx = shutdown_rx.clone();
    let writer_shutdown_tx = shutdown_tx.clone();
    let writer_kind = client_kind.clone();

    let mut writer_task = tokio::spawn(async move {
        let mut batch: Vec<OutFrame> = Vec::with_capacity(LOCAL_MAX_BATCH_FRAMES);
        let mut out_closed = false;
        let mut ev_closed = ev_rx.is_none();
        let schema_version = codec_ev.schema_version();
        let hb_dur = std::time::Duration::from_secs(TCP_NDJSON_HEARTBEAT_SECS);
        let mut hb_interval = tokio::time::interval(hb_dur);
        hb_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        hb_interval.tick().await;
        let mut last_write = tokio::time::Instant::now();
        let mut close_reason = "channels_closed";

        loop {
            batch.clear();
            let mut initial_bytes = 0usize;
            if out_closed && ev_closed {
                break;
            }
            if *writer_shutdown_rx.borrow() {
                close_reason = "shutdown";
                break;
            }
            if writer_evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
                close_reason = "evicted";
                break;
            }
            if last_write.elapsed() >= hb_dur {
                let hb_ok = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                    writer.write_all(b"{\"type\":\"hb\"}\n").await?;
                    writer.flush().await
                })
                .await
                .is_ok_and(|r| r.is_ok());
                if !hb_ok {
                    close_reason = "hb_write_failed";
                    break;
                }
                last_write = tokio::time::Instant::now();
                hb_interval.reset();
            }
            tokio::select! {
                evict_res = async {
                    match writer_evict_rx.as_mut() {
                        Some(rx) => rx.changed().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match evict_res {
                        Ok(()) if writer_evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) => {
                            close_reason = "evicted";
                            break;
                        }
                        Ok(()) => {}
                        Err(_) => {
                            writer_evict_rx = None;
                        }
                    }
                }
                sd_res = writer_shutdown_rx.changed() => {
                    match sd_res {
                        Ok(()) if *writer_shutdown_rx.borrow() => {
                            close_reason = "shutdown";
                            break;
                        }
                        Ok(()) => {}
                        Err(_) => {
                            close_reason = "shutdown";
                            break;
                        }
                    }
                }
                _ = hb_interval.tick() => {
                    let hb_ok = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                        writer.write_all(b"{\"type\":\"hb\"}\n").await?;
                        writer.flush().await
                    })
                    .await
                    .is_ok_and(|r| r.is_ok());
                    if !hb_ok {
                        close_reason = "hb_write_failed";
                        break;
                    }
                    last_write = tokio::time::Instant::now();
                    continue;
                }
                res = out_rx.recv(), if !out_closed => {
                    match res {
                        Some(txt) => {
                            initial_bytes = txt.len().saturating_add(1);
                            batch.push(OutFrame::Rpc(txt));
                        }
                        None => {
                            out_closed = true;
                        }
                    }
                }
                ev_res = async {
                    match ev_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                }, if !ev_closed => {
                    match ev_res {
                        Ok(env) => {
                            if !should_deliver_event(schema_version, &env.event) {
                                continue;
                            }
                            if peer_cid_filter
                                .as_deref()
                                .is_some_and(|cid| env.event.core_id() != cid)
                            {
                                continue;
                            }
                            initial_bytes = approx_event_bytes(&env.event);
                            batch.push(OutFrame::Event(env));
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            tracing::info_span!("tcp.broadcast_lagged", lagged = n as i64).in_scope(|| {});
                            let rst = Arc::new(BroadcastEnvelope::new(
                                DomainEvent::SyncResetRequired {
                                    core_id: cid_ev.clone(),
                                    reason: format!("broadcast_lagged:{n}"),
                                },
                            ));
                            initial_bytes = approx_event_bytes(&rst.event);
                            batch.push(OutFrame::Event(rst));
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            ev_closed = true;
                        }
                    }
                }
                else => break,
            }

            if !batch.is_empty() {
                let batch_has_rpc = batch.iter().any(|f| matches!(f, OutFrame::Rpc(_)));
                fill_coalesced_batch(
                    &mut batch,
                    initial_bytes,
                    &mut out_rx,
                    if batch_has_rpc { None } else { ev_rx.as_mut() },
                    &mut out_closed,
                    &mut ev_closed,
                    schema_version,
                    "tcp.broadcast_lagged",
                    &cid_ev,
                    peer_cid_filter.as_deref(),
                    LOCAL_MAX_BATCH_FRAMES,
                );

                let frames = batch.len() as i64;
                let events_count = batch
                    .iter()
                    .filter(|f| matches!(f, OutFrame::Event(_)))
                    .count() as i64;

                let write_ok = if events_count > 0 {
                    let send_span = tracing::info_span!(
                        "tcp.broadcast_send",
                        bytes = tracing::field::Empty,
                        frames = frames,
                        events = events_count
                    );
                    tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        async {
                            let mut total_bytes = 0usize;
                            for frame in batch.drain(..) {
                                match frame {
                                    OutFrame::Rpc(txt) => {
                                        total_bytes = total_bytes.saturating_add(txt.len() + 1);
                                        writer.write_all(txt.as_bytes()).await?;
                                        writer.write_all(b"\n").await?;
                                    }
                                    OutFrame::Event(env) => {
                                        let encoded = encode_unix_event(codec_ev.as_ref(), &env);
                                        total_bytes = total_bytes.saturating_add(encoded.len());
                                        writer.write_all(encoded.as_bytes()).await?;
                                    }
                                }
                            }
                            writer.flush().await?;
                            tracing::Span::current().record("bytes", total_bytes as i64);
                            std::io::Result::Ok(())
                        }
                        .instrument(send_span),
                    )
                    .await
                    .is_ok_and(|r| r.is_ok())
                } else {
                    tokio::time::timeout(std::time::Duration::from_secs(10), async {
                        for frame in batch.drain(..) {
                            if let OutFrame::Rpc(txt) = frame {
                                writer.write_all(txt.as_bytes()).await?;
                                writer.write_all(b"\n").await?;
                            }
                        }
                        writer.flush().await?;
                        std::io::Result::Ok(())
                    })
                    .await
                    .is_ok_and(|r| r.is_ok())
                };
                if !write_ok {
                    close_reason = "write_timeout_or_error";
                    break;
                }
                last_write = tokio::time::Instant::now();
                hb_interval.reset();
            }
            if out_closed && ev_closed {
                break;
            }
        }
        tracing::debug!(client = %writer_kind, reason = close_reason, "tcp ndjson writer closed");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), writer.shutdown()).await;
        let _ = writer_shutdown_tx.send(true);
    });

    let mut dispatcher = ConnRequestDispatcher::new(
        Arc::clone(&hub),
        Arc::clone(&codec),
        out_tx,
        ConnContext {
            conn_id: NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed),
            client_kind: client_kind.clone(),
            is_peer: client_kind == "peer",
            is_local_socket: false,
        },
    );
    let mut local_cid_rx =
        (client_kind == "herdr-app" && subscribe_events).then(|| hub.subscribe_local_core_id());
    let read_close_reason;
    loop {
        if *shutdown_rx.borrow() {
            read_close_reason = "shutdown";
            break;
        }
        if evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
            read_close_reason = "evicted";
            break;
        }
        tokio::select! {
            biased;
            evict_res = async {
                match evict_rx.as_mut() {
                    Some(rx) => rx.changed().await,
                    None => std::future::pending().await,
                }
            } => {
                match evict_res {
                    Ok(()) if evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) => {
                        read_close_reason = "evicted";
                        break;
                    }
                    Ok(()) => {}
                    Err(_) => {
                        evict_rx = None;
                    }
                }
            }
            _ = local_core_replaced(&mut local_cid_rx, &local_cid) => {
                read_close_reason = "local_core_replaced";
                break;
            }
            sd_res = shutdown_rx.changed() => {
                match sd_res {
                    Ok(()) if *shutdown_rx.borrow() => {
                        read_close_reason = "writer_closed";
                        break;
                    }
                    Ok(()) => {}
                    Err(_) => {
                        read_close_reason = "writer_closed";
                        break;
                    }
                }
            }
            res = read_bounded_line(&mut reader, MAX_NDJSON_LINE_BYTES) => {
                match res {
                    Ok(Some(line)) => {
                        let tr = line.trim();
                        if tr.is_empty() {
                            continue;
                        }
                        if tr.contains("\"hb\"")
                            && serde_json::from_str::<Value>(tr).is_ok_and(|v| {
                                v.get("type").and_then(|t| t.as_str()) == Some("hb")
                            })
                        {
                            continue;
                        }
                        dispatcher.dispatch(tr, "tcp.request");
                    }
                    Ok(None) => {
                        read_close_reason = "eof";
                        break;
                    }
                    Err(_) => {
                        read_close_reason = "read_error";
                        break;
                    }
                }
            }
        }
    }
    tracing::debug!(client = %client_kind, reason = read_close_reason, "tcp ndjson reader closed");
    let _ = shutdown_tx.send(true);
    drop(dispatcher);

    if tokio::time::timeout(std::time::Duration::from_secs(2), &mut writer_task)
        .await
        .is_err()
    {
        writer_task.abort();
    }
}

async fn handle_ws_conn(
    hub: Arc<Hub>,
    stream: TcpStream,
    expected_token: String,
    slots: SlotRegistry,
) {
    let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
        return;
    };
    let (mut ws_tx, mut ws_rx) = ws.split();

    // Frame 1 MUST be version-first hello
    let first_raw =
        match tokio::time::timeout(std::time::Duration::from_secs(10), ws_rx.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => txt,
            _ => {
                let range = server_schema_range();
                let err = json!({
                    "type": "hello_error",
                    "id": "0",
                    "ok": false,
                    "code": "handshake_required",
                    "message": "First WebSocket frame must be a text hello handshake within 10s",
                    "server_schema_range": { "min": range.min, "max": range.max },
                    "server_version": SERVER_RELEASE_VERSION,
                });
                let _ = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                    let _ = ws_tx
                        .send(Message::Text(
                            serde_json::to_string(&err).unwrap_or_default().into(),
                        ))
                        .await;
                    let _ = ws_tx
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Library(4408),
                            reason: "handshake_required".into(),
                        })))
                        .await;
                    let _ = ws_tx.close().await;
                })
                .await;
                return;
            }
        };

    let hs_span = tracing::info_span!(
        "ws.handshake",
        transport = "ws",
        client.schema = tracing::field::Empty,
        client.kind = tracing::field::Empty
    );
    let (codec, client_kind, subscribe_events, local_cid, _app_guard, _slot_guard, mut evict_rx) =
        match negotiate_first_frame(&hub, &first_raw, Some(&expected_token), false)
            .instrument(hs_span)
            .await
        {
            Ok((
                codec,
                welcome,
                client_kind,
                subscribe_events,
                local_cid,
                replace_slot,
                slot_id,
            )) => {
                let app_guard = AppClientGuard::maybe_track(&hub, &client_kind);
                let (slot_guard, evict_rx) = register_slot_if_requested(
                    &slots,
                    replace_slot,
                    slot_id.as_deref(),
                    subscribe_events,
                    &client_kind,
                );
                let send_ok = tokio::time::timeout(
                    std::time::Duration::from_secs(10),
                    ws_tx.send(Message::Text(
                        serde_json::to_string(&welcome).unwrap_or_default().into(),
                    )),
                )
                .await
                .is_ok_and(|r| r.is_ok());
                if !send_ok {
                    return;
                }
                (
                    codec,
                    client_kind,
                    subscribe_events,
                    local_cid,
                    app_guard,
                    slot_guard,
                    evict_rx,
                )
            }
            Err((err_json, close_code)) => {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                    let _ = ws_tx
                        .send(Message::Text(
                            serde_json::to_string(&err_json).unwrap_or_default().into(),
                        ))
                        .await;
                    let _ = ws_tx
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Library(close_code),
                            reason: err_json
                                .get("code")
                                .and_then(|v| v.as_str())
                                .unwrap_or("handshake_failed")
                                .to_string()
                                .into(),
                        })))
                        .await;
                    let _ = ws_tx.close().await;
                })
                .await;
                return;
            }
        };

    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    if client_kind == "ui-bridge" {
        handle_ui_bridge_ws_conn(hub, ws_tx, ws_rx).await;
        return;
    }

    let (out_tx, mut out_rx) = mpsc::channel::<String>(1024);
    let (pong_tx, mut pong_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let mut ev_rx = subscribe_events.then(|| hub.events.subscribe());
    let codec_ev = Arc::clone(&codec);
    let cid_ev = local_cid.clone();
    let mut writer_evict_rx = evict_rx.clone();
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let mut writer_shutdown_rx = shutdown_rx.clone();
    let writer_shutdown_tx = shutdown_tx.clone();

    let mut writer_task = tokio::spawn(async move {
        let mut batch: Vec<OutFrame> = Vec::with_capacity(WS_MAX_BATCH_FRAMES);
        let mut staged_events: std::collections::VecDeque<Arc<BroadcastEnvelope>> =
            std::collections::VecDeque::new();
        let mut out_closed = false;
        let mut ev_closed = ev_rx.is_none();
        let mut pong_closed = false;
        let schema_version = codec_ev.schema_version();
        let mut ws_sent_at: std::collections::VecDeque<tokio::time::Instant> =
            std::collections::VecDeque::with_capacity(WS_MAX_BATCH_FRAMES);
        let mut force_staged_event_first = false;
        let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(15));
        ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ping_interval.tick().await;

        loop {
            batch.clear();
            let mut initial_bytes = 0usize;
            if out_closed && ev_closed && staged_events.is_empty() {
                break;
            }
            if *writer_shutdown_rx.borrow()
                || writer_evict_rx.as_ref().is_some_and(|rx| *rx.borrow())
            {
                break;
            }
            let now = tokio::time::Instant::now();
            while ws_sent_at
                .front()
                .is_some_and(|&t| now.saturating_duration_since(t) >= WS_INTER_BATCH_PACE)
            {
                ws_sent_at.pop_front();
            }
            let pace_enforced = !ev_closed || !staged_events.is_empty();
            let remaining_budget = if pace_enforced {
                WS_MAX_BATCH_FRAMES.saturating_sub(ws_sent_at.len())
            } else {
                WS_MAX_BATCH_FRAMES
            };
            let ws_pace_until = if pace_enforced && remaining_budget == 0 {
                ws_sent_at.front().map(|&t| t + WS_INTER_BATCH_PACE)
            } else {
                None
            };
            let pace_active = ws_pace_until.is_some();

            if !pace_active && remaining_budget > 0 {
                drain_ev_rx_into_staged(
                    &mut ev_rx,
                    &mut ev_closed,
                    &mut staged_events,
                    schema_version,
                    &cid_ev,
                );
                if force_staged_event_first && !staged_events.is_empty() {
                    if let Some(env) = staged_events.pop_front() {
                        initial_bytes =
                            initial_bytes.saturating_add(approx_event_bytes(&env.event));
                        batch.push(OutFrame::Event(env));
                    }
                    force_staged_event_first = false;
                }
                let has_event_in_batch = !batch.is_empty();
                let rpc_limit = if staged_events.is_empty() || has_event_in_batch {
                    remaining_budget
                } else if remaining_budget > 1 {
                    remaining_budget - 1
                } else {
                    1
                };
                while !out_closed && batch.len() < rpc_limit && initial_bytes < MAX_BATCH_BYTES {
                    match out_rx.try_recv() {
                        Ok(txt) => {
                            initial_bytes = initial_bytes.saturating_add(txt.len());
                            batch.push(OutFrame::Rpc(txt));
                        }
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => {
                            out_closed = true;
                        }
                    }
                }
                while !staged_events.is_empty()
                    && batch.len() < remaining_budget
                    && initial_bytes < MAX_BATCH_BYTES
                {
                    let Some(env) = staged_events.pop_front() else {
                        break;
                    };
                    initial_bytes = initial_bytes.saturating_add(approx_event_bytes(&env.event));
                    batch.push(OutFrame::Event(env));
                }
            }

            if batch.is_empty() {
                tokio::select! {
                    biased;
                    evict_res = async {
                        match writer_evict_rx.as_mut() {
                            Some(rx) => rx.changed().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        match evict_res {
                            Ok(()) if writer_evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) => break,
                            Ok(()) => {}
                            Err(_) => {
                                writer_evict_rx = None;
                            }
                        }
                    }
                    sd_res = writer_shutdown_rx.changed() => {
                        match sd_res {
                            Ok(()) if *writer_shutdown_rx.borrow() => break,
                            Ok(()) => {}
                            Err(_) => break,
                        }
                    }
                    pong_res = pong_rx.recv(), if !pong_closed => {
                        match pong_res {
                            Some(payload) => {
                                let ok = tokio::time::timeout(
                                    std::time::Duration::from_secs(10),
                                    async {
                                        ws_tx.send(Message::Pong(payload.into())).await?;
                                        ws_tx.flush().await
                                    },
                                )
                                .await
                                .is_ok_and(|r| r.is_ok());
                                if !ok {
                                    break;
                                }
                                ping_interval.reset();
                                continue;
                            }
                            None => {
                                pong_closed = true;
                            }
                        }
                    }
                    res = out_rx.recv(), if !out_closed && !pace_active => {
                        match res {
                            Some(txt) => {
                                initial_bytes = txt.len();
                                batch.push(OutFrame::Rpc(txt));
                            }
                            None => {
                                out_closed = true;
                            }
                        }
                    }
                    _ = async {
                        match ws_pace_until {
                            Some(deadline) => tokio::time::sleep_until(deadline).await,
                            None => std::future::pending().await,
                        }
                    }, if pace_active => {
                        continue;
                    }
                    ev_res = async {
                        match ev_rx.as_mut() {
                            Some(rx) => rx.recv().await,
                            None => std::future::pending().await,
                        }
                    }, if !ev_closed => {
                        match ev_res {
                            Ok(env) => {
                                if !should_deliver_event(schema_version, &env.event) {
                                    continue;
                                }
                                if pace_active {
                                    push_coalesced_staged(&mut staged_events, env, &cid_ev);
                                    continue;
                                }
                                initial_bytes = approx_event_bytes(&env.event);
                                batch.push(OutFrame::Event(env));
                            }
                            Err(broadcast::error::RecvError::Lagged(n)) => {
                                tracing::info_span!("ws.broadcast_lagged", lagged = n as i64).in_scope(|| {});
                                let rst = Arc::new(BroadcastEnvelope::new(
                                    DomainEvent::SyncResetRequired {
                                        core_id: cid_ev.clone(),
                                        reason: format!("broadcast_lagged:{n}"),
                                    },
                                ));
                                if pace_active {
                                    staged_events.push_back(rst);
                                    continue;
                                }
                                initial_bytes = approx_event_bytes(&rst.event);
                                batch.push(OutFrame::Event(rst));
                            }
                            Err(broadcast::error::RecvError::Closed) => {
                                ev_closed = true;
                                if pace_active {
                                    continue;
                                }
                            }
                        }
                    }
                    _ = ping_interval.tick() => {
                        let ok = tokio::time::timeout(
                            std::time::Duration::from_secs(10),
                            async {
                                ws_tx.send(Message::Ping(Vec::new().into())).await?;
                                ws_tx.flush().await
                            },
                        )
                        .await
                        .is_ok_and(|r| r.is_ok());
                        if !ok {
                            break;
                        }
                        continue;
                    }
                    else => break,
                }
            }

            if !batch.is_empty() {
                let batch_has_rpc = batch.iter().any(|f| matches!(f, OutFrame::Rpc(_)));
                fill_coalesced_batch(
                    &mut batch,
                    initial_bytes,
                    &mut out_rx,
                    if batch_has_rpc { None } else { ev_rx.as_mut() },
                    &mut out_closed,
                    &mut ev_closed,
                    schema_version,
                    "ws.broadcast_lagged",
                    &cid_ev,
                    None,
                    remaining_budget,
                );
                drain_ev_rx_into_staged(
                    &mut ev_rx,
                    &mut ev_closed,
                    &mut staged_events,
                    schema_version,
                    &cid_ev,
                );

                let frames = batch.len();
                let events_count = batch
                    .iter()
                    .filter(|f| matches!(f, OutFrame::Event(_)))
                    .count() as i64;
                if events_count == 0 && !staged_events.is_empty() {
                    force_staged_event_first = true;
                }

                let send_ok = if events_count > 0 {
                    let send_span = tracing::info_span!(
                        "ws.broadcast_send",
                        bytes = tracing::field::Empty,
                        frames = frames as i64,
                        events = events_count
                    );
                    tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        async {
                            let mut total_bytes = 0usize;
                            for frame in batch.drain(..) {
                                match frame {
                                    OutFrame::Rpc(txt) => {
                                        total_bytes = total_bytes.saturating_add(txt.len());
                                        ws_tx.feed(Message::Text(txt.into())).await?;
                                    }
                                    OutFrame::Event(env) => {
                                        let encoded = encode_ws_event(codec_ev.as_ref(), &env);
                                        total_bytes = total_bytes.saturating_add(encoded.len());
                                        ws_tx
                                            .feed(Message::Text(encoded.into_owned().into()))
                                            .await?;
                                    }
                                }
                            }
                            ws_tx.flush().await?;
                            tracing::Span::current().record("bytes", total_bytes as i64);
                            Ok::<(), tokio_tungstenite::tungstenite::Error>(())
                        }
                        .instrument(send_span),
                    )
                    .await
                    .is_ok_and(|r| r.is_ok())
                } else {
                    tokio::time::timeout(std::time::Duration::from_secs(10), async {
                        for frame in batch.drain(..) {
                            if let OutFrame::Rpc(txt) = frame {
                                ws_tx.feed(Message::Text(txt.into())).await?;
                            }
                        }
                        ws_tx.flush().await?;
                        Ok::<(), tokio_tungstenite::tungstenite::Error>(())
                    })
                    .await
                    .is_ok_and(|r| r.is_ok())
                };

                if !send_ok {
                    break;
                }
                ping_interval.reset();
                if pace_enforced && frames > 0 {
                    let sent_now = tokio::time::Instant::now();
                    for _ in 0..frames {
                        ws_sent_at.push_back(sent_now);
                    }
                }
            }
            if out_closed && ev_closed && staged_events.is_empty() {
                break;
            }
        }
        let _ = writer_shutdown_tx.send(true);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(1), ws_tx.close()).await;
    });

    let mut dispatcher = ConnRequestDispatcher::new(
        Arc::clone(&hub),
        Arc::clone(&codec),
        out_tx,
        ConnContext {
            conn_id: NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed),
            client_kind: client_kind.clone(),
            is_peer: client_kind == "peer",
            is_local_socket: false,
        },
    );
    let mut local_cid_rx =
        (client_kind == "herdr-app" && subscribe_events).then(|| hub.subscribe_local_core_id());
    loop {
        if *shutdown_rx.borrow() || evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
            break;
        }
        tokio::select! {
            biased;
            evict_res = async {
                match evict_rx.as_mut() {
                    Some(rx) => rx.changed().await,
                    None => std::future::pending().await,
                }
            } => {
                match evict_res {
                    Ok(()) if evict_rx.as_ref().is_some_and(|rx| *rx.borrow()) => break,
                    Ok(()) => {}
                    Err(_) => {
                        evict_rx = None;
                    }
                }
            }
            _ = local_core_replaced(&mut local_cid_rx, &local_cid) => break,
            sd_res = shutdown_rx.changed() => {
                match sd_res {
                    Ok(()) if *shutdown_rx.borrow() => break,
                    Ok(()) => {}
                    Err(_) => break,
                }
            }
            msg_res = ws_rx.next() => {
                let Some(msg_res) = msg_res else { break };
                match msg_res {
                    Ok(Message::Text(txt)) => {
                        dispatcher.dispatch(&txt, "ws.request");
                    }
                    Ok(Message::Ping(payload)) => {
                        let _ = pong_tx.send(payload.to_vec());
                    }
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
        }
    }
    let _ = shutdown_tx.send(true);
    drop(dispatcher);

    if tokio::time::timeout(std::time::Duration::from_secs(2), &mut writer_task)
        .await
        .is_err()
    {
        writer_task.abort();
    }
}

async fn handle_local_conn(hub: Arc<Hub>, stream: LocalServerStream) {
    let (read_half, mut write_half) = split_server(stream);
    let mut reader = BufReader::new(read_half);
    let first_line = match tokio::time::timeout(
        std::time::Duration::from_secs(10),
        read_bounded_line(&mut reader, MAX_NDJSON_LINE_BYTES),
    )
    .await
    {
        Ok(Ok(Some(line))) => line,
        _ => return,
    };

    if let Ok(Value::Object(ref obj)) = serde_json::from_str::<Value>(first_line.trim())
        && obj.get("type").and_then(|x| x.as_str()) == Some("daemon_shutdown")
    {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let _ = write_half
                .write_all(b"{\"type\":\"daemon_shutdown_ack\",\"ok\":true}\n")
                .await;
            let _ = write_half.flush().await;
        })
        .await;
        hub.shutdown();
        return;
    }

    let local_transport = if cfg!(windows) { "named_pipe" } else { "unix" };
    let hs_span = tracing::info_span!(
        "local.handshake",
        transport = local_transport,
        client.schema = tracing::field::Empty,
        client.kind = tracing::field::Empty
    );
    let (codec, client_kind, subscribe_events, local_cid): (
        Arc<dyn WireCodec>,
        String,
        bool,
        String,
    ) = match negotiate_first_frame(&hub, first_line.trim(), None, true)
        .instrument(hs_span)
        .await
    {
        Ok((codec, welcome, client_kind, subscribe_events, local_cid, _replace_slot, _slot_id)) => {
            let mut s = serde_json::to_string(&welcome).unwrap_or_default();
            s.push('\n');
            let ok = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                write_half.write_all(s.as_bytes()).await?;
                write_half.flush().await
            })
            .await
            .is_ok_and(|r| r.is_ok());
            if !ok {
                return;
            }
            (codec, client_kind, subscribe_events, local_cid)
        }
        Err((err_json, _)) => {
            let mut s = serde_json::to_string(&err_json).unwrap_or_default();
            s.push('\n');
            let _ = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                let _ = write_half.write_all(s.as_bytes()).await;
                let _ = write_half.flush().await;
            })
            .await;
            return;
        }
    };

    let (out_tx, mut out_rx) = mpsc::channel::<String>(1024);
    let mut ev_rx = subscribe_events.then(|| hub.events.subscribe());
    let codec_ev = Arc::clone(&codec);
    let cid_ev = local_cid.clone();
    let peer_cid_filter = (client_kind == "peer").then(|| cid_ev.clone());
    let (ev_stop_tx, mut ev_stop_rx) = watch::channel(false);
    let (writer_shutdown_tx, mut writer_shutdown_rx) = watch::channel(false);

    let mut writer_task = tokio::spawn(async move {
        let mut writer = BufWriter::with_capacity(64 * 1024, write_half);
        let mut batch: Vec<OutFrame> = Vec::with_capacity(LOCAL_MAX_BATCH_FRAMES);
        let mut out_closed = false;
        let mut ev_closed = ev_rx.is_none();
        let schema_version = codec_ev.schema_version();

        loop {
            batch.clear();
            let mut initial_bytes = 0usize;
            if *ev_stop_rx.borrow() {
                ev_closed = true;
            }
            if out_closed && ev_closed {
                break;
            }
            tokio::select! {
                biased;
                res = ev_stop_rx.changed(), if !ev_closed => {
                    if res.is_err() || *ev_stop_rx.borrow() {
                        ev_closed = true;
                    }
                    continue;
                }
                res = out_rx.recv(), if !out_closed => {
                    match res {
                        Some(txt) => {
                            initial_bytes = txt.len().saturating_add(1);
                            batch.push(OutFrame::Rpc(txt));
                        }
                        None => {
                            out_closed = true;
                        }
                    }
                }
                ev_res = async {
                    match ev_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                }, if !ev_closed => {
                    match ev_res {
                        Ok(env) => {
                            if !should_deliver_event(schema_version, &env.event) {
                                continue;
                            }
                            if peer_cid_filter
                                .as_deref()
                                .is_some_and(|cid| env.event.core_id() != cid)
                            {
                                continue;
                            }
                            initial_bytes = approx_event_bytes(&env.event);
                            batch.push(OutFrame::Event(env));
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            tracing::info_span!("unix.broadcast_lagged", lagged = n as i64).in_scope(|| {});
                            let rst = Arc::new(BroadcastEnvelope::new(
                                DomainEvent::SyncResetRequired {
                                    core_id: cid_ev.clone(),
                                    reason: format!("broadcast_lagged:{n}"),
                                },
                            ));
                            initial_bytes = approx_event_bytes(&rst.event);
                            batch.push(OutFrame::Event(rst));
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            ev_closed = true;
                        }
                    }
                }
                else => break,
            }

            if !batch.is_empty() {
                let batch_has_rpc = batch.iter().any(|f| matches!(f, OutFrame::Rpc(_)));
                fill_coalesced_batch(
                    &mut batch,
                    initial_bytes,
                    &mut out_rx,
                    if batch_has_rpc { None } else { ev_rx.as_mut() },
                    &mut out_closed,
                    &mut ev_closed,
                    schema_version,
                    "unix.broadcast_lagged",
                    &cid_ev,
                    peer_cid_filter.as_deref(),
                    LOCAL_MAX_BATCH_FRAMES,
                );

                let frames = batch.len() as i64;
                let events_count = batch
                    .iter()
                    .filter(|f| matches!(f, OutFrame::Event(_)))
                    .count() as i64;

                let send_ok = if events_count > 0 {
                    let send_span = tracing::info_span!(
                        "unix.broadcast_send",
                        bytes = tracing::field::Empty,
                        frames = frames,
                        events = events_count
                    );
                    tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        async {
                            let mut total_bytes = 0usize;
                            for frame in batch.drain(..) {
                                match frame {
                                    OutFrame::Rpc(txt) => {
                                        total_bytes = total_bytes.saturating_add(txt.len() + 1);
                                        writer.write_all(txt.as_bytes()).await?;
                                        writer.write_all(b"\n").await?;
                                    }
                                    OutFrame::Event(env) => {
                                        let encoded = encode_unix_event(codec_ev.as_ref(), &env);
                                        total_bytes = total_bytes.saturating_add(encoded.len());
                                        writer.write_all(encoded.as_bytes()).await?;
                                    }
                                }
                            }
                            writer.flush().await?;
                            tracing::Span::current().record("bytes", total_bytes as i64);
                            std::io::Result::Ok(())
                        }
                        .instrument(send_span),
                    )
                    .await
                    .is_ok_and(|r| r.is_ok())
                } else {
                    tokio::time::timeout(std::time::Duration::from_secs(10), async {
                        for frame in batch.drain(..) {
                            if let OutFrame::Rpc(txt) = frame {
                                writer.write_all(txt.as_bytes()).await?;
                                writer.write_all(b"\n").await?;
                            }
                        }
                        writer.flush().await?;
                        std::io::Result::Ok(())
                    })
                    .await
                    .is_ok_and(|r| r.is_ok())
                };

                if !send_ok {
                    break;
                }
            }
            if out_closed && ev_closed {
                break;
            }
        }
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), writer.shutdown()).await;
        let _ = writer_shutdown_tx.send(true);
    });

    let mut local_cid_rx = (client_kind == "peer").then(|| hub.subscribe_local_core_id());

    let mut dispatcher = ConnRequestDispatcher::new(
        Arc::clone(&hub),
        Arc::clone(&codec),
        out_tx,
        ConnContext {
            conn_id: NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed),
            client_kind: client_kind.clone(),
            is_peer: client_kind == "peer",
            is_local_socket: true,
        },
    );
    loop {
        if *writer_shutdown_rx.borrow() {
            break;
        }
        tokio::select! {
            biased;
            sd_res = writer_shutdown_rx.changed() => {
                match sd_res {
                    Ok(()) if *writer_shutdown_rx.borrow() => break,
                    Ok(()) => {}
                    Err(_) => break,
                }
            }
            _ = local_core_replaced(&mut local_cid_rx, &local_cid) => break,
            res = read_bounded_line(&mut reader, MAX_NDJSON_LINE_BYTES) => {
                match res {
                    Ok(Some(line)) => {
                        let tr = line.trim();
                        if tr.is_empty() {
                            continue;
                        }
                        dispatcher.dispatch(tr, "unix.request");
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }
    }
    let _ = ev_stop_tx.send(true);
    drop(dispatcher);

    if tokio::time::timeout(std::time::Duration::from_secs(2), &mut writer_task)
        .await
        .is_err()
    {
        writer_task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::DaemonPaths;
    use crate::core_client::CoreClient;
    use crate::store::Store;
    use crate::workers::git_pr::GitPrWorker;

    async fn build_ws_test_hub(tmp: &std::path::Path) -> Arc<Hub> {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = crate::protocol::EventBus::new(16);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-ws-test".into()),
        );
        let mut paths = DaemonPaths::resolve(Some("ws-test"), Some(0));
        paths.state_dir = tmp.to_path_buf();
        paths.db_path = tmp.join("state.db");
        #[cfg(unix)]
        {
            paths.daemon_sock_path = tmp.join("daemon.sock");
        }
        paths.daemon_lock_path = tmp.join("daemon.lock");
        paths.ws_json_path = tmp.join("ws.json");
        paths.pid_path = tmp.join("daemon.pid");
        paths.app_home = tmp.to_path_buf();
        Arc::new(Hub::new_for_test(paths, store, core_client, git_pr, events))
    }

    #[test]
    fn coalesced_batch_caps_at_max_frames_and_max_bytes() {
        let bus = crate::protocol::EventBus::new(128);
        let mut ev_rx = bus.subscribe();
        let (out_tx, mut out_rx) = mpsc::channel::<String>(1024);

        for i in 0..40 {
            out_tx.try_send(format!("rpc-{i}")).unwrap();
            let _ = bus.send(DomainEvent::CleanupStatus {
                core_id: "c1".into(),
                cleanup: json!({"i": i}),
            });
        }

        let mut batch = Vec::new();
        let mut out_closed = false;
        let mut ev_closed = false;
        fill_coalesced_batch(
            &mut batch,
            0,
            &mut out_rx,
            Some(&mut ev_rx),
            &mut out_closed,
            &mut ev_closed,
            1,
            "ws.broadcast_lagged",
            "c1",
            None,
            WS_MAX_BATCH_FRAMES,
        );
        assert_eq!(batch.len(), WS_MAX_BATCH_FRAMES);

        // Byte cap check
        drop(ev_rx);
        let (big_tx, mut big_rx) = mpsc::channel::<String>(16);
        let mut ev_rx2 = bus.subscribe();
        let big = "x".repeat(MAX_BATCH_BYTES + 10);
        big_tx.try_send(big.clone()).unwrap();
        big_tx.try_send("after".into()).unwrap();
        let mut batch2 = vec![OutFrame::Rpc(big_rx.try_recv().unwrap())];
        fill_coalesced_batch(
            &mut batch2,
            big.len(),
            &mut big_rx,
            Some(&mut ev_rx2),
            &mut out_closed,
            &mut ev_closed,
            1,
            "ws.broadcast_lagged",
            "c1",
            None,
            LOCAL_MAX_BATCH_FRAMES,
        );
        assert_eq!(batch2.len(), 1);
    }

    #[test]
    fn broadcast_lag_emits_sync_reset_required_frame() {
        let bus = crate::protocol::EventBus::new(2);
        let mut ev_rx = bus.subscribe();
        for i in 0..10 {
            let _ = bus.send(DomainEvent::CleanupStatus {
                core_id: "core-lag".into(),
                cleanup: json!({ "i": i }),
            });
        }

        let (_out_tx, mut out_rx) = mpsc::channel::<String>(16);
        let mut batch = Vec::new();
        let mut out_closed = false;
        let mut ev_closed = false;
        fill_coalesced_batch(
            &mut batch,
            0,
            &mut out_rx,
            Some(&mut ev_rx),
            &mut out_closed,
            &mut ev_closed,
            1,
            "ws.broadcast_lagged",
            "core-lag",
            None,
            LOCAL_MAX_BATCH_FRAMES,
        );
        assert!(
            batch.iter().any(|frame| matches!(
                frame,
                OutFrame::Event(env)
                    if matches!(&env.event, DomainEvent::SyncResetRequired { core_id, .. } if core_id == "core-lag")
            )),
            "lagged receiver must emit DomainEvent::SyncResetRequired"
        );
    }

    #[tokio::test]
    async fn ws_subscribe_events_false_and_mod_rpc_skips_events_and_app_count() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "test-secret".to_string();
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}", addr))
            .await
            .expect("connect");
        let hello = json!({
            "type": "hello",
            "id": "h1",
            "token": tok,
            "client": {
                "name": "keep-sidebar-rpc",
                "kind": "herdr-mod-rpc",
                "version": "0.1.11",
                "schema_version": 3,
                "subscribe_events": false
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let welcome_raw = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let welcome: Value = serde_json::from_str(&welcome_raw).unwrap();
        assert_eq!(welcome["type"], json!("welcome"));
        assert_eq!(welcome["ok"], json!(true));
        assert_eq!(hub.active_app_client_count(), 0);

        // Broadcast an event BEFORE issuing an RPC; subscriber with subscribe_events=false must never receive it
        let _ = hub.events.send(DomainEvent::CleanupStatus {
            core_id: "core-ws-test".into(),
            cleanup: json!({ "running": false }),
        });

        let req = json!({
            "type": "req",
            "id": "r1",
            "method": "protocol.describe",
            "params": {}
        });
        ws.send(Message::Text(req.to_string().into()))
            .await
            .unwrap();
        let resp_raw = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let resp: Value = serde_json::from_str(&resp_raw).unwrap();
        assert_eq!(resp["type"], json!("res"));
        assert_eq!(resp["id"], json!("r1"));
        assert_eq!(resp["ok"], json!(true));

        let _ = ws.close(None).await;
        let _ = srv.await;
    }

    /// Over TCP and WebSocket: a Core with another id ends the connections that receive events, so
    /// that the app reads everything again. A Core that comes back with its id ends none.
    #[tokio::test]
    async fn app_event_connections_end_when_the_local_core_is_replaced() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (h, s) = (Arc::clone(&hub_srv), Arc::clone(&slots));
                tokio::spawn(async move {
                    let mut peek = [0u8; 1];
                    stream.peek(&mut peek).await.unwrap();
                    if peek[0] == b'{' {
                        handle_tcp_ndjson_conn(h, stream, "tok".into(), s).await;
                    } else {
                        handle_ws_conn(h, stream, "tok".into(), s).await;
                    }
                });
            }
        });
        let hello = |kind: &str, events: bool| {
            json!({
                "type": "hello", "id": "h", "token": "tok",
                "client": { "name": "t", "kind": kind, "version": "0.2.0", "schema_version": 3, "subscribe_events": events }
            })
            .to_string()
        };
        let describe =
            json!({ "type": "req", "id": "q", "method": "protocol.describe", "params": {} })
                .to_string();
        let limit = std::time::Duration::from_secs(3);

        let connect_tcp = |hello: String| async move {
            let (r, mut w) = TcpStream::connect(addr).await.unwrap().into_split();
            w.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
            let mut r = BufReader::new(r);
            let mut line = String::new();
            r.read_line(&mut line).await.unwrap();
            (r, w, serde_json::from_str::<Value>(&line).unwrap())
        };
        let connect_ws = |hello: String| async move {
            let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                .await
                .unwrap();
            ws.send(Message::Text(hello.into())).await.unwrap();
            ws.next().await.unwrap().unwrap();
            ws
        };
        let (mut r, mut w, _) = connect_tcp(hello("herdr-app", true)).await;
        let (mut rpc_r, mut rpc_w, _) = connect_tcp(hello("herdr-mod-rpc", false)).await;
        let mut ws = connect_ws(hello("herdr-app", true)).await;

        let same = hub.local_core_id().await;
        hub.set_local_core_id_for_test(same).await;
        w.write_all(format!("{describe}\n").as_bytes())
            .await
            .unwrap();
        ws.send(Message::Text(describe.clone().into()))
            .await
            .unwrap();
        let mut line = String::new();
        tokio::time::timeout(limit, r.read_line(&mut line))
            .await
            .expect("tcp reply")
            .unwrap();
        assert!(line.contains("\"id\":\"q\""), "{line}");
        let reply = tokio::time::timeout(limit, ws.next())
            .await
            .expect("ws reply")
            .unwrap()
            .unwrap();
        assert!(reply.to_text().unwrap().contains("\"id\":\"q\""));

        hub.set_local_core_id_for_test("core-new".into()).await;
        line.clear();
        let n = tokio::time::timeout(limit, r.read_line(&mut line))
            .await
            .expect("the TCP connection should end")
            .unwrap();
        assert_eq!(n, 0, "expected EOF, got {line}");
        let end = tokio::time::timeout(limit, ws.next())
            .await
            .expect("the WebSocket connection should end");
        assert!(
            !matches!(end, Some(Ok(Message::Text(_)))),
            "expected the end, got {end:?}"
        );

        // A connection for requests only holds no state of the old Core.
        rpc_w
            .write_all(format!("{describe}\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        tokio::time::timeout(limit, rpc_r.read_line(&mut line))
            .await
            .expect("rpc reply")
            .unwrap();
        assert!(line.contains("\"id\":\"q\""), "{line}");

        // The next connection knows the new id and stays.
        let (mut r, mut w, welcome) = connect_tcp(hello("herdr-app", true)).await;
        assert_eq!(welcome["local_core_id"], json!("core-new"));
        w.write_all(format!("{describe}\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        tokio::time::timeout(limit, r.read_line(&mut line))
            .await
            .expect("reply after the reconnect")
            .unwrap();
        assert!(line.contains("\"id\":\"q\""), "{line}");
    }

    #[tokio::test]
    async fn conn_request_dispatcher_serializes_same_scope_fifo() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let agg = crate::domain::session::SessionAggregate::new_default("tb-fifo", 100);
        hub.store.upsert_session(&agg).unwrap();
        let codec = codec_for(3).expect("codec v3");
        let (out_tx, mut out_rx) = mpsc::channel::<String>(1024);
        let mut dispatcher = ConnRequestDispatcher::new(
            Arc::clone(&hub),
            codec,
            out_tx,
            ConnContext {
                conn_id: 0,
                client_kind: "test".to_string(),
                is_peer: false,
                is_local_socket: false,
            },
        );

        // Send 3 renames on the same session in strict order + an un-scoped protocol.describe
        for (idx, name) in ["FirstTitle", "SecondTitle", "FinalFifoTitle"]
            .iter()
            .enumerate()
        {
            let msg = json!({
                "type": "req",
                "id": format!("ren-{idx}"),
                "method": "session.rename",
                "params": { "tab_id": "tb-fifo", "title": name }
            })
            .to_string();
            dispatcher.dispatch(&msg, "ws.request");
        }
        dispatcher.dispatch(
            &json!({ "type": "req", "id": "desc-1", "method": "protocol.describe", "params": {} })
                .to_string(),
            "ws.request",
        );

        let mut replies = Vec::new();
        for _ in 0..4 {
            let line = tokio::time::timeout(std::time::Duration::from_secs(5), out_rx.recv())
                .await
                .expect("reply timeout")
                .expect("reply some");
            replies.push(serde_json::from_str::<Value>(&line).unwrap());
        }
        assert!(
            replies
                .iter()
                .any(|v| v["id"] == "desc-1" && v["ok"] == true)
        );
        let (stored, _) = hub.store.get_session("tb-fifo").unwrap().unwrap();
        assert_eq!(stored.title(), "FinalFifoTitle");
    }

    #[test]
    fn ct_eq_checks_length_and_bytes() {
        assert!(ct_eq(b"secret-123", b"secret-123"));
        assert!(!ct_eq(b"secret-123", b"secret-124"));
        assert!(!ct_eq(b"secret-123", b"secret-12"));
        assert!(ct_eq(b"", b""));
    }

    #[tokio::test]
    async fn start_servers_writes_ws_json_before_local_socket_ready() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let port = start_servers(Arc::clone(&hub))
            .await
            .expect("start_servers");
        assert!(hub.paths.ws_json_path.is_file());
        let raw = std::fs::read_to_string(&hub.paths.ws_json_path).expect("read ws.json");
        let meta: Value = serde_json::from_str(&raw).expect("parse ws.json");
        assert_eq!(meta["port"].as_u64(), Some(port as u64));
        assert!(
            crate::platform::connect_local(&hub.paths.daemon_sock_path)
                .await
                .is_ok()
        );
        hub.shutdown();
    }

    #[test]
    fn coalesced_batch_preserves_seq_and_removed_and_coalesces_only_unsequenced_session_updates() {
        let bus = crate::protocol::EventBus::new(128);
        let mut rx = bus.subscribe();
        let mk_view = |id: &str, title: &str| crate::protocol::domain::SessionView {
            id: id.into(),
            title: title.into(),
            shelf: "active".into(),
            residency: "live".into(),
            own_activity: "idle".into(),
            effective_activity: "idle".into(),
            ..Default::default()
        };
        let _ = bus.send(DomainEvent::SessionUpserted {
            core_id: "c1".into(),
            machine: None,
            seq: None,
            session: Box::new(mk_view("t1", "old")),
        });
        let _ = bus.send(DomainEvent::SessionUpserted {
            core_id: "peer-1".into(),
            machine: Some("m1".into()),
            seq: None,
            session: Box::new(mk_view("t1", "peer")),
        });
        let _ = bus.send(DomainEvent::SessionUpserted {
            core_id: "c1".into(),
            machine: None,
            seq: Some(1),
            session: Box::new(mk_view("t2", "sequenced")),
        });
        let _ = bus.send(DomainEvent::SessionRemoved {
            core_id: "c1".into(),
            machine: None,
            seq: None,
            tab_id: "t3".into(),
        });
        let _ = bus.send(DomainEvent::SessionUpserted {
            core_id: "c1".into(),
            machine: None,
            seq: None,
            session: Box::new(mk_view("t1", "latest")),
        });

        let mut batch = Vec::new();
        let mut oc = false;
        let mut ec = false;
        fill_coalesced_batch(
            &mut batch,
            0,
            &mut mpsc::channel(1).1,
            Some(&mut rx),
            &mut oc,
            &mut ec,
            3,
            "tcp.broadcast_lagged",
            "c1",
            None,
            LOCAL_MAX_BATCH_FRAMES,
        );
        assert_eq!(batch.len(), 4);
        let kinds: Vec<(&str, Option<&str>, Option<i64>)> = batch
            .iter()
            .map(|f| match f {
                OutFrame::Event(e) => (
                    e.event.event_name(),
                    match &e.event {
                        DomainEvent::SessionUpserted { machine, .. } => machine.as_deref(),
                        _ => None,
                    },
                    e.event.seq(),
                ),
                OutFrame::Rpc(_) => ("rpc", None, None),
            })
            .collect();
        assert_eq!(
            kinds,
            vec![
                ("session.upserted", Some("m1"), None),
                ("session.upserted", None, Some(1)),
                ("session.removed", None, None),
                ("session.upserted", None, None),
            ]
        );
    }

    #[tokio::test]
    async fn tcp_ndjson_handles_auth_hb_and_replace_slot_without_dropping_app_count() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ndjson-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();
        let slots_srv = Arc::clone(&slots);

        let srv = tokio::spawn(async move {
            for _ in 0..3 {
                let (stream, _) = listener.accept().await.unwrap();
                let mut peek = [0u8; 1];
                assert_eq!(stream.peek(&mut peek).await.unwrap(), 1);
                assert_eq!(peek[0], b'{');
                let h = Arc::clone(&hub_srv);
                let t = tok_srv.clone();
                let s = Arc::clone(&slots_srv);
                tokio::spawn(async move {
                    handle_tcp_ndjson_conn(h, stream, t, s).await;
                });
            }
        });

        let c1 = TcpStream::connect(addr).await.unwrap();
        let (r1, mut w1) = c1.into_split();
        let mut r1 = BufReader::new(r1);
        let hello1 = json!({
            "type": "hello",
            "id": "h1",
            "token": tok,
            "replace_slot": true,
            "slot_id": "inst-a",
            "client": {
                "kind": "herdr-app",
                "name": "hdr1",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        w1.write_all(format!("{hello1}\n").as_bytes())
            .await
            .unwrap();
        w1.flush().await.unwrap();
        let mut l1 = String::new();
        r1.read_line(&mut l1).await.unwrap();
        let w1_json: Value = serde_json::from_str(l1.trim()).unwrap();
        assert_eq!(w1_json["type"], json!("welcome"));
        assert_eq!(hub.active_app_client_count(), 1);

        // Independent instance with distinct slot_id must NOT evict c1.
        let c_other = TcpStream::connect(addr).await.unwrap();
        let (r_other, mut w_other) = c_other.into_split();
        let mut r_other = BufReader::new(r_other);
        let hello_other = json!({
            "type": "hello",
            "id": "h-other",
            "token": tok,
            "replace_slot": true,
            "slot_id": "inst-b",
            "client": {
                "kind": "herdr-app",
                "name": "hdr-other",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        w_other
            .write_all(format!("{hello_other}\n").as_bytes())
            .await
            .unwrap();
        w_other.flush().await.unwrap();
        let mut l_other = String::new();
        r_other.read_line(&mut l_other).await.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(l_other.trim()).unwrap()["type"],
            json!("welcome")
        );
        assert_eq!(hub.active_app_client_count(), 2);

        // Client hb + RPC works cleanly on c1 (not evicted by inst-b)
        w1.write_all(b"{\"type\":\"hb\"}\n").await.unwrap();
        w1.write_all(
            b"{\"type\":\"req\",\"id\":\"q1\",\"method\":\"protocol.describe\",\"params\":{}}\n",
        )
        .await
        .unwrap();
        w1.flush().await.unwrap();
        l1.clear();
        r1.read_line(&mut l1).await.unwrap();
        let rpc_json: Value = serde_json::from_str(l1.trim()).unwrap();
        assert_eq!(rpc_json["id"], json!("q1"));
        assert_eq!(rpc_json["ok"], json!(true));

        // Second connection with matching slot_id="inst-a" evicts c1 cleanly without touching inst-b or zeroing active_app_client_count
        let c2 = TcpStream::connect(addr).await.unwrap();
        let (r2, mut w2) = c2.into_split();
        let mut r2 = BufReader::new(r2);
        let hello2 = json!({
            "type": "hello",
            "id": "h2",
            "token": tok,
            "replace_slot": true,
            "slot_id": "inst-a",
            "client": {
                "kind": "herdr-app",
                "name": "hdr2",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        w2.write_all(format!("{hello2}\n").as_bytes())
            .await
            .unwrap();
        w2.flush().await.unwrap();
        let mut l2 = String::new();
        r2.read_line(&mut l2).await.unwrap();
        let w2_json: Value = serde_json::from_str(l2.trim()).unwrap();
        assert_eq!(w2_json["type"], json!("welcome"));

        // First socket must observe clean EOF from eviction, while app client count stays >= 2
        let mut eof_line = String::new();
        let n = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            r1.read_line(&mut eof_line),
        )
        .await
        .expect("eviction timeout")
        .unwrap();
        assert_eq!(n, 0, "evicted TCP NDJSON connection should close cleanly");
        assert!(hub.active_app_client_count() >= 2);

        // Shutting down only client write half on c2 tears down writer half cleanly so reader sees EOF.
        drop(w2);
        let mut eof2 = String::new();
        let n2 = tokio::time::timeout(std::time::Duration::from_secs(3), r2.read_line(&mut eof2))
            .await
            .expect("half-close teardown timeout")
            .unwrap();
        assert_eq!(n2, 0, "TCP half-close should close writer half promptly");

        drop(w_other);
        drop(r_other);
        drop(r2);
        let _ = srv.await;
    }

    #[tokio::test]
    async fn ws_server_paces_back_to_back_sequenced_event_bursts() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ws-pace-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();

        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .expect("ws connect");
        let hello = json!({
            "type": "hello",
            "id": "hw1",
            "token": tok,
            "client": {
                "kind": "herdr-app",
                "name": "ws-test",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let welcome_msg = ws.next().await.unwrap().unwrap();
        let welcome_txt = welcome_msg.into_text().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&welcome_txt).unwrap()["type"],
            json!("welcome")
        );

        let t0 = tokio::time::Instant::now();
        for seq in 1..=12i64 {
            let _ = hub.events.send(DomainEvent::StatePatch {
                core_id: hub.local_core_id().await,
                machine: None,
                seq,
                kind: "upsert_project".into(),
                entity_id: format!("t-{seq}"),
                payload: json!({ "seq": seq }),
            });
        }

        let mut received_seqs = Vec::new();
        while received_seqs.len() < 12 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .expect("timed out waiting for paced WS event")
                .expect("ws closed early")
                .unwrap();
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" && v["event"] == "state.patch" {
                    received_seqs.push(v["seq"].as_i64().unwrap());
                }
            }
        }
        let elapsed = t0.elapsed();
        assert_eq!(received_seqs, (1..=12).collect::<Vec<_>>());
        assert!(
            elapsed >= std::time::Duration::from_millis(100),
            "12 sequenced events over WS must pace across multiple intervals (elapsed={elapsed:?})"
        );

        let _ = ws.close(None).await;
        let _ = srv.await;
    }

    #[tokio::test]
    async fn ws_server_paces_staggered_partial_batches_with_slow_consumer() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ws-partial-pace-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();

        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .expect("ws connect");
        let hello = json!({
            "type": "hello",
            "id": "hw-partial",
            "token": tok,
            "client": {
                "kind": "herdr-app",
                "name": "ws-partial-test",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let welcome_msg = ws.next().await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&welcome_msg.into_text().unwrap()).unwrap()["type"],
            json!("welcome")
        );

        let hub_emit = Arc::clone(&hub);
        let core_id = hub.local_core_id().await;
        let emitter = tokio::spawn(async move {
            for seq in 1..=10i64 {
                let _ = hub_emit.events.send(DomainEvent::StatePatch {
                    core_id: core_id.clone(),
                    machine: None,
                    seq,
                    kind: "upsert_project".into(),
                    entity_id: format!("tp-{seq}"),
                    payload: json!({ "seq": seq }),
                });
                tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            }
        });

        let t0 = tokio::time::Instant::now();
        let mut received_seqs = Vec::new();
        while received_seqs.len() < 10 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .expect("timed out waiting for staggered partial WS event")
                .expect("ws closed early")
                .unwrap();
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" && v["event"] == "state.patch" {
                    received_seqs.push(v["seq"].as_i64().unwrap());
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let elapsed = t0.elapsed();
        let _ = emitter.await;
        assert_eq!(received_seqs, (1..=10).collect::<Vec<_>>());
        assert!(
            elapsed >= std::time::Duration::from_millis(100),
            "10 staggered partial events over WS must engage rolling 60ms window pacing (elapsed={elapsed:?})"
        );

        let _ = ws.close(None).await;
        let _ = srv.await;
    }

    #[tokio::test]
    async fn ws_server_sliding_window_never_exceeds_four_frames_across_boundaries() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ws-sliding-window-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();

        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .expect("ws connect");
        let hello = json!({
            "type": "hello",
            "id": "hw-sw",
            "token": tok,
            "client": {
                "kind": "herdr-app",
                "name": "ws-sw-test",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let _ = ws.next().await.unwrap().unwrap();

        let core_id = hub.local_core_id().await;
        let t_start = tokio::time::Instant::now();
        for seq in 1..=3i64 {
            let _ = hub.events.send(DomainEvent::StatePatch {
                core_id: core_id.clone(),
                machine: None,
                seq,
                kind: "upsert_project".into(),
                entity_id: format!("sw-{seq}"),
                payload: json!({ "seq": seq }),
            });
        }

        let mut timestamps = Vec::new();
        let mut received_seqs = Vec::new();
        while received_seqs.len() < 3 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .expect("timed out waiting for initial 3 WS events")
                .expect("ws closed early")
                .unwrap();
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" && v["event"] == "state.patch" {
                    timestamps.push(tokio::time::Instant::now());
                    received_seqs.push(v["seq"].as_i64().unwrap());
                }
            }
        }

        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        for seq in 4..=11i64 {
            let _ = hub.events.send(DomainEvent::StatePatch {
                core_id: core_id.clone(),
                machine: None,
                seq,
                kind: "upsert_project".into(),
                entity_id: format!("sw-{seq}"),
                payload: json!({ "seq": seq }),
            });
        }

        while received_seqs.len() < 11 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .expect("timed out waiting for sliding-window WS event")
                .expect("ws closed early")
                .unwrap();
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" && v["event"] == "state.patch" {
                    timestamps.push(tokio::time::Instant::now());
                    received_seqs.push(v["seq"].as_i64().unwrap());
                }
            }
        }
        assert_eq!(received_seqs, (1..=11).collect::<Vec<_>>());
        assert!(
            timestamps[4].saturating_duration_since(t_start)
                >= std::time::Duration::from_millis(55),
            "5th frame must wait for 60ms sliding window expiry (elapsed={:?})",
            timestamps[4].saturating_duration_since(t_start)
        );
        assert!(
            timestamps[8].saturating_duration_since(t_start)
                >= std::time::Duration::from_millis(110),
            "9th frame must wait for second 60ms sliding window (elapsed={:?})",
            timestamps[8].saturating_duration_since(t_start)
        );

        let _ = ws.close(None).await;
        let _ = srv.await;
    }

    #[tokio::test]
    async fn local_conn_peer_filters_non_local_events() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let local_cid = hub.local_core_id().await;
        let sock_path = crate::platform::test_local_endpoint(tmp.path(), "peer-filter.sock");
        let mut listener = crate::platform::LocalListener::bind(&sock_path).expect("bind");
        let hub_srv = Arc::clone(&hub);
        let srv = tokio::spawn(async move {
            let stream = listener.accept().await.unwrap();
            handle_local_conn(hub_srv, stream).await;
        });

        let client = crate::platform::connect_local(&sock_path).await.unwrap();
        let (cr, mut cw) = crate::platform::split_client(client);
        let mut cr = BufReader::new(cr);
        let hello = json!({
            "type": "peer_hello",
            "id": "ph-filter",
            "peer_core_id": "remote-peer",
            "peer_version": SERVER_RELEASE_VERSION,
            "schema_range": { "min": 3, "max": 3 }
        });
        cw.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
        cw.flush().await.unwrap();
        let mut welcome_line = String::new();
        cr.read_line(&mut welcome_line).await.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(welcome_line.trim()).unwrap()["type"],
            json!("peer_welcome")
        );

        let _ = hub.events.send(DomainEvent::CleanupStatus {
            core_id: "remote-other".into(),
            cleanup: json!({ "from": "other" }),
        });
        let _ = hub.events.send(DomainEvent::CleanupStatus {
            core_id: local_cid.clone(),
            cleanup: json!({ "from": "local" }),
        });

        let mut ev_line = String::new();
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            cr.read_line(&mut ev_line),
        )
        .await
        .expect("peer event timeout")
        .unwrap();
        let ev_val: Value = serde_json::from_str(ev_line.trim()).unwrap();
        assert_eq!(ev_val["core_id"], json!(local_cid));
        assert_eq!(ev_val["data"]["cleanup"]["from"], json!("local"));

        drop(cw);
        drop(cr);
        let _ = srv.await;
    }

    #[test]
    fn push_coalesced_staged_keeps_newer_unsequenced_session_after_snapshot() {
        let mut staged = std::collections::VecDeque::new();
        let make_live = |turn: i64| {
            Arc::new(BroadcastEnvelope::new(DomainEvent::SessionUpserted {
                core_id: "c1".into(),
                machine: None,
                seq: None,
                session: Box::new(crate::protocol::domain::SessionView {
                    id: "t1".into(),
                    last_turn: turn,
                    ..Default::default()
                }),
            }))
        };
        let make_snap = || {
            Arc::new(BroadcastEnvelope::new(DomainEvent::StateSnapshot {
                core_id: "c1".into(),
                snapshot: Default::default(),
            }))
        };

        push_coalesced_staged(&mut staged, make_live(1), "c1");
        push_coalesced_staged(&mut staged, make_snap(), "c1");
        push_coalesced_staged(&mut staged, make_live(2), "c1");

        assert_eq!(staged.len(), 2);
        assert!(matches!(staged[0].event, DomainEvent::StateSnapshot { .. }));
        match &staged[1].event {
            DomainEvent::SessionUpserted { session, .. } => {
                assert_eq!(session.last_turn, 2);
            }
            other => panic!("expected newer SessionUpserted last, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn ws_server_counts_and_prioritizes_rpc_replies_within_pacing_window() {
        let mut attempt = 0usize;
        loop {
            attempt += 1;
            let tmp = tempfile::tempdir().expect("tempdir");
            let hub = build_ws_test_hub(tmp.path()).await;
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
            let addr = listener.local_addr().unwrap();
            let tok = "ws-rpc-pace-secret".to_string();
            let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
            let hub_srv = Arc::clone(&hub);
            let tok_srv = tok.clone();

            let srv = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
            });

            let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
                .await
                .expect("ws connect");
            let hello = json!({
                "type": "hello",
                "id": "hw-rpc-pace",
                "token": tok,
                "client": {
                    "kind": "herdr-app",
                    "name": "ws-rpc-pace-test",
                    "version": "0.2.0",
                    "schema_version": 3,
                    "subscribe_events": true
                }
            });
            ws.send(Message::Text(hello.to_string().into()))
                .await
                .unwrap();
            let _ = ws.next().await.unwrap().unwrap();

            let core_id = hub.local_core_id().await;
            let t_start = tokio::time::Instant::now();
            // Saturate the initial 4-frame window with events.
            for seq in 1..=4i64 {
                let _ = hub.events.send(DomainEvent::StatePatch {
                    core_id: core_id.clone(),
                    machine: None,
                    seq,
                    kind: "upsert_project".into(),
                    entity_id: format!("rp-{seq}"),
                    payload: json!({ "seq": seq }),
                });
            }
            let mut initial_events = 0usize;
            while initial_events < 4 {
                let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
                if let Message::Text(txt) = msg {
                    let v: Value = serde_json::from_str(&txt).unwrap();
                    if v["type"] == "event" && v["event"] == "state.patch" {
                        initial_events += 1;
                    }
                }
            }

            // During the 60ms cooldown window, enqueue 2 staged events and flush 3 synchronous-reply
            // requests in a single TCP batch so all 3 replies sit in `out_rx` before the window reopens.
            for seq in 5..=6i64 {
                let _ = hub.events.send(DomainEvent::StatePatch {
                    core_id: core_id.clone(),
                    machine: None,
                    seq,
                    kind: "upsert_project".into(),
                    entity_id: format!("rp-{seq}"),
                    payload: json!({ "seq": seq }),
                });
            }
            for i in 1..=3 {
                let req = json!({
                    "type": "req",
                    "id": format!("r-{i}"),
                    "method": "__pace_probe__",
                    "params": {}
                });
                ws.feed(Message::Text(req.to_string().into()))
                    .await
                    .unwrap();
            }
            ws.flush().await.unwrap();

            // If OS scheduling stalled past 45ms before our test setup even flushed, retry cleanly
            // instead of falsely failing (or trivially passing) the 60ms window assertion.
            if t_start.elapsed() >= std::time::Duration::from_millis(45) {
                let _ = ws.close(None).await;
                let _ = srv.await;
                assert!(
                    attempt < 3,
                    "WS pacing test setup stalled past 45ms on all 3 attempts"
                );
                continue;
            }

            // Next 5 frames: the 3 RPC replies + 2 events. Because the 3 RPC replies debit 3 of the 4
            // slots in the second window, only 1 event can ride with them and the 2nd event must wait
            // until the third window (>= ~110ms from t_start).
            let mut labels: Vec<String> = Vec::new();
            let mut frame_times = Vec::new();
            while labels.len() < 5 {
                let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
                if let Message::Text(txt) = msg {
                    let v: Value = serde_json::from_str(&txt).unwrap();
                    if v["type"] == "res" {
                        labels.push(format!("res:{}", v["id"].as_str().unwrap_or("")));
                        frame_times.push(tokio::time::Instant::now());
                    } else if v["type"] == "event" && v["event"] == "state.patch" {
                        labels.push(format!("ev:{}", v["seq"].as_i64().unwrap()));
                        frame_times.push(tokio::time::Instant::now());
                    }
                }
            }
            assert!(
                labels[..3].iter().all(|l| l.starts_with("res:")),
                "RPC replies must be prioritized ahead of staged events when window opens: {labels:?}"
            );
            assert_eq!(labels[3], "ev:5");
            assert_eq!(labels[4], "ev:6");
            assert!(
                frame_times[0].saturating_duration_since(t_start)
                    >= std::time::Duration::from_millis(55),
                "RPC replies must wait during active pacing cooldown"
            );
            assert!(
                frame_times[4].saturating_duration_since(t_start)
                    >= std::time::Duration::from_millis(110),
                "2nd staged event after 3 RPC replies + 1 event must wait for next 60ms window (elapsed={:?})",
                frame_times[4].saturating_duration_since(t_start)
            );

            let _ = ws.close(None).await;
            let _ = srv.await;
            break;
        }
    }

    #[tokio::test]
    async fn local_conn_peer_exits_when_local_core_id_changes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let sock_path = crate::platform::test_local_endpoint(tmp.path(), "peer-cid-change.sock");
        let mut listener = crate::platform::LocalListener::bind(&sock_path).expect("bind");
        let hub_srv = Arc::clone(&hub);
        let srv = tokio::spawn(async move {
            let stream = listener.accept().await.unwrap();
            handle_local_conn(hub_srv, stream).await;
        });

        let client = crate::platform::connect_local(&sock_path).await.unwrap();
        let (cr, mut cw) = crate::platform::split_client(client);
        let mut cr = BufReader::new(cr);
        let hello = json!({
            "type": "peer_hello",
            "id": "ph-cid",
            "peer_core_id": "remote-peer",
            "peer_version": SERVER_RELEASE_VERSION,
            "schema_range": { "min": 3, "max": 3 }
        });
        cw.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
        cw.flush().await.unwrap();
        let mut welcome_line = String::new();
        cr.read_line(&mut welcome_line).await.unwrap();
        let welcome: Value = serde_json::from_str(welcome_line.trim()).unwrap();
        assert_eq!(welcome["local_core_id"], json!("core-local"));

        hub.set_local_core_id_for_test("core-resolved".into()).await;
        let mut eof_line = String::new();
        let n = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            cr.read_line(&mut eof_line),
        )
        .await
        .expect("peer stream should close when local_core_id changes")
        .unwrap();
        assert_eq!(n, 0, "expected EOF after local_core_id update");

        drop(cw);
        drop(cr);
        tokio::time::timeout(std::time::Duration::from_secs(2), srv)
            .await
            .expect("peer server task did not exit")
            .unwrap();
    }

    #[tokio::test]
    async fn ws_server_reserves_slot_so_rpc_burst_never_starves_staged_events() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ws-starvation-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();

        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .expect("ws connect");
        let hello = json!({
            "type": "hello",
            "id": "hw-starve",
            "token": tok,
            "client": {
                "kind": "herdr-app",
                "name": "ws-starve-test",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let _ = ws.next().await.unwrap().unwrap();

        let core_id = hub.local_core_id().await;
        for seq in 1..=4i64 {
            let _ = hub.events.send(DomainEvent::StatePatch {
                core_id: core_id.clone(),
                machine: None,
                seq,
                kind: "upsert_project".into(),
                entity_id: format!("st-{seq}"),
                payload: json!({ "seq": seq }),
            });
        }
        let mut init_cnt = 0;
        while init_cnt < 4 {
            if let Some(Ok(Message::Text(txt))) =
                tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                    .await
                    .unwrap()
            {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" {
                    init_cnt += 1;
                }
            }
        }

        // Stage a critical reset event AND burst 4 RPC replies during the cooldown window.
        let _ = hub.events.send(DomainEvent::SyncResetRequired {
            core_id: core_id.clone(),
            reason: "must_not_starve".into(),
        });
        for i in 1..=4 {
            let req = json!({
                "type": "req",
                "id": format!("s-{i}"),
                "method": "__starve_probe__",
                "params": {}
            });
            ws.feed(Message::Text(req.to_string().into()))
                .await
                .unwrap();
        }
        ws.flush().await.unwrap();

        // The first 4 frames after the cooldown window MUST include `sync.reset_required`!
        let mut first_window = Vec::new();
        while first_window.len() < 4 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" {
                    first_window.push(v["event"].as_str().unwrap_or("").to_string());
                } else if v["type"] == "res" {
                    first_window.push(format!("res:{}", v["id"].as_str().unwrap_or("")));
                }
            }
        }
        assert!(
            first_window.iter().any(|x| x == "sync.reset_required"),
            "staged event must get a reserved slot inside next 4-frame window: {first_window:?}"
        );

        let _ = ws.close(None).await;
        let _ = srv.await;
    }

    #[tokio::test]
    async fn ws_server_large_rpc_replies_never_starve_staged_events() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ws-large-rpc-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();

        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .expect("ws connect");
        let hello = json!({
            "type": "hello",
            "id": "hw-large",
            "token": tok,
            "client": {
                "kind": "herdr-app",
                "name": "ws-large-test",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let _ = ws.next().await.unwrap().unwrap();

        let core_id = hub.local_core_id().await;
        for seq in 1..=4i64 {
            let _ = hub.events.send(DomainEvent::StatePatch {
                core_id: core_id.clone(),
                machine: None,
                seq,
                kind: "upsert_project".into(),
                entity_id: format!("lg-{seq}"),
                payload: json!({ "seq": seq }),
            });
        }
        let mut init_cnt = 0;
        while init_cnt < 4 {
            if let Some(Ok(Message::Text(txt))) =
                tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                    .await
                    .unwrap()
            {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" {
                    init_cnt += 1;
                }
            }
        }

        // Stage an event AND flush two >=260 KiB RPC requests (echoing their large id in replies)
        // during the cooldown window. Even if the first 260 KiB reply exhausts MAX_BATCH_BYTES,
        // the staged event must precede the second 260 KiB reply.
        let _ = hub.events.send(DomainEvent::SyncResetRequired {
            core_id: core_id.clone(),
            reason: "large_rpc_bypass".into(),
        });
        let big_pad = "x".repeat(260 * 1024);
        for i in 1..=2 {
            let req = json!({
                "type": "req",
                "id": format!("big-{i}-{big_pad}"),
                "method": "__large_probe__",
                "params": {}
            });
            ws.feed(Message::Text(req.to_string().into()))
                .await
                .unwrap();
        }
        ws.flush().await.unwrap();

        let mut received = Vec::new();
        while received.len() < 3 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" {
                    received.push(v["event"].as_str().unwrap_or("").to_string());
                } else if v["type"] == "res" {
                    let id = v["id"].as_str().unwrap_or("");
                    received.push(format!("res:{}", &id[..5.min(id.len())]));
                }
            }
        }
        let ev_idx = received
            .iter()
            .position(|x| x == "sync.reset_required")
            .expect("sync.reset_required missing");
        let second_rpc_idx = received
            .iter()
            .position(|x| x == "res:big-2")
            .expect("second RPC missing");
        assert!(
            ev_idx < second_rpc_idx,
            "staged event must preempt second >=256KiB RPC batch: {received:?}"
        );

        let _ = ws.close(None).await;
        let _ = srv.await;
    }

    #[tokio::test]
    async fn ws_server_fresh_broadcast_never_starves_behind_large_rpc_backlog() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ws-fresh-bcast-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();

        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .expect("ws connect");
        let hello = json!({
            "type": "hello",
            "id": "hw-fresh",
            "token": tok,
            "client": {
                "kind": "herdr-app",
                "name": "ws-fresh-test",
                "version": "0.2.0",
                "schema_version": 3,
                "subscribe_events": true
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let _ = ws.next().await.unwrap().unwrap();

        // With NO cooldown and an empty staged_events queue, enqueue two >=260 KiB RPC replies
        // AND a fresh broadcast in hub.events so the writer must check ev_rx before letting
        // large replies consume MAX_BATCH_BYTES forever.
        let core_id = hub.local_core_id().await;
        let big_pad = "y".repeat(260 * 1024);
        for i in 1..=2 {
            let req = json!({
                "type": "req",
                "id": format!("huge-{i}-{big_pad}"),
                "method": "__fresh_probe__",
                "params": {}
            });
            ws.feed(Message::Text(req.to_string().into()))
                .await
                .unwrap();
        }
        ws.flush().await.unwrap();
        let _ = hub.events.send(DomainEvent::SyncResetRequired {
            core_id,
            reason: "fresh_must_not_starve".into(),
        });

        let mut received = Vec::new();
        while received.len() < 3 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "event" {
                    received.push(v["event"].as_str().unwrap_or("").to_string());
                } else if v["type"] == "res" {
                    let id = v["id"].as_str().unwrap_or("");
                    received.push(format!("res:{}", &id[..6.min(id.len())]));
                }
            }
        }
        let ev_idx = received
            .iter()
            .position(|x| x == "sync.reset_required")
            .expect("sync.reset_required missing");
        let second_rpc_idx = received
            .iter()
            .position(|x| x == "res:huge-2")
            .expect("second huge RPC missing");
        assert!(
            ev_idx < second_rpc_idx,
            "fresh broadcast must preempt second >=256KiB RPC batch even when staged_events began empty: {received:?}"
        );

        let _ = ws.close(None).await;
        let _ = srv.await;
    }

    #[test]
    fn drain_ev_rx_into_staged_bounds_reads_per_pass() {
        let (tx, rx) = broadcast::channel(256);
        let mut ev_rx = Some(rx);
        let mut ev_closed = false;
        let mut staged = std::collections::VecDeque::new();
        let total = MAX_EV_DRAIN_PER_PASS + 20;
        for i in 0..total {
            assert!(
                tx.send(Arc::new(BroadcastEnvelope::new(
                    DomainEvent::GitPrUpdated {
                        core_id: "core-a".into(),
                        git_count: i,
                        pr_count: 0,
                    }
                )))
                .is_ok()
            );
        }
        drain_ev_rx_into_staged(&mut ev_rx, &mut ev_closed, &mut staged, 2, "core-a");
        assert_eq!(staged.len(), MAX_EV_DRAIN_PER_PASS);
        assert!(!ev_closed);

        drain_ev_rx_into_staged(&mut ev_rx, &mut ev_closed, &mut staged, 2, "core-a");
        assert_eq!(staged.len(), total);
        assert!(!ev_closed);
    }

    #[test]
    fn fill_coalesced_batch_bounds_coalesced_event_reads() {
        let (out_tx, mut out_rx) = mpsc::channel::<String>(8);
        let (tx, mut rx) = broadcast::channel(256);
        let mut out_closed = false;
        let mut ev_closed = false;
        let total = MAX_EV_DRAIN_PER_PASS + 20;
        for _ in 0..total {
            assert!(
                tx.send(Arc::new(BroadcastEnvelope::new(
                    DomainEvent::MachinesUpdated {
                        core_id: "core-a".into(),
                        machines: Vec::new(),
                    },
                )))
                .is_ok()
            );
        }
        let mut batch = Vec::new();
        fill_coalesced_batch(
            &mut batch,
            0,
            &mut out_rx,
            Some(&mut rx),
            &mut out_closed,
            &mut ev_closed,
            2,
            "ws.broadcast_lagged",
            "core-a",
            None,
            WS_MAX_BATCH_FRAMES,
        );
        assert_eq!(
            batch.len(),
            1,
            "same coalesce key should collapse into 1 frame"
        );
        assert_eq!(
            rx.len(),
            20,
            "excess events past MAX_EV_DRAIN_PER_PASS should remain queued for subsequent batches"
        );
        drop(out_tx);
    }

    #[tokio::test]
    async fn ws_subscribe_events_false_skips_60ms_pacing_for_rpc_burst() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let tok = "ws-no-pace-secret".to_string();
        let slots: SlotRegistry = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let hub_srv = Arc::clone(&hub);
        let tok_srv = tok.clone();

        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv, slots).await;
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .expect("ws connect");
        let hello = json!({
            "type": "hello",
            "id": "hw-nopace",
            "token": tok,
            "client": {
                "kind": "herdr-mod-rpc",
                "name": "ws-nopace-test",
                "version": "0.7.1",
                "schema_version": 3,
                "subscribe_events": false
            }
        });
        ws.send(Message::Text(hello.to_string().into()))
            .await
            .unwrap();
        let _ = ws.next().await.unwrap().unwrap();

        let t_start = tokio::time::Instant::now();
        // With 4-frame/60ms WS pacing enabled, 24 sequential RPCs would take at least 5 * 60ms = 300ms.
        for i in 1..=24 {
            let req = json!({
                "type": "req",
                "id": format!("np-{i}"),
                "method": "protocol.describe",
                "params": {}
            });
            ws.send(Message::Text(req.to_string().into()))
                .await
                .unwrap();
            let msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let txt = msg.into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            assert_eq!(v["type"], json!("res"));
            assert_eq!(v["id"], json!(format!("np-{i}")));
        }
        let elapsed = t_start.elapsed();
        assert!(
            elapsed < std::time::Duration::from_millis(240),
            "subscribe_events=false must not incur 60ms WS pacing across 24 sequential RPCs (elapsed={elapsed:?})"
        );

        let _ = ws.close(None).await;
        let _ = srv.await;
    }
}
