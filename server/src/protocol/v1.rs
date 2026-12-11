use super::domain::{DomainEvent, DomainRequest, TargetSpec};
use super::{ProtocolError, WireCodec};
use serde::Serialize;
use serde_json::{json, value::RawValue, Map, Value};

pub struct V1Codec;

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

pub(crate) fn encode_v1_event_line(event: &DomainEvent) -> String {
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

impl WireCodec for V1Codec {
    fn schema_version(&self) -> u32 {
        1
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
            "thread.pin" => Ok(DomainRequest::ThreadPin {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                pinned: opt_bool(&params, &["pinned"]).unwrap_or(true),
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "thread.settle" => Ok(DomainRequest::ThreadSettle {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                settled: opt_bool(&params, &["settled"]).unwrap_or(true),
                reason: opt_str(&params, &["reason"]),
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
                cascade: None,
            }),
            "thread.snooze" => Ok(DomainRequest::ThreadSnooze {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                until_ms: opt_i64(&params, &["until_ms", "untilMs"])
                    .ok_or_else(|| ProtocolError::InvalidParams("until_ms is required".into()))?,
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "thread.wake" => Ok(DomainRequest::ThreadWake {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "thread.dismiss_woke" => Ok(DomainRequest::ThreadDismissWoke {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "thread.mark_unread" => Ok(DomainRequest::ThreadMarkUnread {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                unread: opt_bool(&params, &["unread"]).unwrap_or(true),
            }),
            "thread.mark_seen" => Ok(DomainRequest::ThreadMarkSeen {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                seen_turn: opt_i64(&params, &["seen_turn", "seenTurn"]).unwrap_or(0),
            }),
            "thread.rename" => Ok(DomainRequest::ThreadRename {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                title: opt_str(&params, &["title"]).filter(|s| !s.trim().is_empty()),
            }),
            "thread.archive" => Ok(DomainRequest::ThreadArchive {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                archived: opt_bool(&params, &["archived"]).unwrap_or(true),
                resume_if_unloaded: opt_bool(&params, &["resume_if_unloaded", "resumeIfUnloaded"]),
            }),
            "thread.delete" => Ok(DomainRequest::ThreadDelete {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "thread.unload" => Ok(DomainRequest::ThreadUnload {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                force: opt_bool(&params, &["force"]).unwrap_or(false),
            }),
            "thread.ack_dormant_pane" => Ok(DomainRequest::ThreadAckDormantPane {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "thread.resume" => Ok(DomainRequest::ThreadResume {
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
            "peer.refresh" => Ok(DomainRequest::PeerRefresh),
            other => Err(ProtocolError::UnknownMethod(other.to_string())),
        }
    }

    fn encode_request(&self, req: &DomainRequest) -> (String, Value) {
        encode_domain_request_v1(req)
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
        encode_v1_event_line(event)
    }

    fn describe(&self) -> Value {
        json!({
            "schema_version": 1,
            "server_schema_range": {
                "min": super::SERVER_MIN_SCHEMA_VERSION,
                "max": super::SERVER_MAX_SCHEMA_VERSION,
            },
            "server_version": super::SERVER_RELEASE_VERSION,
            "methods": [
                "protocol.describe",
                "state.snapshot",
                "sync.since",
                "thread.pin",
                "thread.settle",
                "thread.snooze",
                "thread.wake",
                "thread.dismiss_woke",
                "thread.mark_unread",
                "thread.mark_seen",
                "thread.rename",
                "thread.archive",
                "thread.delete",
                "thread.unload",
                "thread.ack_dormant_pane",
                "thread.resume",
                "project.upsert",
                "project.rename",
                "project.set_color",
                "project.reorder",
                "project.remove",
                "settings.update",
                "settings.reset_machine",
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
                "git.refresh",
                "pr.list",
                "cleanup.run",
                "peer.refresh"
            ],
            "events": [
                "state.patch",
                "state.snapshot",
                "peer.status",
                "git_pr.updated",
                "cleanup.status",
                "machines.updated",
                "doc.synced",
                "core.disconnected",
                "sync.reset_required"
            ],
        })
    }
}

pub fn encode_domain_request_v1(req: &DomainRequest) -> (String, Value) {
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
        DomainRequest::ThreadPin {
            tab_id,
            pinned,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "pinned": pinned });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("thread.pin".into(), p)
        }
        DomainRequest::ThreadSettle {
            tab_id,
            settled,
            reason,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "settled": settled, "reason": reason });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("thread.settle".into(), p)
        }
        DomainRequest::ThreadSnooze {
            tab_id,
            until_ms,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "until_ms": until_ms });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("thread.snooze".into(), p)
        }
        DomainRequest::ThreadWake {
            tab_id,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("thread.wake".into(), p)
        }
        DomainRequest::ThreadDismissWoke { tab_id, .. } => {
            ("thread.dismiss_woke".into(), json!({ "tab_id": tab_id }))
        }
        DomainRequest::ThreadMarkUnread { tab_id, unread, .. } => (
            "thread.mark_unread".into(),
            json!({ "tab_id": tab_id, "unread": unread }),
        ),
        DomainRequest::ThreadMarkSeen {
            tab_id, seen_turn, ..
        } => (
            "thread.mark_seen".into(),
            json!({ "tab_id": tab_id, "seen_turn": seen_turn }),
        ),
        DomainRequest::ThreadRename { tab_id, title, .. } => (
            "thread.rename".into(),
            json!({ "tab_id": tab_id, "title": title }),
        ),
        DomainRequest::ThreadArchive {
            tab_id,
            archived,
            resume_if_unloaded,
            ..
        } => {
            let mut p = json!({ "tab_id": tab_id, "archived": archived });
            if let Some(r) = resume_if_unloaded {
                p["resume_if_unloaded"] = json!(r);
            }
            ("thread.archive".into(), p)
        }
        DomainRequest::ThreadDelete { tab_id, .. } => {
            ("thread.delete".into(), json!({ "tab_id": tab_id }))
        }
        DomainRequest::ThreadUnload { tab_id, force, .. } => (
            "thread.unload".into(),
            json!({ "tab_id": tab_id, "force": force }),
        ),
        DomainRequest::ThreadAckDormantPane { tab_id, .. } => (
            "thread.ack_dormant_pane".into(),
            json!({ "tab_id": tab_id }),
        ),
        DomainRequest::ThreadResume {
            tab_id,
            unsettle,
            unarchive,
            wake,
            pin,
            fallback_snapshot,
            ..
        } => (
            "thread.resume".into(),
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
        DomainRequest::PeerRefresh => ("peer.refresh".into(), json!({})),
        DomainRequest::ThreadKillChild {
            tab_id, address, ..
        } => (
            "thread.kill_child".into(),
            json!({ "tab_id": tab_id, "address": address }),
        ),
        DomainRequest::ThreadDetachChild {
            tab_id,
            address,
            space_id,
            ..
        } => (
            "thread.detach_child".into(),
            json!({ "tab_id": tab_id, "address": address, "space_id": space_id }),
        ),
        DomainRequest::ThreadReattachChild { tab_id, .. } => {
            ("thread.reattach_child".into(), json!({ "tab_id": tab_id }))
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_state_snapshot_preserves_target_fields() {
        let req = DomainRequest::StateSnapshot {
            target: TargetSpec {
                target_core: Some("core-peer".into()),
                machine: Some("local".into()),
            },
        };
        let (method, params) = encode_domain_request_v1(&req);
        assert_eq!(method, "state.snapshot");
        assert_eq!(params["target_core"], json!("core-peer"));
        assert_eq!(params["machine"], json!("local"));

        let empty_req = DomainRequest::StateSnapshot {
            target: TargetSpec::default(),
        };
        let (m2, p2) = encode_domain_request_v1(&empty_req);
        assert_eq!(m2, "state.snapshot");
        assert_eq!(p2, json!({}));
    }
}
