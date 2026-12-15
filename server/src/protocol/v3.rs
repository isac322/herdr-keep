use super::domain::{DomainEvent, DomainRequest, TargetSpec};
use super::{ProtocolError, WireCodec};
use crate::domain::settings::FleetSettingEntry;
use serde::Serialize;
use serde_json::{json, value::RawValue, Map, Value};
use std::collections::BTreeMap;

pub struct V3Codec;

struct EventDataRef<'a>(&'a DomainEvent);

impl Serialize for EventDataRef<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize_wire_data(serializer)
    }
}

#[derive(Serialize)]
struct EventLineEnvelope<'a> {
    #[serde(rename = "type")]
    typ: &'static str,
    event: &'static str,
    core_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    seq: Option<i64>,
    data: EventDataRef<'a>,
}

pub(crate) fn encode_v3_event_line(event: &DomainEvent) -> String {
    let env = EventLineEnvelope {
        typ: "event",
        event: event.event_name(),
        core_id: event.core_id(),
        seq: event.seq(),
        data: EventDataRef(event),
    };
    let mut s = serde_json::to_string(&env).unwrap_or_else(|_| "{}".to_string());
    s.push('\n');
    s
}

pub(crate) fn target_from_val(v: &Value) -> TargetSpec {
    let target_core = v
        .get("target_core")
        .or_else(|| v.get("targetCore"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let machine = v
        .get("machine")
        .or_else(|| v.get("on"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    TargetSpec {
        target_core,
        machine,
    }
}

pub(crate) fn req_str(v: &Value, keys: &[&str]) -> Result<String, ProtocolError> {
    for &k in keys {
        if let Some(s) = v.get(k).and_then(|x| x.as_str()) {
            let tr = s.trim();
            if !tr.is_empty() {
                return Ok(tr.to_string());
            }
        }
    }
    Err(ProtocolError::InvalidParams(format!(
        "Missing required string field ({})",
        keys.join(" | ")
    )))
}

pub(crate) fn opt_str(v: &Value, keys: &[&str]) -> Option<String> {
    for &k in keys {
        if let Some(val) = v.get(k) {
            if let Some(s) = val.as_str() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn opt_bool(v: &Value, keys: &[&str]) -> Option<bool> {
    for &k in keys {
        if let Some(b) = v.get(k).and_then(|x| x.as_bool()) {
            return Some(b);
        }
    }
    None
}

fn opt_i64(v: &Value, keys: &[&str]) -> Option<i64> {
    for &k in keys {
        if let Some(n) = v.get(k).and_then(|x| x.as_i64()) {
            return Some(n);
        }
    }
    None
}

fn opt_str_vec(v: &Value, keys: &[&str]) -> Vec<String> {
    for &k in keys {
        if let Some(arr) = v.get(k).and_then(|x| x.as_array()) {
            return arr
                .iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect();
        }
    }
    Vec::new()
}

impl WireCodec for V3Codec {
    fn schema_version(&self) -> u32 {
        3
    }

    fn decode_request(&self, method: &str, params: Value) -> Result<DomainRequest, ProtocolError> {
        let target = target_from_val(&params);
        match method {
            "protocol.describe" => Ok(DomainRequest::ProtocolDescribe),
            "state.snapshot" => Ok(DomainRequest::StateSnapshot { target }),
            "sync.since" => Ok(DomainRequest::SyncSince {
                target,
                after_seq: opt_i64(&params, &["after_seq", "afterSeq"]).unwrap_or(0),
            }),
            "session.pin" => Ok(DomainRequest::SessionPin {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                pinned: opt_bool(&params, &["pinned"]).unwrap_or(true),
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "session.settle" => Ok(DomainRequest::SessionSettle {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                settled: opt_bool(&params, &["settled"]).unwrap_or(true),
                reason: opt_str(&params, &["reason"]),
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
                cascade: opt_str(&params, &["cascade"]),
            }),
            "session.kill_child" => Ok(DomainRequest::SessionKillChild {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                address: req_str(&params, &["address", "terminal"])?,
            }),
            "session.detach_child" => Ok(DomainRequest::SessionDetachChild {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                address: req_str(&params, &["address", "terminal"])?,
                space_id: opt_str(&params, &["space_id", "spaceId"])
                    .filter(|s| !s.trim().is_empty()),
            }),
            "session.reattach_child" => Ok(DomainRequest::SessionReattachChild {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "session.snooze" => Ok(DomainRequest::SessionSnooze {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                until_ms: opt_i64(&params, &["until_ms", "untilMs"])
                    .ok_or_else(|| ProtocolError::InvalidParams("until_ms is required".into()))?,
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "session.wake" => Ok(DomainRequest::SessionWake {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "session.dismiss_woke" => Ok(DomainRequest::SessionDismissWoke {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "session.await_children" => Ok(DomainRequest::SessionAwaitChildren {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                awaiting: opt_bool(&params, &["awaiting"]).unwrap_or(true),
            }),
            "session.mark_unread" => Ok(DomainRequest::SessionMarkUnread {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                unread: opt_bool(&params, &["unread"]).unwrap_or(true),
            }),
            "session.mark_seen" => Ok(DomainRequest::SessionMarkSeen {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                seen_turn: opt_i64(&params, &["seen_turn", "seenTurn"]).unwrap_or(0),
            }),
            "session.rename" => Ok(DomainRequest::SessionRename {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                title: opt_str(&params, &["title"]).filter(|s| !s.trim().is_empty()),
            }),
            "session.archive" => Ok(DomainRequest::SessionArchive {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                archived: opt_bool(&params, &["archived"]).unwrap_or(true),
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "session.delete" => Ok(DomainRequest::SessionDelete {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "session.unload" => Ok(DomainRequest::SessionUnload {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                force: opt_bool(&params, &["force"]).unwrap_or(false),
            }),
            "session.ack_dormant_pane" => Ok(DomainRequest::SessionAckDormantPane {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "session.preview" => Ok(DomainRequest::SessionPreview {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                tail: opt_i64(&params, &["tail"]).map(|n| n.clamp(1, 100) as usize),
            }),
            "session.open" => Ok(DomainRequest::SessionOpen {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "session.report_focus" => {
                let tab_id = match params.get("tab_id").or_else(|| params.get("tabId")) {
                    Some(Value::Null) => None,
                    _ => Some(req_str(&params, &["tab_id", "tabId"])?),
                };
                if target.machine.is_some() || target.target_core.is_some() {
                    return Err(ProtocolError::InvalidParams(
                        "Focus reports are local".into(),
                    ));
                }
                let recent = params.get("recent_tab_ids").or_else(|| params.get("recentTabIds"));
                let recent_tab_ids = match recent {
                    None => Vec::new(),
                    Some(Value::Array(ids)) if ids.len() <= 32 => ids
                        .iter()
                        .map(|id| id.as_str().map(str::to_owned).ok_or_else(|| {
                            ProtocolError::InvalidParams("Expected local tab ids".into())
                        }))
                        .collect::<Result<_, _>>()?,
                    _ => return Err(ProtocolError::InvalidParams(
                        "Expected an array of at most 32 recent tab ids".into(),
                    )),
                };
                Ok(DomainRequest::SessionReportFocus { tab_id, recent_tab_ids })
            }
            "session.resume" => Ok(DomainRequest::SessionResume {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                unsettle: opt_bool(&params, &["unsettle"]).unwrap_or(false),
                unarchive: opt_bool(&params, &["unarchive"]).unwrap_or(false),
                wake: opt_bool(&params, &["wake"]).unwrap_or(false),
                pin: opt_bool(&params, &["pin"]).unwrap_or(false),
                fallback_snapshot: params
                    .get("fallback_snapshot")
                    .or_else(|| params.get("fallbackSnapshot"))
                    .cloned(),
            }),
            "project.upsert" => Ok(DomainRequest::ProjectUpsert {
                target,
                folder: req_str(&params, &["folder"])?,
                name: opt_str(&params, &["name"]),
                custom_name: opt_bool(&params, &["custom_name", "customName"]),
                color: opt_str(&params, &["color"]),
                custom_color: opt_bool(&params, &["custom_color", "customColor"]),
                allow_home_git: opt_bool(&params, &["allow_home_git", "allowHomeGit"])
                    .unwrap_or(false),
            }),
            "project.rename" => Ok(DomainRequest::ProjectRename {
                target,
                key: req_str(&params, &["key"])?,
                name: req_str(&params, &["name"])?,
            }),
            "project.set_color" => Ok(DomainRequest::ProjectSetColor {
                target,
                key: req_str(&params, &["key"])?,
                color: opt_str(&params, &["color"]).filter(|s| !s.trim().is_empty()),
            }),
            "project.set_icon" => Ok(DomainRequest::ProjectSetIcon {
                target,
                key: req_str(&params, &["key"])?,
                icon: opt_str(&params, &["icon"]).filter(|s| !s.trim().is_empty()),
            }),
            "project.read_favicon" => Ok(DomainRequest::ProjectReadFavicon {
                target,
                rel_path: req_str(&params, &["rel_path", "relPath", "path"])?,
            }),
            "project.sync_favicon" => Ok(DomainRequest::ProjectSyncFavicon {
                target,
                machine: req_str(&params, &["machine"])?,
                rel_path: req_str(&params, &["rel_path", "relPath", "path"])?,
            }),
            "project.reorder" => Ok(DomainRequest::ProjectReorder {
                target,
                order: opt_str_vec(&params, &["order"]),
            }),
            "project.remove" => Ok(DomainRequest::ProjectRemove {
                target,
                key: req_str(&params, &["key"])?,
            }),
            "settings.update" => {
                let patch_val = params
                    .get("patch")
                    .cloned()
                    .unwrap_or_else(|| Value::Object(Map::new()));
                let patch = patch_val.as_object().cloned().ok_or_else(|| {
                    ProtocolError::InvalidParams("patch must be an object".into())
                })?;
                let scope = opt_str(&params, &["scope"])
                    .map(|s| s.trim().to_string())
                    .filter(|s| s == "fleet" || s == "machine");
                Ok(DomainRequest::SettingsUpdate {
                    target,
                    patch,
                    scope,
                })
            }
            "settings.reset_machine" => Ok(DomainRequest::SettingsResetMachine {
                target,
                key: opt_str(&params, &["key"]).filter(|s| !s.trim().is_empty()),
                scope: opt_str(&params, &["scope"])
                    .map(|s| s.trim().to_string())
                    .filter(|s| s == "fleet" || s == "machine"),
            }),
            "settings.sync_fleet" => {
                let raw_entries = params
                    .get("entries")
                    .cloned()
                    .unwrap_or_else(|| Value::Object(Default::default()));
                let entries =
                    serde_json::from_value::<BTreeMap<String, FleetSettingEntry>>(raw_entries)
                        .map_err(|e| {
                            ProtocolError::InvalidParams(format!(
                                "invalid settings.sync_fleet entries: {}",
                                e
                            ))
                        })?;
                Ok(DomainRequest::SettingsSyncFleet { target, entries })
            }
            "fs.dirs" => Ok(DomainRequest::FsDirs {
                target,
                path: opt_str(&params, &["path"]).unwrap_or_else(|| "~".to_string()),
                show_hidden: opt_bool(&params, &["show_hidden", "showHidden"]).unwrap_or(false),
                offset: opt_i64(&params, &["offset"]).unwrap_or(0).max(0) as usize,
                limit: opt_i64(&params, &["limit"]).unwrap_or(100).clamp(1, 1000) as usize,
                query: opt_str(&params, &["query"]).unwrap_or_default(),
                prefetch_children: opt_bool(&params, &["prefetch_children", "prefetchChildren"])
                    .unwrap_or(false),
                fallback_to_home: opt_bool(&params, &["fallback_to_home", "fallbackToHome"])
                    .unwrap_or(false),
            }),
            "fs.files" => Ok(DomainRequest::FsFiles {
                target,
                path: opt_str(&params, &["path"]).unwrap_or_else(|| "~".to_string()),
                offset: opt_i64(&params, &["offset"]).unwrap_or(0).max(0) as usize,
                limit: opt_i64(&params, &["limit"]).unwrap_or(120).clamp(1, 2000) as usize,
                query: opt_str(&params, &["query"]).unwrap_or_default(),
            }),
            "fs.repos" => Ok(DomainRequest::FsRepos {
                target,
                limit: opt_i64(&params, &["limit"]).unwrap_or(40).clamp(1, 200) as usize,
                root_specs: opt_str_vec(&params, &["root_specs", "rootSpecs"]),
            }),
            "fs.stat" => Ok(DomainRequest::FsStat {
                target,
                path: req_str(&params, &["path"])?,
            }),
            "fs.clone" => Ok(DomainRequest::FsClone {
                target,
                url: req_str(&params, &["url"])?,
                dest_folder: req_str(&params, &["dest_folder", "destFolder"])?,
            }),
            "fs.diff" => Ok(DomainRequest::FsDiff {
                target,
                cwd: req_str(&params, &["cwd"])?,
            }),
            "fs.read" => Ok(DomainRequest::FsRead {
                target,
                path: req_str(&params, &["path"])?,
                max_bytes: opt_i64(&params, &["max_bytes", "maxBytes"])
                    .map(|n| n.clamp(1024, 1_000_000) as usize),
            }),
            "fs.branches" => Ok(DomainRequest::FsBranches {
                target,
                folder: req_str(&params, &["folder", "cwd", "path"])?,
            }),
            "env.probe_agents" => Ok(DomainRequest::EnvProbeAgents { target }),
            "workspace.prepare_thread" => Ok(DomainRequest::WorkspacePrepareThread {
                target,
                folder: opt_str(&params, &["folder"]).unwrap_or_default(),
                worktree_mode: opt_str(&params, &["worktree_mode", "worktreeMode"]),
                branch_name: opt_str(&params, &["branch_name", "branchName"]),
                base_ref: opt_str(&params, &["base_ref", "baseRef"]),
                is_scratch: opt_bool(&params, &["is_scratch", "isScratch"]).unwrap_or(false),
                agent: opt_str(&params, &["agent", "agentKind"]),
                name: opt_str(&params, &["name"]),
                prompt_text: opt_str(&params, &["prompt_text", "promptText"]),
            }),
            "git.fetch" => Ok(DomainRequest::GitFetch {
                target,
                folder: req_str(&params, &["folder", "cwd", "path"])?,
            }),
            "git.refresh" => Ok(DomainRequest::GitRefresh {
                target,
                folders: opt_str_vec(&params, &["folders"]),
                force: opt_bool(&params, &["force"]).unwrap_or(false),
            }),
            "pr.list" => Ok(DomainRequest::PrList {
                target,
                folders: opt_str_vec(&params, &["folders"]),
            }),
            "cleanup.run" => Ok(DomainRequest::CleanupRun {
                target,
                force: opt_bool(&params, &["force"]).unwrap_or(false),
            }),
            "session.handoff.preflight" => Ok(DomainRequest::SessionHandoffPreflight {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                src_machine: opt_str(&params, &["src_machine", "srcMachine"]),
                target_machine: req_str(&params, &["target_machine", "targetMachine"])?,
                mode: opt_str(&params, &["mode"]),
                code_scope: opt_str(&params, &["code_scope", "codeScope"]),
                cross_agent_fallback: opt_bool(
                    &params,
                    &["cross_agent_fallback", "crossAgentFallback"],
                ),
                include_gitignored: opt_str_vec(
                    &params,
                    &["include_gitignored", "includeGitignored"],
                ),
            }),
            "session.handoff.start" => Ok(DomainRequest::SessionHandoffStart {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                src_machine: opt_str(&params, &["src_machine", "srcMachine"]),
                target_machine: req_str(&params, &["target_machine", "targetMachine"])?,
                mode: opt_str(&params, &["mode"]),
                source_disposition: opt_str(&params, &["source_disposition", "sourceDisposition"]),
                code_scope: opt_str(&params, &["code_scope", "codeScope"]),
                cross_agent_fallback: opt_bool(
                    &params,
                    &["cross_agent_fallback", "crossAgentFallback"],
                ),
                target_agent: opt_str(&params, &["target_agent", "targetAgent"]),
                include_gitignored: opt_str_vec(
                    &params,
                    &["include_gitignored", "includeGitignored"],
                ),
                wait_for_idle: opt_bool(&params, &["wait_for_idle", "waitForIdle"])
                    .unwrap_or(false),
                clean_handoff: opt_bool(&params, &["clean_handoff", "cleanHandoff"])
                    .unwrap_or(false),
            }),
            "session.handoff.cancel" => Ok(DomainRequest::SessionHandoffCancel {
                target,
                transfer_id: req_str(&params, &["transfer_id", "transferId"])?,
            }),
            "session.handoff.retry" => Ok(DomainRequest::SessionHandoffRetry {
                target,
                transfer_id: req_str(&params, &["transfer_id", "transferId"])?,
            }),
            "session.handoff.status" => Ok(DomainRequest::SessionHandoffStatus {
                target,
                transfer_id: opt_str(&params, &["transfer_id", "transferId"]),
            }),
            "session.handoff.dismiss_banner" => Ok(DomainRequest::SessionHandoffDismissBanner {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "handoff.peer.probe" => Ok(DomainRequest::HandoffPeerProbe {
                target,
                payload: params
                    .get("payload")
                    .cloned()
                    .unwrap_or_else(|| params.clone()),
            }),
            "handoff.peer.capture" => Ok(DomainRequest::HandoffPeerCapture {
                target,
                payload: params
                    .get("payload")
                    .cloned()
                    .unwrap_or_else(|| params.clone()),
            }),
            "handoff.peer.prepare_stream" => Ok(DomainRequest::HandoffPeerPrepareStream {
                target,
                transfer_id: req_str(&params, &["transfer_id", "transferId"])?,
                kind: req_str(&params, &["kind"])?,
                expected_sha256: opt_str(&params, &["expected_sha256", "expectedSha256"])
                    .unwrap_or_default(),
                total_bytes: opt_i64(&params, &["total_bytes", "totalBytes"])
                    .unwrap_or(0)
                    .max(0) as u64,
            }),
            "handoff.peer.stage_chunk" => Ok(DomainRequest::HandoffPeerStageChunk {
                target,
                token: req_str(&params, &["token"])?,
                offset: opt_i64(&params, &["offset"]).unwrap_or(0).max(0) as u64,
                data_hex: opt_str(&params, &["data_hex", "dataHex"]).unwrap_or_default(),
                is_last: opt_bool(&params, &["is_last", "isLast"]).unwrap_or(false),
            }),
            "handoff.peer.materialize" => Ok(DomainRequest::HandoffPeerMaterialize {
                target,
                transfer_id: req_str(&params, &["transfer_id", "transferId"])?,
                payload: params.get("payload").cloned().unwrap_or_else(|| json!({})),
            }),
            "handoff.peer.activate" => Ok(DomainRequest::HandoffPeerActivate {
                target,
                transfer_id: req_str(&params, &["transfer_id", "transferId"])?,
                payload: params.get("payload").cloned().unwrap_or_else(|| json!({})),
            }),
            "handoff.peer.finalize_source" => Ok(DomainRequest::HandoffPeerFinalizeSource {
                target,
                transfer_id: req_str(&params, &["transfer_id", "transferId"])?,
                payload: params.get("payload").cloned().unwrap_or_else(|| json!({})),
            }),
            "handoff.peer.rollback" => Ok(DomainRequest::HandoffPeerRollback {
                target,
                transfer_id: req_str(&params, &["transfer_id", "transferId"])?,
            }),
            "peer.refresh" => Ok(DomainRequest::PeerRefresh),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            "ui.instances" => Ok(DomainRequest::UiInstances),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            "ui.snapshot" => Ok(DomainRequest::UiSnapshot { params }),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            "ui.query" => Ok(DomainRequest::UiQuery { params }),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            "ui.act" => Ok(DomainRequest::UiAct { params }),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            "ui.wait_settle" => Ok(DomainRequest::UiWaitSettle { params }),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            "ui.events" => Ok(DomainRequest::UiEvents {
                since_seq: params
                    .get("since_seq")
                    .or_else(|| params.get("sinceSeq"))
                    .and_then(|v| v.as_u64()),
                limit: params
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize),
            }),
            other => Err(ProtocolError::UnknownMethod(other.to_string())),
        }
    }

    fn encode_request(&self, req: &DomainRequest) -> (String, Value) {
        encode_domain_request_v3(req)
    }

    fn encode_response(&self, id: &str, result: Value) -> Value {
        json!({
            "type": "res",
            "id": id,
            "ok": true,
            "result": result,
        })
    }

    fn encode_response_raw(&self, id: &str, result: &RawValue) -> Option<String> {
        #[derive(Serialize)]
        struct RawResponseEnvelope<'a> {
            #[serde(rename = "type")]
            typ: &'static str,
            id: &'a str,
            ok: bool,
            result: &'a RawValue,
        }
        serde_json::to_string(&RawResponseEnvelope {
            typ: "res",
            id,
            ok: true,
            result,
        })
        .ok()
    }

    fn encode_error(&self, id: &str, code: &str, message: &str, details: Option<Value>) -> Value {
        let mut err = json!({
            "code": code,
            "message": message,
        });
        if let Some(d) = details {
            err["details"] = d;
        }
        json!({
            "type": "res",
            "id": id,
            "ok": false,
            "error": err,
        })
    }

    fn encode_event(&self, event: &DomainEvent) -> Value {
        let ev_val = serde_json::to_value(event).unwrap_or_else(|_| json!({}));
        let data = ev_val.get("data").cloned().unwrap_or_else(|| json!({}));
        let mut frame = json!({
            "type": "event",
            "event": event.event_name(),
            "core_id": event.core_id(),
            "data": data,
        });
        if let Some(seq) = event.seq() {
            frame["seq"] = json!(seq);
        }
        frame
    }

    fn encode_event_line(&self, event: &DomainEvent) -> String {
        encode_v3_event_line(event)
    }

    fn describe(&self) -> Value {
        json!({
            "schema_version": 3,
            "server_schema_range": {
                "min": super::SERVER_MIN_SCHEMA_VERSION,
                "max": super::SERVER_MAX_SCHEMA_VERSION,
            },
            "server_version": super::SERVER_RELEASE_VERSION,
            "methods": [
                "protocol.describe",
                "state.snapshot",
                "sync.since",
                "session.pin",
                "session.settle",
                "session.kill_child",
                "session.detach_child",
                "session.reattach_child",
                "session.snooze",
                "session.wake",
                "session.dismiss_woke",
                "session.await_children",
                "session.mark_unread",
                "session.mark_seen",
                "session.rename",
                "session.archive",
                "session.delete",
                "session.unload",
                "session.ack_dormant_pane",
                "session.preview",
                "session.open",
                "session.report_focus",
                "session.resume",
                "project.upsert",
                "project.rename",
                "project.set_color",
                "project.set_icon",
                "project.read_favicon",
                "project.sync_favicon",
                "project.reorder",
                "project.remove",
                "settings.update",
                "settings.reset_machine",
                "settings.sync_fleet",
                "fs.dirs",
                "fs.files",
                "fs.repos",
                "fs.stat",
                "fs.clone",
                "fs.diff",
                "fs.read",
                "fs.branches",
                "env.probe_agents",
                "workspace.prepare_thread",
                "git.fetch",
                "git.refresh",
                "pr.list",
                "cleanup.run",
                "session.handoff.preflight",
                "session.handoff.start",
                "session.handoff.cancel",
                "session.handoff.retry",
                "session.handoff.status",
                "session.handoff.dismiss_banner",
                "handoff.peer.probe",
                "handoff.peer.capture",
                "handoff.peer.prepare_stream",
                "handoff.peer.stage_chunk",
                "handoff.peer.materialize",
                "handoff.peer.activate",
                "handoff.peer.finalize_source",
                "handoff.peer.rollback",
                "peer.refresh"
            ],
            "events": [
                "session.upserted",
                "session.removed",
                "state.patch",
                "state.snapshot",
                "peer.status",
                "git_pr.updated",
                "cleanup.status",
                "machines.updated",
                "doc.synced",
                "core.disconnected",
                "sync.reset_required",
                "handoff.updated"
            ],
        })
    }
}

pub fn encode_domain_request_v3(req: &DomainRequest) -> (String, Value) {
    match req {
        DomainRequest::ProtocolDescribe => ("protocol.describe".into(), json!({})),
        DomainRequest::StateSnapshot { target } => {
            let mut params = Map::new();
            if let Some(ref core_id) = target.target_core {
                params.insert("target_core".into(), json!(core_id));
            }
            if let Some(ref machine) = target.machine {
                params.insert("machine".into(), json!(machine));
            }
            ("state.snapshot".into(), Value::Object(params))
        }
        DomainRequest::SyncSince { after_seq, .. } => {
            ("sync.since".into(), json!({ "after_seq": after_seq }))
        }
        DomainRequest::SessionPin {
            tab_id,
            pinned,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "pinned": pinned });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("session.pin".into(), p)
        }
        DomainRequest::SessionSettle {
            tab_id,
            settled,
            reason,
            resume_if_unloaded,
            cascade,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "settled": settled, "reason": reason });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            if let Some(c) = cascade {
                p["cascade"] = json!(c);
            }
            ("session.settle".into(), p)
        }
        DomainRequest::SessionKillChild {
            tab_id, address, ..
        } => (
            "session.kill_child".into(),
            json!({ "tab_id": tab_id, "address": address }),
        ),
        DomainRequest::SessionDetachChild {
            tab_id,
            address,
            space_id,
            ..
        } => (
            "session.detach_child".into(),
            json!({ "tab_id": tab_id, "address": address, "space_id": space_id }),
        ),
        DomainRequest::SessionReattachChild { tab_id, .. } => {
            ("session.reattach_child".into(), json!({ "tab_id": tab_id }))
        }
        DomainRequest::SessionSnooze {
            tab_id,
            until_ms,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "until_ms": until_ms });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("session.snooze".into(), p)
        }
        DomainRequest::SessionWake {
            tab_id,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("session.wake".into(), p)
        }
        DomainRequest::SessionDismissWoke { tab_id, .. } => {
            ("session.dismiss_woke".into(), json!({ "tab_id": tab_id }))
        }
        DomainRequest::SessionAwaitChildren {
            tab_id, awaiting, ..
        } => (
            "session.await_children".into(),
            json!({ "tab_id": tab_id, "awaiting": awaiting }),
        ),
        DomainRequest::SessionMarkUnread { tab_id, unread, .. } => (
            "session.mark_unread".into(),
            json!({ "tab_id": tab_id, "unread": unread }),
        ),
        DomainRequest::SessionMarkSeen {
            tab_id, seen_turn, ..
        } => (
            "session.mark_seen".into(),
            json!({ "tab_id": tab_id, "seen_turn": seen_turn }),
        ),
        DomainRequest::SessionRename { tab_id, title, .. } => (
            "session.rename".into(),
            json!({ "tab_id": tab_id, "title": title }),
        ),
        DomainRequest::SessionArchive {
            tab_id,
            archived,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "archived": archived });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("session.archive".into(), p)
        }
        DomainRequest::SessionDelete { tab_id, .. } => {
            ("session.delete".into(), json!({ "tab_id": tab_id }))
        }
        DomainRequest::SessionUnload { tab_id, force, .. } => (
            "session.unload".into(),
            json!({ "tab_id": tab_id, "force": force }),
        ),
        DomainRequest::SessionAckDormantPane { tab_id, .. } => (
            "session.ack_dormant_pane".into(),
            json!({ "tab_id": tab_id }),
        ),
        DomainRequest::SessionPreview { tab_id, tail, .. } => {
            let mut p = json!({ "tab_id": tab_id });
            if let Some(t) = tail {
                p["tail"] = json!(t);
            }
            ("session.preview".into(), p)
        }
        DomainRequest::SessionOpen { tab_id, .. } => {
            ("session.open".into(), json!({ "tab_id": tab_id }))
        }
        DomainRequest::SessionReportFocus {
            tab_id,
            recent_tab_ids,
        } => (
            "session.report_focus".into(),
            json!({ "tab_id": tab_id, "recent_tab_ids": recent_tab_ids }),
        ),
        DomainRequest::SessionResume {
            tab_id,
            unsettle,
            unarchive,
            wake,
            pin,
            fallback_snapshot,
            ..
        } => (
            "session.resume".into(),
            json!({
                "tab_id": tab_id,
                "unsettle": unsettle,
                "unarchive": unarchive,
                "wake": wake,
                "pin": pin,
                "fallback_snapshot": fallback_snapshot,
            }),
        ),
        DomainRequest::ProjectUpsert {
            folder,
            name,
            custom_name,
            color,
            custom_color,
            allow_home_git,
            ..
        } => (
            "project.upsert".into(),
            json!({ "folder": folder, "name": name, "custom_name": custom_name, "color": color, "custom_color": custom_color, "allow_home_git": allow_home_git }),
        ),
        DomainRequest::ProjectRename { key, name, .. } => {
            ("project.rename".into(), json!({ "key": key, "name": name }))
        }
        DomainRequest::ProjectSetColor { key, color, .. } => (
            "project.set_color".into(),
            json!({ "key": key, "color": color }),
        ),
        DomainRequest::ProjectSetIcon { key, icon, .. } => (
            "project.set_icon".into(),
            json!({ "key": key, "icon": icon }),
        ),
        DomainRequest::ProjectReadFavicon { rel_path, .. } => (
            "project.read_favicon".into(),
            json!({ "rel_path": rel_path }),
        ),
        DomainRequest::ProjectSyncFavicon {
            machine, rel_path, ..
        } => (
            "project.sync_favicon".into(),
            json!({ "machine": machine, "rel_path": rel_path }),
        ),
        DomainRequest::ProjectReorder { order, .. } => {
            ("project.reorder".into(), json!({ "order": order }))
        }
        DomainRequest::ProjectRemove { key, .. } => {
            ("project.remove".into(), json!({ "key": key }))
        }
        DomainRequest::SettingsUpdate { patch, scope, .. } => {
            let mut p = json!({ "patch": patch });
            if let Some(sc) = scope {
                p["scope"] = json!(sc);
            }
            ("settings.update".into(), p)
        }
        DomainRequest::SettingsResetMachine { key, scope, .. } => {
            let mut p = json!({ "key": key });
            if let Some(sc) = scope {
                p["scope"] = json!(sc);
            }
            ("settings.reset_machine".into(), p)
        }
        DomainRequest::SettingsSyncFleet { entries, .. } => {
            ("settings.sync_fleet".into(), json!({ "entries": entries }))
        }
        DomainRequest::FsDirs {
            path,
            show_hidden,
            offset,
            limit,
            query,
            prefetch_children,
            fallback_to_home,
            ..
        } => {
            let mut p = json!({
                "path": path,
                "show_hidden": show_hidden,
                "offset": offset,
                "limit": limit,
                "query": query,
            });
            if *prefetch_children {
                p["prefetch_children"] = json!(true);
            }
            if *fallback_to_home {
                p["fallback_to_home"] = json!(true);
            }
            ("fs.dirs".into(), p)
        }
        DomainRequest::FsFiles {
            path,
            offset,
            limit,
            query,
            ..
        } => (
            "fs.files".into(),
            json!({ "path": path, "offset": offset, "limit": limit, "query": query }),
        ),
        DomainRequest::FsRepos {
            limit, root_specs, ..
        } => (
            "fs.repos".into(),
            json!({ "limit": limit, "root_specs": root_specs }),
        ),
        DomainRequest::FsStat { path, .. } => ("fs.stat".into(), json!({ "path": path })),
        DomainRequest::FsClone {
            url, dest_folder, ..
        } => (
            "fs.clone".into(),
            json!({ "url": url, "dest_folder": dest_folder }),
        ),
        DomainRequest::FsDiff { cwd, .. } => ("fs.diff".into(), json!({ "cwd": cwd })),
        DomainRequest::FsRead {
            path, max_bytes, ..
        } => (
            "fs.read".into(),
            json!({ "path": path, "max_bytes": max_bytes }),
        ),
        DomainRequest::FsBranches { folder, .. } => {
            ("fs.branches".into(), json!({ "folder": folder }))
        }
        DomainRequest::EnvProbeAgents { .. } => ("env.probe_agents".into(), json!({})),
        DomainRequest::WorkspacePrepareThread {
            folder,
            worktree_mode,
            branch_name,
            base_ref,
            is_scratch,
            agent,
            name,
            prompt_text,
            ..
        } => {
            let mut p = json!({ "folder": folder, "worktree_mode": worktree_mode, "branch_name": branch_name, "is_scratch": is_scratch, "agent": agent, "name": name, "prompt_text": prompt_text });
            if let Some(br) = base_ref {
                p["base_ref"] = json!(br);
            }
            ("workspace.prepare_thread".into(), p)
        }
        DomainRequest::GitFetch { folder, .. } => ("git.fetch".into(), json!({ "folder": folder })),
        DomainRequest::GitRefresh { folders, force, .. } => (
            "git.refresh".into(),
            json!({ "folders": folders, "force": force }),
        ),
        DomainRequest::PrList { folders, .. } => ("pr.list".into(), json!({ "folders": folders })),
        DomainRequest::CleanupRun { force, .. } => {
            ("cleanup.run".into(), json!({ "force": force }))
        }
        DomainRequest::SessionHandoffPreflight {
            tab_id,
            src_machine,
            target_machine,
            mode,
            code_scope,
            cross_agent_fallback,
            include_gitignored,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "target_machine": target_machine, "include_gitignored": include_gitignored });
            if let Some(v) = src_machine {
                p["src_machine"] = json!(v);
            }
            if let Some(v) = mode {
                p["mode"] = json!(v);
            }
            if let Some(v) = code_scope {
                p["code_scope"] = json!(v);
            }
            if let Some(v) = cross_agent_fallback {
                p["cross_agent_fallback"] = json!(v);
            }
            ("session.handoff.preflight".into(), p)
        }
        DomainRequest::SessionHandoffStart {
            tab_id,
            src_machine,
            target_machine,
            mode,
            source_disposition,
            code_scope,
            cross_agent_fallback,
            target_agent,
            include_gitignored,
            wait_for_idle,
            clean_handoff,
            ..
        } => {
            let mut p = json!({
                "tab_id": tab_id,
                "target_machine": target_machine,
                "include_gitignored": include_gitignored,
                "wait_for_idle": wait_for_idle,
                "clean_handoff": clean_handoff,
            });
            if let Some(v) = src_machine {
                p["src_machine"] = json!(v);
            }
            if let Some(v) = mode {
                p["mode"] = json!(v);
            }
            if let Some(v) = source_disposition {
                p["source_disposition"] = json!(v);
            }
            if let Some(v) = code_scope {
                p["code_scope"] = json!(v);
            }
            if let Some(v) = cross_agent_fallback {
                p["cross_agent_fallback"] = json!(v);
            }
            if let Some(v) = target_agent {
                p["target_agent"] = json!(v);
            }
            ("session.handoff.start".into(), p)
        }
        DomainRequest::SessionHandoffCancel { transfer_id, .. } => (
            "session.handoff.cancel".into(),
            json!({ "transfer_id": transfer_id }),
        ),
        DomainRequest::SessionHandoffRetry { transfer_id, .. } => (
            "session.handoff.retry".into(),
            json!({ "transfer_id": transfer_id }),
        ),
        DomainRequest::SessionHandoffStatus { transfer_id, .. } => (
            "session.handoff.status".into(),
            json!({ "transfer_id": transfer_id }),
        ),
        DomainRequest::SessionHandoffDismissBanner { tab_id, .. } => (
            "session.handoff.dismiss_banner".into(),
            json!({ "tab_id": tab_id }),
        ),
        DomainRequest::HandoffPeerProbe { payload, .. } => {
            ("handoff.peer.probe".into(), json!({ "payload": payload }))
        }
        DomainRequest::HandoffPeerCapture { payload, .. } => {
            ("handoff.peer.capture".into(), json!({ "payload": payload }))
        }
        DomainRequest::HandoffPeerPrepareStream {
            transfer_id,
            kind,
            expected_sha256,
            total_bytes,
            ..
        } => (
            "handoff.peer.prepare_stream".into(),
            json!({
                "transfer_id": transfer_id,
                "kind": kind,
                "expected_sha256": expected_sha256,
                "total_bytes": total_bytes,
            }),
        ),
        DomainRequest::HandoffPeerStageChunk {
            token,
            offset,
            data_hex,
            is_last,
            ..
        } => (
            "handoff.peer.stage_chunk".into(),
            json!({
                "token": token,
                "offset": offset,
                "data_hex": data_hex,
                "is_last": is_last,
            }),
        ),
        DomainRequest::HandoffPeerMaterialize {
            transfer_id,
            payload,
            ..
        } => (
            "handoff.peer.materialize".into(),
            json!({ "transfer_id": transfer_id, "payload": payload }),
        ),
        DomainRequest::HandoffPeerActivate {
            transfer_id,
            payload,
            ..
        } => (
            "handoff.peer.activate".into(),
            json!({ "transfer_id": transfer_id, "payload": payload }),
        ),
        DomainRequest::HandoffPeerFinalizeSource {
            transfer_id,
            payload,
            ..
        } => (
            "handoff.peer.finalize_source".into(),
            json!({ "transfer_id": transfer_id, "payload": payload }),
        ),
        DomainRequest::HandoffPeerRollback { transfer_id, .. } => (
            "handoff.peer.rollback".into(),
            json!({ "transfer_id": transfer_id }),
        ),
        DomainRequest::PeerRefresh => ("peer.refresh".into(), json!({})),
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        DomainRequest::UiInstances => ("ui.instances".into(), json!({})),
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        DomainRequest::UiSnapshot { params } => ("ui.snapshot".into(), params.clone()),
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        DomainRequest::UiQuery { params } => ("ui.query".into(), params.clone()),
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        DomainRequest::UiAct { params } => ("ui.act".into(), params.clone()),
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        DomainRequest::UiWaitSettle { params } => ("ui.wait_settle".into(), params.clone()),
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        DomainRequest::UiEvents { since_seq, limit } => (
            "ui.events".into(),
            json!({ "since_seq": since_seq, "limit": limit }),
        ),
    }
}
