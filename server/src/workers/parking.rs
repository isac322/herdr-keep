use crate::config::home_dir;
use crate::coordinator::SessionCoordinator;
use crate::core_client::{doc_space_machine, CoreClient, CoreSnapshot, DocUpdateError};
use crate::domain::doc_canonical::is_local_doc_space;
use crate::domain::session::{ParkedSession, ParkingFocus, SessionAggregate, SessionEvent};
use crate::domain::terminal_tree::has_live_descendants_in_snapshot;
use crate::protocol::domain::{ParkedInfo, ParkedSpace, ParkedTab, SessionView};
use crate::store::{now_ms, MutationPolicy, Store};
use crate::tab_locks::TabLockGuard;
use crate::workers::reconciler::{
    build_keep_dormant_root, check_core_disconnect_err, scrub_doc_after_tab_removed, ResumeError,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

pub(crate) struct OpenOutcome {
    pub restored: bool,
    pub seq: Option<i64>,
    pub view: SessionView,
}

fn text<'a>(item: &'a Value, key: &str) -> &'a str {
    item.get(key).and_then(Value::as_str).unwrap_or("")
}

fn flag(item: &Value, key: &str) -> bool {
    item.get(key).and_then(Value::as_bool).unwrap_or(false)
}

pub(crate) fn is_local_space(space: &Value) -> bool {
    is_local_doc_space(space) && !text(space, "id").contains('/')
}

fn tab_index(space: &Value, tab_id: &str) -> Option<usize> {
    space.get("tabs")?.as_array()?.iter().position(|t| text(t, "id") == tab_id)
}

pub(crate) fn find_local_tab(doc: &Value, tab_id: &str) -> Option<(usize, usize)> {
    if tab_id.contains('/') {
        return None;
    }
    doc.get("spaces")?.as_array()?.iter().enumerate().find_map(|(si, s)| {
        is_local_space(s).then(|| tab_index(s, tab_id)).flatten().map(|ti| (si, ti))
    })
}

fn doc_protects_tab(doc: &Value, space: &Value, tab: &Value, last_tab: bool) -> bool {
    let tab_id = text(tab, "id");
    let space_id = text(space, "id");
    let focused_tab = doc.get("focused_tab").or_else(|| doc.get("focusedTab")).and_then(Value::as_str);
    let focused_space = doc.get("focused_space").or_else(|| doc.get("focusedSpace")).and_then(Value::as_str);
    let focused = focused_tab == Some(tab_id)
        || (focused_tab.is_none() && flag(tab, "active") && (focused_space == Some(space_id) || flag(space, "active")))
        || (last_tab && focused_space == Some(space_id));
    focused || doc.get("recent").and_then(Value::as_array).is_some_and(|recent| {
        recent.iter().any(|entry| {
            entry.as_str() == Some(tab_id)
                || ["tab", "tab_id", "tabId", "id"].into_iter().any(|k| text(entry, k) == tab_id)
                || (last_tab && (entry.as_str() == Some(space_id)
                    || ["space", "space_id", "spaceId"].into_iter().any(|k| text(entry, k) == space_id)))
        })
    })
}

// The same logical list drives placement in the app and restoration into the reduced doc.
// Each absent slot at or before the next live slot moves it one position to the right.
fn logical_slot(physical: usize, mut occupied: Vec<usize>) -> usize {
    occupied.sort_unstable();
    occupied.into_iter().fold(physical + 1, |slot, parked| slot + usize::from(parked <= slot))
}

fn physical_slot(logical: usize, occupied: Vec<usize>, len: usize) -> usize {
    let removed_before = occupied.into_iter().filter(|&slot| slot < logical).count();
    logical.saturating_sub(1 + removed_before).min(len)
}

fn absent_space_slots(
    spaces: &[Value],
    placements: &[(String, ParkedInfo)],
    except: &str,
) -> Vec<usize> {
    let mut parked_spaces = BTreeMap::<&str, &ParkedInfo>::new();
    for (_, info) in placements {
        if info.space.id != except && !spaces.iter().any(|s| text(s, "id") == info.space.id) {
            let entry = parked_spaces.entry(&info.space.id).or_insert(info);
            if (info.space.removed, info.at) > (entry.space.removed, entry.at) {
                *entry = info;
            }
        }
    }
    parked_spaces.values().map(|info| info.space.index).collect()
}

fn absent_tab_slots(
    space: &Value,
    placements: &[(String, ParkedInfo)],
    except: &str,
) -> Vec<usize> {
    let space_id = text(space, "id");
    placements.iter().filter_map(|(tab_id, info)| {
        (tab_id != except && info.space.id == space_id && tab_index(space, tab_id).is_none())
            .then_some(info.tab.index)
    }).collect()
}

fn auto_space_name(folder: &str) -> String {
    let trimmed = folder.trim_end_matches(['/', '\\']);
    if folder.is_empty() || home_dir().to_str().is_some_and(|home| trimmed == home.trim_end_matches(['/', '\\'])) {
        return "~".into();
    }
    if trimmed.is_empty() {
        return folder.to_string();
    }
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).to_string()
}

fn parking_plan(
    doc: &Value,
    session: &SessionAggregate,
    placements: &[(String, ParkedInfo)],
    now: i64,
) -> Option<(usize, usize, ParkedSession)> {
    let (si, ti) = find_local_tab(doc, session.id())?;
    let spaces = doc.get("spaces")?.as_array()?;
    let space = &spaces[si];
    if session.space_id() != text(space, "id") || session.space_id().is_empty() {
        return None;
    }
    let tabs = space.get("tabs")?.as_array()?;
    let tab = &tabs[ti];
    if doc_protects_tab(doc, space, tab, tabs.len() == 1) {
        return None;
    }

    // v3 acknowledges dormant placement by applying the core CAS to the snapshot.
    // Do not park a half-unloaded tab, a Frozen Viewport, or a tab with other panes.
    let root = tab.get("root")?;
    let children = root.get("children")?.as_array()?;
    let [block] = children.as_slice() else { return None };
    let row_id = text(root, "id");
    let pane_id = text(block, "id");
    let content = block.get("content")?;
    let props = content.get("props")?;
    if text(root, "type") != "row"
        || text(block, "type") != "block"
        || text(content, "mod") != "keep-dormant"
        || !text(content, "terminal").is_empty()
        || !text(block, "terminal").is_empty()
        || props.get("snapshot").is_none_or(|snapshot| !snapshot.is_object())
        || props.get("handoff").is_some_and(|handoff| !handoff.is_null())
        || [row_id, pane_id].into_iter().any(|id| id.is_empty() || id.contains('/'))
        || [root, block].into_iter().any(|node| node.get("floating").and_then(Value::as_array).is_some_and(|panes| !panes.is_empty()))
    {
        return None;
    }

    let tab_name = text(tab, "name");
    let space_name = text(space, "name");
    let folder = text(space, "folder");
    let tab_slot = logical_slot(ti, absent_tab_slots(space, placements, session.id()));
    let settled_at = tab.get("settled_at").or_else(|| tab.get("settledAt")).and_then(Value::as_i64);
    Some((si, ti, ParkedSession {
        info: ParkedInfo {
            at: now,
            tab: ParkedTab {
                name: if tab_name.is_empty() { tab_slot.to_string() } else { tab_name.to_string() },
                named: tab.get("named").and_then(Value::as_bool).unwrap_or(!tab_name.is_empty()),
                index: tab_slot,
                settled: flag(tab, "settled") || settled_at.is_some(),
                settled_at,
                changed_at: tab.get("changed_at").or_else(|| tab.get("changedAt")).and_then(Value::as_i64),
            },
            space: ParkedSpace {
                id: session.space_id().to_string(),
                name: if space_name.is_empty() { auto_space_name(folder) } else { space_name.to_string() },
                named: space.get("named").and_then(Value::as_bool).unwrap_or(!space_name.is_empty()),
                folder: folder.to_string(),
                machine: doc_space_machine(space).map(str::to_string),
                index: logical_slot(si, absent_space_slots(spaces, placements, session.space_id())),
                removed: tabs.len() == 1,
            },
        },
        row_id: row_id.into(),
        pane_id: pane_id.into(),
        space_branch: space.get("branch").and_then(Value::as_str).map(str::to_string),
    }))
}

pub(crate) fn parking_focus_for_doc(store: &Store, snap: &CoreSnapshot) -> Option<Arc<ParkingFocus>> {
    if !snap.connected || !snap.doc_loaded || snap.doc_version.unwrap_or(0) == 0 || !snap.terminals_loaded {
        return None;
    }
    store.parking_focus().filter(|focus| snap.core_id.as_deref() == Some(focus.core_id.as_str()))
}

pub(crate) async fn park_local_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core: &CoreClient,
    tab_id: &str,
    grace_ms: i64,
    now: i64,
) -> Result<Option<i64>, String> {
    debug_assert_eq!(guard.tab_id(), tab_id);
    let mut layout = coordinator.parking_lock().lock().await;
    let store = coordinator.store();
    let snap = core.snapshot().await;
    let Some(focus) = parking_focus_for_doc(store, &snap) else { return Ok(None) };
    let Some((session, _)) = store.get_session(tab_id).map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let Some(due) = session.park_due_at(&focus, grace_ms) else { return Ok(None) };
    let due = layout.get(tab_id).map_or(due, |opened| due.max(opened + grace_ms.max(1_000)));
    if due > now {
        return Ok(Some(due));
    }
    if has_live_descendants_in_snapshot(&snap, tab_id) || store.has_active_handoff_for_tab(tab_id).map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let placements = store.list_parked_placements().map_err(|e| e.to_string())?;
    let Some((_, _, parked)) = snap.raw_doc.as_deref().and_then(|doc| parking_plan(doc, &session, &placements, now)) else {
        return Ok(None);
    };

    // Publish the parked row before removing its host tab. While both exist, clients use
    // the host tab. There is never a point at which neither representation exists.
    let tctx = coordinator.transition_ctx(now);
    let applied = coordinator.apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
        Ok((None, SessionEvent::Park(Box::new(parked.clone()))))
    }).await.map_err(|e| e.to_string())?;
    if !applied.changed {
        return Ok(None);
    }

    let current = core.snapshot().await;
    let children_appeared = has_live_descendants_in_snapshot(&current, tab_id);
    let result = core.update_herdr_app_doc_detailed_for_core(snap.core_id.as_deref(), |existed, doc| {
        let still_due = store.parking_focus().is_some_and(|latest| {
            latest.core_id == focus.core_id && session.park_due_at(&latest, grace_ms).is_some_and(|at| at <= now)
        });
        if !existed {
            return Ok((false, false));
        }
        if !still_due || children_appeared {
            return Ok((find_local_tab(doc, tab_id).is_some(), false));
        }
        let Some((si, ti, latest)) = parking_plan(doc, &session, &placements, now) else {
            return Ok((find_local_tab(doc, tab_id).is_some(), false));
        };
        if latest != parked {
            return Ok((true, false));
        }
        let spaces = doc["spaces"].as_array_mut().unwrap();
        if parked.info.space.removed {
            spaces.remove(si);
        } else {
            spaces[si]["tabs"].as_array_mut().unwrap().remove(ti);
        }
        scrub_doc_after_tab_removed(doc, tab_id, parked.info.space.removed.then_some(parked.info.space.id.as_str()));
        Ok((false, true))
    }).await;

    let tab_present = match &result {
        Ok(present) => Some(*present),
        Err(error) => {
            let observed = core.doc_get_raw_for_core("herdr-app", snap.core_id.as_deref()).await;
            match observed {
                Ok(Some((doc, version))) if !matches!(
                    error,
                    DocUpdateError::Uncertain { pre_write_version, .. } if version <= *pre_write_version
                ) => Some(find_local_tab(&doc, tab_id).is_some()),
                Ok(None) => Some(false),
                _ => None,
            }
        }
    };
    match tab_present {
        Some(false) => {
            layout.remove(tab_id);
            return Ok(None);
        }
        Some(true) => {
            // Roll back only when the host can represent the thread.
            coordinator.apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
                Ok((None, SessionEvent::OpenParked))
            }).await.map_err(|e| e.to_string())?;
        }
        None => {} // Keep the marker while the outcome is unresolved.
    }
    result.map(|_| None).map_err(DocUpdateError::into_message)
}

fn restore_tab(
    doc: &mut Value,
    session: &SessionAggregate,
    parked: &ParkedSession,
    placements: &[(String, ParkedInfo)],
) -> Result<(), String> {
    let spaces = doc.get_mut("spaces").and_then(Value::as_array_mut).ok_or("herdr-app doc missing spaces")?;
    let saved_tab = &parked.info.tab;
    let saved_space = &parked.info.space;
    let tab_id = session.id();
    let snapshot = session.snapshot().ok_or("Parked session missing dormant snapshot")?;
    let root_id = json!({ "id": parked.row_id, "type": "row" });
    let root = build_keep_dormant_root(tab_id, serde_json::to_value(snapshot).map_err(|e| e.to_string())?, Some(&root_id), Some(&parked.pane_id));
    let tab = json!({
        "id": tab_id,
        "name": if saved_tab.named { saved_tab.name.as_str() } else { "" },
        "named": saved_tab.named,
        "active": false,
        "settled": saved_tab.settled,
        "settled_at": saved_tab.settled_at,
        "changed_at": saved_tab.changed_at,
        "root": root,
    });
    if let Some(space) = spaces.iter_mut().find(|s| text(s, "id") == saved_space.id) {
        if !is_local_space(space) {
            return Err("Parked space id is in use by a peer".into());
        }
        let occupied = absent_tab_slots(space, placements, tab_id);
        let tabs = space.get_mut("tabs").and_then(Value::as_array_mut).ok_or("herdr-app space missing tabs")?;
        tabs.insert(physical_slot(saved_tab.index, occupied, tabs.len()), tab);
    } else {
        let occupied = absent_space_slots(spaces, placements, &saved_space.id);
        let index = physical_slot(saved_space.index, occupied, spaces.len());
        spaces.insert(index, json!({
            "id": saved_space.id,
            "name": if saved_space.named { saved_space.name.as_str() } else { "" },
            "named": saved_space.named,
            "folder": saved_space.folder,
            "machine": saved_space.machine,
            "branch": parked.space_branch,
            "active": false,
            "tabs": [tab],
        }));
    }
    Ok(())
}

pub(crate) async fn open_local_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core: &CoreClient,
    tab_id: &str,
) -> Result<OpenOutcome, ResumeError> {
    let store = coordinator.store();
    let Some((session, prs)) = store.get_session(tab_id).map_err(|e| ResumeError::Internal(e.to_string()))? else {
        if store.list_deleted_tabs().map_err(|e| ResumeError::Internal(e.to_string()))?.contains(tab_id) {
            return Err(ResumeError::Deleted);
        }
        return Err(ResumeError::NotFound(format!("Session {tab_id} not found")));
    };
    if let Some(outcome) = open_parked_session_locked(guard, coordinator, core, &session, true).await? {
        return Ok(outcome);
    }
    let snap = core.snapshot().await;
    if !snap.connected {
        return Err(ResumeError::CoreDisconnected("herdr-core is disconnected".into()));
    }
    let mut opened = coordinator.parking_lock().lock().await;
    let in_doc = core.update_herdr_app_doc_for_core(snap.core_id.as_deref(), |existed, doc| {
        Ok((existed && find_local_tab(doc, tab_id).is_some(), false))
    }).await.map_err(|e| check_core_disconnect_err(snap.connected, e))?;
    if !in_doc {
        return Err(ResumeError::NotFound(format!("Session {tab_id} is missing from herdr-app layout")));
    }
    if session.is_dormant() {
        remember_open(&mut opened, tab_id);
    }
    let view = coordinator.project_session(&session, Some(prs), now_ms()).await;
    Ok(OpenOutcome { restored: false, seq: None, view })
}

fn remember_open(opened: &mut std::collections::HashMap<String, i64>, tab_id: &str) {
    let now = now_ms();
    opened.retain(|_, at| *at >= now - 86_400_000);
    opened.insert(tab_id.to_string(), now);
}

// Reconciliation passes allow_restore=false: a present tab wins over an interrupted
// park/open, but an absent tab stays parked until a real operation requests it.
pub(crate) async fn open_parked_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core: &CoreClient,
    session: &SessionAggregate,
    allow_restore: bool,
) -> Result<Option<OpenOutcome>, ResumeError> {
    let Some(parked) = session.parked() else { return Ok(None) };
    let tab_id = session.id();
    debug_assert_eq!(guard.tab_id(), tab_id);
    let mut opened = coordinator.parking_lock().lock().await;
    let snap = core.snapshot().await;
    if !snap.connected {
        return Err(ResumeError::CoreDisconnected("herdr-core is disconnected".into()));
    }
    let placements = if allow_restore {
        coordinator.store().list_parked_placements().map_err(|e| ResumeError::Internal(e.to_string()))?
    } else {
        Vec::new()
    };
    let restored = core.update_herdr_app_doc_for_core(snap.core_id.as_deref(), |existed, doc| {
        if existed && find_local_tab(doc, tab_id).is_some() {
            return Ok((Some(false), false));
        }
        if !allow_restore {
            return Ok((None, false));
        }
        restore_tab(doc, session, parked, &placements)?;
        Ok((Some(true), true))
    }).await.map_err(|e| check_core_disconnect_err(snap.connected, e))?;
    let Some(restored) = restored else { return Ok(None) };
    if allow_restore {
        // Selection runs in the app after this RPC returns. Don't take the tab away
        // again during that round trip, even if its original unload grace elapsed.
        remember_open(&mut opened, tab_id);
    }
    let tctx = coordinator.transition_ctx(now_ms());
    let applied = coordinator.apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
        Ok((None, SessionEvent::OpenParked))
    }).await.map_err(|e| ResumeError::Internal(e.to_string()))?;
    Ok(Some(OpenOutcome { restored, seq: applied.seq, view: applied.view }))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::core_client::test_mock::MockCore;
    use crate::domain::terminal_tree::LiveTerminalForest;
    use crate::protocol::domain::{DomainEvent, HandoffTransferView, SessionSnapshot, WakeOrigin};
    use crate::protocol::EventBus;
    use crate::tab_locks::TabLockRegistry;
    use crate::workers::reconciler::delete_local_session_locked;
    use crate::workers::scheduler::evaluate_deadlines_with_ctx;
    use std::path::Path;
    use tokio::sync::RwLock;

    pub(crate) fn seed_dormant(
        store: &Store,
        tab_id: &str,
        space_id: &str,
        path: &Path,
        shelf: &str,
    ) -> Value {
        let old = now_ms() - 30_000;
        let mut row = SessionAggregate::new_default(tab_id, old).to_persisted_row();
        row.space_id = space_id.into();
        row.workspace_folder = path.to_string_lossy().into_owned();
        row.title = tab_id.into();
        row.shelf_state = shelf.into();
        match shelf {
            "settled" => row.settled_at = Some(old),
            "archived" => row.archived_at = Some(old),
            "snoozed" => {
                row.snoozed_at = Some(old);
                row.snoozed_until = Some(now_ms() + 60_000);
            }
            _ => {}
        }
        let snapshot = SessionSnapshot {
            tab_id: tab_id.into(),
            agent: "shell".into(),
            cwd: path.to_string_lossy().into_owned(),
            title: tab_id.into(),
            captured_at: old,
            preview_lines: vec!["saved scrollback".into()],
            ..Default::default()
        };
        let root = build_keep_dormant_root(
            tab_id,
            serde_json::to_value(&snapshot).unwrap(),
            Some(&json!({ "type": "row", "id": format!("row-{tab_id}") })),
            Some(&format!("pane-{tab_id}")),
        );
        row.snapshot = Some(snapshot);
        row.dormant = true;
        row.unloaded_at = Some(old);
        store.upsert_session(&SessionAggregate::from_persisted_row(row)).unwrap();
        json!({ "id": tab_id, "name": tab_id, "root": root })
    }

    fn make_coordinator(store: Arc<Store>, events: Option<EventBus>) -> SessionCoordinator {
        SessionCoordinator::new(
            "core-test",
            store,
            Arc::new(TabLockRegistry::new()),
            Arc::new(RwLock::new(LiveTerminalForest::default())),
            events,
        )
    }

    async fn park(
        coordinator: &SessionCoordinator,
        core: &CoreClient,
        tab_id: &str,
        now: i64,
    ) -> Result<Option<i64>, String> {
        let guard = coordinator.tab_locks().lock(tab_id).await;
        park_local_session_locked(&guard, coordinator, core, tab_id, 1_000, now).await
    }

    fn arm(store: &Store, now: i64) {
        store.report_parking_focus("core-test", None, vec![], now).unwrap();
    }

    #[tokio::test]
    async fn parking_round_trip_preserves_slots_and_snapshot_across_restart() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("state.db");
        let store = Arc::new(Store::open(&db).unwrap());
        let a = seed_dormant(&store, "a", "space", tmp.path(), "settled");
        let mut b = seed_dormant(&store, "b", "space", tmp.path(), "archived");
        b["name"] = json!("");
        b["settled"] = json!(true);
        b["settled_at"] = json!(123);
        b["changed_at"] = json!(456);
        let c = seed_dormant(&store, "c", "next", tmp.path(), "settled");
        let folder = tmp.path().to_string_lossy();
        let (mock, core) = MockCore::start(tmp.path(), json!({
            "spaces": [
                { "id": "same-folder", "name": "Before", "folder": folder, "tabs": [] },
                { "id": "space", "name": "Named space", "named": true, "folder": folder, "tabs": [a, b] },
                { "id": "next", "name": "Another space", "folder": folder, "tabs": [c] },
                { "id": "last", "name": "After", "folder": folder, "tabs": [] }
            ]
        }), vec![]);
        core.refresh_all().await.unwrap();
        let coordinator = make_coordinator(Arc::clone(&store), None);
        let now = now_ms();
        store.report_parking_focus("core-test", Some("other-focus".into()), vec![], now).unwrap();

        park(&coordinator, &core, "a", now).await.unwrap();
        assert_eq!(mock.state.lock().unwrap().doc["spaces"][1]["tabs"][0]["id"], "b");
        park(&coordinator, &core, "b", now).await.unwrap();
        park(&coordinator, &core, "c", now).await.unwrap();
        assert_eq!(mock.state.lock().unwrap().doc["spaces"][1]["id"], "last");
        let a_record = store.get_session("a").unwrap().unwrap().0;
        let a_placement = &a_record.parked().unwrap().info;
        assert!(!a_placement.space.removed);
        assert_eq!(a_placement.tab.index, 1);
        let b_record = store.get_session("b").unwrap().unwrap().0;
        let b_placement = &b_record.parked().unwrap().info;
        assert_eq!(serde_json::to_value(b_placement).unwrap(), json!({
            "at": now,
            "tab": { "name": "2", "named": false, "index": 2, "settled": true, "settledAt": 123, "changedAt": 456 },
            "space": { "id": "space", "name": "Named space", "named": true, "folder": folder, "machine": null, "index": 2, "removed": true }
        }));
        assert_eq!(store.get_session("c").unwrap().unwrap().0.parked().unwrap().info.space.index, 3);
        drop(coordinator);
        drop(store);

        // Reconnect to a new CoreClient/DB handle with only the reduced doc on disk.
        let core = CoreClient::new(mock.sock_path.clone());
        mock.state.lock().unwrap().doc_version = 1;
        core.refresh_all().await.unwrap();
        let store = Arc::new(Store::open(&db).unwrap());
        assert_eq!(store.parking_focus().unwrap().tab_id.as_deref(), Some("other-focus"));
        let coordinator = make_coordinator(Arc::clone(&store), None);
        {
            let disconnected = CoreClient::new(tmp.path().join("disconnected.sock"));
            let guard = coordinator.tab_locks().lock("a").await;
            assert!(matches!(
                open_local_session_locked(&guard, &coordinator, &disconnected, "a").await,
                Err(ResumeError::CoreDisconnected(_))
            ));
        }
        for id in ["c", "b", "a"] {
            let guard = coordinator.tab_locks().lock(id).await;
            let first = open_local_session_locked(&guard, &coordinator, &core, id).await.unwrap();
            assert!(first.restored);
            assert!(first.view.parked.is_none());
            assert_eq!(first.view.shelf, if id == "b" { "archived" } else { "settled" });
            assert_eq!(first.view.residency, "unloaded");
            let before = mock.state.lock().unwrap().doc_version;
            let again = open_local_session_locked(&guard, &coordinator, &core, id).await.unwrap();
            assert!(!again.restored);
            assert_eq!(mock.state.lock().unwrap().doc_version, before);
        }
        let state = mock.state.lock().unwrap();
        let spaces = state.doc["spaces"].as_array().unwrap();
        assert_eq!(spaces.iter().map(|space| text(space, "id")).collect::<Vec<_>>(), ["same-folder", "space", "next", "last"]);
        let restored = &spaces[1];
        assert_eq!(restored["id"], "space");
        assert_eq!(restored["name"], "Named space");
        assert_eq!(restored["folder"], json!(folder));
        assert_eq!(restored["tabs"][0]["id"], "a");
        assert_eq!(restored["tabs"][0]["root"], a["root"]);
        assert_eq!(restored["tabs"][1]["id"], "b");
        assert_eq!(restored["tabs"][1]["root"], b["root"]);
        assert_eq!(restored["tabs"][1]["name"], "");
        assert_eq!(restored["tabs"][1]["settled_at"], 123);
        assert_eq!(restored["tabs"][1]["changed_at"], 456);
        assert_eq!(store.get_session("b").unwrap().unwrap().0.space_id(), "space");
    }

    #[tokio::test]
    async fn parking_respects_focus_grace_children_handoffs_and_peer_tabs() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let ids = [
            "focused", "recent", "left-recent", "child", "handoff", "unacked",
            "raw-focused", "raw-recent", "peer",
        ];
        let spaces: Vec<_> = ids.iter().copied().map(|id| {
            let space = format!("space-{id}");
            let mut tab = seed_dormant(&store, id, &space, tmp.path(), "settled");
            if id == "unacked" {
                tab["root"]["children"][0]["content"]["props"] = json!({});
            }
            json!({ "id": space, "folder": tmp.path(), "machine": (id == "peer").then_some("@peer"), "tabs": [tab] })
        }).collect();
        let store_now = now_ms();
        let (mock, core) = MockCore::start(tmp.path(), json!({
            "spaces": spaces, "focused_tab": "raw-focused", "recent": [{ "tab": "raw-recent" }]
        }), vec![
            json!({ "address": "t-parent", "state": "finished", "labels": { "herdr.tab": "child" } }),
            json!({ "address": "t-child", "state": "live", "parent": "t-parent" })
        ]);
        core.refresh_all().await.unwrap();
        let coordinator = make_coordinator(Arc::clone(&store), None);
        park(&coordinator, &core, "left-recent", store_now).await.unwrap();
        assert!(store.get_session("left-recent").unwrap().unwrap().0.parked().is_none(), "no focus report");

        store.report_parking_focus("core-test", Some("left-recent".into()), vec![], store_now - 500).unwrap();
        store.report_parking_focus("core-test", Some("focused".into()), vec!["left-recent".into()], store_now - 300).unwrap();
        store.report_parking_focus("core-test", Some("focused".into()), vec!["recent".into()], store_now - 100).unwrap();
        store.upsert_handoff_transfer(&HandoffTransferView {
            id: "transfer".into(),
            src_tab_id: "handoff".into(),
            status: "queued_busy".into(),
            ..Default::default()
        }).unwrap();
        assert_eq!(park(&coordinator, &core, "left-recent", store_now).await.unwrap(), Some(store_now + 900));
        for id in ids.into_iter().filter(|&id| id != "left-recent") {
            park(&coordinator, &core, id, store_now + 900).await.unwrap();
            assert!(store.get_session(id).unwrap().unwrap().0.parked().is_none(), "{id}");
        }
        assert_eq!(mock.state.lock().unwrap().doc_version, 1);
        park(&coordinator, &core, "left-recent", store_now + 900).await.unwrap();
        assert!(store.get_session("left-recent").unwrap().unwrap().0.parked().is_some());
    }

    #[tokio::test]
    async fn parking_failure_never_loses_the_only_tab_representation() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("state.db");
        let store = Arc::new(Store::open(&db).unwrap());
        let tab = seed_dormant(&store, "rollback", "s", tmp.path(), "settled");
        let doc = json!({ "spaces": [{ "id": "s", "tabs": [tab] }] });
        let (mock, core) = MockCore::start(tmp.path(), doc.clone(), vec![]);
        core.refresh_all().await.unwrap();
        let now = now_ms();
        arm(&store, now);
        let bus = EventBus::new(8);
        let mut rx = bus.subscribe();
        let coordinator = make_coordinator(Arc::clone(&store), Some(bus));
        let fault = rusqlite::Connection::open(&db).unwrap();
        fault.execute_batch(
            "CREATE TRIGGER refuse_park BEFORE UPDATE OF parked_json ON sessions
             WHEN new.parked_json IS NOT NULL BEGIN
                SELECT RAISE(ABORT, 'cannot persist parking');
             END;",
        ).unwrap();
        assert!(park(&coordinator, &core, "rollback", now).await.unwrap_err().contains("cannot persist parking"));
        assert_eq!(mock.state.lock().unwrap().doc, doc);
        assert_eq!(mock.state.lock().unwrap().doc_version, 1);
        assert!(rx.try_recv().is_err());
        assert!(store.get_session("rollback").unwrap().unwrap().0.parked().is_none());
        fault.execute_batch("DROP TRIGGER refuse_park;").unwrap();

        mock.state.lock().unwrap().fail_doc_set = true;
        assert!(park(&coordinator, &core, "rollback", now).await.unwrap_err().contains("mock doc.set failed"));
        assert_eq!(mock.state.lock().unwrap().doc, doc);
        let first = rx.try_recv().unwrap();
        let next = rx.try_recv().unwrap();
        assert!(matches!(&first.event, DomainEvent::SessionUpserted { session, .. } if session.parked.is_some()));
        assert!(matches!(&next.event, DomainEvent::SessionUpserted { session, .. } if session.parked.is_none()));
        assert!(store.get_session("rollback").unwrap().unwrap().0.parked().is_none());
    }

    #[tokio::test]
    async fn parking_retains_a_committed_removal_after_lost_ack_and_later_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let tab = seed_dormant(&store, "lost-ack", "s", tmp.path(), "settled");
        let (mock, core) = MockCore::start(tmp.path(), json!({
            "spaces": [{ "id": "s", "folder": tmp.path(), "tabs": [tab] }]
        }), vec![]);
        core.refresh_all().await.unwrap();
        mock.state.lock().unwrap().edit_doc_after_next_set_and_drop_reply =
            Some(("unrelated".into(), json!("later edit")));

        let coordinator = make_coordinator(Arc::clone(&store), None);
        let now = now_ms();
        arm(&store, now);
        park(&coordinator, &core, "lost-ack", now).await.unwrap();

        assert!(core.snapshot().await.spaces.is_empty());
        assert!(store.get_session("lost-ack").unwrap().unwrap().0.parked().is_some());
        let guard = coordinator.tab_locks().lock("lost-ack").await;
        let opened = open_local_session_locked(&guard, &coordinator, &core, "lost-ack")
            .await.unwrap();
        assert!(opened.restored);
        let host = mock.state.lock().unwrap();
        assert_eq!(host.doc["unrelated"], "later edit");
        assert_eq!(host.doc["spaces"][0]["tabs"][0]["id"], "lost-ack");
    }

    #[tokio::test]
    async fn parking_delete_removes_an_overlapping_host_tab_and_its_terminals() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let tab = seed_dormant(&store, "overlap", "s", tmp.path(), "settled");
        let local_space = json!({ "id": "s", "folder": tmp.path(), "tabs": [tab] });
        let peer_space = json!({
            "id": "peer/s",
            "machine": "peer",
            "tabs": [{ "id": "peer/overlap", "root": {
                "id": "peer/p", "type": "block", "content": { "terminal": "peer/t" }
            }}]
        });
        let (mock, core) = MockCore::start(tmp.path(), json!({
            "spaces": [local_space, peer_space]
        }), vec![]);
        core.refresh_all().await.unwrap();
        let now = now_ms();
        arm(&store, now);
        let coordinator = make_coordinator(Arc::clone(&store), None);
        park(&coordinator, &core, "overlap", now).await.unwrap();
        assert!(store.get_session("overlap").unwrap().unwrap().0.parked().is_some());

        // Another writer restored the host tab while SQLite still has the marker,
        // and the daemon's snapshot hasn't seen the restoration yet.
        let mut reappeared = local_space;
        reappeared["tabs"][0]["root"] =
            json!({ "id": "p", "type": "block", "content": { "terminal": "t-lead" } });
        {
            let mut host = mock.state.lock().unwrap();
            host.doc["spaces"].as_array_mut().unwrap().insert(0, reappeared);
            host.doc_version += 1;
            for terminal in [
                json!({ "address": "t-lead", "state": "live", "cwd": tmp.path() }),
                json!({ "address": "t-child", "state": "live", "parent": "t-lead", "cwd": tmp.path() }),
                json!({ "address": "peer/t", "state": "live" }),
            ] {
                host.terminals.insert(text(&terminal, "address").to_string(), terminal);
            }
        }

        let guard = coordinator.tab_locks().lock("overlap").await;
        let deleted = delete_local_session_locked(&guard, &coordinator, &core, "overlap", true)
            .await.unwrap();
        assert!(deleted.deleted);
        assert!(store.get_session("overlap").unwrap().is_none());
        assert!(store.list_deleted_tabs().unwrap().contains("overlap"));
        let host = mock.state.lock().unwrap();
        assert_eq!(host.doc["spaces"], json!([peer_space]));
        assert!(!host.terminals.contains_key("t-lead"));
        assert!(!host.terminals.contains_key("t-child"));
        assert!(host.terminals.contains_key("peer/t"));
    }

    #[tokio::test]
    async fn parking_wire_machine_normalizes_local_aliases() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let spaces: Vec<_> = [("blank", ""), ("alias", " local ")]
            .into_iter().map(|(id, machine)| {
                let space_id = format!("s-{id}");
                let tab = seed_dormant(&store, id, &space_id, tmp.path(), "settled");
                json!({ "id": space_id, "machine": machine, "tabs": [tab] })
            }).collect();
        let (_mock, core) = MockCore::start(tmp.path(), json!({ "spaces": spaces }), vec![]);
        core.refresh_all().await.unwrap();
        let now = now_ms();
        arm(&store, now);
        let coordinator = make_coordinator(Arc::clone(&store), None);

        for tab_id in ["blank", "alias"] {
            park(&coordinator, &core, tab_id, now).await.unwrap();
            let (session, _) = store.get_session(tab_id).unwrap().unwrap();
            let view = coordinator.project_session(&session, None, now).await;
            let machine = serde_json::to_value(view.parked.unwrap().space).unwrap();
            assert_eq!(machine["machine"], Value::Null);
        }
    }

    #[tokio::test]
    async fn parking_focus_loss_uses_grace_without_a_client_mru() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let focused = seed_dormant(&store, "focused", "s", tmp.path(), "settled");
        let recent = seed_dormant(&store, "doc-recent", "s", tmp.path(), "settled");
        let (_mock, core) = MockCore::start(tmp.path(), json!({
            "spaces": [{ "id": "s", "tabs": [focused, recent] }],
            "recent": ["doc-recent"]
        }), vec![]);
        core.refresh_all().await.unwrap();
        let now = now_ms();
        let coordinator = make_coordinator(Arc::clone(&store), None);

        store.report_parking_focus("core-test", Some("focused".into()), vec![], now).unwrap();
        park(&coordinator, &core, "focused", now + 100).await.unwrap();
        assert!(store.get_session("focused").unwrap().unwrap().0.parked().is_none());

        store.report_parking_focus("core-test", Some("next".into()), vec![], now + 200).unwrap();
        assert_eq!(
            park(&coordinator, &core, "focused", now + 1_199).await.unwrap(),
            Some(now + 1_200)
        );
        park(&coordinator, &core, "focused", now + 1_200).await.unwrap();
        assert!(store.get_session("focused").unwrap().unwrap().0.parked().is_some());
        park(&coordinator, &core, "doc-recent", now + 2_000).await.unwrap();
        assert!(store.get_session("doc-recent").unwrap().unwrap().0.parked().is_none());
    }

    #[tokio::test]
    async fn parking_scheduler_leaves_newly_opened_tab_time_for_selection() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let tab = seed_dormant(&store, "select", "s", tmp.path(), "settled");
        let (mock, core) = MockCore::start(tmp.path(), json!({
            "spaces": [{ "id": "s", "folder": tmp.path(), "tabs": [tab] }]
        }), vec![]);
        core.refresh_all().await.unwrap();
        let coordinator = make_coordinator(Arc::clone(&store), None);
        evaluate_deadlines_with_ctx(&coordinator, &core, tmp.path(), None).await;
        assert_eq!(mock.state.lock().unwrap().doc_version, 1, "focus not yet reported");
        arm(&store, now_ms());
        evaluate_deadlines_with_ctx(&coordinator, &core, tmp.path(), None).await;
        {
            let guard = coordinator.tab_locks().lock("select").await;
            let opened = open_local_session_locked(&guard, &coordinator, &core, "select").await.unwrap();
            assert!(opened.restored);
        }
        let version = mock.state.lock().unwrap().doc_version;
        evaluate_deadlines_with_ctx(&coordinator, &core, tmp.path(), None).await;
        assert_eq!(mock.state.lock().unwrap().doc_version, version, "selection is still in flight");
        assert_eq!(mock.state.lock().unwrap().doc["spaces"][0]["tabs"][0]["id"], "select");
    }

    #[tokio::test]
    async fn parking_snooze_escalation_reopens_without_resuming() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let tab = seed_dormant(&store, "parent", "s", tmp.path(), "snoozed");
        let (mock, core) = MockCore::start(tmp.path(), json!({
            "spaces": [{ "id": "s", "folder": tmp.path(), "tabs": [tab] }]
        }), vec![]);
        core.refresh_all().await.unwrap();
        let coordinator = make_coordinator(Arc::clone(&store), None);
        let now = now_ms();
        arm(&store, now);
        park(&coordinator, &core, "parent", now).await.unwrap();
        assert!(store.get_session("parent").unwrap().unwrap().0.parked().is_some());
        {
            let mut core_state = mock.state.lock().unwrap();
            core_state.terminals.insert("t-parent".into(), json!({
                "address": "t-parent", "state": "finished", "labels": { "herdr.tab": "parent" }
            }));
            core_state.terminals.insert("t-child".into(), json!({
                "address": "t-child", "state": "live", "parent": "t-parent", "status": "pending_approval",
                "cwd": tmp.path()
            }));
        }
        core.refresh_all().await.unwrap();
        store.update_settings_patch(&serde_json::Map::from_iter([
            ("snoozeWakePolicy".into(), json!("on_escalation")),
        ])).unwrap();
        evaluate_deadlines_with_ctx(&coordinator, &core, tmp.path(), None).await;
        let session = store.get_session("parent").unwrap().unwrap().0;
        let view = coordinator.project_session(&session, None, now_ms()).await;
        assert!(matches!(view.wake.map(|wake| wake.origin), Some(WakeOrigin::Escalated { trigger }) if trigger == "child_attention"));
        assert_eq!(view.residency, "unloaded");
        assert!(view.parked.is_none());
        assert_eq!(mock.state.lock().unwrap().doc["spaces"][0]["tabs"][0]["id"], "parent");
    }

    #[tokio::test]
    async fn parking_snooze_timer_reopens_with_or_without_auto_resume() {
        for auto_resume in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let store = Arc::new(Store::open_in_memory().unwrap());
            let tab = seed_dormant(&store, "timer", "s", tmp.path(), "snoozed");
            let (mock, core) = MockCore::start(tmp.path(), json!({
                "spaces": [{ "id": "s", "name": "Workspace", "folder": tmp.path(), "tabs": [tab] }]
            }), vec![]);
            core.refresh_all().await.unwrap();
            let now = now_ms();
            arm(&store, now);
            let coordinator = make_coordinator(Arc::clone(&store), None);
            park(&coordinator, &core, "timer", now).await.unwrap();
            let mut row = store.get_session("timer").unwrap().unwrap().0.to_persisted_row();
            assert!(row.parked.is_some());
            row.snoozed_until = Some(now - 1);
            store.upsert_session(&SessionAggregate::from_persisted_row(row)).unwrap();
            store.update_settings_patch(&serde_json::Map::from_iter([
                ("autoResumeOnUnsettle".into(), json!(auto_resume)),
            ])).unwrap();

            evaluate_deadlines_with_ctx(&coordinator, &core, tmp.path(), None).await;
            let session = store.get_session("timer").unwrap().unwrap().0;
            let view = coordinator.project_session(&session, None, now).await;
            assert!(view.parked.is_none());
            assert_eq!(view.shelf, "active");
            assert!(view.wake.is_some());
            assert_eq!(session.is_dormant(), !auto_resume);
            let state = mock.state.lock().unwrap();
            assert_eq!(state.doc["spaces"][0]["id"], "s");
            assert_eq!(state.doc["spaces"][0]["tabs"][0]["id"], "timer");
            assert_eq!(state.calls.iter().any(|(method, _)| method == "terminal.run"), auto_resume);
        }
    }
}
