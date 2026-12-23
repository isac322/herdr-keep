//! herdr-core client over `hc connect` (plain hello, then framed mode).
//!
//! Frame: `[channel u32 LE][kind u8][len u32 LE][payload]`. Channel 0 carries
//! JSON-RPC; other channels carry attach streams and event subscriptions.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::CoreError;
use crate::lines::read_line;

pub const DATA: u8 = 0;
pub const CREDIT: u8 = 1;
pub const CLOSE: u8 = 2;
pub const RESIZE: u8 = 3;
pub const AUTOMATIC_INPUT: u8 = 6;

const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_HELLO: usize = 1024 * 1024;
/// Everything held for channels nobody has registered yet; a first paint is far smaller.
const MAX_EARLY: usize = 16 * 1024 * 1024;
/// Charged per held message so that empty frames count too.
const EARLY_OVERHEAD: usize = 4096;

#[derive(Debug)]
pub enum StreamMsg {
    Data(Vec<u8>),
    Resize(u16, u16),
    Close(String),
}

type Pending = oneshot::Sender<Result<Value, CoreError>>;

/// Forgets a request that nobody waits for any more: answered, timed out or given up.
pub(crate) struct Waiting<'a, K: Eq + std::hash::Hash, V>(pub &'a Mutex<HashMap<K, V>>, pub K);

impl<K: Eq + std::hash::Hash, V> Drop for Waiting<'_, K, V> {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(&self.1);
    }
}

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
    early: Early,
}

#[derive(Default)]
struct Early {
    /// Oldest channel first.
    channels: VecDeque<EarlyChannel>,
    cost: usize,
}

struct EarlyChannel {
    id: u32,
    msgs: Vec<StreamMsg>,
    cost: usize,
}

impl Early {
    /// Hold `msg`, dropping the oldest other channels (late frames of detached
    /// terminals) when full. False if this channel alone is over the limit.
    fn push(&mut self, id: u32, msg: StreamMsg) -> bool {
        let cost = EARLY_OVERHEAD
            + match &msg {
                StreamMsg::Data(bytes) => bytes.len(),
                StreamMsg::Close(reason) => reason.len(),
                StreamMsg::Resize(..) => 0,
            };
        let mut channel = self.take(id).unwrap_or(EarlyChannel {
            id,
            msgs: Vec::new(),
            cost: 0,
        });
        channel.cost += cost;
        if channel.cost > MAX_EARLY {
            return false;
        }
        channel.msgs.push(msg);
        while self.cost + channel.cost > MAX_EARLY {
            let Some(oldest) = self.channels.pop_front() else {
                break;
            };
            self.cost -= oldest.cost;
        }
        self.cost += channel.cost;
        self.channels.push_back(channel);
        true
    }

    fn take(&mut self, id: u32) -> Option<EarlyChannel> {
        // The newest channel is almost always the one asked for.
        let at = self.channels.iter().rposition(|c| c.id == id)?;
        let channel = self.channels.remove(at)?;
        self.cost -= channel.cost;
        Some(channel)
    }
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
        let mut line = Vec::new();
        let answered = tokio::time::timeout(
            Duration::from_secs(15),
            read_line(&mut r, &mut line, MAX_HELLO),
        )
        .await
        .map_err(|_| CoreError::Unavailable {
            detail: "herdr-core did not answer hello".into(),
        })?
        .map_err(CoreError::other)?;
        if !answered {
            return Err(CoreError::Unavailable {
                detail: "herdr-core (hc) is not installed or did not start".into(),
            });
        }
        let reply: Value = serde_json::from_slice(&line).map_err(|e| CoreError::Unavailable {
            detail: format!(
                "unexpected hc output: {e}: {}",
                String::from_utf8_lossy(&line[..line.len().min(500)]).trim()
            ),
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
            } else if !s.early.push(channel, msg) {
                return Err(CoreError::other("too much data for an unopened channel"));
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
        s.early = Early::default();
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
        let _waiting = Waiting(&self.pending, id);
        let msg = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        self.send(0, DATA, msg.to_string().as_bytes());
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(CoreError::Closed),
            Err(_) => Err(CoreError::Rpc {
                kind: "timeout".into(),
                detail: format!("{method} timed out"),
            }),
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
        for msg in s.early.take(channel).map(|c| c.msgs).unwrap_or_default() {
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
        s.early.take(channel);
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
    fn early_frames_are_bounded_and_the_newest_channel_wins() {
        let mut early = Early::default();
        let half = || StreamMsg::Data(vec![0; MAX_EARLY / 2]);
        assert!(early.push(1, half()));
        assert!(early.push(1, StreamMsg::Close(String::new())));
        assert!(early.push(2, half()));
        assert!(early.take(1).is_none());
        assert!(!early.push(2, half()));

        for id in 0..2 * (MAX_EARLY / EARLY_OVERHEAD) as u32 {
            assert!(early.push(id, StreamMsg::Resize(80, 24)));
        }
        assert!(early.channels.len() <= MAX_EARLY / EARLY_OVERHEAD);
        assert!(early.cost <= MAX_EARLY);
    }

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
