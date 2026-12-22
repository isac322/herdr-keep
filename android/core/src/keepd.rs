//! herdr-keepd v3 client: NDJSON `hello`/`welcome`, then `req`/`res` plus pushed `event`s.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::CoreError;
use crate::lines::{MAX_LINE, read_line};

pub const SCHEMA_VERSION: u32 = 3;

type Pending = oneshot::Sender<Result<Value, CoreError>>;

pub struct Keepd {
    out: mpsc::UnboundedSender<String>,
    pending: Mutex<HashMap<String, Pending>>,
    next_id: AtomicU64,
    closed: AtomicBool,
}

pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;
pub type CloseSink = Arc<dyn Fn(String) + Send + Sync>;

impl Keepd {
    pub async fn start<S>(
        stream: S,
        client_version: &str,
        on_event: EventSink,
        on_close: CloseSink,
    ) -> Result<Arc<Keepd>, CoreError>
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (r, mut w) = tokio::io::split(stream);
        let mut r = BufReader::new(r);
        let mut line = Vec::new();
        let hello = json!({
            "type": "hello",
            "id": "hello-0",
            "client": {
                "kind": "mobile",
                "name": "keep-android",
                "version": client_version,
                "schema_version": SCHEMA_VERSION,
                "subscribe_events": true,
            }
        });
        w.write_all(format!("{hello}\n").as_bytes())
            .await
            .map_err(CoreError::other)?;
        w.flush().await.map_err(CoreError::other)?;
        let welcome = loop {
            let more = tokio::time::timeout(
                Duration::from_secs(15),
                read_line(&mut r, &mut line, MAX_LINE),
            )
            .await
            .map_err(|_| CoreError::Unavailable {
                detail: "herdr-keepd did not answer hello".into(),
            })?
            .map_err(CoreError::other)?;
            if !more {
                return Err(CoreError::Unavailable {
                    detail: "herdr-keepd closed during hello".into(),
                });
            }
            let v: Value = match serde_json::from_slice(&line) {
                Ok(v) => v,
                Err(_) => continue,
            };
            match v.get("type").and_then(Value::as_str) {
                Some("welcome") => break v,
                Some("hello_error") | Some("error") => {
                    return Err(CoreError::Unavailable {
                        detail: format!("herdr-keepd refused this client: {v}"),
                    });
                }
                _ => continue,
            }
        };
        if welcome.get("ok").and_then(Value::as_bool) == Some(false) {
            return Err(CoreError::Unavailable {
                detail: format!("herdr-keepd refused this client: {welcome}"),
            });
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let kd = Arc::new(Keepd {
            out: tx,
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        });
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if w.write_all(line.as_bytes()).await.is_err() || w.flush().await.is_err() {
                    break;
                }
            }
        });
        let reader = kd.clone();
        tokio::spawn(async move {
            let reason = loop {
                match read_line(&mut r, &mut line, MAX_LINE).await {
                    Ok(true) => reader.on_line(&line, &on_event),
                    Ok(false) => break "herdr-keepd closed the connection".to_string(),
                    Err(e) => break e.to_string(),
                }
            };
            reader.closed.store(true, Ordering::SeqCst);
            for (_, tx) in reader.pending.lock().unwrap().drain() {
                let _ = tx.send(Err(CoreError::Closed));
            }
            on_close(reason);
        });
        Ok(kd)
    }

    fn on_line(&self, line: &[u8], on_event: &EventSink) {
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        match v.get("type").and_then(Value::as_str) {
            Some("res") => {
                let Some(id) = v.get("id").and_then(Value::as_str) else {
                    return;
                };
                if let Some(tx) = self.pending.lock().unwrap().remove(id) {
                    let res = if v.get("ok").and_then(Value::as_bool) == Some(true) {
                        Ok(v.get("result").cloned().unwrap_or(Value::Null))
                    } else {
                        let err = v.get("error").cloned().unwrap_or(Value::Null);
                        Err(CoreError::Rpc {
                            kind: err
                                .get("code")
                                .and_then(Value::as_str)
                                .unwrap_or("error")
                                .to_owned(),
                            detail: err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("request failed")
                                .to_owned(),
                        })
                    };
                    let _ = tx.send(res);
                }
            }
            Some("event") => on_event(v),
            _ => {}
        }
    }

    pub async fn call(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CoreError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(CoreError::Closed);
        }
        let id = format!("m{}", self.next_id.fetch_add(1, Ordering::SeqCst));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        let msg = json!({"type":"req","id":id,"method":method,"params":params});
        let _ = self.out.send(format!("{msg}\n"));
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
}
