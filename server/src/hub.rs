use crate::config::{home_dir, DaemonPaths};
use crate::core_client::{CoreClient, CorePane, CoreSnapshot, CoreTab, CoreUpdate};
use crate::domain::path::{clean_display_path, expand_tilde_nonempty};
use crate::domain::project::{
    apply_project_rename, apply_project_set_color, apply_project_upsert,
    canonical_project_identity, ProjectUpsertSpec,
};
use crate::domain::thread::{
    apply_event, sanitize_preview_lines, ThreadEffect, ThreadEvent, ThreadState, TransitionCtx,
    DORMANT_PREVIEW_LINE_CAP,
};
use crate::domain::DomainError;
use crate::protocol::domain::{
    DomainEvent, DomainRequest, EventLogEntry, GitInfoRecord, MachineStateSnapshot, PeerStatusInfo,
    PrInfoRecord, ProjectRecord, ResolvedTarget, SchemaRange, SecondaryPaneSnapshot, TargetSpec,
    ThreadRecord, ThreadSnapshot,
};
use crate::protocol::{
    codec_for, negotiate_peer, server_schema_range, EventBus, RpcResult, WireCodec,
};
use crate::store::{now_ms, CachedSyncOutcome, MutationPolicy, Store, StoreMutationError};
use crate::workers::fs_api::{
    clone_repo, detect_project_favicon, discover_repos_with_warnings, git_diff_for_dir_async,
    list_dirs, list_files, prepare_thread_workspace, probe_agents, read_file_text, stat_path,
};
use crate::workers::git_pr::GitPrWorker;
use crate::workers::reconciler::{
    build_resume_command, evaluate_tab_live, is_home_folder, is_scratch_folder, normalize_folder,
    unload_local_thread, TabLiveSummary,
};
use crate::workers::scheduler::{
    maybe_remove_worktree, resolve_project_cleanup_rule, run_storage_cleanup, spawn_background_loop,
};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{broadcast, mpsc, oneshot, watch, Mutex, Notify, RwLock};
use tokio::time::Duration;
use tracing::Instrument;

const MACHINE_SCOPED_KEYS: &[&str] = &[
    "projectsBaseDir",
    "worktreeBaseDir",
    "scratchBaseDir",
    "worktreeCleanup",
    "settledThreadCleanupAction",
    "unloadSettledWhenIdle",
    "unloadGraceSeconds",
    "unloadSnoozedWhenIdle",
    "autoResumeOnUnsettle",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
];

#[derive(Serialize)]
struct LocalSnapshotBorrowed<'a> {
    core_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine: Option<&'a str>,
    head_seq: i64,
    projects: &'a BTreeMap<String, ProjectRecord>,
    threads: &'a BTreeMap<String, ThreadRecord>,
    settings: &'a Value,
    settings_overrides: &'a Map<String, Value>,
    git_cache: &'a BTreeMap<String, GitInfoRecord>,
    pr_cache: &'a BTreeMap<String, PrInfoRecord>,
    machines: &'a [Value],
    cleanup: &'a Value,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    deleted_tabs: &'a [String],
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    deleted_projects: &'a [String],
}

#[derive(Serialize)]
#[serde(untagged)]
enum MachineEntry<'a> {
    Local(LocalSnapshotBorrowed<'a>),
    Remote(Cow<'a, MachineStateSnapshot>),
}

#[derive(Serialize)]
struct AllSnapshotsResp<'a> {
    local_core_id: &'a str,
    machines: BTreeMap<&'a str, MachineEntry<'a>>,
    peers: Vec<PeerStatusInfo>,
}

#[derive(Serialize)]
struct SingleSnapshotResp<'a> {
    local_core_id: &'a str,
    snapshot: LocalSnapshotBorrowed<'a>,
}

#[derive(Serialize)]
struct SyncDeltaResp<'a> {
    mode: &'static str,
    core_id: &'a str,
    head_seq: i64,
    events: &'a [EventLogEntry],
}

#[derive(Serialize)]
struct SyncSnapshotResp<'a> {
    mode: &'static str,
    core_id: &'a str,
    head_seq: i64,
    snapshot: LocalSnapshotBorrowed<'a>,
}

fn encode_direct_result<T: Serialize>(codec: &dyn WireCodec, payload: &T) -> RpcResult {
    if codec.schema_version() == 1 {
        if let Ok(raw) = serde_json::value::to_raw_value(payload) {
            return RpcResult::Raw(raw);
        }
    }
    RpcResult::Json(serde_json::to_value(payload).unwrap_or(Value::Null))
}

#[derive(Debug, Clone)]
pub struct RpcErr {
    pub code: String,
    pub message: String,
    pub details: Option<Value>,
}

impl RpcErr {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }
}

type PeerRpcRequest = (
    String,
    String,
    Value,
    oneshot::Sender<Result<Value, RpcErr>>,
);

struct PeerConnection {
    #[allow(dead_code)]
    core_id: String,
    local_alias: String,
    target: String,
    via: bool,
    session: Option<String>,
    negotiated_schema: Arc<AtomicU32>,
    req_tx: mpsc::UnboundedSender<PeerRpcRequest>,
    stop_tx: watch::Sender<bool>,
    retry_notify: Arc<Notify>,
}

pub struct Hub {
    pub paths: DaemonPaths,
    pub store: Arc<Store>,
    pub core_client: Arc<CoreClient>,
    pub git_pr: Arc<GitPrWorker>,
    pub events: EventBus,
    local_core_id: RwLock<String>,
    cid_holder: Arc<std::sync::RwLock<String>>,
    scheduler_notify: Arc<Notify>,
    peer_conns: Mutex<BTreeMap<String, PeerConnection>>,
    peer_statuses: RwLock<BTreeMap<String, PeerStatusInfo>>,
    remote_snapshots: RwLock<BTreeMap<String, MachineStateSnapshot>>,
    alias_to_core: RwLock<BTreeMap<String, String>>,
    core_to_alias: RwLock<BTreeMap<String, String>>,
    last_cleanup: RwLock<Value>,
    next_fwd_id: AtomicU64,
    shutdown_tx: watch::Sender<bool>,
    managed_by_app: AtomicBool,
    active_app_clients: AtomicUsize,
    saw_app_client: AtomicBool,
    app_client_notify: Arc<Notify>,
}

impl Hub {
    pub async fn start(paths: DaemonPaths) -> Result<Arc<Self>, String> {
        paths
            .ensure_state_dir()
            .map_err(|e| format!("Failed to create state dir: {}", e))?;
        let store = Arc::new(
            Store::open(&paths.db_path).map_err(|e| format!("Failed to open state.db: {}", e))?,
        );
        let _ = store.import_legacy_if_needed(&paths.app_home);

        let core_client = CoreClient::new(paths.core_sock_path.clone());
        let _ = core_client.refresh_all().await;
        let snap = core_client.snapshot().await;
        let initial_cid = store
            .ensure_local_core_id(snap.core_id.as_deref())
            .map_err(|e| format!("Failed to resolve core_id: {}", e))?;

        let events = EventBus::new(512);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let cid_holder = Arc::new(std::sync::RwLock::new(initial_cid.clone()));
        let cid_holder_git = Arc::clone(&cid_holder);
        let cid_holder_bg = Arc::clone(&cid_holder);
        let scheduler_notify = Arc::new(Notify::new());
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(move || cid_holder_git.read().unwrap().clone()),
        );

        let hub = Arc::new(Self {
            paths: paths.clone(),
            store: Arc::clone(&store),
            core_client: Arc::clone(&core_client),
            git_pr: Arc::clone(&git_pr),
            events: events.clone(),
            local_core_id: RwLock::new(initial_cid.clone()),
            cid_holder: Arc::clone(&cid_holder),
            scheduler_notify: Arc::clone(&scheduler_notify),
            peer_conns: Mutex::new(BTreeMap::new()),
            peer_statuses: RwLock::new(BTreeMap::new()),
            remote_snapshots: RwLock::new(BTreeMap::new()),
            alias_to_core: RwLock::new(BTreeMap::new()),
            core_to_alias: RwLock::new(BTreeMap::new()),
            last_cleanup: RwLock::new(json!({ "running": false, "lastRun": null })),
            next_fwd_id: AtomicU64::new(1),
            shutdown_tx,
            managed_by_app: AtomicBool::new(false),
            active_app_clients: AtomicUsize::new(0),
            saw_app_client: AtomicBool::new(false),
            app_client_notify: Arc::new(Notify::new()),
        });

        core_client.spawn_listeners(shutdown_rx.clone());

        let hub_bg_cid = Arc::clone(&hub);
        spawn_background_loop(
            store,
            Arc::clone(&core_client),
            git_pr,
            events,
            Arc::new(move || {
                // Fast sync lookup from std lock kept updated by hub
                cid_holder_bg.read().unwrap().clone()
            }),
            paths.app_home.clone(),
            Arc::clone(&scheduler_notify),
            shutdown_rx.clone(),
        );

        // Watch CoreUpdates for core_id changes and machine list changes -> SSH peer management
        let hub_peer_mgr = Arc::clone(&hub_bg_cid);
        let mut peer_stop = shutdown_rx;
        tokio::spawn(async move {
            let mut rx = hub_peer_mgr.core_client.subscribe_updates();
            hub_peer_mgr.reconcile_peers().await;
            loop {
                tokio::select! {
                    _ = peer_stop.changed() => {
                        if *peer_stop.borrow() {
                            break;
                        }
                    }
                    ev = rx.recv() => {
                        match ev {
                            Ok(CoreUpdate::Synced)
                            | Ok(CoreUpdate::MachinesChanged)
                            | Err(broadcast::error::RecvError::Lagged(_)) => {
                                let cs = hub_peer_mgr.core_client.snapshot().await;
                                if let Some(cid) = cs.core_id {
                                    if let Ok(resolved) = hub_peer_mgr.store.ensure_local_core_id(Some(&cid)) {
                                        *hub_peer_mgr.cid_holder.write().unwrap() = resolved.clone();
                                        *hub_peer_mgr.local_core_id.write().await = resolved;
                                    }
                                }
                                hub_peer_mgr.reconcile_peers().await;
                            }
                            Ok(CoreUpdate::Disconnected { reason }) => {
                                let cid = hub_peer_mgr.local_core_id().await;
                                let _ = hub_peer_mgr.events.send(DomainEvent::CoreDisconnected {
                                    core_id: cid,
                                    reason,
                                });
                            }
                            _ => {}
                        }
                    }
                }
            }
        });

        Ok(hub)
    }

    pub async fn local_core_id(&self) -> String {
        self.local_core_id.read().await.clone()
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    pub fn set_managed_by_app(&self, managed: bool) {
        self.managed_by_app.store(managed, Ordering::Release);
    }

    pub fn is_managed_by_app(&self) -> bool {
        self.managed_by_app.load(Ordering::Acquire)
    }

    pub fn on_app_client_connected(&self) {
        self.active_app_clients.fetch_add(1, Ordering::AcqRel);
        self.saw_app_client.store(true, Ordering::Release);
        self.app_client_notify.notify_waiters();
    }

    pub fn on_app_client_disconnected(&self) {
        let mut cur = self.active_app_clients.load(Ordering::Acquire);
        while cur > 0 {
            match self.active_app_clients.compare_exchange_weak(
                cur,
                cur - 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
        self.app_client_notify.notify_waiters();
    }

    pub fn active_app_client_count(&self) -> usize {
        self.active_app_clients.load(Ordering::Acquire)
    }

    pub fn saw_app_client(&self) -> bool {
        self.saw_app_client.load(Ordering::Acquire)
    }

    pub fn app_client_notify(&self) -> Arc<Notify> {
        Arc::clone(&self.app_client_notify)
    }

    pub async fn resolve_target_core(&self, target: &TargetSpec) -> Result<Option<String>, RpcErr> {
        let local_cid = self.local_core_id().await;
        match target.resolve(&local_cid) {
            ResolvedTarget::Local => Ok(None),
            ResolvedTarget::RemoteCore(cid) => Ok(Some(cid)),
            ResolvedTarget::RemoteMachine(alias) => {
                if let Some(cid) = self.alias_to_core.read().await.get(&alias).cloned() {
                    return Ok(Some(cid));
                }
                Err(RpcErr::new(
                    "target_offline",
                    format!("Unknown or disconnected remote machine '{}'", alias),
                ))
            }
        }
    }

    pub async fn handle_local_request(
        self: &Arc<Self>,
        codec: &dyn WireCodec,
        req: DomainRequest,
    ) -> Result<RpcResult, RpcErr> {
        let method = req.method_name();
        let span = tracing::info_span!(
            "hub.handle_request",
            rpc.method = method,
            rpc.routed_remote = tracing::field::Empty
        );
        async move {
            if let Some(target) = req.target() {
                if let Some(remote_cid) = self.resolve_target_core(target).await? {
                    tracing::Span::current().record("rpc.routed_remote", true);
                    return self
                        .forward_to_peer(&remote_cid, &req)
                        .await
                        .map(RpcResult::Json);
                }
            }
            tracing::Span::current().record("rpc.routed_remote", false);
            self.execute_local(codec, req).await
        }
        .instrument(span)
        .await
    }

    async fn forward_to_peer(
        &self,
        remote_cid: &str,
        req: &DomainRequest,
    ) -> Result<Value, RpcErr> {
        let span = tracing::info_span!(
            "hub.forward_to_peer",
            rpc.method = req.method_name(),
            peer.core_id = %remote_cid
        );
        async move {
            let peer_st = self.peer_statuses.read().await.get(remote_cid).cloned();
            if let Some(ref st) = peer_st {
                if st.state == "not_installed" || st.error_code.as_deref() == Some("not_installed")
                {
                    return Err(RpcErr::new(
                        "peer_not_installed",
                        st.message.clone().unwrap_or_else(|| {
                            format!("herdr-keepd is not installed on remote peer '{}'", st.name)
                        }),
                    ));
                }
                if st.state == "incompatible" || st.protocol_mismatch {
                    return Err(RpcErr::new(
                        "peer_version_incompatible",
                        st.message.clone().unwrap_or_else(|| {
                            format!(
                                "Remote peer '{}' has incompatible protocol version",
                                st.name
                            )
                        }),
                    ));
                }
                if matches!(st.state.as_str(), "unreachable" | "needs_login") {
                    if st.state == "unreachable" {
                        let conns = self.peer_conns.lock().await;
                        if let Some(p) = conns.get(remote_cid) {
                            p.retry_notify.notify_one();
                        }
                    }
                    return Err(RpcErr::new(
                        "target_offline",
                        st.message.clone().unwrap_or_else(|| {
                            format!("Remote peer '{}' is {}", st.name, st.state)
                        }),
                    ));
                }
            }
            let is_connected = peer_st.as_ref().is_some_and(|st| st.state == "connected");

            let (req_tx, alias, negotiated_ver, retry_notify) = {
                let conns = self.peer_conns.lock().await;
                let Some(p) = conns.get(remote_cid) else {
                    return Err(RpcErr::new(
                        "target_offline",
                        format!("Remote peer '{}' is not connected", remote_cid),
                    ));
                };
                (
                    p.req_tx.clone(),
                    p.local_alias.clone(),
                    p.negotiated_schema.load(Ordering::Relaxed),
                    Arc::clone(&p.retry_notify),
                )
            };
            if !is_connected {
                retry_notify.notify_one();
            }

            let codec = codec_for(negotiated_ver)
                .or_else(|| codec_for(1))
                .ok_or_else(|| RpcErr::new("internal_error", "Missing wire codec"))?;
            let mut fwd = req.clone();
            fwd.strip_peer_alias(&alias);
            if let DomainRequest::StateSnapshot { ref mut target } = fwd {
                target.machine = Some("local".to_string());
            }
            let (method, params) = codec.encode_request(&fwd);
            let req_id = format!("fwd-{}", self.next_fwd_id.fetch_add(1, Ordering::Relaxed));
            let (tx, rx) = oneshot::channel();
            req_tx
                .send((req_id, method, params, tx))
                .map_err(|_| RpcErr::new("target_offline", "Peer request channel closed"))?;
            let wait_timeout = if is_connected {
                Duration::from_secs(120)
            } else {
                Duration::from_secs(15)
            };
            let mut res = tokio::time::timeout(wait_timeout, rx)
                .await
                .map_err(|_| RpcErr::new("target_offline", "Remote peer request timed out"))?
                .map_err(|_| RpcErr::new("target_offline", "Remote peer dropped response"))??;

            stamp_forwarded_response(&mut res, &alias);
            Ok(res)
        }
        .instrument(span)
        .await
    }

    async fn execute_local(
        self: &Arc<Self>,
        codec: &dyn WireCodec,
        req: DomainRequest,
    ) -> Result<RpcResult, RpcErr> {
        let method = req.method_name();
        let span = tracing::info_span!("hub.execute_local", rpc.method = method);
        async move {
            let core_id = self.local_core_id().await;
            match req {
                DomainRequest::StateSnapshot { target } => {
                    let snap_span = tracing::info_span!(
                        "hub.state_snapshot",
                        threads = tracing::field::Empty,
                        projects = tracing::field::Empty,
                        remotes = tracing::field::Empty
                    );
                    async move {
                        let cs = self.core_client.snapshot().await;
                        let cleanup = self.last_cleanup.read().await.clone();
                        let tables = self
                            .store
                            .cached_tables_for_snapshot()
                            .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;

                        let mut total_threads = tables.threads.len() as i64;
                        let mut total_projects = tables.projects.len() as i64;
                        let local_borrowed = LocalSnapshotBorrowed {
                            core_id: &core_id,
                            machine: None,
                            head_seq: tables.head_seq,
                            projects: &tables.projects,
                            threads: &tables.threads,
                            settings: &tables.settings,
                            settings_overrides: &tables.settings_overrides,
                            git_cache: &tables.git_cache,
                            pr_cache: &tables.pr_cache,
                            machines: &cs.machines,
                            cleanup: &cleanup,
                            deleted_tabs: &tables.deleted_tabs,
                            deleted_projects: &tables.deleted_projects,
                        };

                        if target.target_core.as_deref().map(str::trim) == Some("all")
                            || target.machine.as_deref().map(str::trim) == Some("all")
                            || (target.target_core.is_none() && target.machine.is_none())
                        {
                            let peers: Vec<PeerStatusInfo> =
                                self.peer_statuses.read().await.values().cloned().collect();
                            let remotes = self.remote_snapshots.read().await;
                            let aliases = self.core_to_alias.read().await;
                            let remote_count = remotes.len() as i64;

                            let mut machines_map: BTreeMap<&str, MachineEntry<'_>> =
                                BTreeMap::new();
                            machines_map
                                .insert(core_id.as_str(), MachineEntry::Local(local_borrowed));

                            for (rcid, rsnap) in remotes.iter() {
                                total_threads += rsnap.threads.len() as i64;
                                total_projects += rsnap.projects.len() as i64;
                                let entry = if let Some(alias) = aliases.get(rcid) {
                                    if rsnap.machine.as_deref() == Some(alias.as_str()) {
                                        Cow::Borrowed(rsnap)
                                    } else {
                                        let mut cloned = rsnap.clone();
                                        stamp_machine_alias(&mut cloned, alias);
                                        Cow::Owned(cloned)
                                    }
                                } else {
                                    Cow::Borrowed(rsnap)
                                };
                                machines_map.insert(rcid.as_str(), MachineEntry::Remote(entry));
                            }
                            tracing::Span::current().record("threads", total_threads);
                            tracing::Span::current().record("projects", total_projects);
                            tracing::Span::current().record("remotes", remote_count);
                            Ok(encode_direct_result(
                                codec,
                                &AllSnapshotsResp {
                                    local_core_id: &core_id,
                                    machines: machines_map,
                                    peers,
                                },
                            ))
                        } else {
                            tracing::Span::current().record("threads", total_threads);
                            tracing::Span::current().record("projects", total_projects);
                            tracing::Span::current().record("remotes", 0_i64);
                            Ok(encode_direct_result(
                                codec,
                                &SingleSnapshotResp {
                                    local_core_id: &core_id,
                                    snapshot: local_borrowed,
                                },
                            ))
                        }
                    }
                    .instrument(snap_span)
                    .await
                }
                DomainRequest::SyncSince { after_seq, .. } => {
                    match self
                        .store
                        .sync_since_cached(after_seq)
                        .map_err(|e| RpcErr::new("internal_error", e.to_string()))?
                    {
                        CachedSyncOutcome::Delta { head_seq, events } => Ok(encode_direct_result(
                            codec,
                            &SyncDeltaResp {
                                mode: "delta",
                                core_id: &core_id,
                                head_seq,
                                events: &events,
                            },
                        )),
                        CachedSyncOutcome::FullSnapshotRequired { tables } => {
                            let cs = self.core_client.snapshot().await;
                            let cleanup = self.last_cleanup.read().await.clone();
                            let local_borrowed = LocalSnapshotBorrowed {
                                core_id: &core_id,
                                machine: None,
                                head_seq: tables.head_seq,
                                projects: &tables.projects,
                                threads: &tables.threads,
                                settings: &tables.settings,
                                settings_overrides: &tables.settings_overrides,
                                git_cache: &tables.git_cache,
                                pr_cache: &tables.pr_cache,
                                machines: &cs.machines,
                                cleanup: &cleanup,
                                deleted_tabs: &tables.deleted_tabs,
                                deleted_projects: &tables.deleted_projects,
                            };
                            Ok(encode_direct_result(
                                codec,
                                &SyncSnapshotResp {
                                    mode: "snapshot",
                                    core_id: &core_id,
                                    head_seq: tables.head_seq,
                                    snapshot: local_borrowed,
                                },
                            ))
                        }
                    }
                }
                other => self
                    .execute_local_json(codec, core_id, other)
                    .await
                    .map(RpcResult::Json),
            }
        }
        .instrument(span)
        .await
    }

    async fn execute_local_json(
        self: &Arc<Self>,
        codec: &dyn WireCodec,
        core_id: String,
        req: DomainRequest,
    ) -> Result<Value, RpcErr> {
        match req {
            DomainRequest::ProtocolDescribe => Ok(codec.describe()),
            DomainRequest::PeerRefresh => {
                let _ = self.core_client.list_machines().await;
                self.reconcile_peers().await;
                {
                    let conns = self.peer_conns.lock().await;
                    for p in conns.values() {
                        p.retry_notify.notify_one();
                    }
                }
                let peers: Vec<PeerStatusInfo> =
                    self.peer_statuses.read().await.values().cloned().collect();
                Ok(json!({ "peers": peers }))
            }
            DomainRequest::StateSnapshot { .. } | DomainRequest::SyncSince { .. } => {
                unreachable!("handled in execute_local")
            }
            DomainRequest::ThreadPin { tab_id, pinned, .. } => {
                let tctx = self.transition_ctx_from_store(&[]);
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(&st, ThreadEvent::Pin { pinned }, &tctx)?;
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "thread": rec }))
            }
            DomainRequest::ThreadSettle {
                tab_id,
                settled,
                reason,
                ..
            } => {
                let (tctx, settings) = self.transition_ctx_and_settings();
                let (live_activity, live_turn) = if settled {
                    let cs = self.core_client.snapshot().await;
                    let sum = live_summary_for_tab(&cs, &tab_id, tctx.now_ms);
                    (Some(sum.activity), Some(sum.max_turn))
                } else {
                    (None, None)
                };
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(
                                &st,
                                ThreadEvent::Settle {
                                    settled,
                                    reason: reason.clone(),
                                    live_activity: live_activity.clone(),
                                    live_turn,
                                },
                                &tctx,
                            )?;
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                let auto_resume = !settled
                    && rec.unloaded
                    && settings
                        .get("autoResumeOnUnsettle")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "thread": rec, "autoResume": auto_resume }))
            }
            DomainRequest::ThreadSnooze {
                tab_id, until_ms, ..
            } => {
                let (tctx, settings) = self.transition_ctx_and_settings();
                let unload_snoozed = settings
                    .get("unloadSnoozedWhenIdle")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let mut should_unload = false;
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(
                                &st,
                                ThreadEvent::Snooze {
                                    until_ms,
                                    auto_unload_if_idle: unload_snoozed,
                                },
                                &tctx,
                            )?;
                            should_unload = out
                                .effects
                                .iter()
                                .any(|ef| matches!(ef, ThreadEffect::AutoUnload { .. }));
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let mut latest = rec;
                let mut seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                if should_unload {
                    if let Ok(Some(unload_ev)) = unload_local_thread(
                        &self.store,
                        &self.core_client,
                        &self.events,
                        &core_id,
                        &tab_id,
                        false,
                    )
                    .await
                    {
                        seq = seq.max(unload_ev.seq);
                    }
                    if let Ok(Some(fresh)) = self.store.get_thread(&tab_id) {
                        latest = fresh;
                    }
                }
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "thread": latest }))
            }
            DomainRequest::ThreadWake { tab_id, .. } => {
                let (tctx, settings) = self.transition_ctx_and_settings();
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(&st, ThreadEvent::Wake, &tctx)?;
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                let auto_resume = rec.unloaded
                    && settings
                        .get("autoResumeOnUnsettle")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "thread": rec, "autoResume": auto_resume }))
            }
            DomainRequest::ThreadDismissWoke { tab_id, .. } => {
                let tctx = self.transition_ctx_from_store(&[]);
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(&st, ThreadEvent::DismissWoke, &tctx)?;
                            Ok((out.next, out.changed))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "thread": rec }))
            }
            DomainRequest::ThreadMarkUnread { tab_id, unread, .. } => {
                let tctx = self.transition_ctx_from_store(&[]);
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(&st, ThreadEvent::MarkUnread { unread }, &tctx)?;
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "thread": rec }))
            }
            DomainRequest::ThreadMarkSeen {
                tab_id, seen_turn, ..
            } => {
                let tctx = self.transition_ctx_from_store(&[]);
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(&st, ThreadEvent::MarkSeen { seen_turn }, &tctx)?;
                            Ok((out.next, out.changed))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "thread": rec }))
            }
            DomainRequest::ThreadRename { tab_id, title, .. } => {
                let tctx = self.transition_ctx_from_store(&[]);
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(
                                &st,
                                ThreadEvent::Rename {
                                    title: title.clone(),
                                },
                                &tctx,
                            )?;
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "thread": rec }))
            }
            DomainRequest::ThreadArchive {
                tab_id, archived, ..
            } => {
                let (tctx, settings) = self.transition_ctx_and_settings();
                let live_activity = if archived {
                    let cs = self.core_client.snapshot().await;
                    if cs.connected
                        && cs
                            .panes
                            .iter()
                            .any(|p| p.tab == tab_id && p.terminal.is_some())
                    {
                        Some(live_summary_for_tab(&cs, &tab_id, tctx.now_ms).activity)
                    } else {
                        None
                    }
                } else {
                    None
                };
                let mut should_unload = false;
                let mut was_unloaded = false;
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            was_unloaded = st.dormant.is_unloaded();
                            let out = apply_event(
                                &st,
                                ThreadEvent::Archive {
                                    archived,
                                    live_activity: live_activity.clone(),
                                },
                                &tctx,
                            )?;
                            should_unload = out
                                .effects
                                .iter()
                                .any(|ef| matches!(ef, ThreadEffect::AutoUnload { force: true }));
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let mut latest = rec;
                let mut seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                if should_unload {
                    if let Ok(Some(unload_ev)) = unload_local_thread(
                        &self.store,
                        &self.core_client,
                        &self.events,
                        &core_id,
                        &tab_id,
                        true,
                    )
                    .await
                    {
                        seq = seq.max(unload_ev.seq);
                    }
                    if let Ok(Some(fresh)) = self.store.get_thread(&tab_id) {
                        latest = fresh;
                    }
                }
                let auto_resume = !archived
                    && was_unloaded
                    && settings
                        .get("autoResumeOnUnsettle")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "thread": latest, "autoResume": auto_resume }))
            }
            DomainRequest::ThreadDelete { tab_id, .. } => {
                // Gather workspace/pane metadata BEFORE deleting row+snapshot from SQLite.
                let existing_meta = self.store.get_thread(&tab_id).ok().flatten();
                let cs = self.core_client.snapshot().await;
                let settings = self.store.get_settings_map().unwrap_or_default();
                let mut folder = existing_meta
                    .as_ref()
                    .and_then(|m| m.snapshot.as_ref())
                    .map(|s| s.cwd.clone())
                    .filter(|s| !s.is_empty());
                if folder.is_none() {
                    folder = cs
                        .panes
                        .iter()
                        .find(|p| p.tab == tab_id && !p.cwd.is_empty())
                        .map(|p| p.cwd.clone());
                }
                if folder.is_none() {
                    folder = cs
                        .spaces
                        .iter()
                        .find(|sp| sp.tabs.iter().any(|t| t.id == tab_id))
                        .map(|sp| sp.folder.clone());
                }

                // Atomically persist tombstone and broadcast delete_thread BEFORE killing terminals
                // or removing worktrees so the background reconciler can never resurrect this tab.
                let ev = self
                    .store
                    .delete_thread_with_bus(&core_id, &tab_id, true, Some(&self.events))
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                let mut seen_terms = BTreeSet::new();
                for p in cs.panes.iter().filter(|p| p.tab == tab_id) {
                    if let Some(ref tid) = p.terminal {
                        if seen_terms.insert(tid.clone()) {
                            let _ = self.core_client.kill_terminal(tid).await;
                            let _ = self.core_client.rm_terminal(tid).await;
                        }
                    }
                }
                let mut wt_reason: &'static str = "no-folder";
                if let Some(ref cwd_path) = folder {
                    let wc_rule = settings
                        .get("worktreeCleanup")
                        .cloned()
                        .unwrap_or(json!({}));
                    let sp_folder = cs
                        .spaces
                        .iter()
                        .find(|sp| sp.tabs.iter().any(|t| t.id == tab_id))
                        .map(|sp| sp.folder.clone())
                        .unwrap_or_default();
                    let eff_rule =
                        resolve_project_cleanup_rule(&wc_rule, &settings, &[cwd_path, &sp_folder]);
                    let mode_on = eff_rule
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("off")
                        != "off";
                    if mode_on
                        && eff_rule
                            .get("worktreeOnDelete")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                    {
                        let keep_when = eff_rule
                            .get("worktreeKeepWhen")
                            .and_then(|v| v.as_str())
                            .or_else(|| wc_rule.get("worktreeKeepWhen").and_then(|v| v.as_str()))
                            .unwrap_or("uncommitted-changes");
                        let (_, reason) = maybe_remove_worktree(cwd_path, keep_when).await;
                        wt_reason = reason;
                    } else {
                        wt_reason = "mode-off";
                    }
                }
                self.scheduler_notify.notify_one();
                if let Some(ev) = ev {
                    Ok(json!({ "seq": ev.seq, "deleted": true, "worktree_cleanup": wt_reason }))
                } else {
                    Ok(json!({ "deleted": false, "worktree_cleanup": wt_reason }))
                }
            }
            DomainRequest::ThreadUnload { tab_id, force, .. } => {
                let unloaded_ev = unload_local_thread(
                    &self.store,
                    &self.core_client,
                    &self.events,
                    &core_id,
                    &tab_id,
                    force,
                )
                .await
                .map_err(|e| RpcErr::new("internal_error", e))?;
                Ok(json!({
                    "unloaded": unloaded_ev.is_some(),
                    "seq": unloaded_ev.as_ref().map(|e| e.seq),
                    "thread": self.store.get_thread(&tab_id).ok().flatten(),
                }))
            }
            DomainRequest::ThreadAckDormantPane { tab_id, .. } => {
                let tctx = self.transition_ctx_from_store(&[]);
                let existing_pending = self
                    .store
                    .get_thread(&tab_id)
                    .ok()
                    .flatten()
                    .map(|m| m.pending_close_panes)
                    .unwrap_or_default();
                let cs = self.core_client.snapshot().await;
                let mut terms_to_rm: BTreeSet<String> = existing_pending
                    .iter()
                    .filter_map(|p| p.terminal.clone())
                    .collect();
                for p in cs.panes.iter().filter(|p| p.tab == tab_id) {
                    if let Some(ref tid) = p.terminal {
                        if cs
                            .terminals
                            .get(tid)
                            .is_some_and(|t| t.term_state == "finished")
                        {
                            terms_to_rm.insert(tid.clone());
                        }
                    }
                }
                for tid in terms_to_rm {
                    let _ = self.core_client.rm_terminal(&tid).await;
                }
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let out = apply_event(&st, ThreadEvent::AckDormantPane, &tctx)?;
                            Ok((out.next, out.changed || is_new))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "thread": rec }))
            }
            DomainRequest::ThreadResume {
                tab_id,
                fallback_snapshot,
                ..
            } => {
                let existing_pre = self.store.get_thread(&tab_id).ok().flatten();
                if let Some(ref m) = existing_pre {
                    if !m.pending_close_panes.is_empty() {
                        let cs = self.core_client.snapshot().await;
                        for pcp in &m.pending_close_panes {
                            if let Some(ref tid) = pcp.terminal {
                                let should_rm = cs
                                    .terminals
                                    .get(tid)
                                    .map(|t| t.term_state == "finished")
                                    .unwrap_or(true);
                                if should_rm {
                                    let _ = self.core_client.rm_terminal(tid).await;
                                }
                            }
                        }
                    }
                }
                let mut fb_snap =
                    fallback_snapshot.and_then(|v| parse_fallback_snapshot(&tab_id, v));
                let existing_snap = existing_pre.and_then(|m| m.snapshot);
                let (fb_sf, ex_sf, sec_files): (Option<String>, Option<String>, Vec<String>) = (
                    fb_snap
                        .as_ref()
                        .filter(|s| !s.session_file.trim().is_empty() && !s.session_file_exists)
                        .map(|s| s.session_file.clone()),
                    existing_snap
                        .as_ref()
                        .filter(|s| !s.session_file.trim().is_empty() && !s.session_file_exists)
                        .map(|s| s.session_file.clone()),
                    existing_snap
                        .as_ref()
                        .map(|s| {
                            s.secondary_panes
                                .iter()
                                .map(|p| {
                                    if !p.session_file.trim().is_empty() && !p.session_file_exists {
                                        p.session_file.clone()
                                    } else {
                                        String::new()
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default(),
                );
                let (fb_exists, ex_exists, sec_exists) = if fb_sf.is_some()
                    || ex_sf.is_some()
                    || sec_files.iter().any(|s| !s.is_empty())
                {
                    tokio::task::spawn_blocking(move || {
                        let chk =
                            |raw: &str| expand_tilde_nonempty(raw).is_some_and(|p| p.is_file());
                        (
                            fb_sf.as_deref().is_some_and(chk),
                            ex_sf.as_deref().is_some_and(chk),
                            sec_files
                                .iter()
                                .map(|s| !s.is_empty() && chk(s))
                                .collect::<Vec<_>>(),
                        )
                    })
                    .await
                    .unwrap_or_default()
                } else {
                    (false, false, Vec::new())
                };
                if fb_exists {
                    if let Some(ref mut fb) = fb_snap {
                        fb.session_file_exists = true;
                    }
                }
                let tctx = self.transition_ctx_from_store(&[]);
                let home_cwd = clean_display_path(&home_dir());
                let (rec, ev_opt) = self
                    .store
                    .transition_thread(
                        &core_id,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        Some(&self.events),
                        |opt| {
                            let is_new = opt.is_none();
                            let st = opt
                                .unwrap_or_else(|| ThreadState::new_default(&tab_id, tctx.now_ms));
                            let mut out = apply_event(
                                &st,
                                ThreadEvent::Resume {
                                    fallback_snapshot: fb_snap.clone(),
                                    home_cwd: home_cwd.clone(),
                                    extra_panes: Vec::new(),
                                },
                                &tctx,
                            )?;
                            if let Some(ref mut sn) = out.next.snapshot {
                                if ex_exists {
                                    sn.session_file_exists = true;
                                }
                                for (idx, sp_pane) in sn.secondary_panes.iter_mut().enumerate() {
                                    if sec_exists.get(idx).copied().unwrap_or(false) {
                                        sp_pane.session_file_exists = true;
                                    }
                                }
                            }
                            let changed = out.changed || is_new || ex_exists;
                            Ok((out.next, changed))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                let snap = rec.snapshot.clone().unwrap_or_else(|| ThreadSnapshot {
                    tab_id: tab_id.clone(),
                    agent: "shell".into(),
                    cwd: home_cwd,
                    title: rec.title.clone(),
                    captured_at: tctx.now_ms,
                    ..Default::default()
                });
                let argv = build_resume_command(&snap, &self.paths.app_home);
                let secondary_commands: Vec<Value> = snap
                    .secondary_panes
                    .iter()
                    .map(|sp_pane| {
                        let sec_snap = ThreadSnapshot {
                            tab_id: tab_id.clone(),
                            agent: sp_pane.agent.clone(),
                            machine: None,
                            session_id: sp_pane.session_id.clone(),
                            session_file: sp_pane.session_file.clone(),
                            session_file_exists: sp_pane.session_file_exists,
                            cwd: if sp_pane.cwd.trim().is_empty() {
                                snap.cwd.clone()
                            } else {
                                sp_pane.cwd.clone()
                            },
                            branch: sp_pane.branch.clone().or_else(|| snap.branch.clone()),
                            is_scratch: snap.is_scratch,
                            title: sp_pane.title.clone(),
                            preview_lines: Vec::new(),
                            captured_at: snap.captured_at,
                            secondary_panes: Vec::new(),
                        };
                        let sec_argv = build_resume_command(&sec_snap, &self.paths.app_home);
                        json!({
                            "agent": sec_snap.agent,
                            "cwd": sec_snap.cwd,
                            "title": sec_snap.title,
                            "argv": sec_argv,
                        })
                    })
                    .collect();
                Ok(json!({
                    "seq": seq,
                    "argv": argv,
                    "cwd": snap.cwd,
                    "snapshot": snap,
                    "thread": rec,
                    "secondary_commands": secondary_commands,
                }))
            }
            DomainRequest::ProjectUpsert {
                folder,
                name,
                custom_name,
                color,
                custom_color,
                allow_home_git,
                ..
            } => {
                let Some((key, norm)) = canonical_project_identity(&folder) else {
                    return Ok(json!({ "skipped": true }));
                };
                let settings = self.store.get_settings_map().unwrap_or_default();
                if is_scratch_folder(&norm, &settings) {
                    return Ok(json!({ "skipped": true }));
                }
                let is_home_git = if is_home_folder(&norm) {
                    self.store
                        .get_git_cache(&norm)
                        .ok()
                        .flatten()
                        .or_else(|| {
                            self.store
                                .get_git_cache(&normalize_folder(&folder))
                                .ok()
                                .flatten()
                        })
                        .is_some_and(|g| g.is_git || g.common_dir.is_some())
                } else {
                    false
                };
                if is_home_folder(&norm) && !allow_home_git && !is_home_git {
                    return Ok(json!({ "skipped": true }));
                }
                let existing_favicon = self
                    .store
                    .get_project(&key)
                    .ok()
                    .flatten()
                    .map(|p| p.favicon_path)
                    .filter(|s| !s.is_empty());
                let resolved_favicon = match existing_favicon {
                    Some(f) => f,
                    None => {
                        let norm_fav = norm.clone();
                        let app_home_fav = self.paths.app_home.clone();
                        tokio::task::spawn_blocking(move || {
                            detect_project_favicon(&norm_fav, &app_home_fav)
                        })
                        .await
                        .unwrap_or_default()
                    }
                };
                let clean_color = color
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let now = now_ms();
                let spec = ProjectUpsertSpec {
                    folder: norm,
                    name,
                    custom_name,
                    color: clean_color,
                    custom_color,
                    allow_home_git,
                    is_home_git,
                    favicon_path: resolved_favicon,
                    default_sort_order: 0,
                    is_auto_reconcile: false,
                    now_ms: now,
                };
                let (rec_opt, ev_opt) = self
                    .store
                    .transition_project(
                        &core_id,
                        &key,
                        MutationPolicy::CreateForce,
                        Some(&self.events),
                        |pctx| {
                            let mut spec_tx = spec.clone();
                            spec_tx.default_sort_order = pctx.next_sort_order;
                            let Some(next) = apply_project_upsert(
                                pctx.existing.as_ref(),
                                pctx.is_deleted,
                                &spec_tx,
                                &settings,
                                &pctx.other_colors,
                            )?
                            else {
                                return Ok(None);
                            };
                            let changed = pctx.existing.as_ref() != Some(&next);
                            Ok(Some((next, changed)))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let Some(rec) = rec_opt else {
                    return Ok(json!({ "skipped": true }));
                };
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "project": rec }))
            }
            DomainRequest::ProjectRename { key, name, .. } => {
                let now = now_ms();
                let (rec_opt, ev_opt) = self
                    .store
                    .transition_project(
                        &core_id,
                        &key,
                        MutationPolicy::ExistingOnly,
                        Some(&self.events),
                        |pctx| {
                            let next =
                                apply_project_rename(&key, pctx.existing.as_ref(), &name, now)?;
                            let changed = pctx.existing.as_ref() != Some(&next);
                            Ok(Some((next, changed)))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let rec = rec_opt.ok_or_else(|| {
                    RpcErr::new("not_found", format!("Project not found: {}", key))
                })?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "project": rec }))
            }
            DomainRequest::ProjectSetColor { key, color, .. } => {
                let now = now_ms();
                let (rec_opt, ev_opt) = self
                    .store
                    .transition_project(
                        &core_id,
                        &key,
                        MutationPolicy::ExistingOnly,
                        Some(&self.events),
                        |pctx| {
                            let next = apply_project_set_color(
                                &key,
                                pctx.existing.as_ref(),
                                color.clone(),
                                &pctx.other_colors,
                                now,
                            )?;
                            let changed = pctx.existing.as_ref() != Some(&next);
                            Ok(Some((next, changed)))
                        },
                    )
                    .map_err(map_mutation_err)?;
                let rec = rec_opt.ok_or_else(|| {
                    RpcErr::new("not_found", format!("Project not found: {}", key))
                })?;
                let seq = ev_opt
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "project": rec }))
            }
            DomainRequest::ProjectReorder { order, .. } => {
                let emitted = self
                    .store
                    .reorder_projects_with_bus(&core_id, &order, Some(&self.events))
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                let seq = emitted
                    .last()
                    .map(|e| e.seq)
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                let projects = self.store.list_projects().unwrap_or_default();
                Ok(json!({ "seq": seq, "projects": projects }))
            }
            DomainRequest::ProjectRemove { key, .. } => {
                if let Some(ev) = self
                    .store
                    .remove_project_with_bus(&core_id, &key, true, Some(&self.events))
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?
                {
                    Ok(json!({ "seq": ev.seq, "removed": true }))
                } else {
                    Ok(json!({ "removed": false }))
                }
            }
            DomainRequest::SettingsUpdate { patch, .. } => {
                let ev = self
                    .store
                    .update_settings_patch_with_bus(&core_id, &patch, Some(&self.events))
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                self.scheduler_notify.notify_one();
                let mut clean_settings = ev.payload.clone();
                let overrides = clean_settings
                    .as_object_mut()
                    .and_then(|m| m.remove("__settingsOverrides"))
                    .unwrap_or_else(|| json!({}));
                Ok(
                    json!({ "seq": ev.seq, "settings": clean_settings, "settings_overrides": overrides }),
                )
            }
            DomainRequest::SettingsResetMachine { key, .. } => {
                let ev = if let Some(ref k) = key {
                    self.store.reset_settings_keys_with_bus(
                        &core_id,
                        &[k.as_str()],
                        Some(&self.events),
                    )
                } else {
                    self.store.reset_settings_keys_with_bus(
                        &core_id,
                        MACHINE_SCOPED_KEYS,
                        Some(&self.events),
                    )
                }
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;

                self.scheduler_notify.notify_one();
                let mut clean_settings = ev.payload.clone();
                let overrides = clean_settings
                    .as_object_mut()
                    .and_then(|m| m.remove("__settingsOverrides"))
                    .unwrap_or_else(|| json!({}));
                Ok(
                    json!({ "seq": ev.seq, "settings": clean_settings, "settings_overrides": overrides }),
                )
            }
            DomainRequest::FsDirs {
                path,
                show_hidden,
                offset,
                limit,
                query,
                ..
            } => {
                let res = tokio::task::spawn_blocking(move || {
                    list_dirs(&path, show_hidden, offset, limit, &query)
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(serde_json::to_value(res).unwrap_or(Value::Null))
            }
            DomainRequest::FsFiles {
                path,
                offset,
                limit,
                query,
                ..
            } => {
                let res =
                    tokio::task::spawn_blocking(move || list_files(&path, offset, limit, &query))
                        .await
                        .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(serde_json::to_value(res).unwrap_or(Value::Null))
            }
            DomainRequest::FsRepos {
                limit,
                mut root_specs,
                ..
            } => {
                if root_specs.is_empty() {
                    let s = self.store.get_settings_map().unwrap_or_default();
                    if let Some(base) = s.get("projectsBaseDir").and_then(|v| v.as_str()) {
                        let tr = base.trim();
                        if !tr.is_empty() {
                            root_specs.push(format!("2:{}", tr));
                        }
                    }
                    for rel in [
                        "workspace",
                        "Projects",
                        "projects",
                        "code",
                        "dev",
                        "src",
                        "repos",
                    ] {
                        root_specs.push(format!("2:~/{}", rel));
                    }
                    root_specs.push("1:~".to_string());
                }
                let (items, warnings) = tokio::task::spawn_blocking(move || {
                    discover_repos_with_warnings(limit, &root_specs)
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(json!({ "repos": items, "warnings": warnings }))
            }
            DomainRequest::FsStat { path, .. } => {
                let res = tokio::task::spawn_blocking(move || stat_path(&path))
                    .await
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(res)
            }
            DomainRequest::FsClone {
                url, dest_folder, ..
            } => {
                let res = tokio::task::spawn_blocking(move || clone_repo(&url, &dest_folder))
                    .await
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(res)
            }
            DomainRequest::FsDiff { cwd, .. } => Ok(git_diff_for_dir_async(&cwd).await),
            DomainRequest::FsRead {
                path, max_bytes, ..
            } => {
                let res = tokio::task::spawn_blocking(move || {
                    read_file_text(&path, max_bytes.unwrap_or(524_288))
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(res)
            }
            DomainRequest::EnvProbeAgents { .. } => {
                let res = tokio::task::spawn_blocking(probe_agents)
                    .await
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(res)
            }
            DomainRequest::WorkspacePrepareThread {
                folder,
                worktree_mode,
                branch_name,
                is_scratch,
                agent,
                name,
                prompt_text,
                ..
            } => {
                let settings = self.store.get_settings_map().unwrap_or_default();
                let app_home = self.paths.app_home.clone();
                let res = tokio::task::spawn_blocking(move || {
                    prepare_thread_workspace(
                        &folder,
                        worktree_mode.as_deref(),
                        branch_name.as_deref(),
                        is_scratch,
                        agent.as_deref(),
                        name.as_deref(),
                        prompt_text.as_deref(),
                        &settings,
                        &app_home,
                    )
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(res)
            }
            DomainRequest::GitRefresh { folders, force, .. } => {
                let poll_secs = self
                    .store
                    .get_settings_map()
                    .ok()
                    .and_then(|m| m.get("prPollSeconds").and_then(|v| v.as_i64()))
                    .unwrap_or(60)
                    .clamp(10, 3600);
                let res = self
                    .git_pr
                    .refresh_folders_detailed(
                        &self.store,
                        &self.events,
                        &core_id,
                        folders,
                        force,
                        poll_secs,
                    )
                    .await;
                Ok(json!({
                    "gitCount": res.git_changed,
                    "prCount": res.pr_changed,
                    "git": res.git_records,
                }))
            }
            DomainRequest::PrList { folders, .. } => Ok(self.git_pr.list_prs(folders).await),
            DomainRequest::CleanupRun { force, .. } => {
                let res = run_storage_cleanup(
                    &self.store,
                    &self.core_client,
                    &self.events,
                    &core_id,
                    force,
                )
                .await;
                *self.last_cleanup.write().await = res.clone();
                Ok(res)
            }
        }
    }

    fn transition_ctx_and_settings(&self) -> (TransitionCtx, Map<String, Value>) {
        let settings = self.store.get_settings_map().unwrap_or_default();
        let tctx = self.transition_ctx_from_store(&[&settings]);
        (tctx, settings)
    }

    fn transition_ctx_from_store(&self, cached: &[&Map<String, Value>]) -> TransitionCtx {
        let fetched;
        let settings = if let Some(first) = cached.first() {
            *first
        } else {
            fetched = self.store.get_settings_map().unwrap_or_default();
            &fetched
        };
        let hysteresis_ms = settings
            .get("workingHysteresisMs")
            .and_then(|v| v.as_i64())
            .unwrap_or(2000)
            .max(0);
        TransitionCtx {
            now_ms: now_ms(),
            working_hysteresis_ms: hysteresis_ms,
        }
    }

    pub async fn reconcile_peers(self: &Arc<Self>) {
        let span = tracing::info_span!("hub.reconcile_peers");
        async move {
            let snap = self.core_client.snapshot().await;
            let mut desired: BTreeMap<String, (String, String, bool, Option<String>, String)> =
                BTreeMap::new();

            {
                let mut a2c = self.alias_to_core.write().await;
                let mut c2a = self.core_to_alias.write().await;
                a2c.clear();
                c2a.clear();
                for m in &snap.machines {
                    let cid = m.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let name = m.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let target = m
                        .get("target")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let via = m.get("via").and_then(|v| v.as_bool()).unwrap_or(false);
                    let session = m
                        .get("session")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string());
                    let hc_state = m.get("state").and_then(|v| v.as_str()).unwrap_or("unknown");
                    if cid.is_empty() || name.is_empty() || target.is_empty() {
                        continue;
                    }
                    a2c.insert(name.to_string(), cid.to_string());
                    c2a.insert(cid.to_string(), name.to_string());
                    desired.insert(
                        cid.to_string(),
                        (
                            name.to_string(),
                            target.to_string(),
                            via,
                            session,
                            hc_state.to_string(),
                        ),
                    );
                }
            }

            let mut conns = self.peer_conns.lock().await;
            let existing_keys: Vec<String> = conns.keys().cloned().collect();
            for k in existing_keys {
                let should_drop = match desired.get(&k) {
                    None => true,
                    Some((name, target, via, session, hc_state)) => {
                        hc_state == "unreachable"
                            || hc_state == "needs_login"
                            || conns.get(&k).is_some_and(|cur| {
                                cur.local_alias != *name
                                    || cur.target != *target
                                    || cur.via != *via
                                    || cur.session != *session
                            })
                    }
                };
                if should_drop {
                    if let Some(old) = conns.remove(&k) {
                        let _ = old.stop_tx.send(true);
                    }
                    self.remote_snapshots.write().await.remove(&k);
                    if !desired.contains_key(&k) {
                        self.peer_statuses.write().await.remove(&k);
                    }
                }
            }

            for (cid, (name, target, via, session, hc_state)) in desired {
                if hc_state == "unreachable" || hc_state == "needs_login" {
                    let prev_seq = self
                        .peer_statuses
                        .read()
                        .await
                        .get(&cid)
                        .map(|s| s.head_seq)
                        .unwrap_or(0);
                    update_peer_status(
                        self,
                        PeerStatusInfo {
                            core_id: cid,
                            name,
                            target,
                            via,
                            state: hc_state.clone(),
                            daemon_version: None,
                            protocol_version: None,
                            protocol_mismatch: false,
                            error_code: Some(hc_state),
                            message: None,
                            head_seq: prev_seq,
                        },
                    )
                    .await;
                    continue;
                }
                if conns.contains_key(&cid) {
                    continue;
                }
                let (req_tx, req_rx) = mpsc::unbounded_channel();
                let (stop_tx, stop_rx) = watch::channel(false);
                let retry_notify = Arc::new(Notify::new());
                let negotiated_schema = Arc::new(AtomicU32::new(1));
                let negotiated_slot = Arc::clone(&negotiated_schema);
                conns.insert(
                    cid.clone(),
                    PeerConnection {
                        core_id: cid.clone(),
                        local_alias: name.clone(),
                        target: target.clone(),
                        via,
                        session: session.clone(),
                        negotiated_schema,
                        req_tx,
                        stop_tx,
                        retry_notify: Arc::clone(&retry_notify),
                    },
                );
                let hub = Arc::clone(self);
                tokio::spawn(async move {
                    run_ssh_peer_loop(
                        hub,
                        cid,
                        name,
                        target,
                        via,
                        session,
                        req_rx,
                        stop_rx,
                        retry_notify,
                        negotiated_slot,
                    )
                    .await;
                });
            }
        }
        .instrument(span)
        .await
    }
}

fn map_mutation_err(e: StoreMutationError) -> RpcErr {
    match e {
        StoreMutationError::Store(se) => RpcErr::new("internal_error", se.to_string()),
        StoreMutationError::Domain(de) => match de {
            DomainError::ThreadBusy => RpcErr::new(
                de.code(),
                "Thread is actively working or waiting for approval",
            ),
            DomainError::ThreadDeleted => RpcErr::new(de.code(), "Thread was deleted"),
            DomainError::ProjectDeleted(ref k) => {
                RpcErr::new(de.code(), format!("Project was deleted: {}", k))
            }
            DomainError::NotFound(ref id) => {
                RpcErr::new(de.code(), format!("Thread not found: {}", id))
            }
            DomainError::ProjectNotFound(ref k) => {
                RpcErr::new(de.code(), format!("Project not found: {}", k))
            }
            DomainError::InvalidInput(msg) => RpcErr::new("invalid_params", msg),
        },
    }
}

fn live_summary_for_tab(cs: &CoreSnapshot, tab_id: &str, now: i64) -> TabLiveSummary {
    let tab_panes: Vec<&CorePane> = cs.panes.iter().filter(|p| p.tab == tab_id).collect();
    let fallback_tab = CoreTab {
        id: tab_id.to_string(),
        ..Default::default()
    };
    let tab_ref = cs
        .spaces
        .iter()
        .flat_map(|sp| sp.tabs.iter())
        .find(|t| t.id == tab_id)
        .unwrap_or(&fallback_tab);
    evaluate_tab_live(&tab_panes, &cs.terminals, tab_ref, now)
}

fn parse_fallback_snapshot(tab_id: &str, val: Value) -> Option<ThreadSnapshot> {
    let obj = val.as_object()?;
    let get_s = |camel: &str, snake: &str| {
        obj.get(camel)
            .or_else(|| obj.get(snake))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    };
    let raw_preview = obj
        .get("previewLines")
        .or_else(|| obj.get("preview_lines"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    let preview_lines = sanitize_preview_lines(&raw_preview, DORMANT_PREVIEW_LINE_CAP);
    let secondary_panes: Vec<SecondaryPaneSnapshot> = obj
        .get("secondaryPanes")
        .or_else(|| obj.get("secondary_panes"))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    Some(ThreadSnapshot {
        tab_id: {
            let t = get_s("tabId", "tab_id");
            if t.is_empty() {
                tab_id.to_string()
            } else {
                t
            }
        },
        agent: get_s("agent", "agent"),
        machine: None,
        session_id: get_s("sessionId", "session_id"),
        session_file: get_s("sessionFile", "session_file"),
        session_file_exists: obj
            .get("sessionFileExists")
            .or_else(|| obj.get("session_file_exists"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        cwd: get_s("cwd", "cwd"),
        branch: obj
            .get("branch")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        is_scratch: obj
            .get("isScratch")
            .or_else(|| obj.get("is_scratch"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        title: get_s("title", "title"),
        preview_lines,
        captured_at: obj
            .get("capturedAt")
            .or_else(|| obj.get("captured_at"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0),
        secondary_panes,
    })
}

fn stamp_forwarded_response(res: &mut Value, alias: &str) {
    let Some(obj) = res.as_object_mut() else {
        return;
    };
    if let Some(snap_val) = obj.get_mut("snapshot") {
        if let Ok(mut snap) = serde_json::from_value::<MachineStateSnapshot>(snap_val.clone()) {
            stamp_machine_alias(&mut snap, alias);
            *snap_val = serde_json::to_value(snap).unwrap_or_else(|_| snap_val.clone());
        } else if let Some(snap_obj) = snap_val.as_object_mut() {
            snap_obj.insert("machine".into(), Value::String(alias.to_string()));
        }
    }
    if let Some(snap_obj) = obj
        .get_mut("thread")
        .and_then(|t| t.as_object_mut())
        .and_then(|t| t.get_mut("snapshot"))
        .and_then(|s| s.as_object_mut())
    {
        snap_obj.insert("machine".into(), Value::String(alias.to_string()));
    }
    if let Some(proj_obj) = obj.get_mut("project").and_then(|p| p.as_object_mut()) {
        proj_obj.insert("machine".into(), Value::String(alias.to_string()));
    }
    if let Some(git_obj) = obj.get_mut("git").and_then(|g| g.as_object_mut()) {
        for v in git_obj.values_mut() {
            if let Some(rec_obj) = v.as_object_mut() {
                rec_obj.insert("machine".into(), Value::String(alias.to_string()));
            }
        }
    }
}

fn stamp_machine_alias(snap: &mut MachineStateSnapshot, alias: &str) {
    snap.machine = Some(alias.to_string());
    for proj in snap.projects.values_mut() {
        proj.machine = Some(alias.to_string());
    }
    for tr in snap.threads.values_mut() {
        if let Some(ref mut sn) = tr.snapshot {
            sn.machine = Some(alias.to_string());
        }
    }
    for gi in snap.git_cache.values_mut() {
        gi.machine = Some(alias.to_string());
    }
    for pr in snap.pr_cache.values_mut() {
        pr.machine = Some(alias.to_string());
    }
}

fn stamp_patch_payload_machine(kind: &str, payload: &mut Value, alias: &str) {
    if let Some(obj) = payload.as_object_mut() {
        if kind == "upsert_project" || kind == "upsert_git_cache" || kind == "upsert_pr_cache" {
            obj.insert("machine".into(), Value::String(alias.to_string()));
        }
        if let Some(snap_obj) = obj.get_mut("snapshot").and_then(|s| s.as_object_mut()) {
            snap_obj.insert("machine".into(), Value::String(alias.to_string()));
        }
    }
}

fn apply_remote_patch_to_snapshot(
    snap: &mut MachineStateSnapshot,
    seq: i64,
    kind: &str,
    entity_id: &str,
    payload: &Value,
    alias: &str,
) {
    if seq > snap.head_seq {
        snap.head_seq = seq;
    }
    match kind {
        "upsert_project" => {
            if let Ok(mut rec) = serde_json::from_value::<ProjectRecord>(payload.clone()) {
                rec.machine = Some(alias.to_string());
                let key = if !rec.key.is_empty() {
                    rec.key.clone()
                } else {
                    entity_id.to_string()
                };
                snap.deleted_projects.retain(|k| k != &key);
                snap.projects.insert(key, rec);
            }
        }
        "remove_project" => {
            snap.projects.remove(entity_id);
            if !entity_id.is_empty() && !snap.deleted_projects.iter().any(|k| k == entity_id) {
                snap.deleted_projects.push(entity_id.to_string());
            }
            if let Some(rest) = entity_id.strip_prefix("local::") {
                snap.projects.remove(&format!("{}::{}", alias, rest));
                snap.projects.retain(|_, v| v.folder != rest);
            }
        }
        "upsert_thread" => {
            if let Ok(mut rec) = serde_json::from_value::<ThreadRecord>(payload.clone()) {
                if let Some(ref mut ts) = rec.snapshot {
                    ts.machine = Some(alias.to_string());
                }
                let key = if !rec.id.is_empty() {
                    rec.id.clone()
                } else {
                    entity_id.to_string()
                };
                snap.deleted_tabs.retain(|id| id != &key);
                snap.threads.insert(key, rec);
            }
        }
        "delete_thread" => {
            snap.threads.remove(entity_id);
            if !entity_id.is_empty() && !snap.deleted_tabs.iter().any(|id| id == entity_id) {
                snap.deleted_tabs.push(entity_id.to_string());
            }
        }
        "upsert_git_cache" => {
            if let Ok(mut rec) = serde_json::from_value::<GitInfoRecord>(payload.clone()) {
                rec.machine = Some(alias.to_string());
                snap.git_cache.retain(|_, v| v.cwd != rec.cwd);
                let key = if !entity_id.is_empty() {
                    entity_id.to_string()
                } else {
                    format!("local::{}", rec.cwd)
                };
                snap.git_cache.insert(key, rec);
            }
        }
        "upsert_pr_cache" => {
            if let Ok(mut rec) = serde_json::from_value::<PrInfoRecord>(payload.clone()) {
                rec.machine = Some(alias.to_string());
                snap.pr_cache
                    .retain(|_, v| !(v.root == rec.root && v.branch == rec.branch));
                let key = if !entity_id.is_empty() {
                    entity_id.to_string()
                } else {
                    format!("local::{}::{}", rec.root, rec.branch)
                };
                snap.pr_cache.insert(key, rec);
            }
        }
        "update_settings" if payload.is_object() => {
            if let Some(obj) = payload.as_object() {
                let mut clean = obj.clone();
                if let Some(Value::Object(ov)) = clean.remove("__settingsOverrides") {
                    snap.settings_overrides = ov;
                }
                snap.settings = Value::Object(clean);
            }
        }
        _ => {}
    }
}

async fn emit_remote_patch(
    hub: &Hub,
    core_id: &str,
    local_alias: &str,
    seq: i64,
    kind: String,
    entity_id: String,
    mut payload: Value,
) {
    stamp_patch_payload_machine(&kind, &mut payload, local_alias);
    {
        let mut remotes = hub.remote_snapshots.write().await;
        if let Some(snap) = remotes.get_mut(core_id) {
            apply_remote_patch_to_snapshot(snap, seq, &kind, &entity_id, &payload, local_alias);
        }
    }
    let _ = hub.events.send(DomainEvent::StatePatch {
        core_id: core_id.to_string(),
        machine: Some(local_alias.to_string()),
        seq,
        kind,
        entity_id,
        payload,
    });
}

fn shell_quote_single(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn build_remote_connect_script(session: Option<&str>) -> String {
    let connect_args = match session {
        Some(s) if !s.is_empty() => {
            format!("herdr-keepd connect --session {}", shell_quote_single(s))
        }
        _ => "herdr-keepd connect".to_string(),
    };
    format!(
        "PATH=\"$HOME/.local/libexec/herdr-keepd:$HOME/.nix-profile/bin:/etc/profiles/per-user/${{USER:-$(id -un 2>/dev/null)}}/bin:/run/current-system/sw/bin:$HOME/.local/bin:$HOME/.config/herdr-app/bin:$PATH\"; \
         if ! command -v herdr-keepd >/dev/null 2>&1; then \
           printf '%s\\n' '{{\"type\":\"peer_welcome\",\"ok\":false,\"error\":{{\"code\":\"not_installed\",\"message\":\"herdr-keepd is not installed on remote host\"}}}}'; \
           exit 127; \
         fi; \
         exec {}",
        connect_args
    )
}

fn drain_queued_peer_requests(
    req_rx: &mut mpsc::UnboundedReceiver<PeerRpcRequest>,
    code: &str,
    msg: &str,
) {
    while let Ok((_, _, _, tx)) = req_rx.try_recv() {
        let _ = tx.send(Err(RpcErr::new(code, msg)));
    }
}

async fn collect_stderr_snippet(mut handle: tokio::task::JoinHandle<String>) -> String {
    match tokio::time::timeout(Duration::from_millis(500), &mut handle).await {
        Ok(Ok(s)) => s,
        _ => {
            handle.abort();
            String::new()
        }
    }
}

async fn wait_retry_or_stop(
    delay: Duration,
    retry_notify: &Notify,
    stop_rx: &mut watch::Receiver<bool>,
) -> bool {
    if *stop_rx.borrow() {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(delay) => false,
        _ = retry_notify.notified() => false,
        res = stop_rx.changed() => res.is_err() || *stop_rx.borrow(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_ssh_peer_loop(
    hub: Arc<Hub>,
    core_id: String,
    local_alias: String,
    target: String,
    via: bool,
    session: Option<String>,
    mut req_rx: mpsc::UnboundedReceiver<PeerRpcRequest>,
    mut stop_rx: watch::Receiver<bool>,
    retry_notify: Arc<Notify>,
    negotiated_schema_slot: Arc<AtomicU32>,
) {
    let mut backoff_ms = 1000u64;
    let mut last_seq: i64 = 0;

    loop {
        if *stop_rx.borrow() {
            break;
        }
        update_peer_status(
            &hub,
            PeerStatusInfo {
                core_id: core_id.clone(),
                name: local_alias.clone(),
                target: target.clone(),
                via,
                state: "connecting".into(),
                daemon_version: None,
                protocol_version: None,
                protocol_mismatch: false,
                error_code: None,
                message: None,
                head_seq: last_seq,
            },
        )
        .await;

        let remote_script = build_remote_connect_script(session.as_deref());
        let remote_cmd = format!("sh -c {}", shell_quote_single(&remote_script));

        let mut cmd = if via {
            let parts: Vec<&str> = target.split_whitespace().collect();
            if parts.is_empty() {
                break;
            }
            let mut c = Command::new(parts[0]);
            for arg in &parts[1..] {
                c.arg(arg);
            }
            c.arg(&remote_cmd);
            c
        } else {
            let trimmed_target = target.trim();
            if !is_safe_ssh_target(trimmed_target) {
                drain_queued_peer_requests(
                    &mut req_rx,
                    "invalid_target",
                    &format!("unsafe SSH target {:?}", target),
                );
                update_peer_status(
                    &hub,
                    PeerStatusInfo {
                        core_id: core_id.clone(),
                        name: local_alias.clone(),
                        target: target.clone(),
                        via,
                        state: "unreachable".into(),
                        daemon_version: None,
                        protocol_version: None,
                        protocol_mismatch: false,
                        error_code: Some("invalid_target".into()),
                        message: Some(
                            "SSH host target cannot begin with '-' or contain whitespace".into(),
                        ),
                        head_seq: last_seq,
                    },
                )
                .await;
                break;
            }
            let mut c = Command::new("ssh");
            c.args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=4",
                "--",
                trimmed_target,
                &remote_cmd,
            ]);
            c
        };
        crate::platform::hide_window_async(&mut cmd);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let err_msg = e.to_string();
                drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
                update_peer_status(
                    &hub,
                    PeerStatusInfo {
                        core_id: core_id.clone(),
                        name: local_alias.clone(),
                        target: target.clone(),
                        via,
                        state: "unreachable".into(),
                        daemon_version: None,
                        protocol_version: None,
                        protocol_mismatch: false,
                        error_code: Some("spawn_failed".into()),
                        message: Some(err_msg),
                        head_seq: last_seq,
                    },
                )
                .await;
                if wait_retry_or_stop(
                    Duration::from_millis(backoff_ms),
                    &retry_notify,
                    &mut stop_rx,
                )
                .await
                {
                    break;
                }
                backoff_ms = (backoff_ms * 2).min(30_000);
                continue;
            }
        };

        let stderr_pipe = child.stderr.take();
        let stderr_task = tokio::spawn(async move {
            let mut out = String::new();
            if let Some(mut s) = stderr_pipe {
                let mut raw = vec![0u8; 2048];
                let mut total = 0usize;
                while total < raw.len() {
                    match s.read(&mut raw[total..]).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => total += n,
                    }
                }
                out = String::from_utf8_lossy(&raw[..total]).trim().to_string();
            }
            out
        });

        let Some(mut stdin) = child.stdin.take() else {
            let _ = child.kill().await;
            let _ = child.wait().await;
            stderr_task.abort();
            drain_queued_peer_requests(&mut req_rx, "target_offline", "Peer stdin unavailable");
            break;
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill().await;
            let _ = child.wait().await;
            stderr_task.abort();
            drain_queued_peer_requests(&mut req_rx, "target_offline", "Peer stdout unavailable");
            break;
        };
        let mut reader = BufReader::new(stdout);

        let local_cid = hub.local_core_id().await;
        let local_range = server_schema_range();
        let peer_hello = json!({
            "type": "peer_hello",
            "id": "ph-1",
            "peer_core_id": local_cid,
            "peer_version": crate::protocol::SERVER_RELEASE_VERSION,
            "schema_range": local_range,
        });
        let mut line = serde_json::to_string(&peer_hello).unwrap_or_default();
        line.push('\n');
        if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let stderr_msg = collect_stderr_snippet(stderr_task).await;
            let err_msg = if stderr_msg.is_empty() {
                format!("Failed to write peer handshake to '{}'", local_alias)
            } else {
                stderr_msg
            };
            drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
            update_peer_status(
                &hub,
                PeerStatusInfo {
                    core_id: core_id.clone(),
                    name: local_alias.clone(),
                    target: target.clone(),
                    via,
                    state: "unreachable".into(),
                    daemon_version: None,
                    protocol_version: None,
                    protocol_mismatch: false,
                    error_code: Some("ssh_failed".into()),
                    message: Some(err_msg),
                    head_seq: last_seq,
                },
            )
            .await;
            if wait_retry_or_stop(
                Duration::from_millis(backoff_ms),
                &retry_notify,
                &mut stop_rx,
            )
            .await
            {
                break;
            }
            backoff_ms = (backoff_ms * 2).min(30_000);
            continue;
        }

        let mut welcome_buf = String::new();
        let read_ok =
            tokio::time::timeout(Duration::from_secs(12), reader.read_line(&mut welcome_buf)).await;
        let n = match read_ok {
            Ok(Ok(n)) => n,
            timed_or_err => {
                let is_timeout = timed_or_err.is_err();
                let _ = child.kill().await;
                let _ = child.wait().await;
                let stderr_msg = collect_stderr_snippet(stderr_task).await;
                let err_code = if is_timeout {
                    "handshake_timeout"
                } else {
                    "ssh_failed"
                };
                let err_msg = if !stderr_msg.is_empty() {
                    stderr_msg
                } else if is_timeout {
                    format!("Timed out connecting to remote peer '{}'", local_alias)
                } else {
                    format!("SSH handshake failed for remote peer '{}'", local_alias)
                };
                drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
                update_peer_status(
                    &hub,
                    PeerStatusInfo {
                        core_id: core_id.clone(),
                        name: local_alias.clone(),
                        target: target.clone(),
                        via,
                        state: "unreachable".into(),
                        daemon_version: None,
                        protocol_version: None,
                        protocol_mismatch: false,
                        error_code: Some(err_code.into()),
                        message: Some(err_msg),
                        head_seq: last_seq,
                    },
                )
                .await;
                if wait_retry_or_stop(
                    Duration::from_millis(backoff_ms),
                    &retry_notify,
                    &mut stop_rx,
                )
                .await
                {
                    break;
                }
                backoff_ms = (backoff_ms * 2).min(30_000);
                continue;
            }
        };
        if n == 0 {
            let exit_code = match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
                Ok(Ok(st)) => st.code(),
                _ => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    None
                }
            };
            let stderr_msg = collect_stderr_snippet(stderr_task).await;
            if exit_code == Some(127) {
                let err_msg = "herdr-keepd is not installed on remote host".to_string();
                drain_queued_peer_requests(&mut req_rx, "peer_not_installed", &err_msg);
                update_peer_status(
                    &hub,
                    PeerStatusInfo {
                        core_id: core_id.clone(),
                        name: local_alias.clone(),
                        target: target.clone(),
                        via,
                        state: "not_installed".into(),
                        daemon_version: None,
                        protocol_version: None,
                        protocol_mismatch: false,
                        error_code: Some("not_installed".into()),
                        message: Some(err_msg),
                        head_seq: last_seq,
                    },
                )
                .await;
                if wait_retry_or_stop(Duration::from_secs(30), &retry_notify, &mut stop_rx).await {
                    break;
                }
                continue;
            }
            let err_msg = if !stderr_msg.is_empty() {
                stderr_msg
            } else {
                format!(
                    "SSH peer '{}' closed connection cleanly without welcome",
                    local_alias
                )
            };
            drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
            update_peer_status(
                &hub,
                PeerStatusInfo {
                    core_id: core_id.clone(),
                    name: local_alias.clone(),
                    target: target.clone(),
                    via,
                    state: "unreachable".into(),
                    daemon_version: None,
                    protocol_version: None,
                    protocol_mismatch: false,
                    error_code: Some("ssh_failed".into()),
                    message: Some(err_msg),
                    head_seq: last_seq,
                },
            )
            .await;
            if wait_retry_or_stop(
                Duration::from_millis(backoff_ms),
                &retry_notify,
                &mut stop_rx,
            )
            .await
            {
                break;
            }
            backoff_ms = (backoff_ms * 2).min(30_000);
            continue;
        }

        let welcome: Value = serde_json::from_str(welcome_buf.trim()).unwrap_or(Value::Null);
        if welcome.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let code = welcome
                .pointer("/error/code")
                .and_then(|v| v.as_str())
                .unwrap_or("peer_version_incompatible")
                .to_string();
            let msg = welcome
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .unwrap_or("Incompatible remote herdr-keepd")
                .to_string();
            let is_not_installed = code == "not_installed";
            drain_queued_peer_requests(
                &mut req_rx,
                if is_not_installed {
                    "peer_not_installed"
                } else {
                    "peer_version_incompatible"
                },
                &msg,
            );
            update_peer_status(
                &hub,
                PeerStatusInfo {
                    core_id: core_id.clone(),
                    name: local_alias.clone(),
                    target: target.clone(),
                    via,
                    state: if is_not_installed {
                        "not_installed".into()
                    } else {
                        "incompatible".into()
                    },
                    daemon_version: welcome
                        .get("local_version")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    protocol_version: None,
                    protocol_mismatch: !is_not_installed,
                    error_code: Some(code),
                    message: Some(msg),
                    head_seq: last_seq,
                },
            )
            .await;
            let _ = child.kill().await;
            let _ = child.wait().await;
            stderr_task.abort();
            let wait_dur = if is_not_installed {
                Duration::from_secs(30)
            } else {
                Duration::from_secs(60)
            };
            if wait_retry_or_stop(wait_dur, &retry_notify, &mut stop_rx).await {
                break;
            }
            continue;
        }

        let Some(remote_range) = welcome
            .get("schema_range")
            .and_then(|v| serde_json::from_value::<SchemaRange>(v.clone()).ok())
        else {
            drain_queued_peer_requests(
                &mut req_rx,
                "peer_version_incompatible",
                "Peer omitted valid schema_range",
            );
            update_peer_status(
                &hub,
                PeerStatusInfo {
                    core_id: core_id.clone(),
                    name: local_alias.clone(),
                    target: target.clone(),
                    via,
                    state: "incompatible".into(),
                    daemon_version: welcome
                        .get("local_version")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    protocol_version: None,
                    protocol_mismatch: true,
                    error_code: Some("peer_version_incompatible".into()),
                    message: Some("Peer omitted valid schema_range".into()),
                    head_seq: last_seq,
                },
            )
            .await;
            let _ = child.kill().await;
            let _ = child.wait().await;
            stderr_task.abort();
            if wait_retry_or_stop(Duration::from_secs(60), &retry_notify, &mut stop_rx).await {
                break;
            }
            continue;
        };
        let negotiated = match negotiate_peer(local_range, remote_range) {
            Ok(v) if codec_for(v).is_some() => v,
            Ok(_) | Err(_) => {
                drain_queued_peer_requests(
                    &mut req_rx,
                    "peer_version_incompatible",
                    "Peer schema ranges do not overlap",
                );
                update_peer_status(
                    &hub,
                    PeerStatusInfo {
                        core_id: core_id.clone(),
                        name: local_alias.clone(),
                        target: target.clone(),
                        via,
                        state: "incompatible".into(),
                        daemon_version: welcome
                            .get("local_version")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        protocol_version: None,
                        protocol_mismatch: true,
                        error_code: Some("peer_version_incompatible".into()),
                        message: Some("Peer schema ranges do not overlap".into()),
                        head_seq: last_seq,
                    },
                )
                .await;
                let _ = child.kill().await;
                let _ = child.wait().await;
                stderr_task.abort();
                if wait_retry_or_stop(Duration::from_secs(60), &retry_notify, &mut stop_rx).await {
                    break;
                }
                continue;
            }
        };

        negotiated_schema_slot.store(negotiated, Ordering::Relaxed);
        backoff_ms = 1000;
        let daemon_version = welcome
            .get("local_version")
            .and_then(|v| v.as_str())
            .map(str::to_string);

        // Hydrate via state.snapshot or sync.since
        let mut sync_req_seq: u64 = 1;
        let mut active_sync_req_id = format!("sync-init-{}", sync_req_seq);
        let init_req = if last_seq > 0 {
            json!({ "type": "req", "id": active_sync_req_id, "method": "sync.since", "params": { "after_seq": last_seq } })
        } else {
            json!({ "type": "req", "id": active_sync_req_id, "method": "state.snapshot", "params": { "machine": "local" } })
        };
        let mut init_line = serde_json::to_string(&init_req).unwrap_or_default();
        init_line.push('\n');
        let _ = stdin.write_all(init_line.as_bytes()).await;
        let _ = stdin.flush().await;

        let mut pending: HashMap<String, oneshot::Sender<Result<Value, RpcErr>>> = HashMap::new();
        let mut rbuf = String::new();
        let mut synced_initial = false;
        let mut buffered_patches: Vec<(i64, String, String, Value)> = Vec::new();
        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        drain_queued_peer_requests(&mut req_rx, "target_offline", "Hub shutting down");
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        stderr_task.abort();
                        return;
                    }
                }
                Some((id, method, params, tx)) = req_rx.recv() => {
                    pending.insert(id.clone(), tx);
                    let frame = json!({ "type": "req", "id": id, "method": method, "params": params });
                    let mut out = serde_json::to_string(&frame).unwrap_or_default();
                    out.push('\n');
                    if stdin.write_all(out.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                        break;
                    }
                }
                read_res = reader.read_line(&mut rbuf) => {
                    let Ok(rn) = read_res else { break };
                    if rn == 0 {
                        break;
                    }
                    let raw = std::mem::take(&mut rbuf);
                    let Ok(v) = serde_json::from_str::<Value>(raw.trim()) else { continue };
                    let typ = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                    if typ == "res" {
                        let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                        if id == active_sync_req_id {
                            if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
                                let res = v.get("result").cloned().unwrap_or(Value::Null);
                                let snap_opt = res.get("snapshot").or_else(|| {
                                    let lcid = res.get("local_core_id").and_then(|x| x.as_str())?;
                                    res.get("machines").and_then(|m| m.get(lcid))
                                });
                                if let Some(snap_val) = snap_opt {
                                    if let Ok(mut ms) = serde_json::from_value::<MachineStateSnapshot>(snap_val.clone()) {
                                        last_seq = ms.head_seq;
                                        stamp_machine_alias(&mut ms, &local_alias);
                                        hub.remote_snapshots.write().await.insert(core_id.clone(), ms.clone());
                                        let _ = hub.events.send(DomainEvent::StateSnapshot { core_id: core_id.clone(), snapshot: ms });
                                    }
                                } else if res.get("mode").and_then(|x| x.as_str()) == Some("delta") {
                                    if let Some(hseq) = res.get("head_seq").and_then(|x| x.as_i64()) {
                                        last_seq = last_seq.max(hseq);
                                    }
                                    if let Some(arr) = res.get("events").and_then(|x| x.as_array()) {
                                        for ev_val in arr {
                                            if let Some(seq) = ev_val.get("seq").and_then(|x| x.as_i64()) {
                                                if seq > last_seq {
                                                    last_seq = seq;
                                                }
                                                let kind = ev_val.get("kind").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                                let eid = ev_val.get("entity_id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                                let payload = ev_val.get("payload").cloned().unwrap_or(Value::Null);
                                                emit_remote_patch(&hub, &core_id, &local_alias, seq, kind, eid, payload).await;
                                            }
                                        }
                                    }
                                }
                                synced_initial = true;
                                for (seq, kind, eid, payload) in buffered_patches.drain(..) {
                                    if seq > last_seq {
                                        last_seq = seq;
                                        emit_remote_patch(&hub, &core_id, &local_alias, seq, kind, eid, payload).await;
                                    }
                                }
                                update_peer_status(&hub, PeerStatusInfo {
                                    core_id: core_id.clone(),
                                    name: local_alias.clone(),
                                    target: target.clone(),
                                    via,
                                    state: "connected".into(),
                                    daemon_version: daemon_version.clone(),
                                    protocol_version: Some(negotiated),
                                    protocol_mismatch: false,
                                    error_code: None,
                                    message: None,
                                    head_seq: last_seq,
                                }).await;
                            } else {
                                // sync-init rejected/errored: reset cursor and reconnect cleanly
                                last_seq = 0;
                                break;
                            }
                        } else if let Some(tx) = pending.remove(id) {
                            if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
                                let _ = tx.send(Ok(v.get("result").cloned().unwrap_or(Value::Null)));
                            } else {
                                let code = v.pointer("/error/code").and_then(|x| x.as_str()).unwrap_or("internal_error");
                                let msg = v.pointer("/error/message").and_then(|x| x.as_str()).unwrap_or("Remote error");
                                let _ = tx.send(Err(RpcErr::new(code, msg)));
                            }
                        }
                    } else if typ == "event" {
                        let ev_name = v.get("event").and_then(|x| x.as_str()).unwrap_or("");
                        if ev_name == "state.patch" {
                            if let Some(data) = v.get("data") {
                                let seq = v.get("seq").and_then(|x| x.as_i64()).or_else(|| data.get("seq").and_then(|x| x.as_i64())).unwrap_or(0);
                                let kind = data.get("kind").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                let entity_id = data.get("entity_id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                let payload = data.get("payload").cloned().unwrap_or(Value::Null);
                                if !synced_initial {
                                    buffered_patches.push((seq, kind, entity_id, payload));
                                } else {
                                    if seq > last_seq {
                                        last_seq = seq;
                                    }
                                    emit_remote_patch(&hub, &core_id, &local_alias, seq, kind, entity_id, payload).await;
                                }
                            }
                        } else if ev_name == "sync.reset_required" {
                            synced_initial = false;
                            buffered_patches.clear();
                            sync_req_seq = sync_req_seq.wrapping_add(1);
                            active_sync_req_id = format!("sync-init-{}", sync_req_seq);
                            let reset_req = json!({
                                "type": "req",
                                "id": active_sync_req_id,
                                "method": "state.snapshot",
                                "params": { "machine": "local" }
                            });
                            let mut reset_line = serde_json::to_string(&reset_req).unwrap_or_default();
                            reset_line.push('\n');
                            if stdin.write_all(reset_line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        }

        for (_, tx) in pending.drain() {
            let _ = tx.send(Err(RpcErr::new(
                "target_offline",
                format!("Remote peer '{}' disconnected", local_alias),
            )));
        }
        drain_queued_peer_requests(
            &mut req_rx,
            "target_offline",
            &format!("Remote peer '{}' disconnected", local_alias),
        );
        let _ = child.kill().await;
        let _ = child.wait().await;
        let stderr_msg = collect_stderr_snippet(stderr_task).await;
        update_peer_status(
            &hub,
            PeerStatusInfo {
                core_id: core_id.clone(),
                name: local_alias.clone(),
                target: target.clone(),
                via,
                state: "reconnecting".into(),
                daemon_version: None,
                protocol_version: None,
                protocol_mismatch: false,
                error_code: None,
                message: if stderr_msg.is_empty() {
                    None
                } else {
                    Some(stderr_msg)
                },
                head_seq: last_seq,
            },
        )
        .await;
        if wait_retry_or_stop(
            Duration::from_millis(backoff_ms),
            &retry_notify,
            &mut stop_rx,
        )
        .await
        {
            break;
        }
        backoff_ms = (backoff_ms * 2).min(30_000);
    }
}

async fn update_peer_status(hub: &Hub, status: PeerStatusInfo) {
    hub.peer_statuses
        .write()
        .await
        .insert(status.core_id.clone(), status.clone());
    let _ = hub.events.send(DomainEvent::PeerStatusChanged(status));
}

#[cfg(test)]
impl Hub {
    pub(crate) fn new_for_test(
        paths: DaemonPaths,
        store: Arc<Store>,
        core_client: Arc<CoreClient>,
        git_pr: Arc<GitPrWorker>,
        events: EventBus,
    ) -> Self {
        let (shutdown_tx, _) = watch::channel(false);
        Self {
            paths,
            store,
            core_client,
            git_pr,
            events,
            local_core_id: RwLock::new("core-local".into()),
            cid_holder: Arc::new(std::sync::RwLock::new("core-local".into())),
            scheduler_notify: Arc::new(Notify::new()),
            peer_conns: Mutex::new(BTreeMap::new()),
            peer_statuses: RwLock::new(BTreeMap::new()),
            remote_snapshots: RwLock::new(BTreeMap::new()),
            alias_to_core: RwLock::new(BTreeMap::new()),
            core_to_alias: RwLock::new(BTreeMap::new()),
            last_cleanup: RwLock::new(json!({ "running": false })),
            next_fwd_id: AtomicU64::new(1),
            shutdown_tx,
            managed_by_app: AtomicBool::new(false),
            active_app_clients: AtomicUsize::new(0),
            saw_app_client: AtomicBool::new(false),
            app_client_notify: Arc::new(Notify::new()),
        }
    }
}

fn is_safe_ssh_target(t: &str) -> bool {
    let s = t.trim();
    !s.is_empty() && !s.starts_with('-') && !s.chars().any(|c| c.is_whitespace() || c.is_control())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn test_build_remote_connect_script_not_installed() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().expect("tempdir");
        let script = build_remote_connect_script(None);
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&script)
            .env_clear()
            .env("HOME", tmp.path())
            .env("USER", "nobody_herdr_test")
            .env("PATH", "/usr/bin:/bin")
            .output()
            .expect("spawn sh");
        assert_eq!(out.status.code(), Some(127));
        let stdout = String::from_utf8_lossy(&out.stdout);
        let v: Value = serde_json::from_str(stdout.trim()).expect("json output");
        assert_eq!(v.get("type").and_then(|x| x.as_str()), Some("peer_welcome"));
        assert_eq!(v.get("ok").and_then(|x| x.as_bool()), Some(false));
        assert_eq!(
            v.pointer("/error/code").and_then(|x| x.as_str()),
            Some("not_installed")
        );

        let bin_dir = tmp.path().join(".local").join("bin");
        fs::create_dir_all(&bin_dir).expect("mkdir bin");
        let fake_bin = bin_dir.join("herdr-keepd");
        fs::write(&fake_bin, "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\n").expect("write fake bin");
        fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o755)).expect("chmod");
        let script_sess = build_remote_connect_script(Some("work"));
        assert!(script_sess.contains("$HOME/.local/libexec/herdr-keepd"));
        assert!(script_sess.contains("${USER:-$(id -un 2>/dev/null)}"));
        assert!(script_sess.contains("/run/current-system/sw/bin"));
        let ok_out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&script_sess)
            .env_clear()
            .env("HOME", tmp.path())
            .env("USER", "nobody_herdr_test")
            .env("PATH", "/usr/bin:/bin")
            .output()
            .expect("spawn sh with fake bin");
        assert!(ok_out.status.success());
        assert_eq!(
            String::from_utf8_lossy(&ok_out.stdout).trim(),
            "ARGS:connect --session work"
        );

        // Stable libexec path takes precedence cleanly when installed
        let libexec_dir = tmp
            .path()
            .join(".local")
            .join("libexec")
            .join("herdr-keepd");
        fs::create_dir_all(&libexec_dir).expect("mkdir libexec");
        let fake_libexec_bin = libexec_dir.join("herdr-keepd");
        fs::write(
            &fake_libexec_bin,
            "#!/bin/sh\nprintf 'LIBEXEC:%s\\n' \"$*\"\n",
        )
        .expect("write fake libexec bin");
        fs::set_permissions(&fake_libexec_bin, fs::Permissions::from_mode(0o755))
            .expect("chmod libexec");
        let libexec_out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&script_sess)
            .env_clear()
            .env("HOME", tmp.path())
            .env("USER", "nobody_herdr_test")
            .env("PATH", "/usr/bin:/bin")
            .output()
            .expect("spawn sh with libexec bin");
        assert!(libexec_out.status.success());
        assert_eq!(
            String::from_utf8_lossy(&libexec_out.stdout).trim(),
            "LIBEXEC:connect --session work"
        );
    }

    #[test]
    fn test_apply_remote_patch_to_snapshot() {
        let mut snap = MachineStateSnapshot {
            core_id: "remote-1".into(),
            machine: Some("devbox".into()),
            head_seq: 1,
            projects: BTreeMap::new(),
            threads: BTreeMap::new(),
            settings: json!({}),
            settings_overrides: Map::new(),
            git_cache: BTreeMap::new(),
            pr_cache: BTreeMap::new(),
            machines: Vec::new(),
            cleanup: json!({}),
            deleted_tabs: Vec::new(),
            deleted_projects: Vec::new(),
        };

        let proj_payload = json!({
            "key": "local::/srv/repo",
            "folder": "/srv/repo",
            "name": "repo",
            "createdAt": 10,
            "updatedAt": 10
        });
        apply_remote_patch_to_snapshot(
            &mut snap,
            2,
            "upsert_project",
            "local::/srv/repo",
            &proj_payload,
            "devbox",
        );
        assert_eq!(snap.head_seq, 2);
        assert_eq!(
            snap.projects["local::/srv/repo"].machine.as_deref(),
            Some("devbox")
        );

        let thread_payload = json!({
            "id": "tb-9",
            "spaceId": "sp-1",
            "title": "Fix bug",
            "createdAt": 20,
            "updatedAt": 20,
            "lastActivityAt": 20,
            "snapshot": {
                "tabId": "tb-9",
                "agent": "codex",
                "cwd": "/srv/repo",
                "title": "Fix bug",
                "capturedAt": 20
            }
        });
        apply_remote_patch_to_snapshot(
            &mut snap,
            3,
            "upsert_thread",
            "tb-9",
            &thread_payload,
            "devbox",
        );
        assert_eq!(snap.head_seq, 3);
        assert_eq!(
            snap.threads["tb-9"]
                .snapshot
                .as_ref()
                .and_then(|s| s.machine.as_deref()),
            Some("devbox")
        );

        let git_payload = json!({
            "cwd": "/srv/repo",
            "checkedAt": 30,
            "isGit": true,
            "root": "/srv/repo",
            "branch": "main",
            "isWorktree": false,
            "dirty": true,
            "aheadCount": 1
        });
        apply_remote_patch_to_snapshot(
            &mut snap,
            4,
            "upsert_git_cache",
            "local::/srv/repo",
            &git_payload,
            "devbox",
        );
        assert!(snap.git_cache["local::/srv/repo"].dirty);
        assert_eq!(
            snap.git_cache["local::/srv/repo"].machine.as_deref(),
            Some("devbox")
        );

        let pr_payload = json!({
            "root": "/srv/repo",
            "branch": "feat/x",
            "checkedAt": 40,
            "none": false,
            "number": 42,
            "title": "Feat X",
            "state": "OPEN"
        });
        apply_remote_patch_to_snapshot(
            &mut snap,
            5,
            "upsert_pr_cache",
            "local::/srv/repo::feat/x",
            &pr_payload,
            "devbox",
        );
        assert_eq!(snap.pr_cache["local::/srv/repo::feat/x"].number, Some(42));
        assert_eq!(
            snap.pr_cache["local::/srv/repo::feat/x"].machine.as_deref(),
            Some("devbox")
        );

        apply_remote_patch_to_snapshot(
            &mut snap,
            6,
            "update_settings",
            "settings",
            &json!({ "prPollSeconds": 30, "__settingsOverrides": { "prPollSeconds": 30 } }),
            "devbox",
        );
        assert_eq!(snap.settings["prPollSeconds"], json!(30));
        assert!(snap.settings.get("__settingsOverrides").is_none());
        assert_eq!(
            snap.settings_overrides.get("prPollSeconds"),
            Some(&json!(30))
        );

        // Regression test: older seq never lowers head_seq
        apply_remote_patch_to_snapshot(&mut snap, 2, "delete_thread", "tb-9", &json!({}), "devbox");
        assert!(!snap.threads.contains_key("tb-9"));
        assert!(snap.deleted_tabs.contains(&"tb-9".to_string()));
        assert_eq!(snap.head_seq, 6);

        apply_remote_patch_to_snapshot(
            &mut snap,
            7,
            "remove_project",
            "local::/srv/repo",
            &json!({ "key": "local::/srv/repo" }),
            "devbox",
        );
        assert!(snap.projects.is_empty());
        assert!(snap
            .deleted_projects
            .contains(&"local::/srv/repo".to_string()));
        assert_eq!(snap.head_seq, 7);

        apply_remote_patch_to_snapshot(
            &mut snap,
            8,
            "upsert_project",
            "local::/srv/repo",
            &proj_payload,
            "devbox",
        );
        assert!(snap.deleted_projects.is_empty());
        assert_eq!(snap.head_seq, 8);
    }

    #[test]
    fn target_spec_all_is_not_explicit_remote() {
        let t_all = TargetSpec {
            target_core: Some("all".into()),
            machine: Some("all".into()),
        };
        assert_eq!(t_all.resolve("core-local"), ResolvedTarget::Local);
        let t_remote = TargetSpec {
            target_core: None,
            machine: Some("devbox".into()),
        };
        assert_eq!(
            t_remote.resolve("core-local"),
            ResolvedTarget::RemoteMachine("devbox".into())
        );
    }

    #[tokio::test]
    async fn test_thread_settle_tracks_blocked_status_and_clears_unread() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab, CoreTerminal};

        let store = Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let mut terms = BTreeMap::new();
        terms.insert(
            "term-1".into(),
            CoreTerminal {
                address: "term-1".into(),
                status: "pending_approval".into(),
                term_state: "live".into(),
                turn: 7,
                agent: "claude".into(),
                ..Default::default()
            },
        );
        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-local".into()),
                connected: true,
                terminals: terms,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "demo".into(),
                    tabs: vec![CoreTab {
                        id: "tb-blk".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                panes: vec![CorePane {
                    pane: "p1".into(),
                    tab: "tb-blk".into(),
                    space: "sp1".into(),
                    terminal: Some("term-1".into()),
                    status: "pending_approval".into(),
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;

        let now = now_ms();
        store
            .upsert_thread(&ThreadRecord {
                id: "tb-blk".into(),
                space_id: "sp1".into(),
                title: "Blocked Thread".into(),
                title_source: "manual".into(),
                _last_seen_tab_name: String::new(),
                jsonl_title: String::new(),
                jsonl_title_checked_at: 0,
                session_discovery_checked_at: 0,
                created_at: now - 1000,
                updated_at: now - 1000,
                last_activity_at: now - 1000,
                last_status: "idle".into(),
                working_since: None,
                working_left_at: None,
                settled: false,
                settled_at: None,
                settled_reason: None,
                settled_while_working: false,
                snoozed_until: None,
                snoozed_at: None,
                woke_from_snooze: false,
                pinned_at: None,
                archived_at: None,
                seen_turn: 2,
                last_turn: 4,
                unread: true,
                unloaded: false,
                unloaded_at: None,
                dormant_pane_synced: true,
                pending_close_panes: vec![],
                snapshot: None,
                ..Default::default()
            })
            .expect("seed tb-blk");

        let (shutdown_tx, _) = watch::channel(false);
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-local".into()),
        );
        let tmp = tempfile::tempdir().expect("tempdir");
        let mut paths = DaemonPaths::resolve(Some("test"), Some(0));
        paths.app_home = tmp.path().to_path_buf();
        let hub = Arc::new(Hub {
            paths,
            store: Arc::clone(&store),
            core_client,
            git_pr,
            events,
            local_core_id: RwLock::new("core-local".into()),
            cid_holder: Arc::new(std::sync::RwLock::new("core-local".into())),
            scheduler_notify: Arc::new(Notify::new()),
            peer_conns: Mutex::new(BTreeMap::new()),
            peer_statuses: RwLock::new(BTreeMap::new()),
            remote_snapshots: RwLock::new(BTreeMap::new()),
            alias_to_core: RwLock::new(BTreeMap::new()),
            core_to_alias: RwLock::new(BTreeMap::new()),
            last_cleanup: RwLock::new(json!({ "running": false })),
            next_fwd_id: AtomicU64::new(1),
            shutdown_tx,
            managed_by_app: AtomicBool::new(false),
            active_app_clients: AtomicUsize::new(0),
            saw_app_client: AtomicBool::new(false),
            app_client_notify: Arc::new(Notify::new()),
        });
        let codec = codec_for(1).expect("codec v1");
        let res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadSettle {
                    target: TargetSpec::default(),
                    tab_id: "tb-blk".into(),
                    settled: true,
                    reason: Some("manual".into()),
                },
            )
            .await
            .expect("thread.settle ok");

        let stored = store.get_thread("tb-blk").unwrap().unwrap();
        assert!(stored.settled);
        assert!(stored.settled_while_working);
        assert_eq!(stored.last_status, "pending_approval");
        assert_eq!(stored.last_turn, 7);
        assert_eq!(stored.seen_turn, 7);
        assert!(!stored.unread);
        assert_eq!(res["thread"]["settledWhileWorking"], json!(true));
        assert_eq!(res["thread"]["unread"], json!(false));
    }

    #[tokio::test]
    async fn test_thread_mark_seen_preserves_timestamps_and_noops_when_seen() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let created_ts = 1_700_000_000_000i64;
        let orig_updated = 1_700_000_050_000i64;
        let orig_activity = 1_700_000_040_000i64;
        store
            .upsert_thread(&ThreadRecord {
                id: "tb-seen".into(),
                space_id: "sp-1".into(),
                title: "Seen Thread".into(),
                title_source: "manual".into(),
                _last_seen_tab_name: String::new(),
                jsonl_title: String::new(),
                jsonl_title_checked_at: 0,
                session_discovery_checked_at: 0,
                created_at: created_ts,
                updated_at: orig_updated,
                last_activity_at: orig_activity,
                last_status: "idle".into(),
                working_since: None,
                working_left_at: None,
                settled: false,
                settled_at: None,
                settled_reason: None,
                settled_while_working: false,
                snoozed_until: None,
                snoozed_at: None,
                woke_from_snooze: false,
                pinned_at: None,
                archived_at: None,
                seen_turn: 2,
                last_turn: 5,
                unread: true,
                unloaded: false,
                unloaded_at: None,
                dormant_pane_synced: true,
                pending_close_panes: vec![],
                snapshot: None,
                ..Default::default()
            })
            .expect("seed tb-seen");

        let (shutdown_tx, _) = watch::channel(false);
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-local".into()),
        );
        let tmp = tempfile::tempdir().expect("tempdir");
        let mut paths = DaemonPaths::resolve(Some("test"), Some(0));
        paths.app_home = tmp.path().to_path_buf();
        let hub = Arc::new(Hub {
            paths,
            store: Arc::clone(&store),
            core_client,
            git_pr,
            events,
            local_core_id: RwLock::new("core-local".into()),
            cid_holder: Arc::new(std::sync::RwLock::new("core-local".into())),
            scheduler_notify: Arc::new(Notify::new()),
            peer_conns: Mutex::new(BTreeMap::new()),
            peer_statuses: RwLock::new(BTreeMap::new()),
            remote_snapshots: RwLock::new(BTreeMap::new()),
            alias_to_core: RwLock::new(BTreeMap::new()),
            core_to_alias: RwLock::new(BTreeMap::new()),
            last_cleanup: RwLock::new(json!({ "running": false })),
            next_fwd_id: AtomicU64::new(1),
            shutdown_tx,
            managed_by_app: AtomicBool::new(false),
            active_app_clients: AtomicUsize::new(0),
            saw_app_client: AtomicBool::new(false),
            app_client_notify: Arc::new(Notify::new()),
        });
        let codec = codec_for(1).expect("codec v1");
        let seq_before = store.head_seq().unwrap();

        // First mark_seen clears unread and advances seen_turn without bumping updated_at/last_activity_at
        let res1 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadMarkSeen {
                    target: TargetSpec::default(),
                    tab_id: "tb-seen".into(),
                    seen_turn: 3,
                },
            )
            .await
            .expect("first mark_seen ok");
        let seq_after_first = store.head_seq().unwrap();
        assert!(seq_after_first > seq_before);
        let stored1 = store.get_thread("tb-seen").unwrap().unwrap();
        assert!(!stored1.unread);
        assert_eq!(stored1.seen_turn, 5);
        assert_eq!(stored1.updated_at, orig_updated);
        assert_eq!(stored1.last_activity_at, orig_activity);
        assert_eq!(res1["thread"]["updatedAt"], json!(orig_updated));

        // Second mark_seen when already read is a strict no-op (no event emitted, timestamps untouched)
        let res2 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadMarkSeen {
                    target: TargetSpec::default(),
                    tab_id: "tb-seen".into(),
                    seen_turn: 5,
                },
            )
            .await
            .expect("second mark_seen ok");
        assert_eq!(store.head_seq().unwrap(), seq_after_first);
        assert_eq!(res2["seq"], json!(seq_after_first));
        let stored2 = store.get_thread("tb-seen").unwrap().unwrap();
        assert_eq!(stored2.updated_at, orig_updated);
        assert_eq!(stored2.last_activity_at, orig_activity);

        // No-op dismiss_woke and mark_seen on an untracked tab_id must NOT create a synthetic row
        let _ = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadDismissWoke {
                    target: TargetSpec::default(),
                    tab_id: "tb-untracked".into(),
                },
            )
            .await
            .expect("dismiss_woke untracked ok");
        let _ = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadMarkSeen {
                    target: TargetSpec::default(),
                    tab_id: "tb-untracked".into(),
                    seen_turn: 0,
                },
            )
            .await
            .expect("mark_seen 0 untracked ok");
        assert!(store.get_thread("tb-untracked").unwrap().is_none());
        assert_eq!(store.head_seq().unwrap(), seq_after_first);
    }

    fn make_test_hub(
        store: Arc<Store>,
        core_client: Arc<CoreClient>,
        events: EventBus,
        app_home: &std::path::Path,
    ) -> Arc<Hub> {
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-local".into()),
        );
        let mut paths = DaemonPaths::resolve(Some("test"), Some(0));
        paths.app_home = app_home.to_path_buf();
        Arc::new(Hub::new_for_test(paths, store, core_client, git_pr, events))
    }

    #[tokio::test]
    async fn test_thread_delete_and_project_remove_record_tombstones_forcefully() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec = codec_for(1).expect("codec v1");

        // Deleting an unpersisted thread still persists tombstone via force_tombstone=true
        let del_res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadDelete {
                    target: TargetSpec::default(),
                    tab_id: "tb-orphan".into(),
                },
            )
            .await
            .expect("delete orphan ok");
        assert_eq!(del_res["deleted"], json!(true));
        assert!(store.list_deleted_tabs().unwrap().contains("tb-orphan"));

        // ProjectUpsert -> ProjectRemove -> deleted_projects tombstone -> explicit ProjectUpsert clears
        let repo_dir = tmp.path().join("my-proj");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let up1 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectUpsert {
                    target: TargetSpec::default(),
                    folder: repo_dir.to_string_lossy().to_string(),
                    name: Some("MyProj".into()),
                    custom_name: Some(true),
                    color: None,
                    custom_color: None,
                    allow_home_git: false,
                },
            )
            .await
            .expect("project.upsert ok");
        let pkey = up1["project"]["key"].as_str().unwrap().to_string();

        let rem = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectRemove {
                    target: TargetSpec::default(),
                    key: pkey.clone(),
                },
            )
            .await
            .expect("project.remove ok");
        assert_eq!(rem["removed"], json!(true));
        assert!(store.list_deleted_projects().unwrap().contains(&pkey));

        // Explicit ProjectUpsert (CreateForce) restores and clears tombstone
        let _ = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectUpsert {
                    target: TargetSpec::default(),
                    folder: repo_dir.to_string_lossy().to_string(),
                    name: Some("MyProj".into()),
                    custom_name: Some(true),
                    color: None,
                    custom_color: None,
                    allow_home_git: false,
                },
            )
            .await
            .expect("re-upsert ok");
        assert!(!store.list_deleted_projects().unwrap().contains(&pkey));
    }

    #[tokio::test]
    async fn test_thread_archive_rejects_busy_and_resume_unarchives_dormant() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab, CoreTerminal};

        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let mut terms = BTreeMap::new();
        terms.insert(
            "t-busy".into(),
            CoreTerminal {
                address: "t-busy".into(),
                status: "working".into(),
                term_state: "live".into(),
                turn: 1,
                agent: "claude".into(),
                ..Default::default()
            },
        );
        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-local".into()),
                connected: true,
                terminals: terms,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: "/tmp/repo".into(),
                    tabs: vec![CoreTab {
                        id: "tb-arch".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                panes: vec![CorePane {
                    pane: "p1".into(),
                    tab: "tb-arch".into(),
                    space: "sp1".into(),
                    terminal: Some("t-busy".into()),
                    status: "working".into(),
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;

        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = make_test_hub(
            Arc::clone(&store),
            Arc::clone(&core_client),
            events,
            tmp.path(),
        );
        let codec = codec_for(1).expect("codec v1");

        let err = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb-arch".into(),
                    archived: true,
                },
            )
            .await
            .expect_err("busy thread archive must fail");
        assert_eq!(err.code, "thread_busy");

        // Switch live status to completed, clear panes -> archive dormant thread cleanly -> resume unarchives
        let mut terms2 = BTreeMap::new();
        terms2.insert(
            "t-busy".into(),
            CoreTerminal {
                address: "t-busy".into(),
                status: "completed".into(),
                term_state: "live".into(),
                turn: 1,
                agent: "claude".into(),
                ..Default::default()
            },
        );
        core_client
            .set_snapshot_for_test(CoreSnapshot {
                core_id: Some("core-local".into()),
                connected: true,
                terminals: terms2,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: "/tmp/repo".into(),
                    tabs: vec![CoreTab {
                        id: "tb-arch".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                panes: vec![CorePane {
                    pane: "p1".into(),
                    tab: "tb-arch".into(),
                    space: "sp1".into(),
                    terminal: Some("t-busy".into()),
                    status: "completed".into(),
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;
        // Mark archived (AutoUnload won't kill without live socket, so also seed secondary pane + dormant directly via store transition or check archived state)
        let _ = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb-arch".into(),
                    archived: true,
                },
            )
            .await
            .expect("completed thread archives");
        assert!(store
            .get_thread("tb-arch")
            .unwrap()
            .unwrap()
            .archived_at
            .is_some());

        let resumed = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ThreadResume {
                    target: TargetSpec::default(),
                    tab_id: "tb-arch".into(),
                    fallback_snapshot: Some(json!({
                        "agent": "codex",
                        "cwd": "/tmp/repo",
                        "secondaryPanes": [{ "agent": "shell", "cwd": "/tmp/repo" }]
                    })),
                },
            )
            .await
            .expect("resume unarchives");
        assert!(resumed["thread"]["archivedAt"].is_null());
        assert_eq!(resumed["thread"]["unloaded"], json!(false));
        assert_eq!(resumed["secondary_commands"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn safe_ssh_target_blocks_flag_injection() {
        assert!(is_safe_ssh_target("mbp"));
        assert!(is_safe_ssh_target("user@gpu-box.tailnet.ts.net"));
        assert!(!is_safe_ssh_target(""));
        assert!(!is_safe_ssh_target("-oProxyCommand=id"));
        assert!(!is_safe_ssh_target(" -oProxyCommand=id"));
        assert!(!is_safe_ssh_target("host extra"));
    }

    #[tokio::test]
    async fn state_snapshot_all_and_local_and_resolve_target_core_all_fallback() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(16);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = make_test_hub(store, core_client, events, tmp.path());
        let codec = codec_for(1).expect("codec v1");

        // target_core="all" + machine="missing-remote" must resolve the machine alias, not return Some("all")
        let err = hub
            .resolve_target_core(&TargetSpec {
                target_core: Some("all".into()),
                machine: Some("missing-remote".into()),
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, "target_offline");
        assert!(err.message.contains("missing-remote"));

        let rpc_to_json = |r: RpcResult| -> Value {
            match r {
                RpcResult::Json(v) => v,
                RpcResult::Raw(raw) => serde_json::from_str(raw.get()).expect("valid json"),
            }
        };

        // machine="all" returns AllSnapshotsResp (machines + peers)
        let all_res = rpc_to_json(
            hub.execute_local(
                codec.as_ref(),
                DomainRequest::StateSnapshot {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some("all".into()),
                    },
                },
            )
            .await
            .expect("machine=all ok"),
        );
        assert!(all_res.get("machines").is_some());
        assert!(all_res.get("peers").is_some());
        assert!(all_res.get("snapshot").is_none());

        // machine="local" returns SingleSnapshotResp (snapshot only)
        let local_res = rpc_to_json(
            hub.execute_local(
                codec.as_ref(),
                DomainRequest::StateSnapshot {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some("local".into()),
                    },
                },
            )
            .await
            .expect("machine=local ok"),
        );
        assert!(local_res.get("snapshot").is_some());
        assert!(local_res.get("machines").is_none());
    }
}
