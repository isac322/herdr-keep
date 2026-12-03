use crate::config::write_atomic_private;
use crate::hub::Hub;
use crate::platform::{split_server, LocalListener, LocalServerStream};
use crate::protocol::domain::{DomainEvent, DomainRequest};
use crate::protocol::{
    codec_for, negotiate_client, negotiate_peer, parse_handshake_frame, server_schema_range,
    BroadcastEnvelope, HandshakeFrame, RpcResult, WireCodec, SERVER_RELEASE_VERSION,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tracing::Instrument;

const MAX_BATCH_FRAMES: usize = 32;
const MAX_BATCH_BYTES: usize = 256 * 1024;

enum OutFrame {
    Rpc(String),
    Event(Arc<BroadcastEnvelope>),
}

fn should_deliver_event(schema_version: u32, ev: &DomainEvent) -> bool {
    !(schema_version == 1 && matches!(ev, DomainEvent::LiveUpdated { .. }))
}

#[allow(clippy::too_many_arguments)]
fn fill_coalesced_batch(
    batch: &mut Vec<OutFrame>,
    initial_bytes: usize,
    out_rx: &mut mpsc::UnboundedReceiver<String>,
    mut ev_rx: Option<&mut broadcast::Receiver<Arc<BroadcastEnvelope>>>,
    out_closed: &mut bool,
    ev_closed: &mut bool,
    schema_version: u32,
    lagged_span_name: &'static str,
    local_cid: &str,
) {
    let mut batch_bytes = initial_bytes;
    while batch.len() < MAX_BATCH_FRAMES && batch_bytes < MAX_BATCH_BYTES {
        let mut progressed = false;
        if !*out_closed && batch.len() < MAX_BATCH_FRAMES && batch_bytes < MAX_BATCH_BYTES {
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
        if !*ev_closed && batch.len() < MAX_BATCH_FRAMES && batch_bytes < MAX_BATCH_BYTES {
            if let Some(rx) = ev_rx.as_deref_mut() {
                loop {
                    match rx.try_recv() {
                        Ok(env) if !should_deliver_event(schema_version, &env.event) => continue,
                        Ok(env) => {
                            let approx = match schema_version {
                                1 => env.encode_v1_line().len(),
                                2 => env.encode_v2_line().len(),
                                _ => 256,
                            };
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
                            } else {
                                tracing::info_span!("unix.broadcast_lagged", lagged = n as i64)
                                    .in_scope(|| {});
                            }
                            let rst =
                                Arc::new(BroadcastEnvelope::new(DomainEvent::SyncResetRequired {
                                    core_id: local_cid.to_string(),
                                    reason: format!("broadcast_lagged:{n}"),
                                }));
                            let approx = match schema_version {
                                1 => rst.encode_v1_line().len(),
                                2 => rst.encode_v2_line().len(),
                                _ => 128,
                            };
                            batch_bytes = batch_bytes.saturating_add(approx);
                            batch.push(OutFrame::Event(rst));
                            progressed = true;
                            break;
                        }
                        Err(broadcast::error::TryRecvError::Closed) => {
                            *ev_closed = true;
                            break;
                        }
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
    if codec.schema_version() == 1 {
        Cow::Borrowed(env.encode_v1_ws_text())
    } else if codec.schema_version() == 2 {
        Cow::Borrowed(env.encode_v2_ws_text())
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
    if codec.schema_version() == 1 {
        Cow::Borrowed(env.encode_v1_line())
    } else if codec.schema_version() == 2 {
        Cow::Borrowed(env.encode_v2_line())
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
        DomainEvent::StatePatch { .. } => "state_patch",
        DomainEvent::StateSnapshot { .. } => "state_snapshot",
        DomainEvent::PeerStatusChanged(_) => "peer_status",
        DomainEvent::GitPrUpdated { .. } => "git_pr_updated",
        DomainEvent::CleanupStatus { .. } => "cleanup_status",
        DomainEvent::MachinesUpdated { .. } => "machines_updated",
        DomainEvent::DocSynced { .. } => "doc_synced",
        DomainEvent::CoreDisconnected { .. } => "core_disconnected",
        DomainEvent::SyncResetRequired { .. } => "sync_reset_required",
        DomainEvent::LiveUpdated { .. } => "live_updated",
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

    let ws_meta = json!({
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
    tokio::spawn(async move {
        while let Ok((stream, _)) = tcp_listener.accept().await {
            let h = Arc::clone(&hub_ws);
            let tok = expected_token.clone();
            tokio::spawn(async move {
                handle_ws_conn(h, stream, tok).await;
            });
        }
    });

    let hub_local = Arc::clone(&hub);
    tokio::spawn(async move {
        while let Ok(stream) = local_listener.accept().await {
            let h = Arc::clone(&hub_local);
            tokio::spawn(async move {
                handle_local_conn(h, stream).await;
            });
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

async fn negotiate_first_frame(
    hub: &Hub,
    raw: &str,
    expected_token: Option<&str>,
    allow_peer_hello: bool,
) -> Result<(Arc<dyn WireCodec>, Value, String, bool, String), (Value, u16)> {
    let range = server_schema_range();
    let local_cid = hub.local_core_id().await;

    match parse_handshake_frame(raw) {
        Ok(HandshakeFrame::Hello { id, token, client }) => {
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
                        "capabilities": ["ssh-hub", "fs-rpc", "sqlite-wal", "protocol-describe"],
                    });
                    Ok((
                        codec,
                        welcome,
                        client.kind,
                        client.subscribe_events,
                        local_cid,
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
                    });
                    Ok((codec, welcome, "peer".to_string(), true, local_cid))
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
        req: DomainRequest,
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
        Ok(req) => DecodedFrame::Ready { id, method, req },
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
) -> String {
    match hub.handle_local_request(codec, req).await {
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
    out_tx: mpsc::UnboundedSender<String>,
    scopes: HashMap<String, mpsc::UnboundedSender<(String, DomainRequest, tracing::Span)>>,
}

impl ConnRequestDispatcher {
    fn new(
        hub: Arc<Hub>,
        codec: Arc<dyn WireCodec>,
        out_tx: mpsc::UnboundedSender<String>,
    ) -> Self {
        Self {
            hub,
            codec,
            out_tx,
            scopes: HashMap::new(),
        }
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
                let _ = self.out_tx.send(reply);
            }
            DecodedFrame::Ready { id, method, req } => {
                req_span.record("rpc.method", method.as_str());
                if let Some(scope) = req.mutation_scope() {
                    if let Some(tx) = self.scopes.get(&scope) {
                        if tx.send((id.clone(), req.clone(), req_span.clone())).is_ok() {
                            return;
                        }
                    }
                    let (scope_tx, mut scope_rx) =
                        mpsc::unbounded_channel::<(String, DomainRequest, tracing::Span)>();
                    let h = Arc::clone(&self.hub);
                    let c = Arc::clone(&self.codec);
                    let out = self.out_tx.clone();
                    tokio::spawn(async move {
                        while let Some((item_id, item_req, item_span)) = scope_rx.recv().await {
                            if out.is_closed() {
                                break;
                            }
                            let resp_str = async {
                                let s = execute_decoded_request(&h, c.as_ref(), &item_id, item_req)
                                    .await;
                                tracing::Span::current().record("res.bytes", s.len() as i64);
                                s
                            }
                            .instrument(item_span)
                            .await;
                            if out.send(resp_str).is_err() {
                                break;
                            }
                        }
                    });
                    let _ = scope_tx.send((id, req, req_span));
                    self.scopes.insert(scope, scope_tx);
                } else {
                    let h = Arc::clone(&self.hub);
                    let c = Arc::clone(&self.codec);
                    let out = self.out_tx.clone();
                    tokio::spawn(
                        async move {
                            if out.is_closed() {
                                return;
                            }
                            let s = execute_decoded_request(&h, c.as_ref(), &id, req).await;
                            tracing::Span::current().record("res.bytes", s.len() as i64);
                            let _ = out.send(s);
                        }
                        .instrument(req_span),
                    );
                }
            }
        }
    }
}

async fn handle_ws_conn(hub: Arc<Hub>, stream: TcpStream, expected_token: String) {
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
                return;
            }
        };

    let hs_span = tracing::info_span!(
        "ws.handshake",
        transport = "ws",
        client.schema = tracing::field::Empty,
        client.kind = tracing::field::Empty
    );
    let (codec, client_kind, subscribe_events, local_cid): (
        Arc<dyn WireCodec>,
        String,
        bool,
        String,
    ) = match negotiate_first_frame(&hub, &first_raw, Some(&expected_token), false)
        .instrument(hs_span)
        .await
    {
        Ok((codec, welcome, client_kind, subscribe_events, local_cid)) => {
            if ws_tx
                .send(Message::Text(
                    serde_json::to_string(&welcome).unwrap_or_default().into(),
                ))
                .await
                .is_err()
            {
                return;
            }
            (codec, client_kind, subscribe_events, local_cid)
        }
        Err((err_json, close_code)) => {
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
            return;
        }
    };

    let _app_guard = AppClientGuard::maybe_track(&hub, &client_kind);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let mut ev_rx = subscribe_events.then(|| hub.events.subscribe());
    let codec_ev = Arc::clone(&codec);
    let cid_ev = local_cid.clone();

    let writer_task = tokio::spawn(async move {
        let mut batch: Vec<OutFrame> = Vec::with_capacity(MAX_BATCH_FRAMES);
        let mut out_closed = false;
        let mut ev_closed = ev_rx.is_none();
        let schema_version = codec_ev.schema_version();

        loop {
            batch.clear();
            let mut initial_bytes = 0usize;
            if out_closed && ev_closed {
                break;
            }
            tokio::select! {
                biased;
                res = out_rx.recv(), if !out_closed => {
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
                            initial_bytes = match schema_version {
                                1 => env.encode_v1_ws_text().len(),
                                2 => env.encode_v2_ws_text().len(),
                                _ => 256,
                            };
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
                            initial_bytes = match schema_version {
                                1 => rst.encode_v1_ws_text().len(),
                                2 => rst.encode_v2_ws_text().len(),
                                _ => 128,
                            };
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
                fill_coalesced_batch(
                    &mut batch,
                    initial_bytes,
                    &mut out_rx,
                    ev_rx.as_mut(),
                    &mut out_closed,
                    &mut ev_closed,
                    schema_version,
                    "ws.broadcast_lagged",
                    &cid_ev,
                );

                let frames = batch.len() as i64;
                let events_count = batch
                    .iter()
                    .filter(|f| matches!(f, OutFrame::Event(_)))
                    .count() as i64;

                let send_res = if events_count > 0 {
                    let send_span = tracing::info_span!(
                        "ws.broadcast_send",
                        bytes = tracing::field::Empty,
                        frames = frames,
                        events = events_count
                    );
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
                    .instrument(send_span)
                    .await
                } else {
                    async {
                        for frame in batch.drain(..) {
                            if let OutFrame::Rpc(txt) = frame {
                                ws_tx.feed(Message::Text(txt.into())).await?;
                            }
                        }
                        ws_tx.flush().await?;
                        Ok::<(), tokio_tungstenite::tungstenite::Error>(())
                    }
                    .await
                };

                if send_res.is_err() {
                    break;
                }
            }
            if out_closed && ev_closed {
                break;
            }
        }
    });

    let mut dispatcher = ConnRequestDispatcher::new(Arc::clone(&hub), Arc::clone(&codec), out_tx);
    while let Some(msg_res) = ws_rx.next().await {
        match msg_res {
            Ok(Message::Text(txt)) => {
                dispatcher.dispatch(&txt, "ws.request");
            }
            Ok(Message::Close(_)) | Err(_) => break,
            _ => {}
        }
    }
    drop(dispatcher);

    writer_task.abort();
}

async fn handle_local_conn(hub: Arc<Hub>, stream: LocalServerStream) {
    let (read_half, mut write_half) = split_server(stream);
    let mut reader = BufReader::new(read_half);
    let mut first_line = String::new();
    match tokio::time::timeout(
        std::time::Duration::from_secs(10),
        reader.read_line(&mut first_line),
    )
    .await
    {
        Ok(Ok(n)) if n > 0 => {}
        _ => return,
    }

    if let Ok(Value::Object(ref obj)) = serde_json::from_str::<Value>(first_line.trim()) {
        if obj.get("type").and_then(|x| x.as_str()) == Some("daemon_shutdown") {
            let _ = write_half
                .write_all(b"{\"type\":\"daemon_shutdown_ack\",\"ok\":true}\n")
                .await;
            let _ = write_half.flush().await;
            hub.shutdown();
            return;
        }
    }

    let local_transport = if cfg!(windows) { "named_pipe" } else { "unix" };
    let hs_span = tracing::info_span!(
        "local.handshake",
        transport = local_transport,
        client.schema = tracing::field::Empty,
        client.kind = tracing::field::Empty
    );
    let (codec, subscribe_events, local_cid): (Arc<dyn WireCodec>, bool, String) =
        match negotiate_first_frame(&hub, first_line.trim(), None, true)
            .instrument(hs_span)
            .await
        {
            Ok((codec, welcome, _client_kind, subscribe_events, local_cid)) => {
                let mut s = serde_json::to_string(&welcome).unwrap_or_default();
                s.push('\n');
                if write_half.write_all(s.as_bytes()).await.is_err()
                    || write_half.flush().await.is_err()
                {
                    return;
                }
                (codec, subscribe_events, local_cid)
            }
            Err((err_json, _)) => {
                let mut s = serde_json::to_string(&err_json).unwrap_or_default();
                s.push('\n');
                let _ = write_half.write_all(s.as_bytes()).await;
                let _ = write_half.flush().await;
                return;
            }
        };

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let mut ev_rx = subscribe_events.then(|| hub.events.subscribe());
    let codec_ev = Arc::clone(&codec);
    let cid_ev = local_cid.clone();

    let writer_task = tokio::spawn(async move {
        let mut writer = BufWriter::with_capacity(64 * 1024, write_half);
        let mut batch: Vec<OutFrame> = Vec::with_capacity(MAX_BATCH_FRAMES);
        let mut out_closed = false;
        let mut ev_closed = ev_rx.is_none();
        let schema_version = codec_ev.schema_version();

        loop {
            batch.clear();
            let mut initial_bytes = 0usize;
            if out_closed && ev_closed {
                break;
            }
            tokio::select! {
                biased;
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
                            initial_bytes = match schema_version {
                                1 => env.encode_v1_line().len(),
                                2 => env.encode_v2_line().len(),
                                _ => 256,
                            };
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
                            initial_bytes = match schema_version {
                                1 => rst.encode_v1_line().len(),
                                2 => rst.encode_v2_line().len(),
                                _ => 128,
                            };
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
                fill_coalesced_batch(
                    &mut batch,
                    initial_bytes,
                    &mut out_rx,
                    ev_rx.as_mut(),
                    &mut out_closed,
                    &mut ev_closed,
                    schema_version,
                    "unix.broadcast_lagged",
                    &cid_ev,
                );

                let frames = batch.len() as i64;
                let events_count = batch
                    .iter()
                    .filter(|f| matches!(f, OutFrame::Event(_)))
                    .count() as i64;

                let send_res = if events_count > 0 {
                    let send_span = tracing::info_span!(
                        "unix.broadcast_send",
                        bytes = tracing::field::Empty,
                        frames = frames,
                        events = events_count
                    );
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
                    .instrument(send_span)
                    .await
                } else {
                    async {
                        for frame in batch.drain(..) {
                            if let OutFrame::Rpc(txt) = frame {
                                writer.write_all(txt.as_bytes()).await?;
                                writer.write_all(b"\n").await?;
                            }
                        }
                        writer.flush().await?;
                        std::io::Result::Ok(())
                    }
                    .await
                };

                if send_res.is_err() {
                    break;
                }
            }
            if out_closed && ev_closed {
                break;
            }
        }
    });

    let mut dispatcher = ConnRequestDispatcher::new(Arc::clone(&hub), Arc::clone(&codec), out_tx);
    loop {
        let mut buf = String::new();
        match reader.read_line(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let tr = buf.trim().to_string();
                if tr.is_empty() {
                    continue;
                }
                dispatcher.dispatch(&tr, "unix.request");
            }
        }
    }
    drop(dispatcher);

    writer_task.abort();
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
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();

        for i in 0..40 {
            out_tx.send(format!("rpc-{i}")).unwrap();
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
        );
        assert_eq!(batch.len(), MAX_BATCH_FRAMES);

        // Byte cap check
        drop(ev_rx);
        let (big_tx, mut big_rx) = mpsc::unbounded_channel::<String>();
        let mut ev_rx2 = bus.subscribe();
        let big = "x".repeat(MAX_BATCH_BYTES + 10);
        big_tx.send(big.clone()).unwrap();
        big_tx.send("after".into()).unwrap();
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

        let (_out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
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
        let srv = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_ws_conn(hub_srv, stream, tok_srv).await;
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
                "schema_version": 1,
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

    #[tokio::test]
    async fn conn_request_dispatcher_serializes_same_scope_fifo() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = build_ws_test_hub(tmp.path()).await;
        hub.store
            .upsert_thread(&crate::protocol::domain::ThreadRecord {
                id: "tb-fifo".into(),
                space_id: "sp1".into(),
                title: "Initial".into(),
                ..Default::default()
            })
            .unwrap();
        let codec = codec_for(1).expect("codec v1");
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        let mut dispatcher = ConnRequestDispatcher::new(Arc::clone(&hub), codec, out_tx);

        // Send 3 renames on the same thread in strict order + an un-scoped protocol.describe
        for (idx, name) in ["FirstTitle", "SecondTitle", "FinalFifoTitle"]
            .iter()
            .enumerate()
        {
            let msg = json!({
                "type": "req",
                "id": format!("ren-{idx}"),
                "method": "thread.rename",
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
        assert!(replies
            .iter()
            .any(|v| v["id"] == "desc-1" && v["ok"] == true));
        let stored = hub.store.get_thread("tb-fifo").unwrap().unwrap();
        assert_eq!(stored.title, "FinalFifoTitle");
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
        assert!(crate::platform::connect_local(&hub.paths.daemon_sock_path)
            .await
            .is_ok());
        hub.shutdown();
    }

    #[test]
    fn v1_connection_filters_live_updated_while_v2_receives_it() {
        let bus = crate::protocol::EventBus::new(16);
        let mut rx1 = bus.subscribe();
        let mut rx2 = bus.subscribe();
        let _ = bus.send(DomainEvent::LiveUpdated {
            core_id: "c1".into(),
            machine: None,
            threads: std::collections::BTreeMap::new(),
        });
        let _ = bus.send(DomainEvent::CleanupStatus {
            core_id: "c1".into(),
            cleanup: json!({ "running": false }),
        });

        let mut b1 = Vec::new();
        let mut oc = false;
        let mut ec = false;
        fill_coalesced_batch(
            &mut b1,
            0,
            &mut mpsc::unbounded_channel().1,
            Some(&mut rx1),
            &mut oc,
            &mut ec,
            1,
            "ws.broadcast_lagged",
            "c1",
        );
        assert_eq!(b1.len(), 1);
        match &b1[0] {
            OutFrame::Event(env) => assert_eq!(env.event.event_name(), "cleanup.status"),
            OutFrame::Rpc(_) => panic!("expected event frame"),
        }

        let mut b2 = Vec::new();
        fill_coalesced_batch(
            &mut b2,
            0,
            &mut mpsc::unbounded_channel().1,
            Some(&mut rx2),
            &mut oc,
            &mut ec,
            2,
            "ws.broadcast_lagged",
            "c1",
        );
        assert_eq!(b2.len(), 2);
    }
}
