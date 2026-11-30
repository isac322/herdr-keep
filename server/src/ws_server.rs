use crate::config::write_atomic_private;
use crate::hub::Hub;
use crate::platform::{split_server, LocalListener, LocalServerStream};
use crate::protocol::domain::DomainEvent;
use crate::protocol::{
    codec_for, negotiate_client, negotiate_peer, parse_handshake_frame, server_schema_range,
    BroadcastEnvelope, HandshakeFrame, RpcResult, WireCodec, SERVER_RELEASE_VERSION,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::borrow::Cow;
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

#[allow(clippy::too_many_arguments)]
fn fill_coalesced_batch(
    batch: &mut Vec<OutFrame>,
    initial_bytes: usize,
    out_rx: &mut mpsc::UnboundedReceiver<String>,
    ev_rx: &mut broadcast::Receiver<Arc<BroadcastEnvelope>>,
    out_closed: &mut bool,
    ev_closed: &mut bool,
    schema_version: u32,
    lagged_span_name: &'static str,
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
            match ev_rx.try_recv() {
                Ok(env) => {
                    let approx = if schema_version == 1 {
                        env.encode_v1_line().len()
                    } else {
                        256
                    };
                    batch_bytes = batch_bytes.saturating_add(approx);
                    batch.push(OutFrame::Event(env));
                    progressed = true;
                }
                Err(broadcast::error::TryRecvError::Empty) => {}
                Err(broadcast::error::TryRecvError::Lagged(n)) => {
                    if lagged_span_name == "ws.broadcast_lagged" {
                        tracing::info_span!("ws.broadcast_lagged", lagged = n as i64)
                            .in_scope(|| {});
                    } else {
                        tracing::info_span!("unix.broadcast_lagged", lagged = n as i64)
                            .in_scope(|| {});
                    }
                    progressed = true;
                }
                Err(broadcast::error::TryRecvError::Closed) => {
                    *ev_closed = true;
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
        DomainEvent::CoreDisconnected { .. } => "core_disconnected",
    }
}

pub fn generate_hex_token() -> String {
    let mut bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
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

    let mut local_listener = LocalListener::bind(&hub.paths.daemon_sock_path).map_err(|e| {
        format!(
            "Failed to bind {}: {}",
            hub.paths.daemon_sock_path.display(),
            e
        )
    })?;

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
) -> Result<(Arc<dyn WireCodec>, Value, String), (Value, u16)> {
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
                    Ok((codec, welcome, client.kind))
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
                    Ok((codec, welcome, "peer".to_string()))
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

async fn process_request_text(hub: &Arc<Hub>, codec: &dyn WireCodec, raw: &str) -> Option<String> {
    let parsed: Value = match serde_json::from_str(raw.trim()) {
        Ok(v) => v,
        Err(e) => {
            let v =
                codec.encode_error("0", "invalid_params", &format!("Invalid JSON: {}", e), None);
            let s = serde_json::to_string(&v).unwrap_or_default();
            tracing::Span::current().record("res.bytes", s.len() as i64);
            return Some(s);
        }
    };
    let id = parsed
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("0")
        .to_string();
    let method = parsed.get("method").and_then(|v| v.as_str()).unwrap_or("");
    tracing::Span::current().record("rpc.method", method);
    let params = parsed.get("params").cloned().unwrap_or_else(|| json!({}));

    let req = match codec.decode_request(method, params) {
        Ok(r) => r,
        Err(e) => {
            let code = match e {
                crate::protocol::ProtocolError::UnknownMethod(_) => "unknown_method",
                crate::protocol::ProtocolError::InvalidParams(_) => "invalid_params",
            };
            let v = codec.encode_error(&id, code, &e.to_string(), None);
            let s = serde_json::to_string(&v).unwrap_or_default();
            tracing::Span::current().record("res.bytes", s.len() as i64);
            return Some(s);
        }
    };

    let s = match hub.handle_local_request(codec, req).await {
        Ok(RpcResult::Json(res)) => {
            let val = codec.encode_response(&id, res);
            serde_json::to_string(&val).unwrap_or_default()
        }
        Ok(RpcResult::Raw(raw)) => {
            if let Some(encoded) = codec.encode_response_raw(&id, &raw) {
                encoded
            } else {
                let res_val: Value = serde_json::from_str(raw.get()).unwrap_or(Value::Null);
                let val = codec.encode_response(&id, res_val);
                serde_json::to_string(&val).unwrap_or_default()
            }
        }
        Err(e) => {
            let val = codec.encode_error(&id, &e.code, &e.message, e.details);
            serde_json::to_string(&val).unwrap_or_default()
        }
    };
    tracing::Span::current().record("res.bytes", s.len() as i64);
    Some(s)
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
                        serde_json::to_string(&err).unwrap_or_default(),
                    ))
                    .await;
                let _ = ws_tx
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::Library(4408),
                        reason: Cow::Borrowed("handshake_required"),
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
    let (codec, client_kind): (Arc<dyn WireCodec>, String) =
        match negotiate_first_frame(&hub, &first_raw, Some(&expected_token), false)
            .instrument(hs_span)
            .await
        {
            Ok((codec, welcome, client_kind)) => {
                if ws_tx
                    .send(Message::Text(
                        serde_json::to_string(&welcome).unwrap_or_default(),
                    ))
                    .await
                    .is_err()
                {
                    return;
                }
                (codec, client_kind)
            }
            Err((err_json, close_code)) => {
                let _ = ws_tx
                    .send(Message::Text(
                        serde_json::to_string(&err_json).unwrap_or_default(),
                    ))
                    .await;
                let _ = ws_tx
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::Library(close_code),
                        reason: Cow::Owned(
                            err_json
                                .get("code")
                                .and_then(|v| v.as_str())
                                .unwrap_or("handshake_failed")
                                .to_string(),
                        ),
                    })))
                    .await;
                let _ = ws_tx.close().await;
                return;
            }
        };

    let _app_guard = AppClientGuard::maybe_track(&hub, &client_kind);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let mut ev_rx = hub.events.subscribe();
    let codec_ev = Arc::clone(&codec);

    let writer_task = tokio::spawn(async move {
        let mut batch: Vec<OutFrame> = Vec::with_capacity(MAX_BATCH_FRAMES);
        let mut out_closed = false;
        let mut ev_closed = false;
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
                ev_res = ev_rx.recv(), if !ev_closed => {
                    match ev_res {
                        Ok(env) => {
                            initial_bytes = if schema_version == 1 {
                                env.encode_v1_ws_text().len()
                            } else {
                                256
                            };
                            batch.push(OutFrame::Event(env));
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            tracing::info_span!("ws.broadcast_lagged", lagged = n as i64).in_scope(|| {});
                            continue;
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
                    &mut ev_rx,
                    &mut out_closed,
                    &mut ev_closed,
                    schema_version,
                    "ws.broadcast_lagged",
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
                                    ws_tx.feed(Message::Text(txt)).await?;
                                }
                                OutFrame::Event(env) => {
                                    let encoded = encode_ws_event(codec_ev.as_ref(), &env);
                                    total_bytes = total_bytes.saturating_add(encoded.len());
                                    ws_tx.feed(Message::Text(encoded.into_owned())).await?;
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
                                ws_tx.feed(Message::Text(txt)).await?;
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

    while let Some(msg_res) = ws_rx.next().await {
        match msg_res {
            Ok(Message::Text(txt)) => {
                let h = Arc::clone(&hub);
                let c = Arc::clone(&codec);
                let tx = out_tx.clone();
                let req_span = tracing::info_span!(
                    "ws.request",
                    rpc.method = tracing::field::Empty,
                    req.bytes = txt.len() as i64,
                    res.bytes = tracing::field::Empty
                );
                tokio::spawn(
                    async move {
                        if let Some(resp_str) = process_request_text(&h, c.as_ref(), &txt).await {
                            let _ = tx.send(resp_str);
                        }
                    }
                    .instrument(req_span),
                );
            }
            Ok(Message::Close(_)) | Err(_) => break,
            _ => {}
        }
    }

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
    let codec: Arc<dyn WireCodec> = match negotiate_first_frame(&hub, first_line.trim(), None, true)
        .instrument(hs_span)
        .await
    {
        Ok((codec, welcome, _client_kind)) => {
            let mut s = serde_json::to_string(&welcome).unwrap_or_default();
            s.push('\n');
            if write_half.write_all(s.as_bytes()).await.is_err()
                || write_half.flush().await.is_err()
            {
                return;
            }
            codec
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
    let mut ev_rx = hub.events.subscribe();
    let codec_ev = Arc::clone(&codec);

    let writer_task = tokio::spawn(async move {
        let mut writer = BufWriter::with_capacity(64 * 1024, write_half);
        let mut batch: Vec<OutFrame> = Vec::with_capacity(MAX_BATCH_FRAMES);
        let mut out_closed = false;
        let mut ev_closed = false;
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
                ev_res = ev_rx.recv(), if !ev_closed => {
                    match ev_res {
                        Ok(env) => {
                            initial_bytes = if schema_version == 1 {
                                env.encode_v1_line().len()
                            } else {
                                256
                            };
                            batch.push(OutFrame::Event(env));
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            tracing::info_span!("unix.broadcast_lagged", lagged = n as i64).in_scope(|| {});
                            continue;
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
                    &mut ev_rx,
                    &mut out_closed,
                    &mut ev_closed,
                    schema_version,
                    "unix.broadcast_lagged",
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

    loop {
        let mut buf = String::new();
        match reader.read_line(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let tr = buf.trim().to_string();
                if tr.is_empty() {
                    continue;
                }
                let h = Arc::clone(&hub);
                let c = Arc::clone(&codec);
                let tx = out_tx.clone();
                let req_span = tracing::info_span!(
                    "unix.request",
                    rpc.method = tracing::field::Empty,
                    req.bytes = tr.len() as i64,
                    res.bytes = tracing::field::Empty
                );
                tokio::spawn(
                    async move {
                        if let Some(resp_str) = process_request_text(&h, c.as_ref(), &tr).await {
                            let _ = tx.send(resp_str);
                        }
                    }
                    .instrument(req_span),
                );
            }
        }
    }

    writer_task.abort();
}

#[cfg(test)]
mod tests {
    use super::*;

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
            &mut ev_rx,
            &mut out_closed,
            &mut ev_closed,
            1,
            "ws.broadcast_lagged",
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
            &mut ev_rx2,
            &mut out_closed,
            &mut ev_closed,
            1,
            "ws.broadcast_lagged",
        );
        assert_eq!(batch2.len(), 1);
    }

    #[test]
    fn ct_eq_checks_length_and_bytes() {
        assert!(ct_eq(b"secret-123", b"secret-123"));
        assert!(!ct_eq(b"secret-123", b"secret-124"));
        assert!(!ct_eq(b"secret-123", b"secret-12"));
        assert!(ct_eq(b"", b""));
    }
}
