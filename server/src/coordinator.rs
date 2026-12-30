use crate::core_client::{CoreClient, CoreSnapshot};
use crate::domain::DomainError;
use crate::domain::session::{
    DEFAULT_WORKING_HYSTERESIS_MS, SessionAggregate, SessionEffect, SessionEvent, SnoozeWakePolicy,
    TransitionCtx, WORKING_HYSTERESIS_MAX_MS, apply_event,
};
use crate::domain::settings::normalize_child_await_mode;
use crate::domain::terminal_tree::LiveTerminalForest;
use crate::protocol::EventBus;
use crate::protocol::domain::{DomainEvent, SessionView, TrackedPr};
use crate::store::{
    CachedTables, DocRevision, MutationPolicy, PublishTicket, Store, StoreError,
    StoreMutationError, now_ms,
};
use crate::tab_locks::{TabLockGuard, TabLockRegistry};
use crate::workers::commands::CommandWatch;
use crate::workers::pending_prs::SettleChecks;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::{RwLock, RwLockWriteGuard};

#[derive(Clone, Debug)]
pub struct AppliedSession {
    pub aggregate: SessionAggregate,
    pub view: SessionView,
    pub seq: Option<i64>,
    pub changed: bool,
    pub effects: Vec<SessionEffect>,
}

/// The live forest, locked, right after a rebuild from `core` and `tables`.
pub struct LiveForest<'a> {
    pub forest: RwLockWriteGuard<'a, LiveTerminalForest>,
    pub core: Arc<CoreSnapshot>,
    pub tables: Arc<CachedTables>,
    now_ms: i64,
}

impl LiveForest<'_> {
    pub fn views(&self) -> BTreeMap<String, SessionView> {
        self.forest.build_all_views(
            &self.tables.sessions,
            Some(&self.tables.tracked_prs),
            self.now_ms,
        )
    }
}

/// Single authoritative coordinator serializing all persisted + runtime `Session` mutations.
///
/// Strict unidirectional lock DAG:
/// `TabLockRegistry` (lexicographic if multiple) -> `Store` (synchronous SQLite TX) -> `LiveTerminalForest::read()`.
/// `rebuild_live_forest` holds `LiveTerminalForest::write()` while it reads the Core snapshot and the cached
/// tables, so nothing may wait for the forest while it holds either of those locks. No lock is held across
/// `.await` I/O.
#[derive(Clone)]
pub struct SessionCoordinator {
    core_id: String,
    core_id_fn: Option<Arc<dyn Fn() -> String + Send + Sync>>,
    store: Arc<Store>,
    tab_locks: Arc<TabLockRegistry>,
    forest: Arc<RwLock<LiveTerminalForest>>,
    events: Option<EventBus>,
    settle_checks: Arc<SettleChecks>,
    commands: Arc<CommandWatch>,
}

impl SessionCoordinator {
    pub fn new(
        core_id: impl Into<String>,
        store: Arc<Store>,
        tab_locks: Arc<TabLockRegistry>,
        forest: Arc<RwLock<LiveTerminalForest>>,
        events: Option<EventBus>,
    ) -> Self {
        Self {
            core_id: core_id.into(),
            core_id_fn: None,
            store,
            tab_locks,
            forest,
            events,
            settle_checks: Arc::default(),
            commands: Arc::default(),
        }
    }

    pub fn with_core_id_resolver(
        mut self,
        resolver: Arc<dyn Fn() -> String + Send + Sync>,
    ) -> Self {
        self.core_id_fn = Some(resolver);
        self
    }

    pub fn current_core_id(&self) -> String {
        self.core_id_fn
            .as_ref()
            .map(|f| f())
            .unwrap_or_else(|| self.core_id.clone())
    }

    pub fn store(&self) -> &Arc<Store> {
        &self.store
    }

    pub fn settle_checks(&self) -> &SettleChecks {
        &self.settle_checks
    }

    pub fn commands(&self) -> &CommandWatch {
        &self.commands
    }

    pub fn tab_locks(&self) -> &Arc<TabLockRegistry> {
        &self.tab_locks
    }

    pub fn forest(&self) -> &Arc<RwLock<LiveTerminalForest>> {
        &self.forest
    }

    pub fn events(&self) -> Option<&EventBus> {
        self.events.as_ref()
    }

    pub fn transition_ctx(&self, now: i64) -> TransitionCtx {
        let settings = self.store.get_settings_map().unwrap_or_default();
        Self::transition_ctx_from_settings(now, &settings)
    }

    pub(crate) fn transition_ctx_from_settings(
        now: i64,
        settings: &Map<String, Value>,
    ) -> TransitionCtx {
        let hysteresis_ms = settings
            .get("workingHysteresisMs")
            .and_then(|v| v.as_i64())
            .unwrap_or(DEFAULT_WORKING_HYSTERESIS_MS)
            .clamp(0, WORKING_HYSTERESIS_MAX_MS);
        let snooze_wake_policy =
            SnoozeWakePolicy::from_wire(settings.get("snoozeWakePolicy").and_then(|v| v.as_str()));
        TransitionCtx {
            now_ms: now,
            working_hysteresis_ms: hysteresis_ms,
            snooze_wake_policy,
            auto_await_children: normalize_child_await_mode(
                settings.get("childAwaitMode").and_then(Value::as_str),
            ) == "auto",
        }
    }

    fn verify_guard(guard: &TabLockGuard, tab_id: &str) -> Result<(), StoreMutationError> {
        if guard.tab_id() != tab_id {
            return Err(StoreMutationError::Domain(DomainError::InvalidInput(
                format!(
                    "tab lock guard mismatch: held '{}', requested '{}'",
                    guard.tab_id(),
                    tab_id
                ),
            )));
        }
        Ok(())
    }

    /// Rebuilds the forest from the Core state and tables as they are now. Every rebuild goes
    /// through here: a view with a higher `live_epoch` counts as newer, so the inputs have to be
    /// read under the lock that numbers the epoch, not passed in by a caller that read them earlier.
    pub async fn rebuild_live_forest(
        &self,
        core_client: &CoreClient,
    ) -> Result<LiveForest<'_>, StoreError> {
        let mut forest = self.forest.write().await;
        let core = core_client.snapshot().await;
        let tables = self.store.cached_tables_for_snapshot()?;
        let now_ms = now_ms();
        forest.rebuild(
            &core,
            &tables.sessions,
            &tables.projects,
            &tables.git_cache,
            now_ms,
        );
        Ok(LiveForest {
            forest,
            core,
            tables,
            now_ms,
        })
    }

    pub async fn project_session(
        &self,
        agg: &SessionAggregate,
        tracked_prs: Option<Vec<TrackedPr>>,
        now: i64,
    ) -> SessionView {
        let f = self.forest.read().await;
        f.project_session(agg, tracked_prs, now)
    }

    #[cfg(test)]
    pub async fn snapshot_sessions(
        &self,
        tables: &CachedTables,
        now: i64,
    ) -> BTreeMap<String, SessionView> {
        let f = self.forest.read().await;
        f.build_all_views(&tables.sessions, Some(&tables.tracked_prs), now)
    }

    pub async fn publish_session_refresh(
        &self,
        agg: &SessionAggregate,
        tracked_prs: Vec<TrackedPr>,
        mut ticket: PublishTicket,
    ) -> SessionView {
        if let Some(bus) = &self.events {
            ticket.arm_cancel_reset(bus.clone(), self.current_core_id());
        }
        let view = self.project_session(agg, Some(tracked_prs), now_ms()).await;
        let seq = ticket.seq();
        if let Some(bus) = &self.events {
            ticket.publish(
                bus,
                DomainEvent::SessionUpserted {
                    core_id: self.current_core_id(),
                    machine: None,
                    seq: Some(seq),
                    session: Box::new(view.clone()),
                },
            );
        } else {
            ticket.cancel();
        }
        view
    }

    pub fn emit_upserted(&self, seq: Option<i64>, view: SessionView) {
        if let Some(bus) = &self.events {
            let _ = bus.send(DomainEvent::SessionUpserted {
                core_id: self.current_core_id(),
                machine: None,
                seq,
                session: Box::new(view),
            });
        }
    }

    pub fn emit_removed(&self, seq: Option<i64>, tab_id: &str) {
        if let Some(bus) = &self.events {
            let _ = bus.send(DomainEvent::SessionRemoved {
                core_id: self.current_core_id(),
                machine: None,
                seq,
                tab_id: tab_id.to_string(),
            });
        }
    }

    #[cfg(test)]
    pub async fn apply<F>(
        &self,
        tab_id: &str,
        policy: MutationPolicy,
        ctx: &TransitionCtx,
        build_event: F,
    ) -> Result<AppliedSession, StoreMutationError>
    where
        F: FnOnce(
            Option<&SessionAggregate>,
        ) -> Result<(Option<SessionAggregate>, SessionEvent), DomainError>,
    {
        let guard = self.tab_locks.lock(tab_id).await;
        self.apply_locked(&guard, tab_id, policy, ctx, build_event)
            .await
    }

    pub async fn apply_locked<F>(
        &self,
        guard: &TabLockGuard,
        tab_id: &str,
        policy: MutationPolicy,
        ctx: &TransitionCtx,
        build_event: F,
    ) -> Result<AppliedSession, StoreMutationError>
    where
        F: FnOnce(
            Option<&SessionAggregate>,
        ) -> Result<(Option<SessionAggregate>, SessionEvent), DomainError>,
    {
        self.apply_locked_with(guard, tab_id, policy, ctx, build_event, |_, _| Ok(()))
            .await
    }

    /// [`Self::apply_locked`], plus `after`: see [`Store::transition_session_with`].
    pub async fn apply_locked_with<F, G>(
        &self,
        guard: &TabLockGuard,
        tab_id: &str,
        policy: MutationPolicy,
        ctx: &TransitionCtx,
        build_event: F,
        after: G,
    ) -> Result<AppliedSession, StoreMutationError>
    where
        F: FnOnce(
            Option<&SessionAggregate>,
        ) -> Result<(Option<SessionAggregate>, SessionEvent), DomainError>,
        G: FnOnce(&rusqlite::Transaction<'_>, &SessionAggregate) -> Result<(), StoreError>,
    {
        Self::verify_guard(guard, tab_id)?;
        let mut collected_effects = Vec::new();
        let mut did_change = false;
        let mut build_opt = Some(build_event);
        let (agg, prs, ev_opt) = self.store.transition_session_with(
            tab_id,
            policy,
            |existing| {
                let is_new = existing.is_none();
                let build_fn = build_opt.take().expect("transition closure called once");
                let (init_opt, event) = build_fn(existing.as_ref())?;
                let base = match (existing, init_opt) {
                    (Some(cur), _) => cur,
                    (None, Some(init)) => init,
                    (None, None) => SessionAggregate::new_default(tab_id, ctx.now_ms),
                };
                let outcome = apply_event(&base, event, ctx)?;
                did_change = outcome.changed || is_new;
                collected_effects = outcome.effects;
                Ok((outcome.next, outcome.changed || is_new))
            },
            after,
        )?;

        let mut ticket_opt = ev_opt.map(|(ev, mut ticket)| {
            if let Some(bus) = &self.events {
                ticket.arm_cancel_reset(bus.clone(), self.current_core_id());
            }
            (ev, ticket)
        });
        let view = self.project_session(&agg, Some(prs), ctx.now_ms).await;
        let seq = ticket_opt.as_ref().map(|(e, _)| e.seq);
        if let Some((ev, ticket)) = ticket_opt.take() {
            if let Some(bus) = &self.events {
                ticket.publish(
                    bus,
                    DomainEvent::SessionUpserted {
                        core_id: self.current_core_id(),
                        machine: None,
                        seq: Some(ev.seq),
                        session: Box::new(view.clone()),
                    },
                );
            } else {
                ticket.cancel();
            }
        }
        Ok(AppliedSession {
            aggregate: agg,
            view,
            seq,
            changed: did_change,
            effects: collected_effects,
        })
    }

    pub async fn settle_from_prs_locked<F>(
        &self,
        guard: &TabLockGuard,
        tab_id: &str,
        stale_before: i64,
        ctx: &TransitionCtx,
        build_event: F,
    ) -> Result<AppliedSession, StoreMutationError>
    where
        F: FnOnce(&SessionAggregate) -> Result<SessionEvent, DomainError>,
    {
        Self::verify_guard(guard, tab_id)?;
        let mut collected_effects = Vec::new();
        let mut did_change = false;
        let mut build_opt = Some(build_event);
        let (agg, prs, ev_opt) =
            self.store
                .settle_session_from_prs(tab_id, stale_before, |existing| {
                    let base = existing.ok_or_else(|| DomainError::NotFound(tab_id.to_string()))?;
                    let build_fn = build_opt.take().expect("settle closure called once");
                    let event = build_fn(&base)?;
                    let outcome = apply_event(&base, event, ctx)?;
                    did_change = outcome.changed;
                    collected_effects = outcome.effects;
                    Ok((outcome.next, outcome.changed))
                })?;

        let mut ticket_opt = ev_opt.map(|(ev, mut ticket)| {
            if let Some(bus) = &self.events {
                ticket.arm_cancel_reset(bus.clone(), self.current_core_id());
            }
            (ev, ticket)
        });
        let view = self.project_session(&agg, Some(prs), ctx.now_ms).await;
        let seq = ticket_opt.as_ref().map(|(e, _)| e.seq);
        if let Some((ev, ticket)) = ticket_opt.take() {
            if let Some(bus) = &self.events {
                ticket.publish(
                    bus,
                    DomainEvent::SessionUpserted {
                        core_id: self.current_core_id(),
                        machine: None,
                        seq: Some(ev.seq),
                        session: Box::new(view.clone()),
                    },
                );
            } else {
                ticket.cancel();
            }
        }
        Ok(AppliedSession {
            aggregate: agg,
            view,
            seq,
            changed: did_change,
            effects: collected_effects,
        })
    }

    /// Deletes the session of a thread that Keep was told to delete, with its tab and terminals.
    /// No document brings it back: herdr-app can still write the tab from its own memory.
    pub async fn delete_session_locked(
        &self,
        guard: &TabLockGuard,
        tab_id: &str,
        force_tombstone: bool,
    ) -> Result<Option<i64>, StoreError> {
        self.delete_session_inner(guard, tab_id, force_tombstone, None)
            .await
    }

    /// Deletes the session of a tab that is gone from the layout, because it was closed or its last
    /// terminal was reattached. herdr-app can open the same tab id again, so only documents up to
    /// `removed_in`, which lacks the tab, are kept from recreating the session.
    pub async fn delete_closed_session_locked(
        &self,
        guard: &TabLockGuard,
        tab_id: &str,
        removed_in: DocRevision<'_>,
    ) -> Result<Option<i64>, StoreError> {
        self.delete_session_inner(guard, tab_id, false, Some(removed_in))
            .await
    }

    /// Gives a session another tab id. Clients see the old id removed and the new one added.
    pub async fn rename_session_locked(
        &self,
        guard: &TabLockGuard,
        to: &str,
    ) -> Result<Option<SessionAggregate>, StoreError> {
        let Some(((removed, mut ticket), (agg, tracked_prs, added_ticket))) =
            self.store.rename_session(guard.tab_id(), to)?
        else {
            return Ok(None);
        };
        if let Some(bus) = &self.events {
            ticket.arm_cancel_reset(bus.clone(), self.current_core_id());
        }
        self.forest.write().await.remove_tab_state(guard.tab_id());
        if let Some(bus) = &self.events {
            ticket.publish(
                bus,
                DomainEvent::SessionRemoved {
                    core_id: self.current_core_id(),
                    machine: None,
                    seq: Some(removed.seq),
                    tab_id: guard.tab_id().to_string(),
                },
            );
        } else {
            ticket.cancel();
        }
        self.publish_session_refresh(&agg, tracked_prs, added_ticket)
            .await;
        Ok(Some(agg))
    }

    /// Lifts the deletion mark of a tab that herdr-app opened again, see
    /// [`Store::clear_reopened_tab_tombstone`]. `seen` is the snapshot the caller works from. It
    /// only decides which Core the caller means: a reattach can have removed the tab from another
    /// Core since, so the mark is compared with the document that is current under the tab lock.
    pub async fn reopen_tab_locked(
        &self,
        guard: &TabLockGuard,
        core_client: &CoreClient,
        seen: &CoreSnapshot,
    ) -> Result<bool, StoreError> {
        let current = core_client.snapshot().await;
        if current.core_id != seen.core_id || current.tab_open(guard.tab_id()) != Some(true) {
            return Ok(false);
        }
        match current.doc_revision() {
            Some(doc) => self.store.clear_reopened_tab_tombstone(guard.tab_id(), doc),
            None => Ok(false),
        }
    }

    async fn delete_session_inner(
        &self,
        guard: &TabLockGuard,
        tab_id: &str,
        force_tombstone: bool,
        removed_in_doc: Option<DocRevision<'_>>,
    ) -> Result<Option<i64>, StoreError> {
        if guard.tab_id() != tab_id {
            return Err(StoreError::Integrity(format!(
                "tab lock guard mismatch: held '{}', requested '{}'",
                guard.tab_id(),
                tab_id
            )));
        }
        let mut ev_opt = self
            .store
            .delete_session_tx_and_log(tab_id, force_tombstone, removed_in_doc)?
            .map(|(entry, mut ticket)| {
                if let Some(bus) = &self.events {
                    ticket.arm_cancel_reset(bus.clone(), self.current_core_id());
                }
                (entry, ticket)
            });
        {
            let mut f = self.forest.write().await;
            f.remove_tab_state(tab_id);
        }
        if let Some((entry, ticket)) = ev_opt.take() {
            if let Some(bus) = &self.events {
                ticket.publish(
                    bus,
                    DomainEvent::SessionRemoved {
                        core_id: self.current_core_id(),
                        machine: None,
                        seq: Some(entry.seq),
                        tab_id: tab_id.to_string(),
                    },
                );
            } else {
                ticket.cancel();
            }
            return Ok(Some(entry.seq));
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::session::StoredSessionRow;
    use tokio::sync::broadcast;

    fn make_coordinator() -> (
        SessionCoordinator,
        broadcast::Receiver<Arc<crate::protocol::BroadcastEnvelope>>,
    ) {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let tab_locks = Arc::new(TabLockRegistry::new());
        let forest = Arc::new(RwLock::new(LiveTerminalForest::default()));
        let bus = EventBus::new(128);
        let rx = bus.subscribe();
        let coord = SessionCoordinator::new("core-test", store, tab_locks, forest, Some(bus));
        (coord, rx)
    }

    #[tokio::test]
    async fn concurrent_transitions_and_reads_remain_deadlock_free_and_consistent() {
        let (coord, _rx) = make_coordinator();
        for i in 0..4 {
            let mut row =
                SessionAggregate::new_default(&format!("tab-{i}"), 1_000).to_persisted_row();
            row.space_id = "sp1".into();
            row.title = format!("Session {i}");
            coord
                .store()
                .upsert_session(&SessionAggregate::from_persisted_row(row))
                .unwrap();
        }

        let mut handles = Vec::new();
        for worker in 0..24 {
            let c = coord.clone();
            handles.push(tokio::spawn(async move {
                let tab_id = format!("tab-{}", worker % 4);
                let ctx = c.transition_ctx(2_000 + worker as i64);
                match (worker + worker / 4) % 4 {
                    0 => {
                        let _ = c
                            .apply(&tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                                Ok((None, SessionEvent::Pin { pinned: true }))
                            })
                            .await
                            .unwrap();
                    }
                    1 => {
                        let _ = c
                            .apply(&tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                                Ok((
                                    None,
                                    SessionEvent::Rename {
                                        title: Some(format!("Title {worker}")),
                                        synced_tab_name: None,
                                    },
                                ))
                            })
                            .await
                            .unwrap();
                    }
                    2 => {
                        let _ = c
                            .apply(&tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                                Ok((None, SessionEvent::MarkUnread { unread: true }))
                            })
                            .await
                            .unwrap();
                    }
                    _ => {
                        let tables = c.store().cached_tables_for_snapshot().unwrap();
                        let _views = c.snapshot_sessions(&tables, 2_000 + worker as i64).await;
                    }
                }
            }));
        }

        for h in handles {
            h.await
                .expect("concurrent worker must complete without panic/deadlock");
        }

        let sessions = coord.store().list_sessions().unwrap();
        assert_eq!(sessions.len(), 4);
        for (id, agg) in &sessions {
            assert!(
                matches!(agg.shelf_wire(), "pinned" | "active"),
                "unexpected shelf on {id}"
            );
            assert!(agg.revision() >= 1);
        }
    }

    #[tokio::test]
    async fn delete_session_locked_emits_session_removed_and_clears_forest() {
        let (coord, mut rx) = make_coordinator();
        let agg = SessionAggregate::from_persisted_row(StoredSessionRow {
            id: "tb-rm".into(),
            space_id: "sp1".into(),
            workspace_folder: String::new(),
            title: "Remove me".into(),
            title_source: "auto".into(),
            last_seen_tab_name: String::new(),
            jsonl_title: String::new(),
            jsonl_title_checked_at: 0,
            session_discovery_checked_at: 0,
            created_at: 100,
            updated_at: 100,
            last_activity_at: 100,
            shelf_state: "active".into(),
            activated_at: None,
            pinned_at: None,
            settled_at: None,
            settled_reason: None,
            settled_active_anchor: None,
            snoozed_at: None,
            snoozed_until: None,
            archived_at: None,
            child_baseline: None,
            dormant: false,
            unloaded_at: None,
            last_status: "idle".into(),
            working_since: None,
            working_left_at: None,
            awaiting_children_since: None,
            status_kind: None,
            status_msg: None,
            status_progress: None,
            wake: None,
            next_wake_seq: 1,
            unread: false,
            seen_turn: 0,
            last_turn: 0,
            turn_starts: 0,
            snapshot: None,
            last_known_agent: None,
            live_agent: None,
            transcript_id: None,
            transcript_file: None,
            agent_started_at_ms: None,
            handoff_lineage: None,
            handoff_banner: None,
            revision: 0,
        });
        coord.store().upsert_session(&agg).unwrap();

        let guard = coord.tab_locks().lock("tb-rm").await;
        let seq = coord
            .delete_session_locked(&guard, "tb-rm", false)
            .await
            .unwrap()
            .expect("delete seq");
        assert!(seq > 0);
        assert!(coord.store().get_session("tb-rm").unwrap().is_none());

        let env = rx.try_recv().unwrap();
        match &env.event {
            DomainEvent::SessionRemoved {
                tab_id,
                seq: ev_seq,
                ..
            } => {
                assert_eq!(tab_id, "tb-rm");
                assert_eq!(*ev_seq, Some(seq));
            }
            other => panic!("expected SessionRemoved, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn sequenced_events_publish_in_global_commit_order_across_tabs_and_store_patches() {
        let (coord, mut rx) = make_coordinator();
        for tid in ["tb-1", "tb-2"] {
            let mut row = SessionAggregate::new_default(tid, 1_000).to_persisted_row();
            row.space_id = "sp1".into();
            row.title = tid.into();
            coord
                .store()
                .upsert_session(&SessionAggregate::from_persisted_row(row))
                .unwrap();
        }

        // Hold the forest write lock so session projections stall after SQLite commits.
        let forest_guard = coord.forest().write().await;

        let c1 = coord.clone();
        let t1 = tokio::spawn(async move {
            let ctx = c1.transition_ctx(2_000);
            c1.apply("tb-1", MutationPolicy::ExistingOnly, &ctx, |_| {
                Ok((None, SessionEvent::Pin { pinned: true }))
            })
            .await
            .unwrap()
            .seq
            .unwrap()
        });

        let seq_a = loop {
            let head = coord.store().head_seq().unwrap();
            if head >= 3 {
                break head;
            }
            tokio::task::yield_now().await;
        };

        let mut patch = serde_json::Map::new();
        patch.insert("theme".into(), serde_json::json!("dark"));
        let patch_ev = coord
            .store()
            .update_settings_patch_with_bus(&coord.current_core_id(), &patch, coord.events())
            .unwrap();
        let seq_b = patch_ev.seq;
        assert_eq!(seq_b, seq_a + 1);

        let c2 = coord.clone();
        let t2 = tokio::spawn(async move {
            let ctx = c2.transition_ctx(2_100);
            c2.apply("tb-2", MutationPolicy::ExistingOnly, &ctx, |_| {
                Ok((None, SessionEvent::Pin { pinned: true }))
            })
            .await
            .unwrap()
            .seq
            .unwrap()
        });

        let seq_c = loop {
            let head = coord.store().head_seq().unwrap();
            if head > seq_b {
                break head;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(seq_c, seq_b + 1);

        // Neither StatePatch(seq_b) nor SessionUpserted(seq_c) may leapfrog committed seq_a.
        assert!(
            rx.try_recv().is_err(),
            "later commits must wait behind earlier uncommitted session projection"
        );

        drop(forest_guard);
        assert_eq!(t1.await.unwrap(), seq_a);
        assert_eq!(t2.await.unwrap(), seq_c);

        let mut published_seqs = Vec::new();
        while let Ok(env) = rx.try_recv() {
            match &env.event {
                DomainEvent::SessionUpserted { seq: Some(s), .. } => published_seqs.push(*s),
                DomainEvent::StatePatch { seq, .. } => published_seqs.push(*seq),
                other => panic!("unexpected event {other:?}"),
            }
        }
        assert_eq!(published_seqs, vec![seq_a, seq_b, seq_c]);
    }

    #[tokio::test]
    async fn cancelled_session_publish_emits_sync_reset_and_unblocks_subsequent_events() {
        let (coord, mut rx) = make_coordinator();
        let mut row = SessionAggregate::new_default("tb-cancel", 1_000).to_persisted_row();
        row.space_id = "sp1".into();
        row.title = "Cancel".into();
        coord
            .store()
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();

        let forest_guard = coord.forest().write().await;

        let c1 = coord.clone();
        let t1 = tokio::spawn(async move {
            let ctx = c1.transition_ctx(2_000);
            let _ = c1
                .apply("tb-cancel", MutationPolicy::ExistingOnly, &ctx, |_| {
                    Ok((None, SessionEvent::Pin { pinned: true }))
                })
                .await;
        });

        let seq_a = loop {
            let head = coord.store().head_seq().unwrap();
            if head >= 2 {
                break head;
            }
            tokio::task::yield_now().await;
        };

        let mut patch = serde_json::Map::new();
        patch.insert("theme".into(), serde_json::json!("light"));
        let patch_ev = coord
            .store()
            .update_settings_patch_with_bus(&coord.current_core_id(), &patch, coord.events())
            .unwrap();
        let seq_b = patch_ev.seq;
        assert_eq!(seq_b, seq_a + 1);
        assert!(rx.try_recv().is_err());

        t1.abort();
        let _ = t1.await;
        drop(forest_guard);

        let first = rx.recv().await.unwrap();
        assert!(matches!(
            first.event,
            DomainEvent::SyncResetRequired { ref reason, .. } if reason == "session_publish_cancelled"
        ));
        let second = rx.recv().await.unwrap();
        assert!(matches!(
            second.event,
            DomainEvent::StatePatch { seq, .. } if seq == seq_b
        ));
    }
}
