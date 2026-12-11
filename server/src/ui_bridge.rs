use crate::hub::RpcErr;
use crate::store::now_ms;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::time::Duration;

const MAX_UI_EVENTS: usize = 256;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiBridgePeerInfo {
    pub instance_id: String,
    #[serde(rename = "mod", alias = "modName")]
    pub mod_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overlay: Option<String>,
    #[serde(default)]
    pub modal: bool,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default)]
    pub tree_version: u64,
    #[serde(default)]
    pub render_epoch: u64,
    #[serde(default)]
    pub focused: bool,
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub mounted_at: i64,
}

fn default_true() -> bool {
    true
}

struct UiBridgePeer {
    info: UiBridgePeerInfo,
    conn_id: u64,
    out_tx: mpsc::Sender<String>,
    evict_tx: watch::Sender<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiBridgeEvent {
    pub seq: u64,
    pub ts: i64,
    pub kind: String,
    pub instance_id: String,
    pub data: Value,
}

pub struct UiBridgeGuard {
    hub: Arc<UiBridgeHub>,
    instance_id: String,
    conn_id: u64,
}

impl UiBridgeGuard {
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    pub fn update_state(&self, patch: &Value) {
        self.hub
            .update_peer_state(&self.instance_id, self.conn_id, patch);
    }
}

impl Drop for UiBridgeGuard {
    fn drop(&mut self) {
        self.hub.unregister_peer(&self.instance_id, self.conn_id);
    }
}

pub struct UiBridgeHub {
    enabled: AtomicBool,
    next_conn_id: AtomicU64,
    next_req_id: AtomicU64,
    next_event_seq: AtomicU64,
    peers: Mutex<BTreeMap<String, UiBridgePeer>>,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, RpcErr>>>>,
    events: Mutex<VecDeque<UiBridgeEvent>>,
    event_notify: Arc<Notify>,
}

impl UiBridgeHub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            enabled: AtomicBool::new(false),
            next_conn_id: AtomicU64::new(1),
            next_req_id: AtomicU64::new(1),
            next_event_seq: AtomicU64::new(1),
            peers: Mutex::new(BTreeMap::new()),
            pending: Mutex::new(HashMap::new()),
            events: Mutex::new(VecDeque::with_capacity(MAX_UI_EVENTS)),
            event_notify: Arc::new(Notify::new()),
        })
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Release);
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub fn register_peer(
        self: &Arc<Self>,
        mut info: UiBridgePeerInfo,
        out_tx: mpsc::Sender<String>,
    ) -> (UiBridgeGuard, watch::Receiver<bool>) {
        if info.instance_id.trim().is_empty() {
            info.instance_id = info.mod_name.clone();
        }
        if info.mounted_at <= 0 {
            info.mounted_at = now_ms();
        }
        let instance_id = info.instance_id.clone();
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        let (evict_tx, evict_rx) = watch::channel(false);

        let prev_evict = {
            let mut map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            map.insert(
                instance_id.clone(),
                UiBridgePeer {
                    info: info.clone(),
                    conn_id,
                    out_tx,
                    evict_tx,
                },
            )
            .map(|p| p.evict_tx)
        };
        if let Some(prev) = prev_evict {
            let _ = prev.send(true);
        }

        self.push_event(
            "mounted",
            &instance_id,
            json!({
                "mod": info.mod_name,
                "slot": info.slot,
                "overlay": info.overlay,
                "modal": info.modal,
            }),
        );

        (
            UiBridgeGuard {
                hub: Arc::clone(self),
                instance_id,
                conn_id,
            },
            evict_rx,
        )
    }

    fn unregister_peer(&self, instance_id: &str, conn_id: u64) {
        let removed = {
            let mut map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            if map.get(instance_id).is_some_and(|p| p.conn_id == conn_id) {
                map.remove(instance_id).map(|p| p.info)
            } else {
                None
            }
        };
        if let Some(info) = removed {
            self.push_event(
                "unmounted",
                instance_id,
                json!({ "mod": info.mod_name, "modal": info.modal }),
            );
        }
    }

    pub fn update_peer_state(&self, instance_id: &str, conn_id: u64, patch: &Value) {
        let mut changed = false;
        {
            let mut map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(peer) = map.get_mut(instance_id) {
                if peer.conn_id == conn_id {
                    if let Some(v) = patch.get("visible").and_then(|x| x.as_bool()) {
                        changed |= peer.info.visible != v;
                        peer.info.visible = v;
                    }
                    if let Some(v) = patch.get("modal").and_then(|x| x.as_bool()) {
                        changed |= peer.info.modal != v;
                        peer.info.modal = v;
                    }
                    if let Some(v) = patch.get("treeVersion").and_then(|x| x.as_u64()) {
                        changed |= peer.info.tree_version != v;
                        peer.info.tree_version = v;
                    }
                    if let Some(v) = patch.get("renderEpoch").and_then(|x| x.as_u64()) {
                        peer.info.render_epoch = v;
                    }
                    if let Some(v) = patch.get("focused").and_then(|x| x.as_bool()) {
                        changed |= peer.info.focused != v;
                        peer.info.focused = v;
                    }
                    if let Some(v) = patch.get("busy").and_then(|x| x.as_bool()) {
                        changed |= peer.info.busy != v;
                        peer.info.busy = v;
                    }
                }
            }
        }
        if changed {
            self.event_notify.notify_waiters();
        }
    }

    pub fn record_client_event(&self, instance_id: &str, kind: &str, data: Value) {
        self.push_event(kind, instance_id, data);
    }

    fn push_event(&self, kind: &str, instance_id: &str, data: Value) {
        let ev = UiBridgeEvent {
            seq: self.next_event_seq.fetch_add(1, Ordering::Relaxed),
            ts: now_ms(),
            kind: kind.to_string(),
            instance_id: instance_id.to_string(),
            data,
        };
        {
            let mut ring = self.events.lock().unwrap_or_else(|e| e.into_inner());
            if ring.len() >= MAX_UI_EVENTS {
                ring.pop_front();
            }
            ring.push_back(ev);
        }
        self.event_notify.notify_waiters();
    }

    pub fn complete_reply(
        &self,
        req_id: &str,
        ok: bool,
        result: Option<Value>,
        error: Option<Value>,
    ) {
        let tx = {
            let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(req_id)
        };
        let Some(tx) = tx else {
            return;
        };
        if ok {
            let _ = tx.send(Ok(result.unwrap_or(Value::Null)));
        } else {
            let err_obj = error.unwrap_or_else(|| json!({}));
            let code = err_obj
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("ui_bridge_error");
            let message = err_obj
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("UI bridge action failed");
            let details = err_obj.get("details").cloned();
            let _ = tx.send(Err(RpcErr {
                code: code.to_string(),
                message: message.to_string(),
                details,
            }));
        }
    }

    pub fn list_instances(&self) -> Value {
        let map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        let instances: Vec<UiBridgePeerInfo> = map.values().map(|p| p.info.clone()).collect();
        let active_modals: Vec<Value> = instances
            .iter()
            .filter(|i| i.modal && i.visible)
            .map(|i| {
                json!({
                    "instanceId": i.instance_id,
                    "mod": i.mod_name,
                    "overlay": i.overlay,
                })
            })
            .collect();
        json!({
            "instances": instances,
            "activeModals": active_modals,
        })
    }

    pub fn list_events(&self, since_seq: Option<u64>, limit: Option<usize>) -> Value {
        let ring = self.events.lock().unwrap_or_else(|e| e.into_inner());
        let min_seq = since_seq.unwrap_or(0);
        let lim = limit.unwrap_or(100).clamp(1, MAX_UI_EVENTS);
        let items: Vec<UiBridgeEvent> = ring
            .iter()
            .filter(|e| e.seq > min_seq)
            .take(lim)
            .cloned()
            .collect();
        let next_seq = items
            .last()
            .map(|e| e.seq)
            .unwrap_or_else(|| ring.back().map(|e| e.seq).unwrap_or(0));
        json!({
            "events": items,
            "nextSeq": next_seq,
        })
    }

    async fn send_instance_req(
        &self,
        instance_id: &str,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, RpcErr> {
        let out_tx = {
            let map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            map.get(instance_id).map(|p| p.out_tx.clone())
        }
        .ok_or_else(|| {
            RpcErr::new(
                "MOD_NOT_MOUNTED",
                format!("UI bridge instance '{}' is not mounted", instance_id),
            )
        })?;

        let req_id = format!("u-{}", self.next_req_id.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.insert(req_id.clone(), tx);
        }

        let frame = json!({
            "type": "ui_req",
            "id": req_id,
            "method": method,
            "params": params,
        });
        let raw = serde_json::to_string(&frame).unwrap_or_default();
        if out_tx.send(raw).await.is_err() {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.remove(&req_id);
            return Err(RpcErr::new(
                "MOD_NOT_MOUNTED",
                format!("UI bridge instance '{}' disconnected", instance_id),
            ));
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms.clamp(50, 30_000)), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(RpcErr::new(
                "MOD_NOT_MOUNTED",
                format!(
                    "UI bridge instance '{}' closed while awaiting {}",
                    instance_id, method
                ),
            )),
            Err(_) => {
                let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                pending.remove(&req_id);
                Err(RpcErr::new(
                    "MOD_TIMEOUT",
                    format!("Timed out awaiting {} from '{}'", method, instance_id),
                ))
            }
        }
    }

    fn matching_instance_ids(
        &self,
        mods: Option<&[String]>,
        instances: Option<&[String]>,
    ) -> Vec<(String, UiBridgePeerInfo)> {
        let map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        map.iter()
            .filter(|(id, peer)| {
                let mod_ok = mods.is_none_or(|list| list.iter().any(|m| m == &peer.info.mod_name));
                let inst_ok = instances.is_none_or(|list| list.iter().any(|x| x == *id));
                mod_ok && inst_ok
            })
            .map(|(id, peer)| (id.clone(), peer.info.clone()))
            .collect()
    }

    pub async fn snapshot(&self, params: Value) -> Result<Value, RpcErr> {
        let mods = string_list_param(&params, &["mods"]);
        let filter_inst = string_list_param(&params, &["instances"]);
        let single_mod = params
            .get("mod")
            .and_then(|v| v.as_str())
            .map(|s| vec![s.to_string()]);
        let effective_mods = mods.or(single_mod);
        let timeout_ms = params
            .get("timeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(1500);

        let targets = self.matching_instance_ids(effective_mods.as_deref(), filter_inst.as_deref());
        let active_modals: Vec<Value> = {
            let map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            map.values()
                .filter(|p| p.info.modal && p.info.visible)
                .map(|p| {
                    json!({
                        "instanceId": p.info.instance_id,
                        "mod": p.info.mod_name,
                        "overlay": p.info.overlay,
                    })
                })
                .collect()
        };

        let futs = targets.into_iter().map(|(id, info)| {
            let p = params.clone();
            async move {
                let res = self
                    .send_instance_req(&id, "ui.instance.snapshot", p, timeout_ms)
                    .await;
                (id, info, res)
            }
        });
        let results = join_all(futs).await;

        let mut instances_obj = serde_json::Map::new();
        let mut nodes: Vec<Value> = Vec::new();
        let mut warnings: Vec<Value> = Vec::new();

        for (id, info, res) in results {
            match res {
                Ok(val) => {
                    if let Some(arr) = val.get("nodes").and_then(|v| v.as_array()) {
                        nodes.extend(arr.iter().cloned());
                    }
                    instances_obj.insert(id, val);
                }
                Err(e) => {
                    warnings.push(json!({
                        "code": e.code,
                        "instanceId": id,
                        "mod": info.mod_name,
                        "message": e.message,
                    }));
                }
            }
        }

        Ok(json!({
            "capturedAt": now_ms(),
            "activeModals": active_modals,
            "instances": Value::Object(instances_obj),
            "nodes": nodes,
            "warnings": warnings,
        }))
    }

    pub async fn query(&self, params: Value) -> Result<Value, RpcErr> {
        let mod_filter = string_list_param(&params, &["mods"]).or_else(|| {
            params
                .get("mod")
                .and_then(|v| v.as_str())
                .map(|s| vec![s.to_string()])
        });
        let inst_filter = string_list_param(&params, &["instances"]).or_else(|| {
            params
                .get("instance")
                .and_then(|v| v.as_str())
                .map(|s| vec![s.to_string()])
        });
        let timeout_ms = params
            .get("timeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(1500);
        let limit = params
            .get("limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(50)
            .clamp(1, 500) as usize;

        let targets = self.matching_instance_ids(mod_filter.as_deref(), inst_filter.as_deref());
        let futs = targets.into_iter().map(|(id, info)| {
            let p = params.clone();
            async move {
                let res = self
                    .send_instance_req(&id, "ui.instance.query", p, timeout_ms)
                    .await;
                (id, info, res)
            }
        });
        let results = join_all(futs).await;

        let mut matches: Vec<Value> = Vec::new();
        let mut warnings: Vec<Value> = Vec::new();
        for (id, info, res) in results {
            match res {
                Ok(val) => {
                    if let Some(arr) = val.get("matches").and_then(|v| v.as_array()) {
                        for item in arr {
                            if matches.len() >= limit {
                                break;
                            }
                            matches.push(item.clone());
                        }
                    }
                }
                Err(e) => {
                    warnings.push(json!({
                        "code": e.code,
                        "instanceId": id,
                        "mod": info.mod_name,
                        "message": e.message,
                    }));
                }
            }
        }
        Ok(json!({ "matches": matches, "warnings": warnings }))
    }

    fn resolve_act_instance(&self, params: &Value) -> Result<String, RpcErr> {
        if let Some(inst) = params
            .get("instance")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return Ok(inst.to_string());
        }
        if let Some(r) = params.get("ref").and_then(|v| v.as_str()) {
            if let Some((inst, _)) = parse_ref_instance(r) {
                return Ok(inst.to_string());
            }
        }
        if let Some(target) = params.get("target") {
            if let Some(inst) = target
                .get("instance")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                return Ok(inst.to_string());
            }
            if let Some(mod_name) = target
                .get("mod")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                let slot = target.get("slot").and_then(|v| v.as_str());
                let map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
                let mut candidates: Vec<String> = map
                    .values()
                    .filter(|p| {
                        p.info.mod_name == mod_name
                            && slot.is_none_or(|s| p.info.slot.as_deref() == Some(s))
                    })
                    .map(|p| p.info.instance_id.clone())
                    .collect();
                if candidates.len() == 1 {
                    return Ok(candidates.remove(0));
                }
                if candidates.is_empty() {
                    return Err(RpcErr::new(
                        "MOD_NOT_MOUNTED",
                        format!("No mounted UI bridge instance for mod '{}'", mod_name),
                    ));
                }
                return Err(RpcErr::new(
                    "AMBIGUOUS_TARGET",
                    format!(
                        "Multiple instances mounted for mod '{}': {:?}",
                        mod_name, candidates
                    ),
                ));
            }
        }
        Err(RpcErr::new(
            "INVALID_PARAMS",
            "ui.act requires 'ref', 'instance', or 'target.{mod,instance}'",
        ))
    }

    pub async fn act(&self, params: Value) -> Result<Value, RpcErr> {
        let target_id = self.resolve_act_instance(&params)?;
        let timeout_ms = params
            .get("timeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(3000);

        let blocking_modal = {
            let map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            map.values()
                .find(|p| p.info.modal && p.info.visible && p.info.instance_id != target_id)
                .map(|p| (p.info.instance_id.clone(), p.info.mod_name.clone()))
        };
        if let Some((blocking_id, blocking_mod)) = blocking_modal {
            return Ok(json!({
                "ok": false,
                "error": {
                    "code": "MODAL_BLOCKED",
                    "message": format!("Action blocked by active modal '{}'", blocking_id),
                    "details": {
                        "blockingInstance": blocking_id,
                        "blockingMod": blocking_mod,
                        "targetInstance": target_id,
                    }
                }
            }));
        }

        let res = self
            .send_instance_req(&target_id, "ui.instance.act", params.clone(), timeout_ms)
            .await?;

        self.push_event(
            "act_completed",
            &target_id,
            json!({
                "ok": res.get("ok").and_then(|v| v.as_bool()).unwrap_or(true),
                "action": params.get("action").cloned().unwrap_or(Value::Null),
                "source": params.get("source").cloned().unwrap_or_else(|| json!("agent")),
            }),
        );

        Ok(res)
    }

    pub async fn wait_settle(&self, params: Value) -> Result<Value, RpcErr> {
        let quiet_ms = params
            .get("quietMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(120)
            .clamp(20, 5000);
        let timeout_ms = params
            .get("timeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(5000)
            .clamp(50, 30_000);
        let expect_id = params
            .get("expectId")
            .or_else(|| params.get("expect").and_then(|e| e.get("id")))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let expect_absent = params
            .get("expectAbsent")
            .or_else(|| params.get("expect").and_then(|e| e.get("absentId")))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let expect_text = params
            .get("expectText")
            .or_else(|| params.get("expect").and_then(|e| e.get("text")))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let mods = string_list_param(&params, &["mods"]);
        let instances = string_list_param(&params, &["instances"]);

        let started = tokio::time::Instant::now();
        let deadline = started + Duration::from_millis(timeout_ms);
        let mut last_sig: Option<String> = None;
        let mut quiet_since = tokio::time::Instant::now();

        loop {
            let targets = self.matching_instance_ids(mods.as_deref(), instances.as_deref());
            let any_busy = targets.iter().any(|(_, info)| info.busy);
            let sig = targets
                .iter()
                .map(|(id, info)| format!("{}:{}:{}", id, info.tree_version, info.visible as u8))
                .collect::<Vec<_>>()
                .join("|");

            if Some(&sig) != last_sig.as_ref() || any_busy {
                last_sig = Some(sig);
                quiet_since = tokio::time::Instant::now();
            }

            let mut expect_ok = !targets.is_empty();
            if expect_ok
                && (expect_id.is_some() || expect_absent.is_some() || expect_text.is_some())
            {
                let mut base_q = serde_json::Map::new();
                if let Some(ref m) = mods {
                    base_q.insert("mods".to_string(), json!(m));
                }
                if let Some(ref ins) = instances {
                    base_q.insert("instances".to_string(), json!(ins));
                }
                base_q.insert("limit".to_string(), json!(1));
                base_q.insert("timeoutMs".to_string(), json!(500));

                if let Some(ref eid) = expect_id {
                    let mut p = base_q.clone();
                    p.insert("id".to_string(), json!(eid));
                    if let Some(ref txt) = expect_text {
                        p.insert("textContains".to_string(), json!(txt));
                    }
                    let q = self.query(Value::Object(p)).await?;
                    expect_ok = q
                        .get("matches")
                        .and_then(|v| v.as_array())
                        .is_some_and(|a| !a.is_empty());
                } else if let Some(ref txt) = expect_text {
                    let mut p = base_q.clone();
                    p.insert("textContains".to_string(), json!(txt));
                    let q = self.query(Value::Object(p)).await?;
                    expect_ok = q
                        .get("matches")
                        .and_then(|v| v.as_array())
                        .is_some_and(|a| !a.is_empty());
                }
                if expect_ok {
                    if let Some(ref aid) = expect_absent {
                        let mut p = base_q;
                        p.insert("id".to_string(), json!(aid));
                        let q = self.query(Value::Object(p)).await?;
                        expect_ok = q
                            .get("matches")
                            .and_then(|v| v.as_array())
                            .is_some_and(|a| a.is_empty());
                    }
                }
                if !expect_ok {
                    quiet_since = tokio::time::Instant::now();
                }
            }

            if !any_busy && expect_ok && quiet_since.elapsed() >= Duration::from_millis(quiet_ms) {
                return Ok(json!({
                    "settled": true,
                    "elapsedMs": started.elapsed().as_millis() as u64,
                    "instanceCount": targets.len(),
                }));
            }

            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Ok(json!({
                    "settled": false,
                    "elapsedMs": started.elapsed().as_millis() as u64,
                    "error": {
                        "code": "SETTLE_TIMEOUT",
                        "message": "Timed out waiting for UI bridge settle",
                        "details": {
                            "anyBusy": any_busy,
                            "expectOk": expect_ok,
                            "instanceCount": targets.len(),
                        }
                    }
                }));
            }

            let sleep_dur = (deadline - now).min(Duration::from_millis(40));
            tokio::select! {
                _ = self.event_notify.notified() => {}
                _ = tokio::time::sleep(sleep_dur) => {}
            }
        }
    }
}

fn string_list_param(params: &Value, keys: &[&str]) -> Option<Vec<String>> {
    for k in keys {
        if let Some(arr) = params.get(*k).and_then(|v| v.as_array()) {
            let list: Vec<String> = arr
                .iter()
                .filter_map(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if !list.is_empty() {
                return Some(list);
            }
        }
    }
    None
}

/// Parses `<instanceId>@v<treeVersion>:<nodeId>` using the last `@v<digits>:` separator so
/// instance IDs containing colons (e.g. `keep-file-viewer:right`) stay intact.
pub fn parse_ref_instance(r: &str) -> Option<(&str, &str)> {
    let at_pos = r.rfind("@v")?;
    let rest = &r[at_pos + 2..];
    let colon_pos = rest.find(':')?;
    let ver_part = &rest[..colon_pos];
    if ver_part.is_empty() || !ver_part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let inst = &r[..at_pos];
    let node_id = &rest[colon_pos + 1..];
    if inst.is_empty() || node_id.is_empty() {
        return None;
    }
    Some((inst, node_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ref_handles_colons_in_instance_id() {
        assert_eq!(
            parse_ref_instance("keep-file-viewer:right@v14:fv-find-toggle-right"),
            Some(("keep-file-viewer:right", "fv-find-toggle-right"))
        );
        assert_eq!(
            parse_ref_instance("keep-sidebar@v2:th-item-tb1"),
            Some(("keep-sidebar", "th-item-tb1"))
        );
        assert_eq!(parse_ref_instance("invalid"), None);
        assert_eq!(parse_ref_instance("mod@vabc:id"), None);
    }
}
