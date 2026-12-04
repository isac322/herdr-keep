pub mod domain;
pub mod v1;
pub mod v2;

include!(concat!(env!("OUT_DIR"), "/schema_build_info.rs"));

use domain::{ClientIdentity, DomainEvent, DomainRequest, SchemaRange};
use serde_json::{value::RawValue, Value};
use std::sync::{Arc, OnceLock};
use thiserror::Error;
use tokio::sync::broadcast;

pub const fn server_schema_range() -> SchemaRange {
    SchemaRange {
        min: SERVER_MIN_SCHEMA_VERSION,
        max: SERVER_MAX_SCHEMA_VERSION,
    }
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum NegotiateError {
    #[error("Server schema range [{min}, {max}] is older than client schema {client_schema}")]
    ServerTooOld {
        client_schema: u32,
        min: u32,
        max: u32,
    },
    #[error("Client schema {client_schema} is older than minimum supported {min} (range [{min}, {max}])")]
    ClientTooOld {
        client_schema: u32,
        min: u32,
        max: u32,
    },
    #[error("Peer schema ranges [{local_min}, {local_max}] and [{remote_min}, {remote_max}] do not overlap")]
    PeerIncompatible {
        local_min: u32,
        local_max: u32,
        remote_min: u32,
        remote_max: u32,
    },
}

impl NegotiateError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ServerTooOld { .. } => "server_too_old",
            Self::ClientTooOld { .. } => "client_too_old",
            Self::PeerIncompatible { .. } => "peer_version_incompatible",
        }
    }

    pub fn ws_close_code(&self) -> u16 {
        match self {
            Self::ServerTooOld { .. } => 4400,
            Self::ClientTooOld { .. } => 4401,
            Self::PeerIncompatible { .. } => 4402,
        }
    }
}

pub fn negotiate_client(client_schema: u32, range: SchemaRange) -> Result<u32, NegotiateError> {
    if client_schema > range.max {
        return Err(NegotiateError::ServerTooOld {
            client_schema,
            min: range.min,
            max: range.max,
        });
    }
    if client_schema < range.min {
        return Err(NegotiateError::ClientTooOld {
            client_schema,
            min: range.min,
            max: range.max,
        });
    }
    Ok(client_schema)
}

pub fn negotiate_peer(local: SchemaRange, remote: SchemaRange) -> Result<u32, NegotiateError> {
    let hi = local.max.min(remote.max);
    let lo = local.min.max(remote.min);
    if lo <= hi {
        Ok(hi)
    } else {
        Err(NegotiateError::PeerIncompatible {
            local_min: local.min,
            local_max: local.max,
            remote_min: remote.min,
            remote_max: remote.max,
        })
    }
}

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("invalid_params: {0}")]
    InvalidParams(String),
    #[error("unknown_method: {0}")]
    UnknownMethod(String),
}

pub enum RpcResult {
    Json(Value),
    Raw(Box<RawValue>),
}

impl From<Value> for RpcResult {
    fn from(v: Value) -> Self {
        Self::Json(v)
    }
}

pub trait WireCodec: Send + Sync {
    #[allow(dead_code)]
    fn schema_version(&self) -> u32;
    fn decode_request(&self, method: &str, params: Value) -> Result<DomainRequest, ProtocolError>;
    fn encode_request(&self, req: &DomainRequest) -> (String, Value);
    fn encode_response(&self, id: &str, result: Value) -> Value;
    fn encode_response_raw(&self, _id: &str, _result: &RawValue) -> Option<String> {
        None
    }
    fn encode_error(&self, id: &str, code: &str, message: &str, details: Option<Value>) -> Value;
    fn encode_event(&self, event: &DomainEvent) -> Value;
    fn encode_event_line(&self, event: &DomainEvent) -> String {
        let frame = self.encode_event(event);
        let mut line = serde_json::to_string(&frame).unwrap_or_else(|_| "{}".to_string());
        line.push('\n');
        line
    }
    fn describe(&self) -> Value;
}

pub struct BroadcastEnvelope {
    pub event: DomainEvent,
    v1_line: OnceLock<String>,
    v2_line: OnceLock<String>,
}

impl BroadcastEnvelope {
    pub fn new(event: DomainEvent) -> Self {
        Self {
            event,
            v1_line: OnceLock::new(),
            v2_line: OnceLock::new(),
        }
    }

    pub fn encode_v1_line(&self) -> &str {
        self.v1_line.get_or_init(|| {
            let span = tracing::info_span!(
                "hub.broadcast_encode",
                event = self.event.event_name(),
                schema_version = 1_i64,
                bytes = tracing::field::Empty
            );
            let _g = span.enter();
            let line = v1::V1Codec.encode_event_line(&self.event);
            span.record("bytes", line.len() as u64);
            line
        })
    }

    pub fn encode_v1_ws_text(&self) -> &str {
        let line = self.encode_v1_line();
        line.strip_suffix('\n').unwrap_or(line)
    }

    pub fn encode_v2_line(&self) -> &str {
        self.v2_line.get_or_init(|| {
            let span = tracing::info_span!(
                "hub.broadcast_encode",
                event = self.event.event_name(),
                schema_version = 2_i64,
                bytes = tracing::field::Empty
            );
            let _g = span.enter();
            let line = v2::V2Codec.encode_event_line(&self.event);
            span.record("bytes", line.len() as u64);
            line
        })
    }

    pub fn encode_v2_ws_text(&self) -> &str {
        let line = self.encode_v2_line();
        line.strip_suffix('\n').unwrap_or(line)
    }
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<Arc<BroadcastEnvelope>>,
}

impl EventBus {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity);
        Self { tx }
    }

    pub fn send(
        &self,
        event: DomainEvent,
    ) -> Result<usize, broadcast::error::SendError<Arc<BroadcastEnvelope>>> {
        self.tx.send(Arc::new(BroadcastEnvelope::new(event)))
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<BroadcastEnvelope>> {
        self.tx.subscribe()
    }
}

pub fn codec_for(version: u32) -> Option<Arc<dyn WireCodec>> {
    match version {
        1 => Some(Arc::new(v1::V1Codec)),
        2 => Some(Arc::new(v2::V2Codec)),
        _ => None,
    }
}

#[derive(Debug)]
#[allow(dead_code)]
pub enum HandshakeFrame {
    Hello {
        id: String,
        token: Option<String>,
        client: ClientIdentity,
        replace_slot: bool,
        slot_id: Option<String>,
    },
    PeerHello {
        id: String,
        peer_core_id: String,
        peer_version: String,
        schema_range: SchemaRange,
    },
}

pub fn parse_handshake_frame(
    raw: &str,
) -> Result<HandshakeFrame, (Option<String>, &'static str, String)> {
    let v: Value = serde_json::from_str(raw)
        .map_err(|e| (None, "invalid_params", format!("Invalid JSON: {}", e)))?;
    let obj = v.as_object().ok_or_else(|| {
        (
            None,
            "invalid_params",
            "Handshake frame must be a JSON object".to_string(),
        )
    })?;
    let id = obj.get("id").and_then(|x| x.as_str()).map(str::to_string);
    let typ = obj.get("type").and_then(|x| x.as_str()).unwrap_or("");
    match typ {
        "hello" => {
            let fid = id.unwrap_or_else(|| "hello".to_string());
            let token = obj
                .get("token")
                .and_then(|x| x.as_str())
                .map(str::to_string);
            let client_val = obj.get("client").cloned().ok_or_else(|| {
                (
                    Some(fid.clone()),
                    "invalid_params",
                    "hello.client object is required".to_string(),
                )
            })?;
            let client: ClientIdentity = serde_json::from_value(client_val).map_err(|e| {
                (
                    Some(fid.clone()),
                    "invalid_params",
                    format!("Invalid hello.client: {}", e),
                )
            })?;
            let replace_slot = obj
                .get("replace_slot")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let slot_id = obj
                .get("slot_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            Ok(HandshakeFrame::Hello {
                id: fid,
                token,
                client,
                replace_slot,
                slot_id,
            })
        }
        "peer_hello" => {
            let fid = id.unwrap_or_else(|| "peer-hello".to_string());
            let peer_core_id = obj
                .get("peer_core_id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let peer_version = obj
                .get("peer_version")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let range_val = obj.get("schema_range").cloned().ok_or_else(|| {
                (
                    Some(fid.clone()),
                    "invalid_params",
                    "peer_hello.schema_range is required".to_string(),
                )
            })?;
            let schema_range: SchemaRange = serde_json::from_value(range_val).map_err(|e| {
                (
                    Some(fid.clone()),
                    "invalid_params",
                    format!("Invalid schema_range: {}", e),
                )
            })?;
            Ok(HandshakeFrame::PeerHello {
                id: fid,
                peer_core_id,
                peer_version,
                schema_range,
            })
        }
        _ => Err((
            id,
            "handshake_required",
            "Version handshake (hello or peer_hello) must be the first frame".to_string(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_range_constants_valid() {
        let r = server_schema_range();
        assert!(r.min >= 1);
        assert!(r.min <= r.max);
        assert!(codec_for(r.min).is_some());
    }

    #[test]
    fn client_negotiation_matrix() {
        let range = SchemaRange { min: 2, max: 4 };
        assert_eq!(negotiate_client(2, range), Ok(2));
        assert_eq!(negotiate_client(3, range), Ok(3));
        assert_eq!(negotiate_client(4, range), Ok(4));
        assert_eq!(
            negotiate_client(1, range),
            Err(NegotiateError::ClientTooOld {
                client_schema: 1,
                min: 2,
                max: 4,
            })
        );
        assert_eq!(
            negotiate_client(5, range),
            Err(NegotiateError::ServerTooOld {
                client_schema: 5,
                min: 2,
                max: 4,
            })
        );
    }

    #[test]
    fn peer_negotiation_matrix() {
        assert_eq!(
            negotiate_peer(
                SchemaRange { min: 1, max: 3 },
                SchemaRange { min: 2, max: 5 }
            ),
            Ok(3)
        );
        assert_eq!(
            negotiate_peer(
                SchemaRange { min: 1, max: 1 },
                SchemaRange { min: 1, max: 1 }
            ),
            Ok(1)
        );
        let err = negotiate_peer(
            SchemaRange { min: 1, max: 2 },
            SchemaRange { min: 3, max: 4 },
        )
        .unwrap_err();
        assert_eq!(err.code(), "peer_version_incompatible");
    }

    #[test]
    fn broadcast_envelope_matches_v1_codec_exact_shape() {
        let ev = DomainEvent::StatePatch {
            core_id: "core-1".to_string(),
            machine: Some("m1".to_string()),
            seq: 42,
            kind: "thread".to_string(),
            entity_id: "t1".to_string(),
            payload: serde_json::json!({"id": "t1", "title": "hi"}),
        };
        let env = BroadcastEnvelope::new(ev.clone());
        let expected: Value = v1::V1Codec.encode_event(&ev);
        let parsed: Value = serde_json::from_str(env.encode_v1_ws_text()).unwrap();
        assert_eq!(parsed, expected);
        assert!(env.encode_v1_line().ends_with('\n'));
        assert!(!env.encode_v1_ws_text().ends_with('\n'));
        // Second call returns cached pointer
        assert_eq!(env.encode_v1_line().as_ptr(), env.encode_v1_line().as_ptr());
    }

    #[test]
    fn v1_codec_encode_response_raw_matches_encode_response() {
        let codec = codec_for(1).unwrap();
        let payload = serde_json::json!({"headSeq": 7, "ok": true});
        let raw = serde_json::value::to_raw_value(&payload).unwrap();
        let raw_json = codec.encode_response_raw("req-9", &raw).unwrap();
        let parsed: Value = serde_json::from_str(&raw_json).unwrap();
        let expected = codec.encode_response("req-9", payload);
        assert_eq!(parsed, expected);
    }

    #[test]
    fn v2_codec_negotiates_and_encodes_live_updated() {
        let range = server_schema_range();
        assert_eq!(range.max, 2);
        assert_eq!(negotiate_client(2, range), Ok(2));
        let codec2 = codec_for(2).expect("codec v2");
        assert_eq!(codec2.schema_version(), 2);
        let desc = codec2.describe();
        let methods = desc["methods"].as_array().unwrap();
        assert!(methods.iter().any(|v| v == "thread.kill_child"));
        assert!(methods.iter().any(|v| v == "thread.detach_child"));
        assert!(methods.iter().any(|v| v == "thread.reattach_child"));

        let ev = DomainEvent::LiveUpdated {
            core_id: "c1".into(),
            machine: None,
            threads: std::collections::BTreeMap::new(),
        };
        let env = BroadcastEnvelope::new(ev.clone());
        let parsed: Value = serde_json::from_str(env.encode_v2_ws_text()).unwrap();
        assert_eq!(parsed["event"], "live.updated");
        assert!(env.encode_v2_line().ends_with('\n'));
    }
}
