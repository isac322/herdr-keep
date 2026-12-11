use super::domain::{DomainEvent, DomainRequest};
use super::v1::{opt_str, req_str, target_from_val, V1Codec};
use super::{ProtocolError, WireCodec};
use crate::domain::settings::FleetSettingEntry;
use serde::Serialize;
use serde_json::{json, value::RawValue, Value};
use std::collections::BTreeMap;

pub struct V2Codec;

impl WireCodec for V2Codec {
    fn schema_version(&self) -> u32 {
        2
    }

    fn decode_request(&self, method: &str, params: Value) -> Result<DomainRequest, ProtocolError> {
        let target = target_from_val(&params);
        match method {
            "thread.settle" => {
                let mut req = V1Codec.decode_request("thread.settle", params.clone())?;
                if let DomainRequest::ThreadSettle {
                    ref mut cascade, ..
                } = req
                {
                    *cascade = opt_str(&params, &["cascade"]);
                }
                Ok(req)
            }
            "thread.kill_child" => Ok(DomainRequest::ThreadKillChild {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                address: req_str(&params, &["address", "terminal"])?,
            }),
            "thread.detach_child" => Ok(DomainRequest::ThreadDetachChild {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
                address: req_str(&params, &["address", "terminal"])?,
                space_id: opt_str(&params, &["space_id", "spaceId"])
                    .filter(|s| !s.trim().is_empty()),
            }),
            "thread.reattach_child" => Ok(DomainRequest::ThreadReattachChild {
                target,
                tab_id: req_str(&params, &["tab_id", "tabId"])?,
            }),
            "git.fetch" => Ok(DomainRequest::GitFetch {
                target,
                folder: req_str(&params, &["folder", "cwd", "path"])?,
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
            _ => V1Codec.decode_request(method, params),
        }
    }

    fn encode_request(&self, req: &DomainRequest) -> (String, Value) {
        match req {
            DomainRequest::ThreadSettle {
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
                ("thread.settle".into(), p)
            }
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
            DomainRequest::GitFetch { folder, .. } => {
                ("git.fetch".into(), json!({ "folder": folder }))
            }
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
            DomainRequest::SettingsSyncFleet { entries, .. } => {
                ("settings.sync_fleet".into(), json!({ "entries": entries }))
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
            other => V1Codec.encode_request(other),
        }
    }

    fn encode_response(&self, id: &str, result: Value) -> Value {
        V1Codec.encode_response(id, result)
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
        V1Codec.encode_error(id, code, message, details)
    }

    fn encode_event(&self, event: &DomainEvent) -> Value {
        V1Codec.encode_event(event)
    }

    fn encode_event_line(&self, event: &DomainEvent) -> String {
        V1Codec.encode_event_line(event)
    }

    fn describe(&self) -> Value {
        let mut desc = V1Codec.describe();
        if let Some(obj) = desc.as_object_mut() {
            obj.insert("schema_version".into(), json!(2));
            if let Some(methods) = obj.get_mut("methods").and_then(|v| v.as_array_mut()) {
                for m in [
                    "thread.kill_child",
                    "thread.detach_child",
                    "thread.reattach_child",
                    "git.fetch",
                    "project.set_icon",
                    "project.read_favicon",
                    "project.sync_favicon",
                    "settings.sync_fleet",
                ] {
                    if !methods.iter().any(|x| x.as_str() == Some(m)) {
                        methods.push(json!(m));
                    }
                }
            }
            if let Some(events) = obj.get_mut("events").and_then(|v| v.as_array_mut()) {
                if !events.iter().any(|x| x.as_str() == Some("live.updated")) {
                    events.push(json!("live.updated"));
                }
            }
        }
        desc
    }
}
