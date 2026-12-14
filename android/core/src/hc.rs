//! herdr-core client over `hc connect` (plain hello, then framed mode).
//!
//! Frame: `[channel u32 LE][kind u8][len u32 LE][payload]`. Channel 0 carries
//! JSON-RPC; other channels carry attach streams and event subscriptions.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::CoreError;

pub const DATA: u8 = 0;
pub const CREDIT: u8 = 1;
pub const CLOSE: u8 = 2;
pub const RESIZE: u8 = 3;
pub const AUTOMATIC_INPUT: u8 = 6;

const MAX_FRAME: usize = 16 * 1024 * 1024;

#[derive(Debug)]
pub enum StreamMsg {
    Data(Vec<u8>),
    Resize(u16, u16),
    Close(String),
}

type Pending = oneshot::Sender<Result<Value, CoreError>>;

pub struct Hc {
    out: mpsc::UnboundedSender<Vec<u8>>,
    pending: Mutex<HashMap<u64, Pending>>,
    next_id: AtomicU64,
    streams: Mutex<Streams>,
    closed: AtomicBool,
    pub hello: Value,
}

#[derive(Default)]
struct Streams {
    live: HashMap<u32, mpsc::UnboundedSender<StreamMsg>>,
    /// Frames that arrived before the caller registered the channel (the
    /// attach reply and its first paint race on the reader task).
    early: HashMap<u32, Vec<StreamMsg>>,
}

pub fn encode(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(9 + payload.len());
    f.extend_from_slice(&channel.to_le_bytes());
    f.push(kind);
    f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    f.extend_from_slice(payload);
    f
}

pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;
pub type CloseSink = Arc<dyn Fn(String) + Send + Sync>;

impl Hc {
    pub async fn start<S>(
        stream: S,
        on_event: EventSink,
        on_close: CloseSink,
    ) -> Result<Arc<Hc>, CoreError>
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (r, mut w) = tokio::io::split(stream);
        let mut r = BufReader::new(r);
        let hello = json!({"jsonrpc":"2.0","id":0,"method":"hello","params":{"generation":1,"framed":true}});
        w.write_all(format!("{hello}\n").as_bytes())
            .await
            .map_err(CoreError::other)?;
        w.flush().await.map_err(CoreError::other)?;
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(15), r.read_line(&mut line))
            .await
            .map_err(|_| CoreError::Unavailable {
                detail: "herdr-core did not answer hello".into(),
            })?
            .map_err(CoreError::other)?;
        if n == 0 {
            return Err(CoreError::Unavailable {
                detail: "herdr-core (hc) is not installed or did not start".into(),
            });
        }
        let reply: Value =
            serde_json::from_str(line.trim()).map_err(|e| CoreError::Unavailable {
                detail: format!("unexpected hc output: {e}: {}", line.trim()),
            })?;
        if let Some(err) = reply.get("error") {
            return Err(rpc_error(err));
        }
        let result = reply.get("result").cloned().unwrap_or(Value::Null);
        if result.get("framed").and_then(Value::as_bool) != Some(true) {
            return Err(CoreError::Unavailable {
                detail: "herdr-core refused framed mode".into(),
            });
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let hc = Arc::new(Hc {
            out: tx,
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            streams: Mutex::new(Streams::default()),
            closed: AtomicBool::new(false),
            hello: result,
        });

        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if w.write_all(&frame).await.is_err() {
                    break;
                }
                // Coalesce whatever else is queued before flushing.
                while let Ok(more) = rx.try_recv() {
                    if w.write_all(&more).await.is_err() {
                        return;
                    }
                }
                if w.flush().await.is_err() {
                    break;
                }
            }
        });

        let reader = hc.clone();
        tokio::spawn(async move {
            let reason = match reader.read_loop(&mut r, &on_event).await {
                Ok(()) => "herdr-core closed the connection".to_string(),
                Err(e) => e.to_string(),
            };
            reader.shutdown(&reason);
            on_close(reason);
        });
        Ok(hc)
    }

    async fn read_loop<R: AsyncRead + Unpin>(
        &self,
        r: &mut R,
        on_event: &EventSink,
    ) -> Result<(), CoreError> {
        let mut head = [0u8; 9];
        loop {
            match r.read_exact(&mut head).await {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
                Err(e) => return Err(CoreError::other(e)),
            }
            let channel = u32::from_le_bytes(head[0..4].try_into().unwrap());
            let kind = head[4];
            let len = u32::from_le_bytes(head[5..9].try_into().unwrap()) as usize;
            if len > MAX_FRAME {
                return Err(CoreError::other(format!("frame too large: {len}")));
            }
            let mut payload = vec![0u8; len];
            r.read_exact(&mut payload).await.map_err(CoreError::other)?;
            if channel == 0 {
                if kind == DATA {
                    self.on_rpc(&payload, on_event);
                }
                continue;
            }
            let msg = match kind {
                DATA => StreamMsg::Data(payload),
                RESIZE if payload.len() >= 4 => StreamMsg::Resize(
                    u16::from_le_bytes([payload[0], payload[1]]),
                    u16::from_le_bytes([payload[2], payload[3]]),
                ),
                CLOSE => StreamMsg::Close(String::from_utf8_lossy(&payload).into_owned()),
                _ => continue,
            };
            let is_close = matches!(msg, StreamMsg::Close(_));
            let mut s = self.streams.lock().unwrap();
            if let Some(tx) = s.live.get(&channel) {
                let _ = tx.send(msg);
                if is_close {
                    s.live.remove(&channel);
                }
            } else {
                s.early.entry(channel).or_default().push(msg);
            }
        }
    }

    fn on_rpc(&self, payload: &[u8], on_event: &EventSink) {
        let Ok(v) = serde_json::from_slice::<Value>(payload) else {
            log::warn!("hc: bad json on channel 0");
            return;
        };
        match v.get("id").and_then(Value::as_u64) {
            Some(id) => {
                if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
                    let res = match v.get("error") {
                        Some(err) => Err(rpc_error(err)),
                        None => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = tx.send(res);
                }
            }
            None => on_event(v),
        }
    }

    fn shutdown(&self, reason: &str) {
        self.closed.store(true, Ordering::SeqCst);
        for (_, tx) in self.pending.lock().unwrap().drain() {
            let _ = tx.send(Err(CoreError::Closed));
        }
        let mut s = self.streams.lock().unwrap();
        for (_, tx) in s.live.drain() {
            let _ = tx.send(StreamMsg::Close(
                json!({"reason":"disconnected","detail":reason}).to_string(),
            ));
        }
        s.early.clear();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub async fn call(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CoreError> {
        if self.is_closed() {
            return Err(CoreError::Closed);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let msg = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        self.send(0, DATA, msg.to_string().as_bytes());
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(CoreError::Closed),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(CoreError::Rpc {
                    kind: "timeout".into(),
                    detail: format!("{method} timed out"),
                })
            }
        }
    }

    pub fn send(&self, channel: u32, kind: u8, payload: &[u8]) {
        let _ = self.out.send(encode(channel, kind, payload));
    }

    pub fn credit(&self, channel: u32, bytes: usize) {
        if bytes > 0 {
            self.send(channel, CREDIT, &(bytes as u32).to_le_bytes());
        }
    }

    /// Route a channel's frames to `tx`, replaying anything that arrived early.
    pub fn register(&self, channel: u32, tx: mpsc::UnboundedSender<StreamMsg>) {
        let mut s = self.streams.lock().unwrap();
        let mut closed = false;
        for msg in s.early.remove(&channel).unwrap_or_default() {
            closed |= matches!(msg, StreamMsg::Close(_));
            let _ = tx.send(msg);
        }
        if !closed {
            s.live.insert(channel, tx);
        }
    }

    pub fn unregister(&self, channel: u32) {
        let mut s = self.streams.lock().unwrap();
        s.live.remove(&channel);
        s.early.remove(&channel);
    }

    pub fn has_feature(&self, f: &str) -> bool {
        self.hello
            .get("features")
            .and_then(Value::as_array)
            .is_some_and(|a| a.iter().any(|x| x.as_str() == Some(f)))
    }
}

pub fn rpc_error(err: &Value) -> CoreError {
    let kind = err
        .pointer("/data/kind")
        .or_else(|| err.get("code"))
        .map(|k| {
            k.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| k.to_string())
        })
        .unwrap_or_else(|| "error".into());
    let detail = err
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("error")
        .to_owned();
    CoreError::Rpc { kind, detail }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_layout_matches_spec() {
        let f = encode(7, RESIZE, &[80, 0, 24, 0]);
        assert_eq!(&f[0..4], &7u32.to_le_bytes());
        assert_eq!(f[4], RESIZE);
        assert_eq!(&f[5..9], &4u32.to_le_bytes());
        assert_eq!(&f[9..], &[80, 0, 24, 0]);
    }

    #[test]
    fn rpc_error_prefers_stable_kind() {
        let e = rpc_error(
            &json!({"code":-32000,"message":"no terminal t9","data":{"kind":"not_found"}}),
        );
        match e {
            CoreError::Rpc { kind, detail } => {
                assert_eq!(kind, "not_found");
                assert_eq!(detail, "no terminal t9");
            }
            _ => panic!(),
        }
    }
}
