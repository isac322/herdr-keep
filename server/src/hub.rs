use crate::config::DaemonPaths;
use crate::coordinator::{LiveForest, SessionCoordinator};
use crate::core_client::{CoreClient, CorePane, CoreSnapshot, CoreTab, CoreUpdate};
use crate::domain::DomainError;
use crate::domain::doc_canonical::{PaneRemoval, remove_terminal_from_tab};
use crate::domain::path::canonical_worktree_key;
use crate::domain::project::{
    ProjectUpsertSpec, apply_project_rename, apply_project_set_color, apply_project_set_icon,
    apply_project_upsert, canonical_project_identity,
};
use crate::domain::session::{
    DORMANT_PREVIEW_LINE_CAP, SessionAggregate, SessionEffect, SessionEvent, TransitionCtx,
    preview_tail, sanitize_preview_lines, validate_compound_resume_flags,
};
use crate::domain::settings::{
    FLEET_SYNCED_KEYS, FleetSettingEntry, PROJECT_OVERRIDE_MAP_KEYS, fleet_entries_for_wire,
    main_repo_root_from_common_dir, normalized_global_cleanup_rule, resolve_project_cleanup_rule,
    validate_fleet_setting_entry, validate_fleet_settings_patch, validate_settings_patch,
};
use crate::domain::terminal_tree::{
    LiveTerminalForest, detached_child_in_snapshot, has_live_descendants_in_snapshot,
};
use crate::protocol::domain::{
    AgentRuntimeInfo, DomainEvent, DomainRequest, EventLogEntry, GitInfoRecord,
    HandoffTransferView, MachineStateSnapshot, PeerStatusInfo, PrInfoRecord, ProjectRecord,
    ResolvedTarget, SchemaRange, SecondaryPaneSnapshot, SessionSnapshot, SessionView, TargetSpec,
};
use crate::protocol::{
    EventBus, RpcResult, WireCodec, codec_for, negotiate_peer, server_schema_range,
};
use crate::store::{
    CachedSyncOutcome, CachedTables, DocRevision, MutationPolicy, SessionEventLogPayload, Store,
    StoreMutationError, now_ms,
};
use crate::tab_locks::{TabLockGuard, TabLockRegistry};
use crate::workers::favicon::{FAVICON_RECHECK_MS, refresh_favicons_blocking};
use crate::workers::fs_api::{
    ListDirsOptions, checkout_mismatch, clone_repo, detect_project_favicon,
    discover_repos_with_settings, git_diff_for_dir_async, git_fetch_prune, list_branches,
    list_dirs_with_options, list_files, prepare_thread_workspace, probe_agents,
    read_cached_favicon_hex, read_file_text, stat_path, validate_cached_favicon_rel_path,
};
use crate::workers::git_pr::GitPrWorker;
use crate::workers::handoff::{HandoffManager, StartParamsInput};
use crate::workers::reconciler::{
    CompoundResumeSpec, DeleteSessionError, ResumeError, TabLiveSummary,
    delete_local_session_locked, evaluate_tab_live, has_shell_pane, is_home_folder,
    is_managed_worktree_folder, is_scratch_folder, normalize_folder, normalize_tab_id,
    restore_closed_tab_dormant_locked, resume_local_session_locked, session_describes_terminal,
    session_views_equal_ignoring_epoch, unload_idle_session_locked, unload_local_session_locked,
};
use crate::workers::scheduler::{
    remove_worktree_guarded, run_storage_cleanup, spawn_background_loop,
    worktree_lock_key_for_folder,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex, Notify, RwLock, broadcast, mpsc, oneshot, watch};
use tokio::time::Duration;
use tracing::Instrument;

const MACHINE_SCOPED_KEYS: &[&str] = &[
    "projectsBaseDir",
    "worktreeBaseDir",
    "scratchBaseDir",
    "worktreeCleanup",
    "projectCleanupOverrides",
    "gitAutoFetchMinutes",
    "projectGitAutoFetchOverrides",
    "sessionHandoff",
    "projectHandoffOverrides",
    "settledThreadCleanupAction",
    "unloadSettledWhenIdle",
    "unloadGraceSeconds",
    "unloadSnoozedWhenIdle",
    "autoResumeOnUnsettle",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "snoozeWakePolicy",
    "childAwaitMode",
];

/// Every resettable per-machine override key, including fleet-shadowing keys (`snoozePresets`,
/// `prPollSeconds`, `workingHysteresisMs`), excluding sidebar `projectOrder`.
const MACHINE_AND_FLEET_RESET_KEYS: &[&str] = &[
    "projectsBaseDir",
    "worktreeBaseDir",
    "scratchBaseDir",
    "worktreeCleanup",
    "projectCleanupOverrides",
    "gitAutoFetchMinutes",
    "projectGitAutoFetchOverrides",
    "sessionHandoff",
    "projectHandoffOverrides",
    "settledThreadCleanupAction",
    "unloadSettledWhenIdle",
    "unloadGraceSeconds",
    "unloadSnoozedWhenIdle",
    "autoResumeOnUnsettle",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "snoozePresets",
    "snoozeWakePolicy",
    "childAwaitMode",
    "prPollSeconds",
    "workingHysteresisMs",
];

#[derive(Serialize)]
struct LocalSnapshotBorrowed<'a> {
    core_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine: Option<&'a str>,
    head_seq: i64,
    projects: &'a BTreeMap<String, ProjectRecord>,
    sessions: &'a BTreeMap<String, SessionView>,
    settings: &'a Value,
    settings_overrides: &'a Map<String, Value>,
    fleet_settings: &'a Map<String, Value>,
    git_cache: &'a BTreeMap<String, GitInfoRecord>,
    pr_cache: &'a BTreeMap<String, PrInfoRecord>,
    machines: &'a [Value],
    cleanup: &'a Value,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    deleted_tabs: &'a [String],
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    deleted_projects: &'a [String],
    #[serde(skip_serializing_if = "<[HandoffTransferView]>::is_empty")]
    active_handoffs: &'a [HandoffTransferView],
}

#[derive(Serialize)]
#[serde(untagged)]
enum MachineEntry<'a> {
    Local(LocalSnapshotBorrowed<'a>),
    Remote(Box<Cow<'a, MachineStateSnapshot>>),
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

fn children_unreadable() -> RpcErr {
    RpcErr::new(
        "core_disconnected",
        "Could not check which sub-agents are running. Try again.",
    )
}

struct LiveRead {
    core: Arc<CoreSnapshot>,
    tables: Arc<CachedTables>,
    sessions: BTreeMap<String, SessionView>,
}

#[derive(Serialize)]
struct SyncDeltaResp<'a> {
    mode: &'static str,
    core_id: &'a str,
    head_seq: i64,
    events: &'a [EventLogEntry],
    machines: &'a [Value],
    sessions: BTreeMap<String, SessionView>,
    /// Handoffs have no `seq`: like `sessions`, this replaces what the reader held.
    active_handoffs: Vec<HandoffTransferView>,
}

#[derive(Serialize)]
struct SyncSnapshotResp<'a> {
    mode: &'static str,
    core_id: &'a str,
    head_seq: i64,
    snapshot: LocalSnapshotBorrowed<'a>,
}

/// Filters snapshot `git_cache` and `pr_cache` to entries relevant to live/active state.
/// Removes leaked non-git stale paths and closed/merged PRs unrelated to active session branches.
fn project_snapshot_caches(
    projects: &BTreeMap<String, ProjectRecord>,
    sessions: &BTreeMap<String, SessionView>,
    git_cache: &BTreeMap<String, GitInfoRecord>,
    pr_cache: &BTreeMap<String, PrInfoRecord>,
) -> (
    BTreeMap<String, GitInfoRecord>,
    BTreeMap<String, PrInfoRecord>,
) {
    let mut active_folders: HashSet<String> = HashSet::new();
    let mut active_root_branches: HashSet<(String, String)> = HashSet::new();
    let mut active_branches: HashSet<String> = HashSet::new();

    for proj in projects.values() {
        if proj.archived_at.is_none() && proj.machine.is_none() {
            let norm = normalize_folder(&proj.folder);
            if !norm.is_empty() {
                active_folders.insert(norm);
            }
        }
    }

    for sess in sessions.values() {
        if sess.archived_at.is_some() || sess.shelf == "archived" {
            continue;
        }
        if let Some(snap) = sess.snapshot.as_ref() {
            let cwd_norm = normalize_folder(&snap.cwd);
            if !cwd_norm.is_empty() {
                active_folders.insert(cwd_norm.clone());
            }
            if let Some(branch) = snap
                .branch
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
            {
                active_branches.insert(branch.to_string());
                if !cwd_norm.is_empty() {
                    active_root_branches.insert((cwd_norm.clone(), branch.to_string()));
                }
                if let Some(gi) = git_cache
                    .get(&format!("local::{cwd_norm}"))
                    .or_else(|| git_cache.get(&cwd_norm))
                    .or_else(|| git_cache.get(&snap.cwd))
                {
                    let root_norm = normalize_folder(&gi.root);
                    if !root_norm.is_empty() {
                        active_root_branches.insert((root_norm, branch.to_string()));
                    }
                }
            }
        }
        if let Some(tracked) = sess.tracked_prs.as_ref() {
            for pr in tracked {
                let branch = pr.branch.trim();
                if !branch.is_empty() {
                    active_branches.insert(branch.to_string());
                }
            }
        }
    }

    let projected_git = git_cache
        .iter()
        .filter(|(_, gi)| {
            if gi.machine.is_some() || gi.is_git {
                return true;
            }
            let cwd_norm = normalize_folder(&gi.cwd);
            let canon_norm = gi
                .canonical_cwd
                .as_deref()
                .map(normalize_folder)
                .unwrap_or_default();
            (!cwd_norm.is_empty() && active_folders.contains(&cwd_norm))
                || (!canon_norm.is_empty() && active_folders.contains(&canon_norm))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    let projected_pr = pr_cache
        .iter()
        .filter(|(_, pr)| {
            if !pr.none
                && pr
                    .state
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("OPEN"))
            {
                return true;
            }
            let branch = pr.branch.trim();
            if branch.is_empty() {
                return false;
            }
            let root_norm = normalize_folder(&pr.root);
            active_root_branches.contains(&(root_norm, branch.to_string()))
                || active_branches.contains(branch)
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    (projected_git, projected_pr)
}

fn encode_direct_result<T: Serialize>(_codec: &dyn WireCodec, payload: &T) -> RpcResult {
    if let Ok(raw) = serde_json::value::to_raw_value(payload) {
        return RpcResult::Raw(raw);
    }
    RpcResult::Json(serde_json::to_value(payload).unwrap_or(Value::Null))
}

#[derive(Debug, Clone, Default)]
#[allow(dead_code)]
pub struct ConnContext {
    pub conn_id: u64,
    pub client_kind: String,
    pub is_peer: bool,
    pub is_local_socket: bool,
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

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new("invalid_params", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    pub fn internal_error(message: impl Into<String>) -> Self {
        Self::new("internal_error", message)
    }

    fn peer_not_sent(message: impl Into<String>) -> Self {
        Self {
            details: Some(json!({ "not_sent": true })),
            ..Self::new("target_offline", message)
        }
    }
}

type PeerRpcReply = oneshot::Sender<Result<Value, RpcErr>>;

struct PeerRpcRequest {
    id: String,
    req: DomainRequest,
    reply: PeerRpcReply,
    delivery: Arc<PeerDelivery>,
}

const PEER_QUEUED: u8 = 0;
const PEER_HANDED_OFF: u8 = 1;
const PEER_WITHDRAWN: u8 = 2;

struct PeerDelivery {
    deadline: tokio::time::Instant,
    phase: AtomicU8,
}

impl PeerDelivery {
    fn try_handoff(&self) -> bool {
        tokio::time::Instant::now() < self.deadline
            && self
                .phase
                .compare_exchange(
                    PEER_QUEUED,
                    PEER_HANDED_OFF,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                )
                .is_ok()
    }

    fn withdraw(&self) -> bool {
        self.phase.swap(PEER_WITHDRAWN, Ordering::Relaxed) == PEER_HANDED_OFF
    }
}

struct WithdrawPeerRequest<'a>(&'a PeerDelivery);

impl Drop for WithdrawPeerRequest<'_> {
    fn drop(&mut self) {
        self.0.withdraw();
    }
}

#[derive(Clone, Default)]
struct PeerStateEntry {
    status: Option<PeerStatusInfo>,
    snapshot: Option<Arc<MachineStateSnapshot>>,
    generation: u64,
    /// Highest seq of a write this hub relayed an ACK for. It can run ahead of the worker's event
    /// cursor and outlives worker replacement, so a store restored below it is a new history.
    acked_seq: i64,
}

/// The worker and sequence history a forwarded write was handed to.
struct AckOrigin {
    generation: u64,
    /// `None` while that worker has not installed its first snapshot yet.
    history: Option<String>,
}

impl PeerStateEntry {
    fn history(&self) -> Option<&str> {
        self.snapshot.as_ref().and_then(|s| s.history.as_deref())
    }

    /// The origin of a write handed to the worker of `generation` (the sender actually used).
    /// The cached history counts only if it is that worker's; otherwise the write belongs to the
    /// history that worker installs, or to a replaced worker that `record_ack` rejects.
    fn origin_for(&self, generation: u64) -> AckOrigin {
        AckOrigin {
            generation,
            history: (self.generation == generation)
                .then(|| self.history().map(str::to_owned))
                .flatten(),
        }
    }

    /// Raises the ACK floor for a reply from the worker and history the write was sent to, and
    /// returns whether it did. A write sent before the worker's first snapshot belongs to the
    /// history that snapshot installs. A reply from a replaced worker, or from a history a newer
    /// read replaced, executed on a store that is gone, so it is not recorded.
    fn record_ack(&mut self, sent: &AckOrigin, seq: i64) -> bool {
        let same_history = sent.history.is_none() || sent.history.as_deref() == self.history();
        if self.generation != sent.generation || !same_history {
            return false;
        }
        self.acked_seq = self.acked_seq.max(seq);
        true
    }
}

struct PeerConnection {
    #[allow(dead_code)]
    core_id: String,
    local_alias: String,
    target: String,
    via: bool,
    session: Option<String>,
    generation: u64,
    req_tx: mpsc::Sender<PeerRpcRequest>,
    stop_tx: watch::Sender<bool>,
    retry_notify: Arc<Notify>,
}

/// How often `Stop & settle` looks in Core for the children it stopped, and how long it waits in between.
const STOP_CHILDREN_CHECKS: u32 = 5;
/// Together with the terminal read before it, stays below the 15 s a client waits for its request.
const STOP_CHILDREN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
const STOP_CHILDREN_CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);

pub struct Hub {
    pub paths: DaemonPaths,
    pub store: Arc<Store>,
    pub core_client: Arc<CoreClient>,
    pub git_pr: Arc<GitPrWorker>,
    pub events: EventBus,
    pub tab_locks: Arc<TabLockRegistry>,
    pub coordinator: SessionCoordinator,
    pub handoff: Arc<HandoffManager>,
    local_core_id: RwLock<String>,
    local_core_id_tx: watch::Sender<String>,
    cid_holder: Arc<std::sync::RwLock<String>>,
    scheduler_notify: Arc<Notify>,
    peer_conns: Mutex<BTreeMap<String, PeerConnection>>,
    peers_state: RwLock<BTreeMap<String, PeerStateEntry>>,
    next_peer_gen: AtomicU64,
    alias_to_core: RwLock<BTreeMap<String, String>>,
    core_to_alias: RwLock<BTreeMap<String, String>>,
    last_cleanup: RwLock<Value>,
    next_fwd_id: AtomicU64,
    shutdown_tx: watch::Sender<bool>,
    managed_by_app: AtomicBool,
    active_app_clients: AtomicUsize,
    saw_app_client: AtomicBool,
    app_client_notify: Arc<Notify>,
    live_forest: Arc<RwLock<LiveTerminalForest>>,
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    pub ui_bridge: Arc<crate::ui_bridge::UiBridgeHub>,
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

        let events = EventBus::new(2048);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let live_forest = Arc::new(RwLock::new(LiveTerminalForest::default()));

        let cid_holder = Arc::new(std::sync::RwLock::new(initial_cid.clone()));
        let cid_holder_git = Arc::clone(&cid_holder);
        let cid_holder_coord = Arc::clone(&cid_holder);
        let scheduler_notify = Arc::new(Notify::new());
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(move || cid_holder_git.read().unwrap().clone()),
        );
        let coordinator = SessionCoordinator::new(
            initial_cid.clone(),
            Arc::clone(&store),
            Arc::clone(&tab_locks),
            Arc::clone(&live_forest),
            Some(events.clone()),
        )
        .with_core_id_resolver(Arc::new(move || cid_holder_coord.read().unwrap().clone()));

        let (local_core_id_tx, _) = watch::channel(initial_cid.clone());

        let hub = Arc::new(Self {
            paths: paths.clone(),
            store: Arc::clone(&store),
            core_client: Arc::clone(&core_client),
            git_pr: Arc::clone(&git_pr),
            events: events.clone(),
            tab_locks: Arc::clone(&tab_locks),
            coordinator: coordinator.clone(),
            handoff: Arc::new(HandoffManager::new()),
            local_core_id: RwLock::new(initial_cid.clone()),
            local_core_id_tx,
            cid_holder: Arc::clone(&cid_holder),
            scheduler_notify: Arc::clone(&scheduler_notify),
            peer_conns: Mutex::new(BTreeMap::new()),
            peers_state: RwLock::new(BTreeMap::new()),
            next_peer_gen: AtomicU64::new(0),
            alias_to_core: RwLock::new(BTreeMap::new()),
            core_to_alias: RwLock::new(BTreeMap::new()),
            last_cleanup: RwLock::new(json!({ "running": false, "lastRun": null })),
            next_fwd_id: AtomicU64::new(1),
            shutdown_tx,
            managed_by_app: AtomicBool::new(false),
            active_app_clients: AtomicUsize::new(0),
            saw_app_client: AtomicBool::new(false),
            app_client_notify: Arc::new(Notify::new()),
            live_forest: Arc::clone(&live_forest),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            ui_bridge: crate::ui_bridge::UiBridgeHub::new(),
        });

        core_client.spawn_listeners(shutdown_rx.clone());

        let hub_bg_cid = Arc::clone(&hub);
        spawn_background_loop(
            coordinator,
            Arc::clone(&core_client),
            git_pr,
            paths.app_home.clone(),
            Arc::clone(&scheduler_notify),
            shutdown_rx.clone(),
        );
        hub.handoff.reconcile_startup(Arc::clone(&hub));

        // Watch CoreUpdates for core_id changes and machine list changes -> SSH peer management & client push
        let hub_peer_mgr = Arc::clone(&hub_bg_cid);
        let mut peer_stop = shutdown_rx;
        tokio::spawn(async move {
            let mut rx = hub_peer_mgr.core_client.subscribe_control_updates();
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
                            | Err(broadcast::error::RecvError::Lagged(_)) => {
                                let cs = hub_peer_mgr.core_client.snapshot().await;
                                if let Some(ref cid) = cs.core_id
                                    && let Ok(resolved) = hub_peer_mgr.store.ensure_local_core_id(Some(cid)) {
                                        *hub_peer_mgr.cid_holder.write().unwrap() = resolved.clone();
                                        *hub_peer_mgr.local_core_id.write().await = resolved.clone();
                                        hub_peer_mgr.local_core_id_tx.send_if_modified(|cur| {
                                            if *cur != resolved {
                                                *cur = resolved.clone();
                                                true
                                            } else {
                                                false
                                            }
                                        });
                                    }
                                hub_peer_mgr.reconcile_peers().await;
                                let cid = hub_peer_mgr.local_core_id().await;
                                let _ = hub_peer_mgr.events.send(DomainEvent::MachinesUpdated {
                                    core_id: cid,
                                    machines: cs.machines.clone(),
                                });
                            }
                            Ok(CoreUpdate::MachinesChanged(machines)) => {
                                hub_peer_mgr.reconcile_peers().await;
                                let cid = hub_peer_mgr.local_core_id().await;
                                let _ = hub_peer_mgr.events.send(DomainEvent::MachinesUpdated {
                                    core_id: cid,
                                    machines,
                                });
                            }
                            Ok(CoreUpdate::Disconnected { reason }) => {
                                let cid = hub_peer_mgr.local_core_id().await;
                                let _ = hub_peer_mgr.events.send(DomainEvent::CoreDisconnected {
                                    core_id: cid,
                                    reason,
                                });
                            }
                            Ok(CoreUpdate::DocWriteStarting) => {
                                let cid = hub_peer_mgr.local_core_id().await;
                                let _ = hub_peer_mgr.events.send(DomainEvent::DocSynced {
                                    core_id: cid,
                                    machine: None,
                                    version: None,
                                });
                            }
                            Ok(CoreUpdate::DocWriteCompleted { version }) => {
                                let cid = hub_peer_mgr.local_core_id().await;
                                let _ = hub_peer_mgr.events.send(DomainEvent::DocSynced {
                                    core_id: cid,
                                    machine: None,
                                    version: Some(version),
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

    pub fn subscribe_local_core_id(&self) -> watch::Receiver<String> {
        self.local_core_id_tx.subscribe()
    }

    #[cfg(test)]
    pub(crate) async fn set_local_core_id_for_test(&self, resolved: String) {
        *self.cid_holder.write().unwrap() = resolved.clone();
        *self.local_core_id.write().await = resolved.clone();
        self.local_core_id_tx.send_if_modified(|cur| {
            if *cur != resolved {
                *cur = resolved.clone();
                true
            } else {
                false
            }
        });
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
                Err(RpcErr::peer_not_sent(format!(
                    "Unknown or disconnected remote machine '{}'",
                    alias
                )))
            }
        }
    }

    pub async fn peer_status(&self, machine: &str) -> Option<PeerStatusInfo> {
        let cid = if let Some(cid) = self.alias_to_core.read().await.get(machine).cloned() {
            cid
        } else {
            machine.to_string()
        };
        let state = self.peers_state.read().await;
        if let Some(st) = state.get(&cid).and_then(|e| e.status.clone()) {
            return Some(st);
        }
        state
            .values()
            .filter_map(|e| e.status.clone())
            .find(|s| s.name == machine || s.core_id == machine)
    }

    #[cfg(test)]
    pub(crate) async fn set_peer_sessions_for_test(
        &self,
        core_id: &str,
        sessions: BTreeMap<String, SessionView>,
    ) {
        let mut peers = self.peers_state.write().await;
        peers.entry(core_id.to_string()).or_default().snapshot =
            Some(Arc::new(MachineStateSnapshot {
                sessions,
                ..Default::default()
            }));
    }

    #[cfg(test)]
    pub(crate) async fn set_peer_state_for_test(&self, core_id: &str, name: &str, state: &str) {
        let mut names = self.alias_to_core.write().await;
        names.retain(|_, id| id != core_id);
        names.insert(name.into(), core_id.into());
        self.core_to_alias
            .write()
            .await
            .insert(core_id.into(), name.into());
        let mut peers = self.peers_state.write().await;
        peers.entry(core_id.to_string()).or_default().status = Some(PeerStatusInfo {
            core_id: core_id.into(),
            name: name.into(),
            state: state.into(),
            ..Default::default()
        });
    }

    /// A connected peer whose requests `peer` answers.
    #[cfg(test)]
    pub(crate) async fn connect_peer_for_test(&self, core_id: &str, name: &str, peer: Arc<Hub>) {
        let (req_tx, mut rx) = mpsc::channel::<PeerRpcRequest>(16);
        let id = core_id.to_string();
        tokio::spawn(async move {
            let codec = codec_for(3).unwrap();
            while let Some(req) = rx.recv().await {
                let out = peer
                    .execute_local_json(codec.as_ref(), id.clone(), req.req)
                    .await;
                let _ = req.reply.send(out);
            }
        });
        self.peer_conns.lock().await.insert(
            core_id.into(),
            PeerConnection {
                core_id: core_id.into(),
                local_alias: name.into(),
                target: name.into(),
                via: false,
                session: None,
                generation: 1,
                req_tx,
                stop_tx: watch::channel(false).0,
                retry_notify: Arc::new(Notify::new()),
            },
        );
        self.set_peer_state_for_test(core_id, name, "connected")
            .await;
    }

    pub(crate) async fn peer_core_id(&self, name: &str) -> Option<String> {
        self.alias_to_core.read().await.get(name).cloned()
    }

    pub(crate) async fn peer_name(&self, core_id: &str) -> Option<String> {
        self.core_to_alias.read().await.get(core_id).cloned()
    }

    /// A connected peer's session. The outer `None`: the copy held here is not known to be current.
    pub(crate) async fn peer_session(
        &self,
        machine: &str,
        tab_id: &str,
    ) -> Option<Option<SessionView>> {
        let core_id = self.peer_core_id(machine).await?;
        let peers = self.peers_state.read().await;
        let peer = peers.get(&core_id)?;
        if peer.status.as_ref()?.state != "connected" {
            return None;
        }
        Some(peer.snapshot.as_ref()?.sessions.get(tab_id).cloned())
    }

    pub async fn peer_transport_info(
        &self,
        machine: &str,
    ) -> Option<(String, bool, Option<String>)> {
        let cid = self
            .alias_to_core
            .read()
            .await
            .get(machine)
            .cloned()
            .unwrap_or_else(|| machine.to_string());
        let conns = self.peer_conns.lock().await;
        conns
            .get(&cid)
            .or_else(|| {
                conns
                    .values()
                    .find(|c| c.local_alias == machine || c.core_id == machine)
            })
            .map(|p| (p.target.clone(), p.via, p.session.clone()))
    }

    pub async fn call_peer_domain_request(
        self: &Arc<Self>,
        target_machine: &str,
        req: DomainRequest,
    ) -> Result<Value, RpcErr> {
        let target_spec = TargetSpec {
            target_core: None,
            machine: Some(target_machine.to_string()),
        };
        if let Some(remote_cid) = self.resolve_target_core(&target_spec).await? {
            return self.forward_to_peer(&remote_cid, &req).await;
        }
        self.execute_local_handoff_peer(req).await
    }

    async fn execute_local_handoff_peer(
        self: &Arc<Self>,
        req: DomainRequest,
    ) -> Result<Value, RpcErr> {
        match req {
            DomainRequest::HandoffPeerProbe { payload, .. } => {
                self.handoff.handle_peer_probe(self, payload).await
            }
            DomainRequest::HandoffPeerCapture { payload, .. } => {
                self.handoff.handle_peer_capture(self, payload).await
            }
            DomainRequest::HandoffPeerPrepareStream {
                transfer_id,
                kind,
                expected_sha256,
                total_bytes,
                ..
            } => {
                self.handoff
                    .handle_peer_prepare_stream(
                        self,
                        transfer_id,
                        kind,
                        expected_sha256,
                        total_bytes,
                    )
                    .await
            }
            DomainRequest::HandoffPeerStageChunk {
                token,
                offset,
                data_hex,
                is_last,
                ..
            } => {
                self.handoff
                    .handle_peer_stage_chunk(self, token, offset, data_hex, is_last)
                    .await
            }
            DomainRequest::HandoffPeerMaterialize {
                transfer_id,
                payload,
                ..
            } => {
                self.handoff
                    .handle_peer_materialize(self, transfer_id, payload)
                    .await
            }
            DomainRequest::HandoffPeerActivate {
                transfer_id,
                payload,
                ..
            } => {
                self.handoff
                    .handle_peer_activate(self, transfer_id, payload)
                    .await
            }
            DomainRequest::HandoffPeerFinalizeSource {
                transfer_id,
                payload,
                ..
            } => {
                self.handoff
                    .handle_peer_finalize_source(self, transfer_id, payload)
                    .await
            }
            DomainRequest::HandoffPeerRollback { transfer_id, .. } => {
                self.handoff.handle_peer_rollback(self, transfer_id).await
            }
            other => Err(RpcErr::invalid_params(format!(
                "Unsupported peer handoff request {}",
                other.method_name()
            ))),
        }
    }

    pub async fn handle_local_request_with_ctx(
        self: &Arc<Self>,
        codec: &dyn WireCodec,
        req: DomainRequest,
        ctx: &ConnContext,
    ) -> Result<RpcResult, RpcErr> {
        let method = req.method_name();
        #[cfg(any(debug_assertions, feature = "ui-bridge"))]
        if matches!(
            req,
            DomainRequest::UiInstances
                | DomainRequest::UiSnapshot { .. }
                | DomainRequest::UiQuery { .. }
                | DomainRequest::UiAct { .. }
                | DomainRequest::UiWaitSettle { .. }
                | DomainRequest::UiEvents { .. }
        ) {
            if !self.ui_bridge.is_enabled() {
                return Err(RpcErr::new(
                    "unknown_method",
                    format!("Unknown method: {}", method),
                ));
            }
            if ctx.is_peer {
                return Err(RpcErr::new(
                    "forbidden_peer",
                    "UI bridge RPCs are forbidden on SSH peer connections",
                ));
            }
        }
        let _ = ctx;
        let span = tracing::info_span!(
            "hub.handle_request",
            rpc.method = method,
            rpc.routed_remote = tracing::field::Empty
        );
        async move {
            if let Some(target) = req.target()
                && let Some(remote_cid) = self.resolve_target_core(target).await?
            {
                tracing::Span::current().record("rpc.routed_remote", true);
                return self
                    .forward_to_peer(&remote_cid, &req)
                    .await
                    .map(RpcResult::Json);
            }
            tracing::Span::current().record("rpc.routed_remote", false);
            self.execute_local(codec, req).await
        }
        .instrument(span)
        .await
    }

    async fn forward_to_peer(
        self: &Arc<Self>,
        remote_cid: &str,
        req: &DomainRequest,
    ) -> Result<Value, RpcErr> {
        let span = tracing::info_span!(
            "hub.forward_to_peer",
            rpc.method = req.method_name(),
            peer.core_id = %remote_cid
        );
        async move {
            let peer_st = self
                .peers_state
                .read()
                .await
                .get(remote_cid)
                .and_then(|e| e.status.clone());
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
                    return Err(RpcErr::peer_not_sent(st.message.clone().unwrap_or_else(
                        || format!("Remote peer '{}' is {}", st.name, st.state),
                    )));
                }
            }
            let is_connected = peer_st.as_ref().is_some_and(|st| st.state == "connected");

            let (req_tx, alias, retry_notify, sender_generation) = {
                let conns = self.peer_conns.lock().await;
                let Some(p) = conns.get(remote_cid) else {
                    return Err(RpcErr::peer_not_sent(format!(
                        "Remote peer '{}' is not connected",
                        remote_cid
                    )));
                };
                (
                    p.req_tx.clone(),
                    p.local_alias.clone(),
                    Arc::clone(&p.retry_notify),
                    p.generation,
                )
            };
            if !is_connected {
                retry_notify.notify_one();
            }
            if matches!(
                req,
                DomainRequest::SettingsUpdate { .. } | DomainRequest::SettingsResetMachine { .. }
            ) {
                // The peer drops a value that equals its Fleet Common one, so that has to be current first.
                // Clients wait 20 s for a settings write, which leaves time for the write itself.
                self.sync_fleet_with_peer(remote_cid, Duration::from_secs(8))
                    .await
                    .map_err(|err| {
                        RpcErr::peer_not_sent(format!(
                            "Remote peer '{alias}' did not take the shared settings: {}",
                            err.message
                        ))
                    })?;
            }

            let mut fwd = req.clone();
            fwd.strip_peer_alias(&alias);
            if let DomainRequest::StateSnapshot { ref mut target } = fwd {
                target.machine = Some("local".to_string());
            }
            let req_id = format!("fwd-{}", self.next_fwd_id.fetch_add(1, Ordering::Relaxed));
            let wait_timeout = if is_connected {
                Duration::from_secs(120)
            } else {
                Duration::from_secs(15)
            };
            // The worker and history the write is handed to; see `record_ack`.
            let sent = self
                .peers_state
                .read()
                .await
                .get(remote_cid)
                .map(|e| e.origin_for(sender_generation));
            let mut res = exchange_peer_request(&req_tx, req_id, fwd, wait_timeout).await?;

            stamp_forwarded_response(&mut res, &alias);
            if let Some(seq) = res.get("seq").and_then(|x| x.as_i64()) {
                // `Some(history)` when recorded: the history the write ran under, if known yet.
                let recorded = match (&sent, self.peers_state.write().await.get_mut(remote_cid)) {
                    (Some(sent), Some(entry)) => entry
                        .record_ack(sent, seq)
                        .then(|| entry.history().map(str::to_owned)),
                    _ => None,
                };
                let Some(history) = recorded else {
                    // The write ran on a store the current history replaced, so its outcome is
                    // unknown. Clients reconcile on this code; older clients drop the entry
                    // instead of resending a write that may have run.
                    return Err(RpcErr::new(
                        "write_outcome_unknown",
                        format!("Remote peer '{remote_cid}' changed while the write was in flight"),
                    ));
                };
                // The reply can still queue behind a newer snapshot on the client's socket; the
                // history lets the client tell it apart.
                if let (Some(history), Some(obj)) = (history, res.as_object_mut()) {
                    obj.insert("history".into(), Value::String(history));
                }
            }
            Ok(res)
        }
        .instrument(span)
        .await
    }

    /// Exchanges Fleet Common with a peer.
    async fn sync_fleet_with_peer(
        self: &Arc<Self>,
        peer_core_id: &str,
        wait_timeout: Duration,
    ) -> Result<(), RpcErr> {
        let conn_info = {
            let conns = self.peer_conns.lock().await;
            conns
                .values()
                .find(|c| c.core_id == peer_core_id)
                .map(|c| c.req_tx.clone())
        };
        let Some(req_tx) = conn_info else {
            return Err(RpcErr::peer_not_sent("Remote peer is not connected"));
        };
        let local_entries = self
            .store
            .list_fleet_setting_entries()
            .map_err(|e| RpcErr::internal_error(e.to_string()))?;
        let remote_entries = self
            .exchange_fleet_entries(&req_tx, &local_entries, wait_timeout)
            .await?;
        let local_cid = self.local_core_id().await;
        if let Ok((true, _)) = self.store.merge_fleet_settings_with_bus(
            &local_cid,
            &remote_entries,
            Some(&self.events),
        ) {
            self.scheduler_notify.notify_one();
            self.spawn_fleet_sync_broadcast(Some(peer_core_id.to_string()));
        }
        Ok(())
    }

    /// Sends our Fleet Common entries and returns the peer's. A legacy daemon without the method keeps its
    /// own for good, which is not an error.
    async fn exchange_fleet_entries(
        &self,
        req_tx: &mpsc::Sender<PeerRpcRequest>,
        entries: &BTreeMap<String, FleetSettingEntry>,
        wait_timeout: Duration,
    ) -> Result<BTreeMap<String, FleetSettingEntry>, RpcErr> {
        let id_seq = self.next_fwd_id.fetch_add(1, Ordering::Relaxed);
        let req = DomainRequest::SettingsSyncFleet {
            target: TargetSpec::default(),
            entries: fleet_entries_for_wire(entries.clone()),
        };
        match exchange_peer_request(req_tx, format!("fleet-sync-{id_seq}"), req, wait_timeout).await
        {
            Ok(val) => Ok(val
                .get("entries")
                .and_then(|entries| serde_json::from_value(entries.clone()).ok())
                .unwrap_or_default()),
            Err(err) if err.code == "unknown_method" => Ok(BTreeMap::new()),
            Err(err) => Err(err),
        }
    }

    async fn sync_fleet_on_connect(self: &Arc<Self>, peer_core_id: &str) {
        let synced = self
            .sync_fleet_with_peer(peer_core_id, Duration::from_secs(15))
            .await;
        if let Err(err) = synced {
            tracing::debug!(peer = %peer_core_id, code = %err.code, msg = %err.message, "fleet settings sync failed");
        }
    }

    async fn broadcast_fleet_settings_to_peers(self: &Arc<Self>, skip_core_id: Option<&str>) {
        let targets: Vec<(String, mpsc::Sender<PeerRpcRequest>)> = {
            let conns = self.peer_conns.lock().await;
            conns
                .values()
                .map(|c| (c.core_id.clone(), c.req_tx.clone()))
                .collect()
        };
        if targets.is_empty() {
            return;
        }
        let local_cid = self.local_core_id().await;
        let mut any_merged = false;
        let mut round_skip: Option<String> = skip_core_id.map(str::to_owned);
        // Up to 3 passes so entries learned from one peer propagate transitively to earlier peers.
        for _pass in 0..3 {
            let Ok(entries) = self.store.list_fleet_setting_entries() else {
                break;
            };
            let mut dirty_source: Option<String> = None;
            let mut dirty_count = 0usize;
            for (peer_cid, req_tx) in &targets {
                if round_skip.as_deref().is_some_and(|s| s == peer_cid) {
                    continue;
                }
                match self
                    .exchange_fleet_entries(req_tx, &entries, Duration::from_secs(15))
                    .await
                {
                    Ok(remote_entries) => {
                        if let Ok((true, _)) = self.store.merge_fleet_settings_with_bus(
                            &local_cid,
                            &remote_entries,
                            Some(&self.events),
                        ) {
                            any_merged = true;
                            dirty_source = Some(peer_cid.clone());
                            dirty_count += 1;
                        }
                    }
                    Err(err) => {
                        tracing::debug!(peer = %peer_cid, code = %err.code, msg = %err.message, "fleet broadcast to peer failed");
                    }
                }
            }
            if dirty_count == 0 {
                break;
            }
            // If only a single peer supplied new entries, skip sending straight back to it next pass.
            round_skip = if dirty_count == 1 { dirty_source } else { None };
        }
        if any_merged {
            self.scheduler_notify.notify_one();
        }
    }

    fn spawn_fleet_sync_broadcast(self: &Arc<Self>, skip_core_id: Option<String>) {
        let hub = Arc::clone(self);
        tokio::spawn(async move {
            hub.broadcast_fleet_settings_to_peers(skip_core_id.as_deref())
                .await;
        });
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
                        sessions = tracing::field::Empty,
                        projects = tracing::field::Empty,
                        remotes = tracing::field::Empty
                    );
                    async move {
                        let cleanup = self.last_cleanup.read().await.clone();
                        let LiveRead {
                            core: cs,
                            tables,
                            sessions: local_sessions,
                        } = self.read_live().await?;

                        let mut total_sessions = local_sessions.len() as i64;
                        let mut total_projects = tables.projects.len() as i64;
                        let active_handoffs = self
                            .store
                            .list_active_handoff_transfers()
                            .unwrap_or_default();
                        let (projected_git, projected_pr) = project_snapshot_caches(
                            &tables.projects,
                            &local_sessions,
                            &tables.git_cache,
                            &tables.pr_cache,
                        );
                        let local_borrowed = LocalSnapshotBorrowed {
                            core_id: &core_id,
                            machine: None,
                            head_seq: tables.head_seq,
                            projects: &tables.projects,
                            sessions: &local_sessions,
                            settings: &tables.settings,
                            settings_overrides: &tables.settings_overrides,
                            fleet_settings: &tables.fleet_settings,
                            git_cache: &projected_git,
                            pr_cache: &projected_pr,
                            machines: &cs.machines,
                            cleanup: &cleanup,
                            deleted_tabs: &tables.deleted_tabs,
                            deleted_projects: &tables.deleted_projects,
                            active_handoffs: &active_handoffs,
                        };

                        if target.target_core.as_deref().map(str::trim) == Some("all")
                            || target.machine.as_deref().map(str::trim) == Some("all")
                            || (target.target_core.is_none() && target.machine.is_none())
                        {
                            let (peers, remotes): (
                                Vec<PeerStatusInfo>,
                                Vec<(String, Arc<MachineStateSnapshot>)>,
                            ) = {
                                let state = self.peers_state.read().await;
                                let peers =
                                    state.values().filter_map(|e| e.status.clone()).collect();
                                let remotes = state
                                    .iter()
                                    .filter_map(|(k, e)| {
                                        e.snapshot.as_ref().map(|s| (k.clone(), Arc::clone(s)))
                                    })
                                    .collect();
                                (peers, remotes)
                            };
                            let aliases = self.core_to_alias.read().await.clone();
                            let remote_count = remotes.len() as i64;

                            let mut machines_map: BTreeMap<&str, MachineEntry<'_>> =
                                BTreeMap::new();
                            machines_map
                                .insert(core_id.as_str(), MachineEntry::Local(local_borrowed));

                            for (rcid, rsnap) in &remotes {
                                total_sessions += rsnap.sessions.len() as i64;
                                total_projects += rsnap.projects.len() as i64;
                                let alias_opt = aliases.get(rcid);
                                let need_alias = alias_opt
                                    .is_some_and(|a| rsnap.machine.as_deref() != Some(a.as_str()));
                                let entry = if need_alias {
                                    let mut cloned = rsnap.as_ref().clone();
                                    if let Some(alias) = alias_opt {
                                        stamp_machine_alias(&mut cloned, alias);
                                    }
                                    Cow::Owned(cloned)
                                } else {
                                    Cow::Borrowed(rsnap.as_ref())
                                };
                                machines_map
                                    .insert(rcid.as_str(), MachineEntry::Remote(Box::new(entry)));
                            }
                            tracing::Span::current().record("sessions", total_sessions);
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
                            tracing::Span::current().record("sessions", total_sessions);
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
                        CachedSyncOutcome::Delta {
                            head_seq,
                            mut events,
                        } => {
                            let LiveRead {
                                core: cs, sessions, ..
                            } = self.read_live().await?;
                            let now = now_ms();
                            for ev in &mut events {
                                if ev.kind == "upsert_session" {
                                    if let Some(view) = sessions.get(&ev.entity_id) {
                                        ev.payload =
                                            serde_json::to_value(view).unwrap_or(Value::Null);
                                    } else if let Ok(logged) =
                                        serde_json::from_value::<SessionEventLogPayload>(
                                            ev.payload.clone(),
                                        )
                                    {
                                        let agg = SessionAggregate::from_persisted_row(logged.row);
                                        let view = self
                                            .coordinator
                                            .project_session(&agg, Some(logged.tracked_prs), now)
                                            .await;
                                        ev.payload =
                                            serde_json::to_value(&view).unwrap_or(Value::Null);
                                    }
                                }
                            }
                            Ok(encode_direct_result(
                                codec,
                                &SyncDeltaResp {
                                    mode: "delta",
                                    core_id: &core_id,
                                    head_seq,
                                    events: &events,
                                    machines: &cs.machines,
                                    sessions,
                                    active_handoffs: self
                                        .store
                                        .list_active_handoff_transfers()
                                        .map_err(|e| {
                                            RpcErr::new("internal_error", e.to_string())
                                        })?,
                                },
                            ))
                        }
                        CachedSyncOutcome::FullSnapshotRequired { .. } => {
                            let cleanup = self.last_cleanup.read().await.clone();
                            let LiveRead {
                                core: cs,
                                tables,
                                sessions: local_sessions,
                            } = self.read_live().await?;
                            let active_handoffs = self
                                .store
                                .list_active_handoff_transfers()
                                .unwrap_or_default();
                            let (projected_git, projected_pr) = project_snapshot_caches(
                                &tables.projects,
                                &local_sessions,
                                &tables.git_cache,
                                &tables.pr_cache,
                            );
                            let local_borrowed = LocalSnapshotBorrowed {
                                core_id: &core_id,
                                machine: None,
                                head_seq: tables.head_seq,
                                projects: &tables.projects,
                                sessions: &local_sessions,
                                settings: &tables.settings,
                                settings_overrides: &tables.settings_overrides,
                                fleet_settings: &tables.fleet_settings,
                                git_cache: &projected_git,
                                pr_cache: &projected_pr,
                                machines: &cs.machines,
                                cleanup: &cleanup,
                                deleted_tabs: &tables.deleted_tabs,
                                deleted_projects: &tables.deleted_projects,
                                active_handoffs: &active_handoffs,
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

    async fn ensure_fresh_core_snapshot_for_tab(&self, tab_id: &str) -> Arc<CoreSnapshot> {
        let cs = self.core_client.snapshot().await;
        let has_tab = cs
            .spaces
            .iter()
            .any(|sp| sp.machine.is_none() && sp.tabs.iter().any(|t| t.id == tab_id));
        if cs.connected && (!cs.doc_loaded || !has_tab) {
            let _ = self.core_client.refresh_all().await;
            return self.core_client.snapshot().await;
        }
        cs
    }

    /// The terminals as Core has them now, for decisions that stop or unload a thread's children.
    /// The cached terminal map can still show a finished child as working and miss one that just started, so
    /// an incomplete read is an error the user can retry, never a fallback to the cache.
    async fn core_state_for_children(&self, tab_id: &str) -> Result<Arc<CoreSnapshot>, RpcErr> {
        self.ensure_fresh_core_snapshot_for_tab(tab_id).await;
        self.core_client
            .refresh_terminals_strict()
            .await
            .map_err(|err| {
                tracing::warn!(%err, tab_id, "could not read live terminals");
                children_unreadable()
            })?;
        Ok(self.core_client.snapshot().await)
    }

    /// `core_state_for_children`, then the tab's children that are working or waiting for the user.
    async fn active_children_in_core(&self, tab_id: &str) -> Result<Vec<String>, RpcErr> {
        self.core_state_for_children(tab_id).await?;
        let live = self.rebuild_live_forest().await?;
        // Core can disconnect after the read, and an unloaded terminal map shows no children.
        if !live.core.connected || !live.core.terminals_loaded {
            return Err(children_unreadable());
        }
        Ok(live.forest.active_child_addresses(tab_id))
    }

    /// Stops `targets` and checks in Core that no child of `tab_id` is still active.
    async fn stop_children(&self, tab_id: &str, targets: Vec<String>) -> Result<(), RpcErr> {
        if targets.is_empty() {
            return Ok(());
        }
        for addr in &targets {
            // A child that ended by itself makes this fail; the check below decides.
            match self.core_client.kill_terminal(addr).await {
                Ok(()) => {
                    let _ = self.core_client.rm_terminal(addr).await;
                }
                Err(err) => {
                    tracing::warn!(%err, terminal = %addr, "failed to stop sub-agent")
                }
            }
        }
        for attempt in 0..STOP_CHILDREN_CHECKS {
            if attempt > 0 {
                tokio::time::sleep(STOP_CHILDREN_CHECK_INTERVAL).await;
            }
            if self.active_children_in_core(tab_id).await?.is_empty() {
                return Ok(());
            }
        }
        Err(RpcErr::new(
            "session_busy",
            "Some sub-agents are still running",
        ))
    }

    async fn lookup_tab_in_core_doc(&self, tab_id: &str) -> Option<(String, String)> {
        let cs = self.ensure_fresh_core_snapshot_for_tab(tab_id).await;
        for sp in &cs.spaces {
            if sp.machine.is_some() {
                continue;
            }
            if let Some(t) = sp.tabs.iter().find(|t| t.id == tab_id) {
                return Some((sp.id.clone(), t.name.clone()));
            }
        }
        None
    }

    /// Rejects tombstoned threads (`session_deleted`) unless herdr-app opened the tab again after
    /// a reattach (`SessionCoordinator::reopen_tab_locked`) and, when a thread is not yet in SQLite,
    /// checks whether it exists in `herdr-core`'s live `docs.json` (`F-07`).
    async fn verify_tab_exists_for_upsert(
        &self,
        guard: &TabLockGuard,
    ) -> Result<Option<(String, String)>, RpcErr> {
        let tab_id = guard.tab_id();
        if self
            .store
            .list_deleted_tabs()
            .unwrap_or_default()
            .contains(tab_id)
        {
            let cs = self.ensure_fresh_core_snapshot_for_tab(tab_id).await;
            if !self
                .coordinator
                .reopen_tab_locked(guard, &self.core_client, &cs)
                .await
                .unwrap_or(false)
            {
                return Err(RpcErr::new("session_deleted", "Session was deleted"));
            }
        }
        if let Ok(Some((ex, _))) = self.store.get_session(tab_id) {
            return Ok(Some((ex.space_id().to_string(), ex.title().to_string())));
        }
        Ok(self.lookup_tab_in_core_doc(tab_id).await)
    }

    /// Removes from the session of a tab what it took from `terminal`, a pane that just left the
    /// tab, and publishes the result. `before` is the snapshot that still shows the pane there.
    /// `last_activity_at` stays: it does not say which pane it came from, and an older time could
    /// make the thread due for auto-settle or unload at once.
    async fn forget_moved_pane(
        &self,
        guard: &TabLockGuard,
        before: &CoreSnapshot,
        terminal: &str,
    ) -> Result<(), RpcErr> {
        let tab_id = guard.tab_id();
        self.refresh_live_sessions().await;
        let now = now_ms();
        let current = self.core_client.snapshot().await;
        let live = live_summary_for_tab(&current, tab_id, now);
        let space_name = current
            .spaces
            .iter()
            .find(|sp| sp.machine.is_none() && sp.tabs.iter().any(|t| t.id == tab_id))
            .map(|sp| sp.name.trim())
            .filter(|n| !n.is_empty() && *n != "No project")
            .unwrap_or("Session");
        let panes: Vec<&CorePane> = before.panes.iter().filter(|p| p.tab == tab_id).collect();
        let applied = self
            .coordinator
            .apply_locked(
                guard,
                tab_id,
                MutationPolicy::ExistingOnly,
                &self.coordinator.transition_ctx(now),
                |existing| {
                    let from_pane = existing.is_some_and(|sess| {
                        session_describes_terminal(sess, &panes, &before.terminals, terminal)
                    });
                    Ok((
                        None,
                        SessionEvent::PaneMovedAway {
                            live_activity: live.activity.clone(),
                            max_turn: live.max_turn,
                            title_without_pane: from_pane.then(|| space_name.to_string()),
                        },
                    ))
                },
            )
            .await;
        match applied {
            Ok(applied) => {
                if applied.seq.is_none() {
                    self.coordinator.emit_upserted(None, applied.view);
                }
                Ok(())
            }
            Err(StoreMutationError::Domain(
                DomainError::NotFound(_) | DomainError::SessionDeleted,
            )) => Ok(()),
            Err(e) => Err(map_mutation_err(e)),
        }
    }

    async fn require_tab_exists_for_upsert(
        &self,
        guard: &TabLockGuard,
    ) -> Result<(String, String), RpcErr> {
        self.verify_tab_exists_for_upsert(guard)
            .await?
            .ok_or_else(|| {
                RpcErr::new(
                    "not_found",
                    format!("Session not found: {}", guard.tab_id()),
                )
            })
    }

    async fn ensure_session_from_doc_locked(
        &self,
        guard: &TabLockGuard,
        tab_id: &str,
        space_id: &str,
        tab_title: &str,
    ) -> Result<(), RpcErr> {
        if self.store.get_session(tab_id).ok().flatten().is_some() {
            return Ok(());
        }
        let tctx = self.coordinator.transition_ctx(now_ms());
        self.coordinator
            .apply_locked(
                guard,
                tab_id,
                MutationPolicy::UpsertIfNotDeleted,
                &tctx,
                |opt| {
                    let st = opt.cloned().unwrap_or_else(|| {
                        init_session_from_doc(tab_id, space_id, tab_title, tctx.now_ms)
                    });
                    Ok((Some(st), SessionEvent::MarkSeen { seen_turn: 0 }))
                },
            )
            .await
            .map_err(map_mutation_err)?;
        Ok(())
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
                let peers: Vec<PeerStatusInfo> = self
                    .peers_state
                    .read()
                    .await
                    .values()
                    .filter_map(|e| e.status.clone())
                    .collect();
                Ok(json!({ "peers": peers }))
            }
            DomainRequest::StateSnapshot { .. } | DomainRequest::SyncSince { .. } => {
                unreachable!("handled in execute_local")
            }
            DomainRequest::SessionPin {
                tab_id,
                pinned,
                resume_if_unloaded,
                ..
            } => {
                validate_compound_resume_flags(Some(pinned), None, false, None, resume_if_unloaded)
                    .map_err(|e| RpcErr::new("invalid_params", e.to_string()))?;
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;
                if pinned && resume_if_unloaded == Some(true) {
                    self.ensure_session_from_doc_locked(
                        &_tab_guard,
                        &tab_id,
                        &doc_space_id,
                        &doc_title,
                    )
                    .await?;
                    let out = resume_local_session_locked(
                        &_tab_guard,
                        &self.coordinator,
                        &self.core_client,
                        &self.paths.app_home,
                        &tab_id,
                        CompoundResumeSpec {
                            pin: true,
                            resume_if_unloaded,
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(map_resume_err)?;
                    let seq = out
                        .seq
                        .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                    self.scheduler_notify.notify_one();
                    return Ok(json!({ "seq": seq, "session": out.view, "resumed": out.resumed }));
                }

                let tctx = self.transition_ctx_from_store(&[]);
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((init, SessionEvent::Pin { pinned }))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "session": applied.view }))
            }
            DomainRequest::SessionSettle {
                tab_id,
                settled,
                reason,
                resume_if_unloaded,
                cascade,
                ..
            } => {
                validate_compound_resume_flags(
                    None,
                    Some(settled),
                    false,
                    None,
                    resume_if_unloaded,
                )
                .map_err(|e| RpcErr::new("invalid_params", e.to_string()))?;
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;

                if !settled && resume_if_unloaded == Some(true) {
                    self.live_forest.write().await.clear_recent_failed(&tab_id);
                    self.ensure_session_from_doc_locked(
                        &_tab_guard,
                        &tab_id,
                        &doc_space_id,
                        &doc_title,
                    )
                    .await?;
                    let out = resume_local_session_locked(
                        &_tab_guard,
                        &self.coordinator,
                        &self.core_client,
                        &self.paths.app_home,
                        &tab_id,
                        CompoundResumeSpec {
                            unsettle: true,
                            resume_if_unloaded,
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(map_resume_err)?;
                    let seq = out
                        .seq
                        .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                    self.scheduler_notify.notify_one();
                    return Ok(json!({
                        "seq": seq,
                        "session": out.view,
                        "resumed": out.resumed,
                        "autoResume": false
                    }));
                }

                let (tctx, settings) = self.transition_ctx_and_settings();
                let (live_activity, live_turn, children_active, child_baseline) = if settled {
                    let kill_children = cascade.as_deref() == Some("kill_children");
                    if kill_children {
                        let targets = self.active_children_in_core(&tab_id).await?;
                        let cs = self.core_client.snapshot().await;
                        let sum = live_summary_for_tab(&cs, &tab_id, tctx.now_ms);
                        self.live_forest.write().await.clear_recent_failed(&tab_id);
                        tokio::time::timeout(
                            STOP_CHILDREN_TIMEOUT,
                            self.stop_children(&tab_id, targets),
                        )
                        .await
                        .map_err(|_| {
                            RpcErr::new(
                                "session_busy",
                                "Stopping the sub-agents took too long. Try again.",
                            )
                        })??;
                        (
                            Some(sum.activity),
                            Some(sum.max_turn),
                            false,
                            BTreeMap::new(),
                        )
                    } else {
                        let cs = self.ensure_fresh_core_snapshot_for_tab(&tab_id).await;
                        let sum = live_summary_for_tab(&cs, &tab_id, tctx.now_ms);
                        let baseline = {
                            let mut live = self.rebuild_live_forest().await?;
                            live.forest.clear_recent_failed(&tab_id);
                            live.forest.capture_active_child_baseline(&tab_id)
                        };
                        let has_kids = !baseline.is_empty();
                        (Some(sum.activity), Some(sum.max_turn), has_kids, baseline)
                    }
                } else {
                    self.live_forest.write().await.clear_recent_failed(&tab_id);
                    (None, None, false, BTreeMap::new())
                };
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((
                                init,
                                SessionEvent::Settle {
                                    settled,
                                    reason: reason.clone(),
                                    live_activity: live_activity.clone(),
                                    live_turn,
                                    children_active,
                                    child_baseline,
                                },
                            ))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                let auto_resume = !settled
                    && applied.aggregate.is_dormant()
                    && settings
                        .get("autoResumeOnUnsettle")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "session": applied.view, "autoResume": auto_resume }))
            }
            DomainRequest::SessionKillChild {
                tab_id, address, ..
            } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                self.refresh_live_sessions().await;
                let belongs = self
                    .live_forest
                    .read()
                    .await
                    .child_belongs_to_tab(&tab_id, &address);
                if !belongs {
                    return Err(RpcErr::new(
                        "not_found",
                        format!("Child terminal {} not found on session {}", address, tab_id),
                    ));
                }
                self.core_client
                    .kill_terminal(&address)
                    .await
                    .map_err(|e| RpcErr::new("internal_error", e))?;
                let _ = self.core_client.rm_terminal(&address).await;
                let updated = self.refresh_live_sessions().await;
                let session_view = updated.get(&tab_id).cloned();
                if let Some(ref view) = session_view {
                    self.coordinator.emit_upserted(None, view.clone());
                }
                self.scheduler_notify.notify_one();
                Ok(json!({ "killed": true, "address": address, "session": session_view }))
            }
            DomainRequest::SessionDetachChild {
                tab_id,
                address,
                space_id,
                ..
            } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                self.refresh_live_sessions().await;
                let belongs = self
                    .live_forest
                    .read()
                    .await
                    .child_belongs_to_tab(&tab_id, &address);
                if !belongs {
                    return Err(RpcErr::new(
                        "not_found",
                        format!("Child terminal {} not found on session {}", address, tab_id),
                    ));
                }
                let parent_space_id = self
                    .store
                    .get_session(&tab_id)
                    .ok()
                    .flatten()
                    .map(|(r, _)| r.space_id().to_string())
                    .unwrap_or_default();
                if let Some(ref target_sp) = space_id {
                    let bare_target = strip_bare_space_id(target_sp);
                    let bare_parent = strip_bare_space_id(&parent_space_id);
                    if !bare_target.is_empty() && bare_target != bare_parent {
                        let mut labels = BTreeMap::new();
                        labels.insert("herdr.space".into(), bare_target.to_string());
                        labels.insert("herdr.tab".into(), String::new());
                        let _ = self.core_client.label_terminal(&address, labels).await;
                    }
                }
                self.core_client
                    .terminal_keep(&address, true)
                    .await
                    .map_err(|e| RpcErr::new("internal_error", e))?;
                let updated = self.refresh_live_sessions().await;
                let session_view = updated.get(&tab_id).cloned();
                if let Some(ref view) = session_view {
                    self.coordinator.emit_upserted(None, view.clone());
                }
                self.scheduler_notify.notify_one();
                Ok(json!({ "detached": true, "address": address, "session": session_view }))
            }
            DomainRequest::SessionReattachChild { tab_id, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                self.refresh_live_sessions().await;
                let cs = self.core_client.snapshot().await;
                if !cs.connected {
                    return Err(RpcErr::new(
                        "core_disconnected",
                        "herdr-core is disconnected; cannot reattach child terminal",
                    ));
                }
                let (parent_tab, child_term_id) = detached_child_in_snapshot(&cs, &tab_id)
                    .ok_or_else(|| {
                        RpcErr::new(
                            "invalid_params",
                            format!(
                                "Session {} shows no child terminal of another open session",
                                tab_id
                            ),
                        )
                    })?;
                let tid_bare = normalize_tab_id(&tab_id);
                let parent_bare = normalize_tab_id(&parent_tab);
                let (tab_kept, doc_version) = self
                    .core_client
                    .update_herdr_app_doc_versioned(cs.core_id.as_deref(), |existed, val| {
                        if !existed {
                            return Err(format!(
                                "Cannot reattach session {}: herdr-app layout document is absent",
                                tab_id
                            ));
                        }
                        let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut())
                        else {
                            return Err(format!(
                                "Cannot reattach session {}: herdr-app layout document has no spaces array",
                                tab_id
                            ));
                        };
                        let parent_still_exists = spaces.iter().any(|sp| {
                            sp.get("tabs")
                                .and_then(|v| v.as_array())
                                .is_some_and(|tabs| {
                                    tabs.iter().any(|tb| {
                                        tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                            s == parent_tab || normalize_tab_id(s) == parent_bare
                                        })
                                    })
                                })
                        });
                        if !parent_still_exists {
                            return Err(format!(
                                "Session {} parent {} is no longer open; cannot reattach child terminal",
                                tab_id, parent_tab
                            ));
                        }
                        let mut changed = false;
                        let mut tab_kept = false;
                        let mut removed_space_id: Option<String> = None;
                        spaces.retain_mut(|sp| {
                            let sp_id = sp
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut())
                            else {
                                return true;
                            };
                            let before = tabs.len();
                            tabs.retain_mut(|tb| {
                                if !tb
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .is_some_and(|s| s == tab_id || normalize_tab_id(s) == tid_bare)
                                {
                                    return true;
                                }
                                let removal = remove_terminal_from_tab(tb, &child_term_id);
                                changed |= removal != PaneRemoval::NotFound;
                                let keep = removal != PaneRemoval::LastPane;
                                tab_kept |= keep;
                                keep
                            });
                            if tabs.len() != before && tabs.is_empty() {
                                removed_space_id = Some(sp_id);
                                return false;
                            }
                            true
                        });
                        if !changed {
                            return Err(format!(
                                "Terminal {} is no longer open in session {}; cannot reattach it",
                                child_term_id, tab_id
                            ));
                        }
                        if !tab_kept {
                            crate::workers::reconciler::scrub_doc_after_tab_removed(
                                val,
                                &tab_id,
                                removed_space_id.as_deref(),
                            );
                        }
                        Ok((tab_kept, true))
                    })
                    .await
                    .map_err(|e| RpcErr::new("internal_error", e.into_message()))?;
                // The other panes of a kept tab still belong to it, so only the child's
                // placement is cleared.
                let mut clear_labels = BTreeMap::new();
                clear_labels.insert("herdr.space".into(), String::new());
                clear_labels.insert("herdr.tab".into(), String::new());
                let _ = self
                    .core_client
                    .label_terminal(&child_term_id, clear_labels)
                    .await;
                let _ = self.core_client.terminal_keep(&child_term_id, false).await;
                if tab_kept {
                    self.forget_moved_pane(&_tab_guard, &cs, &child_term_id)
                        .await?;
                } else {
                    self.coordinator
                        .delete_closed_session_locked(
                            &_tab_guard,
                            &tab_id,
                            DocRevision {
                                core_id: cs.core_id.as_deref(),
                                version: doc_version,
                            },
                        )
                        .await
                        .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                }
                drop(_tab_guard);
                {
                    let _parent_guard = self.tab_locks.lock(&parent_tab).await;
                    let updated = self.refresh_live_sessions().await;
                    if let Some(parent_view) = updated.get(&parent_tab) {
                        self.coordinator.emit_upserted(None, parent_view.clone());
                    }
                }
                self.scheduler_notify.notify_one();
                Ok(json!({ "reattached": true, "terminal": child_term_id }))
            }
            DomainRequest::SessionSnooze {
                tab_id,
                until_ms,
                resume_if_unloaded,
                ..
            } => {
                validate_compound_resume_flags(None, None, true, None, resume_if_unloaded)
                    .map_err(|e| RpcErr::new("invalid_params", e.to_string()))?;
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;
                let (tctx, settings) = self.transition_ctx_and_settings();
                let cs = self.ensure_fresh_core_snapshot_for_tab(&tab_id).await;
                let sum = live_summary_for_tab(&cs, &tab_id, tctx.now_ms);
                let child_baseline = {
                    let mut live = self.rebuild_live_forest().await?;
                    live.forest.clear_recent_failed(&tab_id);
                    live.forest.capture_active_child_baseline(&tab_id)
                };
                let children_active = !child_baseline.is_empty();
                let unload_snoozed = settings
                    .get("unloadSnoozedWhenIdle")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((
                                init,
                                SessionEvent::Snooze {
                                    until_ms,
                                    auto_unload_if_idle: unload_snoozed,
                                    live_activity: Some(sum.activity.clone()),
                                    live_turn: Some(sum.max_turn),
                                    children_active,
                                    child_baseline,
                                },
                            ))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let should_unload = applied
                    .effects
                    .iter()
                    .any(|ef| matches!(ef, SessionEffect::AutoUnload { .. }));
                let mut latest_view = applied.view;
                let mut seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                if should_unload
                    && let Ok(Some(unload_applied)) = unload_idle_session_locked(
                        &_tab_guard,
                        &self.coordinator,
                        &self.core_client,
                        &tab_id,
                    )
                    .await
                {
                    if let Some(useq) = unload_applied.seq {
                        seq = seq.max(useq);
                    }
                    latest_view = unload_applied.view;
                }
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "session": latest_view }))
            }
            DomainRequest::SessionWake {
                tab_id,
                resume_if_unloaded,
                ..
            } => {
                validate_compound_resume_flags(None, None, false, None, resume_if_unloaded)
                    .map_err(|e| RpcErr::new("invalid_params", e.to_string()))?;
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;
                self.live_forest.write().await.clear_recent_failed(&tab_id);
                if resume_if_unloaded == Some(true) {
                    self.ensure_session_from_doc_locked(
                        &_tab_guard,
                        &tab_id,
                        &doc_space_id,
                        &doc_title,
                    )
                    .await?;
                    let out = resume_local_session_locked(
                        &_tab_guard,
                        &self.coordinator,
                        &self.core_client,
                        &self.paths.app_home,
                        &tab_id,
                        CompoundResumeSpec {
                            wake: true,
                            resume_if_unloaded,
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(map_resume_err)?;
                    let seq = out
                        .seq
                        .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                    self.scheduler_notify.notify_one();
                    return Ok(json!({
                        "seq": seq,
                        "session": out.view,
                        "resumed": out.resumed,
                        "autoResume": false
                    }));
                }

                let (tctx, settings) = self.transition_ctx_and_settings();
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((init, SessionEvent::Wake))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                let auto_resume = applied.aggregate.is_dormant()
                    && settings
                        .get("autoResumeOnUnsettle")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "session": applied.view, "autoResume": auto_resume }))
            }
            DomainRequest::SessionDismissWoke { tab_id, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let Some((doc_space_id, doc_title)) =
                    self.verify_tab_exists_for_upsert(&_tab_guard).await?
                else {
                    let seq = self.store.head_seq().unwrap_or(0);
                    return Ok(json!({ "seq": seq, "session": Value::Null }));
                };
                let tctx = self.transition_ctx_from_store(&[]);
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((init, SessionEvent::DismissWoke))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "session": applied.view }))
            }
            DomainRequest::SessionAwaitChildren {
                tab_id, awaiting, ..
            } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;
                let tctx = self.transition_ctx_from_store(&[]);
                let (live_activity, has_working_children, has_attention_or_failed_children) =
                    if awaiting {
                        let cs = self.ensure_fresh_core_snapshot_for_tab(&tab_id).await;
                        let sum = live_summary_for_tab(&cs, &tab_id, tctx.now_ms);
                        let rt = self
                            .rebuild_live_forest()
                            .await?
                            .forest
                            .live_runtime_for_tab(&tab_id);
                        (
                            Some(sum.activity),
                            rt.children.working > 0,
                            rt.children.attention > 0
                                || rt.children.failed > 0
                                || rt.has_pending_child_failure,
                        )
                    } else {
                        (None, false, false)
                    };
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((
                                init,
                                SessionEvent::AwaitChildren {
                                    awaiting,
                                    live_activity: live_activity.clone(),
                                    has_working_children,
                                    has_attention_or_failed_children,
                                },
                            ))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "session": applied.view }))
            }
            DomainRequest::SessionMarkUnread { tab_id, unread, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;
                let tctx = self.transition_ctx_from_store(&[]);
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((init, SessionEvent::MarkUnread { unread }))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "session": applied.view }))
            }
            DomainRequest::SessionMarkSeen {
                tab_id, seen_turn, ..
            } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let meta_opt = self.verify_tab_exists_for_upsert(&_tab_guard).await?;
                let (doc_space_id, doc_title) = match meta_opt {
                    Some(m) => m,
                    None if seen_turn == 0 => {
                        let seq = self.store.head_seq().unwrap_or(0);
                        return Ok(json!({ "seq": seq, "session": Value::Null }));
                    }
                    None => {
                        return Err(RpcErr::new(
                            "not_found",
                            format!("Session not found: {}", tab_id),
                        ));
                    }
                };
                let cleared_fail = self.live_forest.write().await.clear_recent_failed(&tab_id);
                let tctx = self.transition_ctx_from_store(&[]);
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((init, SessionEvent::MarkSeen { seen_turn }))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                if cleared_fail {
                    if applied.seq.is_none() {
                        self.coordinator.emit_upserted(None, applied.view.clone());
                    }
                    self.scheduler_notify.notify_one();
                }
                Ok(json!({ "seq": seq, "session": applied.view }))
            }
            DomainRequest::SessionRename { tab_id, title, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;
                let clean_opt = title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let doc_name_str = clean_opt.clone().unwrap_or_default();
                let mut synced_doc = false;
                if self.core_client.snapshot().await.connected {
                    let tid_s = tab_id.clone();
                    let name_s = doc_name_str.clone();
                    if let Ok(outcome) = self
                        .core_client
                        .update_herdr_app_doc(|existed, val| {
                            if !existed {
                                return Ok((
                                    crate::domain::doc_canonical::RenameOutcome::Missing,
                                    false,
                                ));
                            }
                            let res = crate::domain::doc_canonical::sync_tab_name_canonical(
                                val, &tid_s, &name_s,
                            );
                            let changed =
                                matches!(res, crate::domain::doc_canonical::RenameOutcome::Applied);
                            Ok((res, changed))
                        })
                        .await
                    {
                        synced_doc = matches!(
                            outcome,
                            crate::domain::doc_canonical::RenameOutcome::Applied
                                | crate::domain::doc_canonical::RenameOutcome::AlreadyCorrect
                        );
                    }
                }
                let tctx = self.transition_ctx_from_store(&[]);
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((
                                init,
                                SessionEvent::Rename {
                                    title: clean_opt.clone(),
                                    synced_tab_name: synced_doc.then(|| doc_name_str.clone()),
                                },
                            ))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                Ok(json!({ "seq": seq, "session": applied.view }))
            }
            DomainRequest::SessionArchive {
                tab_id,
                archived,
                resume_if_unloaded,
                ..
            } => {
                validate_compound_resume_flags(
                    None,
                    None,
                    false,
                    Some(archived),
                    resume_if_unloaded,
                )
                .map_err(|e| RpcErr::new("invalid_params", e.to_string()))?;
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let (doc_space_id, doc_title) =
                    self.require_tab_exists_for_upsert(&_tab_guard).await?;

                if !archived {
                    if resume_if_unloaded == Some(true) {
                        self.ensure_session_from_doc_locked(
                            &_tab_guard,
                            &tab_id,
                            &doc_space_id,
                            &doc_title,
                        )
                        .await?;
                        let out = resume_local_session_locked(
                            &_tab_guard,
                            &self.coordinator,
                            &self.core_client,
                            &self.paths.app_home,
                            &tab_id,
                            CompoundResumeSpec {
                                unarchive: true,
                                resume_if_unloaded: Some(true),
                                ..Default::default()
                            },
                        )
                        .await
                        .map_err(map_resume_err)?;
                        let seq = out
                            .seq
                            .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                        self.scheduler_notify.notify_one();
                        return Ok(json!({
                            "seq": seq,
                            "session": out.view,
                            "resumed": out.resumed,
                            "autoResume": false
                        }));
                    }

                    // Closed archived session unarchived with autoResumeOnUnsettle == false (F-06):
                    // restore tab+space with keep-dormant atomically if absent from live docs.json.
                    let cs = self.core_client.snapshot().await;
                    let tab_in_doc = self.lookup_tab_in_core_doc(&tab_id).await.is_some();
                    if !tab_in_doc && cs.connected {
                        let (_agg, view, seq_opt) = restore_closed_tab_dormant_locked(
                            &_tab_guard,
                            &self.coordinator,
                            &self.core_client,
                            &tab_id,
                        )
                        .await
                        .map_err(map_resume_err)?;
                        let seq = seq_opt.unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                        self.scheduler_notify.notify_one();
                        return Ok(json!({
                            "seq": seq,
                            "session": view,
                            "autoResume": false
                        }));
                    }
                }

                let (tctx, settings) = self.transition_ctx_and_settings();
                let (live_activity, has_busy_pane, has_live_children) = if archived {
                    // Archiving unloads the tab, so a child the cached map has not seen yet must still block it.
                    let cs = if self.core_client.snapshot().await.connected {
                        self.core_state_for_children(&tab_id).await?
                    } else {
                        self.ensure_fresh_core_snapshot_for_tab(&tab_id).await
                    };
                    let kids_live = cs.connected && has_live_descendants_in_snapshot(&cs, &tab_id);
                    let live = if cs.connected
                        && cs
                            .panes
                            .iter()
                            .any(|p| p.tab == tab_id && p.terminal.is_some())
                    {
                        Some(live_summary_for_tab(&cs, &tab_id, tctx.now_ms))
                    } else {
                        None
                    };
                    let has_busy_pane = live.as_ref().is_some_and(|sum| sum.has_busy_pane);
                    (live.map(|sum| sum.activity), has_busy_pane, kids_live)
                } else {
                    (None, false, false)
                };
                let was_unloaded = self
                    .store
                    .get_session(&tab_id)
                    .ok()
                    .flatten()
                    .is_some_and(|(s, _)| s.is_dormant());
                let doc_sp = doc_space_id.clone();
                let doc_ti = doc_title.clone();
                let applied = self
                    .coordinator
                    .apply_locked(
                        &_tab_guard,
                        &tab_id,
                        MutationPolicy::UpsertIfNotDeleted,
                        &tctx,
                        |opt| {
                            let init = opt.is_none().then(|| {
                                init_session_from_doc(&tab_id, &doc_sp, &doc_ti, tctx.now_ms)
                            });
                            Ok((
                                init,
                                SessionEvent::Archive {
                                    archived,
                                    live_activity: live_activity.clone(),
                                    has_busy_pane,
                                    has_live_children,
                                },
                            ))
                        },
                    )
                    .await
                    .map_err(map_mutation_err)?;
                let should_unload = applied
                    .effects
                    .iter()
                    .any(|ef| matches!(ef, SessionEffect::AutoUnload { force: true }));
                let mut latest_view = applied.view;
                let mut seq = applied
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                if should_unload
                    && let Ok(Some(unload_applied)) = unload_local_session_locked(
                        &_tab_guard,
                        &self.coordinator,
                        &self.core_client,
                        &tab_id,
                        true,
                    )
                    .await
                {
                    if let Some(useq) = unload_applied.seq {
                        seq = seq.max(useq);
                    }
                    latest_view = unload_applied.view;
                }
                let auto_resume = !archived
                    && was_unloaded
                    && settings
                        .get("autoResumeOnUnsettle")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                self.scheduler_notify.notify_one();
                Ok(json!({ "seq": seq, "session": latest_view, "autoResume": auto_resume }))
            }
            DomainRequest::SessionDelete { tab_id, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let existing_meta = self.store.get_session(&tab_id).ok().flatten();
                let cs = self.core_client.snapshot().await;
                let settings = self.store.get_settings_map().unwrap_or_default();
                let mut folder = existing_meta
                    .as_ref()
                    .and_then(|(m, _)| m.snapshot())
                    .map(|s| s.cwd.clone())
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        existing_meta
                            .as_ref()
                            .map(|(m, _)| m.workspace_folder().to_string())
                            .filter(|s| !s.is_empty())
                    });
                if folder.is_none() {
                    folder = cs
                        .panes
                        .iter()
                        .find(|p| p.tab == tab_id && !p.cwd.is_empty())
                        .map(|p| p.cwd.clone());
                }
                let sp_folder = cs
                    .spaces
                    .iter()
                    .find(|sp| sp.tabs.iter().any(|t| t.id == tab_id))
                    .map(|sp| sp.folder.clone())
                    .unwrap_or_default();
                if folder.is_none() && !sp_folder.is_empty() {
                    folder = Some(sp_folder.clone());
                }

                let gi = folder.as_deref().and_then(|cwd_p| {
                    let norm_p = normalize_folder(cwd_p);
                    self.store
                        .get_git_cache(cwd_p)
                        .ok()
                        .flatten()
                        .or_else(|| self.store.get_git_cache(&norm_p).ok().flatten())
                        .or_else(|| {
                            (!sp_folder.is_empty())
                                .then(|| self.store.get_git_cache(&sp_folder).ok().flatten())
                                .flatten()
                        })
                });

                let outcome = delete_local_session_locked(
                    &_tab_guard,
                    &self.coordinator,
                    &self.core_client,
                    &tab_id,
                    true,
                )
                .await
                .map_err(map_delete_err)?;

                let mut wt_reason: &'static str = "no-folder";
                if let Some(ref cwd_path) = folder {
                    let wc_rule = normalized_global_cleanup_rule(&settings);
                    let main_root = gi.as_ref().and_then(|g| {
                        main_repo_root_from_common_dir(&g.root, g.common_dir.as_deref())
                    });
                    let eff_rule = match (gi.as_ref(), main_root.as_deref()) {
                        (Some(g), Some(mr)) => resolve_project_cleanup_rule(
                            &wc_rule,
                            &settings,
                            &[cwd_path, &g.root, mr, &sp_folder],
                        ),
                        (Some(g), None) => resolve_project_cleanup_rule(
                            &wc_rule,
                            &settings,
                            &[cwd_path, &g.root, &sp_folder],
                        ),
                        (None, _) => resolve_project_cleanup_rule(
                            &wc_rule,
                            &settings,
                            &[cwd_path, &sp_folder],
                        ),
                    };
                    let mode_on = eff_rule
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("off")
                        == "custom";
                    if mode_on
                        && eff_rule
                            .get("worktreeOnDelete")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                    {
                        let keep_when = eff_rule
                            .get("worktreeKeepWhen")
                            .and_then(|v| v.as_str())
                            .unwrap_or("uncommitted-changes");
                        let excluded_terms: HashSet<String> =
                            outcome.killed_terminals.iter().cloned().collect();
                        let (_, reason) = remove_worktree_guarded(
                            &self.store,
                            &self.core_client,
                            &self.tab_locks,
                            cwd_path,
                            keep_when,
                            &[&tab_id],
                            &excluded_terms,
                        )
                        .await;
                        wt_reason = reason;
                    } else {
                        wt_reason = "mode-off";
                    }
                }
                self.scheduler_notify.notify_one();
                if let Some(seq) = outcome.seq {
                    Ok(json!({
                        "seq": seq,
                        "deleted": outcome.deleted,
                        "killed_terminals": outcome.killed_terminals,
                        "worktree_cleanup": wt_reason,
                    }))
                } else {
                    Ok(json!({
                        "deleted": outcome.deleted,
                        "killed_terminals": outcome.killed_terminals,
                        "worktree_cleanup": wt_reason,
                    }))
                }
            }
            DomainRequest::SessionUnload { tab_id, force, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let unloaded_opt = unload_local_session_locked(
                    &_tab_guard,
                    &self.coordinator,
                    &self.core_client,
                    &tab_id,
                    force,
                )
                .await
                .map_err(|e| RpcErr::new("internal_error", e))?;
                if let Some(applied) = unloaded_opt {
                    Ok(json!({
                        "unloaded": true,
                        "seq": applied.seq,
                        "session": applied.view,
                    }))
                } else {
                    let view = match self.store.get_session(&tab_id).ok().flatten() {
                        Some((sess, prs)) => Some(
                            self.coordinator
                                .project_session(&sess, Some(prs), now_ms())
                                .await,
                        ),
                        None => None,
                    };
                    Ok(json!({
                        "unloaded": false,
                        "seq": Value::Null,
                        "session": view,
                    }))
                }
            }
            DomainRequest::SessionAckDormantPane { tab_id, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let view = match self.store.get_session(&tab_id).ok().flatten() {
                    Some((sess, prs)) => Some(
                        self.coordinator
                            .project_session(&sess, Some(prs), now_ms())
                            .await,
                    ),
                    None => None,
                };
                let seq = self.store.head_seq().unwrap_or(0);
                Ok(json!({ "seq": seq, "session": view }))
            }
            // Agents report their own activity, but nothing reports the use of a shell. So only a thread with one
            // stays out of Settled because of this.
            DomainRequest::SessionInFront { tab_id, .. } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let tctx = self.transition_ctx_from_store(&[]);
                let is_old = matches!(
                    self.store.get_session(&tab_id),
                    Ok(Some((sess, _))) if sess.idle_window_is_old(tctx.now_ms)
                );
                let renew = is_old
                    && has_shell_pane(
                        &*self.ensure_fresh_core_snapshot_for_tab(&tab_id).await,
                        &tab_id,
                    );
                if renew {
                    self.coordinator
                        .apply_locked(
                            &_tab_guard,
                            &tab_id,
                            MutationPolicy::ExistingOnly,
                            &tctx,
                            |_| Ok((None, SessionEvent::InFront)),
                        )
                        .await
                        .map_err(map_mutation_err)?;
                }
                Ok(json!({ "renewed": renew }))
            }
            DomainRequest::SessionPreview { tab_id, tail, .. } => {
                let limit = tail.unwrap_or(DORMANT_PREVIEW_LINE_CAP).clamp(1, 100);
                let maybe_sess = self
                    .store
                    .get_session(&tab_id)
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                let (lines, captured_at) = match maybe_sess {
                    Some((sess, _)) => match sess.snapshot() {
                        Some(snap) => (
                            preview_tail(&snap.preview_lines, limit).to_vec(),
                            Some(snap.captured_at),
                        ),
                        None => (Vec::new(), None),
                    },
                    None => (Vec::new(), None),
                };
                Ok(json!({
                    "tabId": tab_id,
                    "lines": lines,
                    "capturedAt": captured_at,
                }))
            }
            DomainRequest::SessionResume {
                tab_id,
                unsettle,
                unarchive,
                wake,
                pin,
                fallback_snapshot,
                ..
            } => {
                let _tab_guard = self.tab_locks.lock(&tab_id).await;
                let fb_snap = fallback_snapshot.and_then(|v| parse_fallback_snapshot(&tab_id, v));
                let resume_folder = self
                    .store
                    .get_session(&tab_id)
                    .ok()
                    .flatten()
                    .and_then(|(s, _)| {
                        let wf = s.workspace_folder().trim().to_string();
                        if !wf.is_empty() {
                            Some(wf)
                        } else {
                            s.snapshot()
                                .map(|snap| snap.cwd.trim().to_string())
                                .filter(|cwd| !cwd.is_empty())
                        }
                    })
                    .or_else(|| {
                        fb_snap
                            .as_ref()
                            .map(|snap| snap.cwd.trim().to_string())
                            .filter(|cwd| !cwd.is_empty())
                    });
                let resume_existed_before = resume_folder
                    .as_deref()
                    .is_some_and(|f| std::path::Path::new(f).exists());
                let resume_canon = resume_folder.as_deref().map(canonical_worktree_key);
                let resume_removing_before = resume_canon
                    .as_deref()
                    .is_some_and(|c| self.tab_locks.find_removing_worktree_root(c).is_some());
                let _wt_guard = match resume_folder.as_deref() {
                    Some(folder) => {
                        match worktree_lock_key_for_folder(folder, &self.tab_locks).await {
                            Some(wt_key) => Some(self.tab_locks.lock(&wt_key).await),
                            None => None,
                        }
                    }
                    None => None,
                };
                if let (Some(folder), Some(canon)) =
                    (resume_folder.as_deref(), resume_canon.as_ref())
                    && (self.tab_locks.find_removing_worktree_root(canon).is_some()
                        || ((resume_removing_before || resume_existed_before)
                            && !std::path::Path::new(folder).exists()))
                {
                    return Err(RpcErr::new(
                        "worktree_unavailable",
                        "Worktree is being removed or no longer exists",
                    ));
                }
                let out = resume_local_session_locked(
                    &_tab_guard,
                    &self.coordinator,
                    &self.core_client,
                    &self.paths.app_home,
                    &tab_id,
                    CompoundResumeSpec {
                        unsettle,
                        unarchive,
                        wake,
                        pin,
                        snooze_expired: false,
                        resume_if_unloaded: Some(true),
                        fallback_snapshot: fb_snap,
                    },
                )
                .await
                .map_err(map_resume_err)?;
                let seq = out
                    .seq
                    .unwrap_or_else(|| self.store.head_seq().unwrap_or(0));
                self.scheduler_notify.notify_one();
                Ok(json!({
                    "resumed": out.resumed,
                    "seq": seq,
                    "session": out.view,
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
                if is_scratch_folder(&norm, &settings)
                    || is_managed_worktree_folder(&norm, &settings)
                {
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
                let alias_store = Arc::clone(&self.store);
                let alias_core = core_id.clone();
                let alias_key = key.clone();
                let alias_events = self.events.clone();
                let legacy_defaults = custom_name == Some(false) && custom_color == Some(false);
                // A compatibility link replaces the workspace directory itself.
                // Symlinked ancestors such as macOS /var also occur in explicit upserts.
                let legacy_alias = legacy_defaults
                    && normalize_folder(&folder) != norm
                    && std::fs::symlink_metadata(&folder).is_ok_and(|meta| meta.is_symlink())
                    && crate::domain::path::verified_folder_key(&folder).as_deref() == Some(&norm);
                let migrated_alias = tokio::task::spawn_blocking(move || {
                    alias_store.reconcile_project_aliases(
                        &alias_core,
                        Some(&alias_key),
                        Some(&alias_events),
                    )
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                let now = now_ms();
                let existing_favicon_fresh =
                    self.store.get_project(&key).ok().flatten().and_then(|p| {
                        let valid_file = !p.favicon_path.is_empty()
                            && p.favicon_path.contains("-v2-")
                            && self.paths.app_home.join(&p.favicon_path).is_file();
                        let fresh = now.saturating_sub(p.favicon_checked_at) < FAVICON_RECHECK_MS;
                        (valid_file && fresh).then_some(p.favicon_path)
                    });
                let (resolved_favicon, refresh_favicon) = match existing_favicon_fresh {
                    Some(f) => (f, false),
                    None => {
                        let norm_fav = norm.clone();
                        let app_home_fav = self.paths.app_home.clone();
                        let detected = tokio::task::spawn_blocking(move || {
                            detect_project_favicon(&norm_fav, &app_home_fav)
                        })
                        .await;
                        match detected {
                            Ok(Ok(favicon)) => (favicon, true),
                            // A search that failed says nothing about the icon.
                            _ => (String::new(), false),
                        }
                    }
                };
                let clean_color = color
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let spec = ProjectUpsertSpec {
                    folder: norm,
                    name,
                    custom_name,
                    color: clean_color,
                    custom_color,
                    allow_home_git,
                    is_home_git,
                    favicon_path: resolved_favicon,
                    refresh_favicon,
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
                            if legacy_defaults && (migrated_alias || legacy_alias) {
                                spec_tx.custom_name = None;
                                if pctx
                                    .existing
                                    .as_ref()
                                    .is_some_and(|project| project.custom_color)
                                {
                                    spec_tx.color = None;
                                    spec_tx.custom_color = None;
                                }
                            }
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
                {
                    let store_bg = Arc::clone(&self.store);
                    let events_bg = self.events.clone();
                    let git_pr_bg = Arc::clone(&self.git_pr);
                    let cid_bg = core_id.clone();
                    let folder_bg = rec.folder.clone();
                    tokio::spawn(async move {
                        let _ = git_pr_bg
                            .refresh_git_info_detailed(
                                &store_bg, &events_bg, &cid_bg, &folder_bg, false,
                            )
                            .await;
                    });
                }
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
            DomainRequest::ProjectSetIcon { key, icon, .. } => {
                let now = now_ms();
                let (rec_opt, ev_opt) = self
                    .store
                    .transition_project(
                        &core_id,
                        &key,
                        MutationPolicy::ExistingOnly,
                        Some(&self.events),
                        |pctx| {
                            let next = apply_project_set_icon(
                                &key,
                                pctx.existing.as_ref(),
                                icon.clone(),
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
            DomainRequest::ProjectReadFavicon { rel_path, .. } => {
                let app_home = self.paths.app_home.clone();
                let (filename, hex_data) = tokio::task::spawn_blocking(move || {
                    read_cached_favicon_hex(&app_home, &rel_path)
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?
                .map_err(|err| {
                    if err == "not_found" {
                        RpcErr::new("not_found", "Cached favicon not found")
                    } else {
                        RpcErr::new("invalid_params", err)
                    }
                })?;
                Ok(json!({ "ok": true, "filename": filename, "hex": hex_data }))
            }
            DomainRequest::ProjectSyncFavicon {
                machine, rel_path, ..
            } => {
                let clean_machine = machine.trim().to_string();
                if clean_machine.is_empty() || clean_machine == "local" || clean_machine == "all" {
                    return Err(RpcErr::new(
                        "invalid_params",
                        "remote machine name is required",
                    ));
                }
                let src_filename = validate_cached_favicon_rel_path(&rel_path)
                    .map_err(|e| RpcErr::new("invalid_params", e))?;
                let target_spec = TargetSpec {
                    machine: Some(clean_machine.clone()),
                    target_core: None,
                };
                let remote_cid = self
                    .resolve_target_core(&target_spec)
                    .await?
                    .ok_or_else(|| RpcErr::new("invalid_params", "remote machine is required"))?;
                let res = self
                    .forward_to_peer(
                        &remote_cid,
                        &DomainRequest::ProjectReadFavicon {
                            target: target_spec,
                            rel_path,
                        },
                    )
                    .await?;
                let remote_fname = res
                    .get("filename")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&src_filename);
                let safe_remote_fname =
                    validate_cached_favicon_rel_path(&format!("keep-favicons/{}", remote_fname))
                        .map_err(|e| RpcErr::new("internal_error", e))?;
                let hex_str = res
                    .get("hex")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| RpcErr::new("internal_error", "missing favicon hex payload"))?;
                let bytes = hex::decode(hex_str).map_err(|e| {
                    RpcErr::new("internal_error", format!("invalid hex payload: {}", e))
                })?;
                if bytes.is_empty() || bytes.len() > 512 * 1024 {
                    return Err(RpcErr::new(
                        "invalid_params",
                        "remote favicon exceeds size limit",
                    ));
                }
                let ext = if safe_remote_fname.ends_with(".svg") {
                    "svg"
                } else {
                    "png"
                };
                if !crate::workers::fs_api::is_square_like_favicon(&bytes, ext) {
                    return Err(RpcErr::new(
                        "invalid_params",
                        "remote favicon aspect ratio is not square-like",
                    ));
                }
                let machine_slug: String = clean_machine
                    .chars()
                    .map(|ch| {
                        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                            ch
                        } else {
                            '-'
                        }
                    })
                    .collect();
                let local_name = format!(
                    "peer-{}-{}",
                    if machine_slug.is_empty() {
                        "peer"
                    } else {
                        &machine_slug
                    },
                    safe_remote_fname
                );
                let local_rel = format!("keep-favicons/{}", local_name);
                let app_home = self.paths.app_home.clone();
                let nonce = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                tokio::task::spawn_blocking(move || -> std::io::Result<()> {
                    let dir = app_home.join("keep-favicons");
                    std::fs::create_dir_all(&dir)?;
                    let tmp = dir.join(format!(
                        ".{}.{}.{}.tmp",
                        local_name,
                        std::process::id(),
                        nonce
                    ));
                    std::fs::write(&tmp, &bytes)?;
                    std::fs::rename(&tmp, dir.join(&local_name))?;
                    Ok(())
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(json!({ "ok": true, "localPath": local_rel }))
            }
            DomainRequest::ProjectRefreshFavicons { keys, .. } => {
                let store = Arc::clone(&self.store);
                let events = self.events.clone();
                let app_home = self.paths.app_home.clone();
                let cid = core_id.clone();
                let done = tokio::task::spawn_blocking(move || {
                    let mut projects = store.list_projects()?;
                    projects.retain(|key, project| {
                        project.machine.is_none()
                            && keys.as_ref().is_none_or(|keys| keys.contains(key))
                    });
                    Ok::<_, crate::store::StoreError>(refresh_favicons_blocking(
                        &store,
                        Some(&events),
                        &cid,
                        &app_home,
                        projects.into_values().collect(),
                    ))
                })
                .await
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(json!({
                    "seq": self.store.head_seq().unwrap_or(0),
                    "checked": done.checked,
                    "found": done.found,
                    "changed": done.changed,
                    "skipped": done.skipped,
                }))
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
            DomainRequest::SettingsUpdate { patch, scope, .. } => {
                let is_fleet = scope.as_deref() == Some("fleet");
                let validated = if is_fleet {
                    validate_fleet_settings_patch(&patch)
                } else {
                    validate_settings_patch(&patch)
                }
                .map_err(|e| RpcErr::new("invalid_params", e.to_string()))?;
                let ev = if is_fleet {
                    self.store.update_fleet_settings_patch_with_bus(
                        &core_id,
                        &validated,
                        Some(&self.events),
                    )
                } else {
                    self.store.update_settings_patch_with_bus(
                        &core_id,
                        &validated,
                        Some(&self.events),
                    )
                }
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                self.scheduler_notify.notify_one();
                if is_fleet {
                    self.spawn_fleet_sync_broadcast(None);
                }
                let mut clean_settings = ev.payload.clone();
                let overrides = clean_settings
                    .as_object_mut()
                    .and_then(|m| m.remove("__settingsOverrides"))
                    .unwrap_or_else(|| json!({}));
                let fleet = clean_settings
                    .as_object_mut()
                    .and_then(|m| m.remove("__fleetSettings"))
                    .unwrap_or_else(|| json!({}));
                Ok(json!({
                    "seq": ev.seq,
                    "settings": clean_settings,
                    "settings_overrides": overrides,
                    "fleet_settings": fleet
                }))
            }
            DomainRequest::SettingsResetMachine { key, scope, .. } => {
                let is_fleet = scope.as_deref() == Some("fleet");
                let ev = if is_fleet {
                    if let Some(ref k) = key {
                        if !FLEET_SYNCED_KEYS.contains(&k.as_str()) {
                            return Err(RpcErr::new(
                                "invalid_params",
                                format!("Setting key '{}' cannot reset on fleet scope", k),
                            ));
                        }
                        self.store.reset_fleet_settings_keys_with_bus(
                            &core_id,
                            &[k.as_str()],
                            Some(&self.events),
                        )
                    } else {
                        self.store.reset_fleet_settings_keys_with_bus(
                            &core_id,
                            FLEET_SYNCED_KEYS,
                            Some(&self.events),
                        )
                    }
                } else if let Some(ref k) = key {
                    self.store.reset_settings_keys_with_bus(
                        &core_id,
                        &[k.as_str()],
                        Some(&self.events),
                    )
                } else {
                    let reset_keys = if scope.as_deref() == Some("machine") {
                        MACHINE_AND_FLEET_RESET_KEYS
                    } else {
                        MACHINE_SCOPED_KEYS
                    };
                    self.store.reset_settings_keys_with_bus(
                        &core_id,
                        reset_keys,
                        Some(&self.events),
                    )
                }
                .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;

                self.scheduler_notify.notify_one();
                if is_fleet {
                    self.spawn_fleet_sync_broadcast(None);
                }
                let mut clean_settings = ev.payload.clone();
                let overrides = clean_settings
                    .as_object_mut()
                    .and_then(|m| m.remove("__settingsOverrides"))
                    .unwrap_or_else(|| json!({}));
                let fleet = clean_settings
                    .as_object_mut()
                    .and_then(|m| m.remove("__fleetSettings"))
                    .unwrap_or_else(|| json!({}));
                Ok(json!({
                    "seq": ev.seq,
                    "settings": clean_settings,
                    "settings_overrides": overrides,
                    "fleet_settings": fleet
                }))
            }
            DomainRequest::SettingsSyncFleet { entries, .. } => {
                let mut validated = BTreeMap::new();
                for (k, v) in entries {
                    if !FLEET_SYNCED_KEYS.contains(&k.as_str()) {
                        continue;
                    }
                    let clean = validate_fleet_setting_entry(&k, &v)
                        .map_err(|e| RpcErr::new("invalid_params", e.to_string()))?;
                    validated.insert(k, clean);
                }
                let (changed, _) = self
                    .store
                    .merge_fleet_settings_with_bus(&core_id, &validated, Some(&self.events))
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                if changed {
                    self.scheduler_notify.notify_one();
                    self.spawn_fleet_sync_broadcast(None);
                }
                let current_entries = self
                    .store
                    .list_fleet_setting_entries()
                    .map_err(|e| RpcErr::new("internal_error", e.to_string()))?;
                Ok(
                    json!({ "changed": changed, "entries": fleet_entries_for_wire(current_entries) }),
                )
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
                let res = tokio::task::spawn_blocking(move || {
                    list_dirs_with_options(
                        &path,
                        show_hidden,
                        offset,
                        limit,
                        &query,
                        ListDirsOptions {
                            prefetch_children,
                            fallback_to_home,
                        },
                    )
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
                let s = self.store.get_settings_map().unwrap_or_default();
                if root_specs.is_empty() {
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
                    discover_repos_with_settings(limit, &root_specs, &s)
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
            DomainRequest::FsBranches { folder, .. } => {
                let res = tokio::task::spawn_blocking(move || list_branches(&folder))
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
                base_ref,
                expected_branch,
                expected_repo,
                is_scratch,
                agent,
                name,
                prompt_text,
                ..
            } => {
                let existed_before =
                    !folder.trim().is_empty() && std::path::Path::new(&folder).exists();
                let canon_req = canonical_worktree_key(&folder);
                let removing_before = self
                    .tab_locks
                    .find_removing_worktree_root(&canon_req)
                    .is_some();
                let _wt_guard = match worktree_lock_key_for_folder(&folder, &self.tab_locks).await {
                    Some(wt_key) => Some(self.tab_locks.lock(&wt_key).await),
                    None => None,
                };
                if let Some(branch) = expected_branch.clone() {
                    let checkout = folder.clone();
                    tokio::task::spawn_blocking(move || {
                        checkout_mismatch(&checkout, &branch, expected_repo.as_deref())
                    })
                    .await
                    .map_err(|e| RpcErr::internal_error(e.to_string()))?
                    .map_err(|e| RpcErr::internal_error(e.best_message()))?
                    .map_or(Ok(()), |why| Err(RpcErr::new("worktree_changed", why)))?;
                }
                if self
                    .tab_locks
                    .find_removing_worktree_root(&canon_req)
                    .is_some()
                    || ((removing_before || existed_before)
                        && !std::path::Path::new(&folder).exists())
                {
                    return Ok(json!({
                        "ok": false,
                        "error": "Worktree is currently being removed or no longer exists",
                    }));
                }
                let wt_guard_held = _wt_guard.is_some();
                let settings = self.store.get_settings_map().unwrap_or_default();
                let app_home = self.paths.app_home.clone();
                let mut res = tokio::task::spawn_blocking(move || {
                    prepare_thread_workspace(
                        &folder,
                        worktree_mode.as_deref(),
                        branch_name.as_deref(),
                        base_ref.as_deref(),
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
                if res.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                    if let Some(branch) = expected_branch {
                        res["verifiedBranch"] = json!(branch);
                    }
                    let is_wt_out = res
                        .get("isWorktree")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let out_canon = res
                        .get("folder")
                        .and_then(|v| v.as_str())
                        .filter(|_| is_wt_out || wt_guard_held)
                        .map(canonical_worktree_key)
                        .filter(|k| !k.is_empty());
                    let mut reserve_paths: Vec<String> = Vec::new();
                    if let Some(oc) = out_canon {
                        reserve_paths.push(oc);
                    }
                    if wt_guard_held && !canon_req.is_empty() {
                        #[cfg(windows)]
                        let dup = reserve_paths
                            .iter()
                            .any(|p| p.eq_ignore_ascii_case(&canon_req));
                        #[cfg(not(windows))]
                        let dup = reserve_paths.iter().any(|p| p == &canon_req);
                        if !dup {
                            reserve_paths.push(canon_req);
                        }
                    }
                    for path in reserve_paths {
                        self.tab_locks
                            .lease_worktree(&path, std::time::Duration::from_secs(3));
                    }
                }
                Ok(res)
            }
            DomainRequest::GitFetch { folder, .. } => {
                let res = tokio::task::spawn_blocking(move || git_fetch_prune(&folder))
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
                    .clamp(5, 3600);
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
                let res = run_storage_cleanup(&self.coordinator, &self.core_client, force).await;
                *self.last_cleanup.write().await = res.clone();
                Ok(res)
            }
            DomainRequest::SessionHandoffPreflight {
                tab_id,
                src_machine,
                target_machine,
                mode,
                code_scope,
                cross_agent_fallback,
                target_agent,
                include_gitignored,
                ..
            } => {
                self.handoff
                    .preflight(
                        self,
                        json!({
                            "tabId": tab_id,
                            "srcMachine": src_machine,
                            "targetMachine": target_machine,
                            "mode": mode,
                            "codeScope": code_scope,
                            "crossAgentFallback": cross_agent_fallback,
                            "targetAgent": target_agent,
                            "includeGitignored": include_gitignored,
                        }),
                    )
                    .await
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
                self.handoff
                    .start(
                        self,
                        StartParamsInput {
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
                        },
                    )
                    .await
            }
            DomainRequest::SessionHandoffCancel { transfer_id, .. } => {
                self.handoff.cancel(self, &transfer_id).await
            }
            DomainRequest::SessionHandoffRetry { transfer_id, .. } => {
                self.handoff.retry(self, &transfer_id).await
            }
            DomainRequest::SessionHandoffStatus { transfer_id, .. } => {
                self.handoff.status(self, transfer_id).await
            }
            DomainRequest::SessionHandoffDismissBanner { tab_id, .. } => {
                self.handoff.dismiss_banner(self, &tab_id).await
            }
            req @ (DomainRequest::HandoffPeerProbe { .. }
            | DomainRequest::HandoffPeerCapture { .. }
            | DomainRequest::HandoffPeerPrepareStream { .. }
            | DomainRequest::HandoffPeerStageChunk { .. }
            | DomainRequest::HandoffPeerMaterialize { .. }
            | DomainRequest::HandoffPeerActivate { .. }
            | DomainRequest::HandoffPeerFinalizeSource { .. }
            | DomainRequest::HandoffPeerRollback { .. }) => {
                self.execute_local_handoff_peer(req).await
            }
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            DomainRequest::UiInstances => Ok(self.ui_bridge.list_instances()),
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            DomainRequest::UiSnapshot { params } => self.ui_bridge.snapshot(params).await,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            DomainRequest::UiQuery { params } => self.ui_bridge.query(params).await,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            DomainRequest::UiAct { params } => self.ui_bridge.act(params).await,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            DomainRequest::UiWaitSettle { params } => self.ui_bridge.wait_settle(params).await,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            DomainRequest::UiEvents { since_seq, limit } => {
                Ok(self.ui_bridge.list_events(since_seq, limit))
            }
        }
    }

    async fn rebuild_live_forest(&self) -> Result<LiveForest<'_>, RpcErr> {
        self.coordinator
            .rebuild_live_forest(&self.core_client)
            .await
            .map_err(|e| RpcErr::new("internal_error", e.to_string()))
    }

    /// Projects every session from the current Core state and tables.
    async fn read_live(&self) -> Result<LiveRead, RpcErr> {
        let live = self.rebuild_live_forest().await?;
        let sessions = live.views();
        Ok(LiveRead {
            core: live.core,
            tables: live.tables,
            sessions,
        })
    }

    async fn refresh_live_sessions(&self) -> BTreeMap<String, SessionView> {
        self.read_live()
            .await
            .map(|read| read.sessions)
            .unwrap_or_default()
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
        SessionCoordinator::transition_ctx_from_settings(now_ms(), settings)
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
                    let mut pstate = self.peers_state.write().await;
                    if !desired.contains_key(&k) {
                        pstate.remove(&k);
                    } else if let Some(entry) = pstate.get_mut(&k) {
                        // Preserve last-known snapshot while unreachable / needs_login so offline bindings stay visible.
                        entry.generation = self.next_peer_gen.fetch_add(1, Ordering::Relaxed) + 1;
                    }
                }
            }

            for (cid, (name, target, via, session, hc_state)) in desired {
                if hc_state == "unreachable" || hc_state == "needs_login" {
                    let generation = self.next_peer_gen.fetch_add(1, Ordering::Relaxed) + 1;
                    let prev_seq = self
                        .peers_state
                        .read()
                        .await
                        .get(&cid)
                        .and_then(|e| e.status.as_ref())
                        .map(|s| s.head_seq)
                        .unwrap_or(0);
                    update_peer_status_guarded(
                        self,
                        generation,
                        None,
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
                            ..Default::default()
                        },
                    )
                    .await;
                    continue;
                }
                if conns.contains_key(&cid) {
                    continue;
                }
                let generation = self.next_peer_gen.fetch_add(1, Ordering::Relaxed) + 1;
                {
                    let mut pstate = self.peers_state.write().await;
                    let entry = pstate.entry(cid.clone()).or_default();
                    entry.generation = generation;
                }
                let (req_tx, req_rx) = mpsc::channel(256);
                let (stop_tx, stop_rx) = watch::channel(false);
                let retry_notify = Arc::new(Notify::new());
                conns.insert(
                    cid.clone(),
                    PeerConnection {
                        core_id: cid.clone(),
                        local_alias: name.clone(),
                        target: target.clone(),
                        via,
                        session: session.clone(),
                        generation,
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
                        generation,
                        req_rx,
                        stop_rx,
                        retry_notify,
                    )
                    .await;
                });
            }
        }
        .instrument(span)
        .await
    }
}

fn init_session_from_doc(
    tab_id: &str,
    space_id: &str,
    tab_title: &str,
    now_ms: i64,
) -> SessionAggregate {
    let trimmed = tab_title.trim();
    let mut row = SessionAggregate::new_default(tab_id, now_ms).to_persisted_row();
    if !space_id.trim().is_empty() {
        row.space_id = space_id.trim().to_string();
    }
    if !trimmed.is_empty() && !trimmed.chars().all(|c| c.is_ascii_digit()) {
        row.title = trimmed.to_string();
    }
    SessionAggregate::from_persisted_row(row)
}

fn map_resume_err(e: ResumeError) -> RpcErr {
    match e {
        ResumeError::InvalidInput(msg) => RpcErr::new("invalid_params", msg),
        ResumeError::NotFound(msg) => RpcErr::new("not_found", msg),
        ResumeError::Deleted => RpcErr::new("session_deleted", "Session was deleted"),
        ResumeError::CoreDisconnected(msg) => RpcErr::new("core_disconnected", msg),
        ResumeError::Internal(msg) => RpcErr::new("internal_error", msg),
    }
}

fn map_delete_err(e: DeleteSessionError) -> RpcErr {
    match e {
        DeleteSessionError::CoreDisconnected(msg) => RpcErr::new("core_disconnected", msg),
        DeleteSessionError::Internal(msg) => RpcErr::new("internal_error", msg),
    }
}

pub(crate) fn map_mutation_err(e: StoreMutationError) -> RpcErr {
    match e {
        StoreMutationError::Store(se) => RpcErr::new("internal_error", se.to_string()),
        StoreMutationError::Domain(de) => match de {
            DomainError::SessionBusy => RpcErr::new(
                de.code(),
                "Session is actively working or waiting for approval",
            ),
            DomainError::SessionDeleted => RpcErr::new(de.code(), "Session was deleted"),
            DomainError::ProjectDeleted(ref k) => {
                RpcErr::new(de.code(), format!("Project was deleted: {}", k))
            }
            DomainError::NotFound(ref id) => {
                RpcErr::new(de.code(), format!("Session not found: {}", id))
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

fn parse_fallback_snapshot(tab_id: &str, val: Value) -> Option<SessionSnapshot> {
    let obj = val.as_object()?;
    let get_s = |camel: &str, snake: &str| {
        obj.get(camel)
            .or_else(|| obj.get(snake))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    };
    let get_first = |keys: &[&str]| {
        keys.iter()
            .find_map(|k| {
                obj.get(*k)
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
            })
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
    let pane_layout = obj
        .get("paneLayout")
        .or_else(|| obj.get("pane_layout"))
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    Some(SessionSnapshot {
        tab_id: {
            let t = get_s("tabId", "tab_id");
            if t.is_empty() { tab_id.to_string() } else { t }
        },
        agent: get_s("agent", "agent"),
        machine: None,
        transcript_id: get_first(&["transcriptId", "transcript_id", "sessionId", "session_id"]),
        pending_transcript_id: {
            let p = get_first(&[
                "pendingTranscriptId",
                "pending_transcript_id",
                "pendingSessionId",
                "pending_session_id",
            ]);
            (!p.is_empty()).then_some(p)
        },
        transcript_file: get_first(&[
            "transcriptFile",
            "transcript_file",
            "sessionFile",
            "session_file",
        ]),
        transcript_file_exists: obj
            .get("transcriptFileExists")
            .or_else(|| obj.get("transcript_file_exists"))
            .or_else(|| obj.get("sessionFileExists"))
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
        pane_layout,
    })
}

fn alias_project_keys_in_settings_obj(obj: &mut Map<String, Value>, alias: &str) {
    let prefix = format!("{}::", alias);
    if let Some(Value::Array(arr)) = obj.get_mut("projectOrder") {
        for item in arr.iter_mut() {
            if let Some(s) = item.as_str().map(str::to_string)
                && let Some(rest) = s.strip_prefix("local::")
            {
                *item = Value::String(format!("{}{}", prefix, rest));
            }
        }
    }
    for &key in PROJECT_OVERRIDE_MAP_KEYS {
        if let Some(Value::Object(ov)) = obj.get_mut(key) {
            let old = std::mem::take(ov);
            for (k, v) in old {
                let nk = if let Some(rest) = k.strip_prefix("local::") {
                    format!("{}{}", prefix, rest)
                } else {
                    k
                };
                ov.insert(nk, v);
            }
        }
    }
}

fn stamp_session_view_machine(view: &mut SessionView, alias: &str) {
    view.machine = Some(alias.to_string());
    if let Some(ref mut sn) = view.snapshot {
        sn.machine = Some(alias.to_string());
    }
    for c in view
        .children
        .items
        .iter_mut()
        .chain(&mut view.recent_failed_children)
        .filter(|c| runs_on_the_threads_machine(&c.address))
    {
        c.machine = Some(alias.to_string());
    }
}

/// Core qualifies the address of a child that runs on another machine than its thread.
fn runs_on_the_threads_machine(address: &str) -> bool {
    !address.contains('/')
}

fn stamp_child_json_obj(child: &mut Value, alias: &str) {
    if let Some(co) = child.as_object_mut()
        && co
            .get("address")
            .and_then(Value::as_str)
            .is_some_and(runs_on_the_threads_machine)
    {
        co.insert("machine".into(), Value::String(alias.to_string()));
    }
}

fn stamp_session_view_json_obj(view_obj: &mut Map<String, Value>, alias: &str) {
    view_obj.insert("machine".into(), Value::String(alias.to_string()));
    if let Some(snap_obj) = view_obj.get_mut("snapshot").and_then(|s| s.as_object_mut()) {
        snap_obj.insert("machine".into(), Value::String(alias.to_string()));
    }
    if let Some(items) = view_obj
        .get_mut("children")
        .and_then(|c| c.as_object_mut())
        .and_then(|c| c.get_mut("items"))
        .and_then(|i| i.as_array_mut())
    {
        for child in items {
            stamp_child_json_obj(child, alias);
        }
    }
    for rkey in ["recentFailedChildren", "recent_failed_children"] {
        if let Some(arr) = view_obj.get_mut(rkey).and_then(|v| v.as_array_mut()) {
            for child in arr {
                stamp_child_json_obj(child, alias);
            }
        }
    }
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
            if let Some(s_obj) = snap_obj.get_mut("settings").and_then(|v| v.as_object_mut()) {
                alias_project_keys_in_settings_obj(s_obj, alias);
            }
            for ov_key in ["settings_overrides", "settingsOverrides"] {
                if let Some(ov_obj) = snap_obj.get_mut(ov_key).and_then(|v| v.as_object_mut()) {
                    alias_project_keys_in_settings_obj(ov_obj, alias);
                }
            }
        }
    }
    if let Some(settings_obj) = obj.get_mut("settings").and_then(|v| v.as_object_mut()) {
        alias_project_keys_in_settings_obj(settings_obj, alias);
    }
    for ov_key in ["settings_overrides", "settingsOverrides"] {
        if let Some(ov_obj) = obj.get_mut(ov_key).and_then(|v| v.as_object_mut()) {
            alias_project_keys_in_settings_obj(ov_obj, alias);
        }
    }
    if let Some(sess_obj) = obj.get_mut("session").and_then(|s| s.as_object_mut()) {
        stamp_session_view_json_obj(sess_obj, alias);
    }
    if let Some(sessions_obj) = obj.get_mut("sessions").and_then(|s| s.as_object_mut()) {
        for view_val in sessions_obj.values_mut() {
            if let Some(view_obj) = view_val.as_object_mut() {
                stamp_session_view_json_obj(view_obj, alias);
            }
        }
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
    if let Some(pr_val) = obj.get_mut("pr") {
        if let Some(arr) = pr_val.as_array_mut() {
            for item in arr {
                if let Some(rec_obj) = item.as_object_mut() {
                    rec_obj.insert("machine".into(), Value::String(alias.to_string()));
                }
            }
        } else if let Some(pr_obj) = pr_val.as_object_mut() {
            for v in pr_obj.values_mut() {
                if let Some(rec_obj) = v.as_object_mut() {
                    rec_obj.insert("machine".into(), Value::String(alias.to_string()));
                }
            }
            if pr_obj.contains_key("url") || pr_obj.contains_key("root") {
                pr_obj.insert("machine".into(), Value::String(alias.to_string()));
            }
        }
    }
    if let Some(events_arr) = obj.get_mut("events").and_then(|v| v.as_array_mut()) {
        for ev in events_arr {
            if let Some(ev_obj) = ev.as_object_mut() {
                let kind = ev_obj
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if let Some(payload) = ev_obj.get_mut("payload") {
                    stamp_patch_payload_machine(&kind, payload, alias);
                }
            }
        }
    }
}

fn stamp_machine_alias(snap: &mut MachineStateSnapshot, alias: &str) {
    snap.machine = Some(alias.to_string());
    if let Some(settings_obj) = snap.settings.as_object_mut() {
        alias_project_keys_in_settings_obj(settings_obj, alias);
    }
    alias_project_keys_in_settings_obj(&mut snap.settings_overrides, alias);
    for proj in snap.projects.values_mut() {
        proj.machine = Some(alias.to_string());
    }
    for view in snap.sessions.values_mut() {
        stamp_session_view_machine(view, alias);
    }
    for gi in snap.git_cache.values_mut() {
        gi.machine = Some(alias.to_string());
    }
    for pr in snap.pr_cache.values_mut() {
        pr.machine = Some(alias.to_string());
    }
}

fn strip_bare_space_id(space_id: &str) -> &str {
    space_id
        .rsplit_once("::")
        .map(|(_, r)| r)
        .or_else(|| space_id.rsplit_once('/').map(|(_, r)| r))
        .unwrap_or(space_id)
}

fn stamp_patch_payload_machine(kind: &str, payload: &mut Value, alias: &str) {
    if let Some(obj) = payload.as_object_mut() {
        if kind == "upsert_project" || kind == "upsert_git_cache" || kind == "upsert_pr_cache" {
            obj.insert("machine".into(), Value::String(alias.to_string()));
        }
        if kind == "upsert_session" {
            stamp_session_view_json_obj(obj, alias);
        }
        if kind == "update_settings" {
            alias_project_keys_in_settings_obj(obj, alias);
            if let Some(ov_obj) = obj
                .get_mut("__settingsOverrides")
                .and_then(|v| v.as_object_mut())
            {
                alias_project_keys_in_settings_obj(ov_obj, alias);
            }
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
        "upsert_session" => {
            if let Ok(mut view) = serde_json::from_value::<SessionView>(payload.clone()) {
                stamp_session_view_machine(&mut view, alias);
                let key = if !view.id.is_empty() {
                    view.id.clone()
                } else {
                    entity_id.to_string()
                };
                snap.deleted_tabs.retain(|id| id != &key);
                snap.sessions.insert(key, view);
            }
        }
        "remove_session" => {
            snap.sessions.remove(entity_id);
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
                if let Some(Value::Object(mut ov)) = clean.remove("__settingsOverrides") {
                    alias_project_keys_in_settings_obj(&mut ov, alias);
                    snap.settings_overrides = ov;
                }
                if let Some(Value::Object(fs)) = clean.remove("__fleetSettings") {
                    snap.fleet_settings = fs;
                }
                alias_project_keys_in_settings_obj(&mut clean, alias);
                snap.settings = Value::Object(clean);
            }
        }
        _ => {}
    }
}

async fn emit_remote_session_upserted(
    hub: &Hub,
    generation: u64,
    core_id: &str,
    local_alias: &str,
    seq: Option<i64>,
    mut view: SessionView,
) {
    stamp_session_view_machine(&mut view, local_alias);
    {
        let mut pstate = hub.peers_state.write().await;
        if let Some(entry) = pstate.get_mut(core_id)
            && entry.generation <= generation
        {
            if let Some(snap_arc) = entry.snapshot.as_mut() {
                let snap = Arc::make_mut(snap_arc);
                if let Some(s) = seq
                    && s > snap.head_seq
                {
                    snap.head_seq = s;
                }
                snap.deleted_tabs.retain(|id| id != &view.id);
                snap.sessions.insert(view.id.clone(), view.clone());
            }
            if let (Some(s), Some(ref mut st)) = (seq, entry.status.as_mut()) {
                st.head_seq = st.head_seq.max(s);
            }
        }
    }
    let _ = hub.events.send(DomainEvent::SessionUpserted {
        core_id: core_id.to_string(),
        machine: Some(local_alias.to_string()),
        seq,
        session: Box::new(view),
    });
}

/// Applies a `session.upserted` event of a synced connection. The peer can have built its view
/// before the state that is cached (a sync answer and the events around it are not ordered), and
/// `(revision, live_epoch)` tells. The cache must come from this connection's sync: an older peer
/// counts epochs from zero after a restart, but a restart also ends the connection.
async fn emit_remote_live_view(
    hub: &Hub,
    generation: u64,
    core_id: &str,
    local_alias: &str,
    seq: Option<i64>,
    mut view: SessionView,
) {
    if let Some(snap) = hub
        .peers_state
        .read()
        .await
        .get(core_id)
        .and_then(|entry| entry.snapshot.as_ref())
    {
        match snap.sessions.get(&view.id) {
            Some(known)
                if (known.revision, known.live_epoch) > (view.revision, view.live_epoch) =>
            {
                if seq.is_none() {
                    return;
                }
                // Subscribers still need the seq, so it carries the newer view.
                view = known.clone();
            }
            // Creating a session has a seq: a live view cannot bring a deleted one back.
            None if seq.is_none() && snap.deleted_tabs.contains(&view.id) => return,
            _ => {}
        }
    }
    emit_remote_session_upserted(hub, generation, core_id, local_alias, seq, view).await;
}

/// Replaces the peer's cached sessions with the ones a delta read returned, and publishes what
/// the replayed delta events did not carry to subscribers. Live-only view changes have no persisted
/// event; each goes out as a live (unsequenced) one. Creating and deleting a session always has one,
/// so a session that appears or disappears without it leaves the event history: subscribers cannot
/// order such a change, and get the whole state, as after a full read.
async fn replace_remote_sessions(
    hub: &Hub,
    generation: u64,
    core_id: &str,
    local_alias: &str,
    mut sessions: BTreeMap<String, SessionView>,
) {
    for view in sessions.values_mut() {
        stamp_session_view_machine(view, local_alias);
    }
    // Compare, cache and publish under one generation check, like a full snapshot.
    let mut pstate = hub.peers_state.write().await;
    let Some(snap_arc) = pstate
        .get_mut(core_id)
        .filter(|entry| entry.generation <= generation)
        .and_then(|entry| entry.snapshot.as_mut())
    else {
        return;
    };
    let snap = Arc::make_mut(snap_arc);
    let previous = std::mem::replace(&mut snap.sessions, sessions);
    if !previous.keys().eq(snap.sessions.keys()) {
        snap.deleted_tabs
            .retain(|id| !snap.sessions.contains_key(id));
        for tab_id in previous.into_keys() {
            if !snap.sessions.contains_key(&tab_id) && !snap.deleted_tabs.contains(&tab_id) {
                snap.deleted_tabs.push(tab_id);
            }
        }
        let _ = hub.events.send(DomainEvent::StateSnapshot {
            core_id: core_id.to_string(),
            snapshot: Box::new(snap.clone()),
        });
        return;
    }
    for (tab_id, view) in &snap.sessions {
        if previous
            .get(tab_id)
            .is_some_and(|prev| session_views_equal_ignoring_epoch(prev, view))
        {
            continue;
        }
        let _ = hub.events.send(DomainEvent::SessionUpserted {
            core_id: core_id.to_string(),
            machine: Some(local_alias.to_string()),
            seq: None,
            session: Box::new(view.clone()),
        });
    }
}

/// The states that `active_handoffs` lists.
fn is_open_handoff(tr: &HandoffTransferView) -> bool {
    matches!(
        tr.status.as_str(),
        "queued_busy" | "running" | "staged" | "activated" | "failed"
    )
}

/// Caches a change of a handoff that the peer's daemon runs, and relays it.
async fn emit_remote_handoff(
    hub: &Hub,
    generation: u64,
    core_id: &str,
    local_alias: &str,
    transfer: HandoffTransferView,
) {
    let mut pstate = hub.peers_state.write().await;
    let Some(entry) = pstate
        .get_mut(core_id)
        .filter(|entry| entry.generation <= generation)
    else {
        return;
    };
    if let Some(snap_arc) = entry.snapshot.as_mut() {
        let handoffs = &mut Arc::make_mut(snap_arc).active_handoffs;
        if let Some(i) = handoffs.iter().position(|held| held.id == transfer.id) {
            if handoffs[i].updated_at_ms > transfer.updated_at_ms {
                return;
            }
            handoffs.remove(i);
        }
        if is_open_handoff(&transfer) {
            handoffs.insert(0, transfer.clone());
        }
    }
    let _ = hub.events.send(DomainEvent::HandoffUpdated {
        core_id: core_id.to_string(),
        machine: Some(local_alias.to_string()),
        transfer: Box::new(transfer),
    });
}

/// Installs the handoffs of a peer's catch-up. The end of one that is missing was not received, so
/// it is published as the peer's whole state.
async fn replace_remote_handoffs(
    hub: &Hub,
    generation: u64,
    core_id: &str,
    local_alias: &str,
    handoffs: Vec<HandoffTransferView>,
) {
    let mut pstate = hub.peers_state.write().await;
    let Some(snap) = pstate
        .get_mut(core_id)
        .filter(|entry| entry.generation <= generation)
        .and_then(|entry| entry.snapshot.as_mut())
        .map(Arc::make_mut)
    else {
        return;
    };
    let previous = std::mem::replace(&mut snap.active_handoffs, handoffs);
    let is_listed =
        |id: &str| -> bool { snap.active_handoffs.iter().any(|listed| listed.id == id) };
    if previous.iter().any(|held| !is_listed(&held.id)) {
        let _ = hub.events.send(DomainEvent::StateSnapshot {
            core_id: core_id.to_string(),
            snapshot: Box::new(snap.clone()),
        });
        return;
    }
    for transfer in &snap.active_handoffs {
        if !previous.contains(transfer) {
            let _ = hub.events.send(DomainEvent::HandoffUpdated {
                core_id: core_id.to_string(),
                machine: Some(local_alias.to_string()),
                transfer: Box::new(transfer.clone()),
            });
        }
    }
}

/// Whether the copy of a peer lists handoffs. An older peer does not tell in its catch-up whether
/// they have ended.
async fn holds_remote_handoffs(hub: &Hub, core_id: &str) -> bool {
    hub.peers_state
        .read()
        .await
        .get(core_id)
        .and_then(|entry| entry.snapshot.as_ref())
        .is_some_and(|snap| !snap.active_handoffs.is_empty())
}

async fn emit_remote_session_removed(
    hub: &Hub,
    generation: u64,
    core_id: &str,
    local_alias: &str,
    seq: Option<i64>,
    tab_id: String,
) {
    {
        let mut pstate = hub.peers_state.write().await;
        if let Some(entry) = pstate.get_mut(core_id)
            && entry.generation <= generation
        {
            if let Some(snap_arc) = entry.snapshot.as_mut() {
                let snap = Arc::make_mut(snap_arc);
                if let Some(s) = seq
                    && s > snap.head_seq
                {
                    snap.head_seq = s;
                }
                snap.sessions.remove(&tab_id);
                if !tab_id.is_empty() && !snap.deleted_tabs.iter().any(|id| id == &tab_id) {
                    snap.deleted_tabs.push(tab_id.clone());
                }
            }
            if let (Some(s), Some(ref mut st)) = (seq, entry.status.as_mut()) {
                st.head_seq = st.head_seq.max(s);
            }
        }
    }
    let _ = hub.events.send(DomainEvent::SessionRemoved {
        core_id: core_id.to_string(),
        machine: Some(local_alias.to_string()),
        seq,
        tab_id,
    });
}

#[allow(clippy::too_many_arguments)]
async fn emit_remote_patch(
    hub: &Hub,
    generation: u64,
    core_id: &str,
    local_alias: &str,
    seq: i64,
    kind: String,
    entity_id: String,
    mut payload: Value,
) {
    if kind == "upsert_session" {
        if let Ok(view) = serde_json::from_value::<SessionView>(payload) {
            emit_remote_session_upserted(hub, generation, core_id, local_alias, Some(seq), view)
                .await;
        }
        return;
    }
    if kind == "remove_session" {
        emit_remote_session_removed(hub, generation, core_id, local_alias, Some(seq), entity_id)
            .await;
        return;
    }
    stamp_patch_payload_machine(&kind, &mut payload, local_alias);
    {
        let mut pstate = hub.peers_state.write().await;
        if let Some(entry) = pstate.get_mut(core_id)
            && entry.generation <= generation
        {
            if let Some(snap_arc) = entry.snapshot.as_mut() {
                let snap = Arc::make_mut(snap_arc);
                apply_remote_patch_to_snapshot(snap, seq, &kind, &entity_id, &payload, local_alias);
            }
            if let Some(ref mut st) = entry.status {
                st.head_seq = st.head_seq.max(seq);
            }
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

async fn exchange_peer_request(
    req_tx: &mpsc::Sender<PeerRpcRequest>,
    id: String,
    req: DomainRequest,
    wait_timeout: Duration,
) -> Result<Value, RpcErr> {
    let delivery = Arc::new(PeerDelivery {
        deadline: tokio::time::Instant::now() + wait_timeout,
        phase: AtomicU8::new(PEER_QUEUED),
    });
    let _withdraw_on_drop = WithdrawPeerRequest(&delivery);
    let (reply, rx) = oneshot::channel();
    let exchange = async {
        req_tx
            .send(PeerRpcRequest {
                id,
                req,
                reply,
                delivery: Arc::clone(&delivery),
            })
            .await
            .map_err(|_| ())?;
        rx.await.map_err(|_| ())
    };
    let result = tokio::time::timeout_at(delivery.deadline, exchange).await;
    match result {
        Ok(Ok(reply)) => reply,
        _ if !delivery.withdraw() => Err(RpcErr::peer_not_sent(
            "Peer request did not reach the writer",
        )),
        Err(_) => Err(RpcErr::new("timeout", "Remote peer request timed out")),
        Ok(Err(())) => Err(RpcErr::new("disconnected", "Remote peer dropped response")),
    }
}

async fn hand_off_peer_request(
    request: PeerRpcRequest,
    out_tx: &mpsc::Sender<String>,
    frame: String,
    pending: &mut HashMap<String, PeerRpcReply>,
) -> bool {
    let PeerRpcRequest {
        id,
        mut reply,
        delivery,
        ..
    } = request;
    let permit = tokio::select! {
        _ = reply.closed() => return true,
        permit = out_tx.reserve() => permit,
    };
    let Ok(permit) = permit else {
        let _ = reply.send(Err(RpcErr::peer_not_sent("Peer writer closed")));
        return false;
    };
    // The timeout and the writer compete for ownership only once a write slot is available.
    if !reply.is_closed() && delivery.try_handoff() {
        permit.send(frame);
        pending.insert(id, reply);
    }
    true
}

fn fail_pending_peer_requests(pending: HashMap<String, PeerRpcReply>, msg: &str) {
    for (_, tx) in pending {
        let _ = tx.send(Err(RpcErr::new("disconnected", msg)));
    }
}

fn drain_queued_peer_requests(req_rx: &mut mpsc::Receiver<PeerRpcRequest>, code: &str, msg: &str) {
    while let Ok(request) = req_rx.try_recv() {
        let err = if code == "target_offline" {
            RpcErr::peer_not_sent(msg)
        } else {
            RpcErr::new(code, msg)
        };
        let _ = request.reply.send(Err(err));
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
    hub_shutdown: &mut watch::Receiver<bool>,
) -> bool {
    if *stop_rx.borrow() || *hub_shutdown.borrow() {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(delay) => false,
        _ = retry_notify.notified() => false,
        res = stop_rx.changed() => res.is_err() || *stop_rx.borrow(),
        res = hub_shutdown.changed() => res.is_err() || *hub_shutdown.borrow(),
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
    generation: u64,
    mut req_rx: mpsc::Receiver<PeerRpcRequest>,
    mut stop_rx: watch::Receiver<bool>,
    retry_notify: Arc<Notify>,
) {
    const PEER_SYNC_TIMEOUT: Duration = Duration::from_secs(15);
    const MAX_BUFFERED_PATCHES: usize = 2048;

    let mut hub_shutdown = hub.subscribe_shutdown();
    let mut backoff_ms = 1000u64;
    let mut last_seq: i64 = 0;
    let mut history = PeerHistory::default();

    loop {
        if *stop_rx.borrow() || *hub_shutdown.borrow() {
            break;
        }
        update_peer_status_guarded(
            &hub,
            generation,
            Some(&stop_rx),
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
                ..Default::default()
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
                update_peer_status_guarded(
                    &hub,
                    generation,
                    Some(&stop_rx),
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
                        ..Default::default()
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
                "IPQoS=lowdelay",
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
        cmd.kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let err_msg = e.to_string();
                drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
                update_peer_status_guarded(
                    &hub,
                    generation,
                    Some(&stop_rx),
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
                        ..Default::default()
                    },
                )
                .await;
                if wait_retry_or_stop(
                    Duration::from_millis(backoff_ms),
                    &retry_notify,
                    &mut stop_rx,
                    &mut hub_shutdown,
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
                // Drain remaining stderr so remote process does not get SIGPIPE.
                let mut sink = [0u8; 1024];
                loop {
                    match s.read(&mut sink).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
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
        let write_ok = tokio::select! {
            res = tokio::time::timeout(Duration::from_secs(10), async {
                stdin.write_all(line.as_bytes()).await?;
                stdin.flush().await
            }) => matches!(res, Ok(Ok(()))),
            _ = stop_rx.changed() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                stderr_task.abort();
                break;
            }
            _ = hub_shutdown.changed() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                stderr_task.abort();
                break;
            }
        };
        if !write_ok {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let stderr_msg = collect_stderr_snippet(stderr_task).await;
            let err_msg = if stderr_msg.is_empty() {
                format!("Failed to write peer handshake to '{}'", local_alias)
            } else {
                stderr_msg
            };
            drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
            update_peer_status_guarded(
                &hub,
                generation,
                Some(&stop_rx),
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
                    ..Default::default()
                },
            )
            .await;
            if wait_retry_or_stop(
                Duration::from_millis(backoff_ms),
                &retry_notify,
                &mut stop_rx,
                &mut hub_shutdown,
            )
            .await
            {
                break;
            }
            backoff_ms = (backoff_ms * 2).min(30_000);
            continue;
        }

        enum HandshakeRead {
            Line(Option<String>),
            Err(String),
            Timeout,
            Stopped,
        }
        let hs_read = tokio::select! {
            res = tokio::time::timeout(
                Duration::from_secs(12),
                crate::core_client::read_bounded_line(
                    &mut reader,
                    crate::core_client::MAX_CORE_LINE_BYTES,
                ),
            ) => match res {
                Ok(Ok(opt)) => HandshakeRead::Line(opt),
                Ok(Err(e)) => HandshakeRead::Err(e),
                Err(_) => HandshakeRead::Timeout,
            },
            _ = stop_rx.changed() => HandshakeRead::Stopped,
            _ = hub_shutdown.changed() => HandshakeRead::Stopped,
        };
        let welcome_buf = match hs_read {
            HandshakeRead::Stopped => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                stderr_task.abort();
                break;
            }
            HandshakeRead::Line(Some(line)) => line,
            HandshakeRead::Line(None) => String::new(),
            HandshakeRead::Err(err) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                let stderr_msg = collect_stderr_snippet(stderr_task).await;
                let err_msg = if !stderr_msg.is_empty() {
                    stderr_msg
                } else {
                    format!(
                        "SSH handshake failed for remote peer '{}': {}",
                        local_alias, err
                    )
                };
                drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
                update_peer_status_guarded(
                    &hub,
                    generation,
                    Some(&stop_rx),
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
                        ..Default::default()
                    },
                )
                .await;
                if wait_retry_or_stop(
                    Duration::from_millis(backoff_ms),
                    &retry_notify,
                    &mut stop_rx,
                    &mut hub_shutdown,
                )
                .await
                {
                    break;
                }
                backoff_ms = (backoff_ms * 2).min(30_000);
                continue;
            }
            HandshakeRead::Timeout => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                let stderr_msg = collect_stderr_snippet(stderr_task).await;
                let err_msg = if !stderr_msg.is_empty() {
                    stderr_msg
                } else {
                    format!("Timed out connecting to remote peer '{}'", local_alias)
                };
                drain_queued_peer_requests(&mut req_rx, "target_offline", &err_msg);
                update_peer_status_guarded(
                    &hub,
                    generation,
                    Some(&stop_rx),
                    PeerStatusInfo {
                        core_id: core_id.clone(),
                        name: local_alias.clone(),
                        target: target.clone(),
                        via,
                        state: "unreachable".into(),
                        daemon_version: None,
                        protocol_version: None,
                        protocol_mismatch: false,
                        error_code: Some("handshake_timeout".into()),
                        message: Some(err_msg),
                        head_seq: last_seq,
                        ..Default::default()
                    },
                )
                .await;
                if wait_retry_or_stop(
                    Duration::from_millis(backoff_ms),
                    &retry_notify,
                    &mut stop_rx,
                    &mut hub_shutdown,
                )
                .await
                {
                    break;
                }
                backoff_ms = (backoff_ms * 2).min(30_000);
                continue;
            }
        };
        if welcome_buf.is_empty() {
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
                update_peer_status_guarded(
                    &hub,
                    generation,
                    Some(&stop_rx),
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
                        ..Default::default()
                    },
                )
                .await;
                if wait_retry_or_stop(
                    Duration::from_secs(30),
                    &retry_notify,
                    &mut stop_rx,
                    &mut hub_shutdown,
                )
                .await
                {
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
            update_peer_status_guarded(
                &hub,
                generation,
                Some(&stop_rx),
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
                    ..Default::default()
                },
            )
            .await;
            if wait_retry_or_stop(
                Duration::from_millis(backoff_ms),
                &retry_notify,
                &mut stop_rx,
                &mut hub_shutdown,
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
            update_peer_status_guarded(
                &hub,
                generation,
                Some(&stop_rx),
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
                    ..Default::default()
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
            if wait_retry_or_stop(wait_dur, &retry_notify, &mut stop_rx, &mut hub_shutdown).await {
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
            update_peer_status_guarded(
                &hub,
                generation,
                Some(&stop_rx),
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
                    ..Default::default()
                },
            )
            .await;
            let _ = child.kill().await;
            let _ = child.wait().await;
            stderr_task.abort();
            if wait_retry_or_stop(
                Duration::from_secs(60),
                &retry_notify,
                &mut stop_rx,
                &mut hub_shutdown,
            )
            .await
            {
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
                update_peer_status_guarded(
                    &hub,
                    generation,
                    Some(&stop_rx),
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
                        ..Default::default()
                    },
                )
                .await;
                let _ = child.kill().await;
                let _ = child.wait().await;
                stderr_task.abort();
                if wait_retry_or_stop(
                    Duration::from_secs(60),
                    &retry_notify,
                    &mut stop_rx,
                    &mut hub_shutdown,
                )
                .await
                {
                    break;
                }
                continue;
            }
        };

        backoff_ms = 1000;
        let daemon_version = welcome
            .get("local_version")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let peer_os = welcome
            .get("os")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let peer_arch = welcome
            .get("arch")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let peer_agents: Vec<AgentRuntimeInfo> = welcome
            .get("installed_agents")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let peer_linger = welcome
            .get("keeps_running_after_logout")
            .and_then(|v| v.as_bool());
        let peer_gh_auth = welcome.get("gh_authenticated").and_then(|v| v.as_bool());
        let ends_retried_handoffs = welcome
            .get("capabilities")
            .and_then(|v| v.as_array())
            .is_some_and(|caps| caps.iter().any(|cap| cap == "peer-handoffs"));
        {
            let mut pstate = hub.peers_state.write().await;
            if let Some(entry) = pstate.get_mut(&core_id)
                && entry.generation <= generation
                && let Some(ref mut st) = entry.status
            {
                st.protocol_version = Some(negotiated);
            }
        }

        // Decouple SSH stdin writes and stdout reads into dedicated tasks so large snapshots or
        // slow local forwarding cannot create full-duplex pipe deadlocks.
        let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                if tokio::time::timeout(Duration::from_secs(10), stdin.write_all(msg.as_bytes()))
                    .await
                    .map_or(true, |r| r.is_err())
                {
                    break;
                }
                if out_rx.is_empty()
                    && tokio::time::timeout(Duration::from_secs(10), stdin.flush())
                        .await
                        .map_or(true, |r| r.is_err())
                {
                    break;
                }
            }
        });

        let (in_tx, mut in_rx) = mpsc::channel::<Result<String, String>>(256);
        let reader_task = tokio::spawn(async move {
            loop {
                match crate::core_client::read_bounded_line(
                    &mut reader,
                    crate::core_client::MAX_CORE_LINE_BYTES,
                )
                .await
                {
                    Ok(Some(line)) => {
                        if in_tx.send(Ok(line)).await.is_err() {
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(e) => {
                        let _ = in_tx.send(Err(e)).await;
                        break;
                    }
                }
            }
        });

        // Hydrate via state.snapshot or sync.since
        let mut sync_req_seq: u64 = 1;
        let mut active_sync_req_id = format!("sync-init-{}", sync_req_seq);
        // Read before each sync request, so every ACK it holds was committed before that read.
        let mut sync_acked = peer_acked_seq(&hub, &core_id).await;
        let init_req = if last_seq > 0 {
            json!({ "type": "req", "id": active_sync_req_id, "method": "sync.since", "params": { "after_seq": last_seq } })
        } else {
            json!({ "type": "req", "id": active_sync_req_id, "method": "state.snapshot", "params": { "machine": "local" } })
        };
        let mut init_line = serde_json::to_string(&init_req).unwrap_or_default();
        init_line.push('\n');
        let _ = out_tx.send(init_line).await;

        let mut pending: HashMap<String, PeerRpcReply> = HashMap::new();
        let mut synced_initial = false;
        let mut sync_started_at: Option<tokio::time::Instant> = Some(tokio::time::Instant::now());
        enum BufferedPeerEvent {
            Patch {
                seq: i64,
                kind: String,
                entity_id: String,
                payload: Value,
            },
            // `seq: None` is a live-only change. The sync answer can predate it.
            SessionUpserted {
                seq: Option<i64>,
                view: Box<SessionView>,
            },
            SessionRemoved {
                seq: i64,
                tab_id: String,
            },
        }
        impl BufferedPeerEvent {
            fn seq(&self) -> Option<i64> {
                match self {
                    Self::Patch { seq, .. } | Self::SessionRemoved { seq, .. } => Some(*seq),
                    Self::SessionUpserted { seq, .. } => *seq,
                }
            }
        }
        let mut buffered_events: Vec<BufferedPeerEvent> = Vec::new();
        // The last change of each handoff during a sync. The answer can predate it.
        let mut buffered_handoffs: Vec<HandoffTransferView> = Vec::new();
        let sync_timeout_sleep = tokio::time::sleep(PEER_SYNC_TIMEOUT);
        tokio::pin!(sync_timeout_sleep);

        let mut stop_requested = false;
        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        stop_requested = true;
                        break;
                    }
                }
                _ = hub_shutdown.changed() => {
                    if *hub_shutdown.borrow() {
                        stop_requested = true;
                        break;
                    }
                }
                _ = &mut sync_timeout_sleep, if sync_started_at.is_some() => {
                    tracing::warn!(peer = %core_id, req_id = %active_sync_req_id, "peer sync response timed out; reconnecting");
                    history.note_cursor(last_seq);
                    last_seq = 0;
                    break;
                }
                Some(request) = req_rx.recv() => {
                    if request.reply.is_closed() {
                        continue;
                    }
                    // An older daemon keeps the failure open after its Retry, and the next one copies the
                    // thread again. Checked here, where it is certain which daemon gets the request.
                    if !ends_retried_handoffs
                        && matches!(request.req, DomainRequest::SessionHandoffRetry { .. })
                    {
                        let _ = request.reply.send(Err(RpcErr::new(
                            "peer_version_incompatible",
                            format!("Update herdr-keepd on {local_alias}, then retry"),
                        )));
                        continue;
                    }
                    if pending.len() >= 128 {
                        pending.retain(|_, t| !t.is_closed());
                    }
                    let Some(codec) = codec_for(negotiated) else {
                        let _ = request.reply.send(Err(RpcErr::new("internal_error", "Missing wire codec")));
                        continue;
                    };
                    let (method, params) = codec.encode_request(&request.req);
                    let frame = json!({ "type": "req", "id": request.id, "method": method, "params": params });
                    let mut out = serde_json::to_string(&frame).unwrap_or_default();
                    out.push('\n');
                    if !hand_off_peer_request(request, &out_tx, out, &mut pending).await {
                        break;
                    }
                }
                msg_opt = in_rx.recv() => {
                    let Some(line_res) = msg_opt else { break };
                    let Ok(raw) = line_res else {
                        tracing::warn!(peer = %core_id, "peer stdout line limit/read error; reconnecting");
                        break;
                    };
                    let Ok(v) = serde_json::from_str::<Value>(raw.trim()) else { continue };
                    let typ = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                    let mut read_all = false;
                    if typ == "res" {
                        let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                        if id == active_sync_req_id {
                            sync_started_at = None;
                            if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
                                let res = v.get("result").cloned().unwrap_or(Value::Null);
                                let snap_opt = res.get("snapshot").or_else(|| {
                                    let lcid = res.get("local_core_id").and_then(|x| x.as_str())?;
                                    res.get("machines").and_then(|m| m.get(lcid))
                                });
                                if let Some(snap_val) = snap_opt {
                                    match serde_json::from_value::<MachineStateSnapshot>(snap_val.clone()) {
                                        Ok(mut ms) => {
                                            let read_from = last_seq;
                                            last_seq = ms.head_seq;
                                            stamp_machine_alias(&mut ms, &local_alias);
                                            // Tag, cache and publish under one generation check: a
                                            // retired worker must not broadcast over its replacement.
                                            let mut pstate = hub.peers_state.write().await;
                                            let entry = pstate.entry(core_id.clone()).or_default();
                                            if entry.generation <= generation {
                                                let epoch = history.epoch;
                                                ms.history = Some(history.fresh_read(read_from, ms.head_seq, sync_acked));
                                                if history.epoch != epoch {
                                                    // ACKs of the old history do not bound the new one.
                                                    entry.acked_seq = entry.acked_seq.min(ms.head_seq);
                                                }
                                                entry.snapshot = Some(Arc::new(ms.clone()));
                                                if let Some(ref mut st) = entry.status {
                                                    st.head_seq = last_seq;
                                                }
                                                let _ = hub.events.send(DomainEvent::StateSnapshot { core_id: core_id.clone(), snapshot: Box::new(ms) });
                                            }
                                        }
                                        Err(e) => {
                                            tracing::warn!(peer = %core_id, error = %e, "failed to parse remote snapshot; resetting sync");
                                            history.note_cursor(last_seq);
                                            last_seq = 0;
                                            break;
                                        }
                                    }
                                } else if res.get("mode").and_then(|x| x.as_str()) == Some("delta") {
                                    let hseq = res.get("head_seq").and_then(|x| x.as_i64()).unwrap_or(last_seq);
                                    if history.delta_rewinds(last_seq, hseq, sync_acked) {
                                        tracing::warn!(peer = %core_id, head_seq = hseq, "peer store is behind a write it acknowledged; forcing a full read");
                                        history.note_cursor(last_seq.max(sync_acked));
                                        last_seq = 0;
                                        break;
                                    }
                                    last_seq = last_seq.max(hseq);
                                    if let Some(arr) = res.get("events").and_then(|x| x.as_array()) {
                                        for ev_val in arr {
                                            if let Some(seq) = ev_val.get("seq").and_then(|x| x.as_i64()) {
                                                if seq > last_seq {
                                                    last_seq = seq;
                                                }
                                                let kind = ev_val.get("kind").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                                let eid = ev_val.get("entity_id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                                let payload = ev_val.get("payload").cloned().unwrap_or(Value::Null);
                                                emit_remote_patch(&hub, generation, &core_id, &local_alias, seq, kind, eid, payload).await;
                                            }
                                        }
                                    }
                                    if let Some(sess_val) = res.get("sessions")
                                        && let Ok(sessions) =
                                            serde_json::from_value::<BTreeMap<String, SessionView>>(
                                                sess_val.clone(),
                                            )
                                        {
                                            replace_remote_sessions(&hub, generation, &core_id, &local_alias, sessions).await;
                                        }
                                    if let Some(handoffs) = res
                                        .get("active_handoffs")
                                        .and_then(|h| serde_json::from_value(h.clone()).ok())
                                    {
                                        replace_remote_handoffs(&hub, generation, &core_id, &local_alias, handoffs).await;
                                    } else {
                                        // An older peer does not say whether the handoffs held here have ended.
                                        read_all = holds_remote_handoffs(&hub, &core_id).await;
                                    }
                                } else if snap_opt.is_none() {
                                    tracing::warn!(peer = %core_id, "peer sync returned neither snapshot nor delta; reconnecting");
                                    history.note_cursor(last_seq);
                                    last_seq = 0;
                                    break;
                                }
                                synced_initial = true;
                                for bev in buffered_events.drain(..) {
                                    if let Some(seq) = bev.seq() {
                                        if seq <= last_seq {
                                            continue;
                                        }
                                        last_seq = seq;
                                    }
                                    match bev {
                                        BufferedPeerEvent::Patch {
                                            seq,
                                            kind,
                                            entity_id,
                                            payload,
                                        } => {
                                            emit_remote_patch(
                                                &hub,
                                                generation,
                                                &core_id,
                                                &local_alias,
                                                seq,
                                                kind,
                                                entity_id,
                                                payload,
                                            )
                                            .await;
                                        }
                                        BufferedPeerEvent::SessionUpserted { seq, view } => {
                                            emit_remote_live_view(
                                                &hub,
                                                generation,
                                                &core_id,
                                                &local_alias,
                                                seq,
                                                *view,
                                            )
                                            .await;
                                        }
                                        BufferedPeerEvent::SessionRemoved { seq, tab_id } => {
                                            emit_remote_session_removed(
                                                &hub,
                                                generation,
                                                &core_id,
                                                &local_alias,
                                                Some(seq),
                                                tab_id,
                                            )
                                            .await;
                                        }
                                    }
                                }
                                for transfer in buffered_handoffs.drain(..) {
                                    emit_remote_handoff(&hub, generation, &core_id, &local_alias, transfer).await;
                                }
                                update_peer_status_guarded(
                                    &hub,
                                    generation,
                                    Some(&stop_rx),
                                    PeerStatusInfo {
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
                                        os: peer_os.clone(),
                                        arch: peer_arch.clone(),
                                        installed_agents: Some(peer_agents.clone()),
                                        keeps_running_after_logout: peer_linger,
                                        gh_authenticated: peer_gh_auth,
                                    },
                                ).await;
                                {
                                    let h = Arc::clone(&hub);
                                    let cid = core_id.clone();
                                    tokio::spawn(async move {
                                        h.sync_fleet_on_connect(&cid).await;
                                    });
                                }
                            } else {
                                // sync-init rejected/errored: reset cursor and reconnect cleanly
                                history.note_cursor(last_seq);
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
                        if let Some(ev_cid) = v
                            .get("core_id")
                            .or_else(|| v.get("coreId"))
                            .or_else(|| v.pointer("/data/core_id"))
                            .and_then(|x| x.as_str())
                            && !ev_cid.is_empty() && ev_cid != core_id {
                                continue;
                            }
                        let ev_name = v.get("event").and_then(|x| x.as_str()).unwrap_or("");
                        if ev_name == "state.patch" {
                            if let Some(data) = v.get("data") {
                                let seq = v.get("seq").and_then(|x| x.as_i64()).or_else(|| data.get("seq").and_then(|x| x.as_i64())).unwrap_or(0);
                                let kind = data.get("kind").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                let entity_id = data.get("entity_id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                let payload = data.get("payload").cloned().unwrap_or(Value::Null);
                                if !synced_initial {
                                    if buffered_events.len() >= MAX_BUFFERED_PATCHES {
                                        tracing::warn!(peer = %core_id, "buffered_events limit reached during sync; resetting");
                                        history.note_cursor(last_seq);
                                        last_seq = 0;
                                        break;
                                    }
                                    buffered_events.push(BufferedPeerEvent::Patch {
                                        seq,
                                        kind,
                                        entity_id,
                                        payload,
                                    });
                                } else if seq <= last_seq {
                                    continue;
                                } else if seq > last_seq + 1 {
                                    tracing::debug!(peer = %core_id, expected = last_seq + 1, got = seq, "peer seq gap; requesting sync.since catch-up");
                                    buffered_events.push(BufferedPeerEvent::Patch {
                                        seq,
                                        kind,
                                        entity_id,
                                        payload,
                                    });
                                    synced_initial = false;
                                    sync_req_seq = sync_req_seq.wrapping_add(1);
                                    active_sync_req_id = format!("sync-init-{}", sync_req_seq);
                                    sync_acked = peer_acked_seq(&hub, &core_id).await;
                                    sync_started_at = Some(tokio::time::Instant::now());
                                    sync_timeout_sleep.as_mut().reset(tokio::time::Instant::now() + PEER_SYNC_TIMEOUT);
                                    let catchup_req = json!({
                                        "type": "req",
                                        "id": active_sync_req_id,
                                        "method": "sync.since",
                                        "params": { "after_seq": last_seq }
                                    });
                                    let mut catchup_line = serde_json::to_string(&catchup_req).unwrap_or_default();
                                    catchup_line.push('\n');
                                    if out_tx.send(catchup_line).await.is_err() {
                                        break;
                                    }
                                } else {
                                    last_seq = seq;
                                    let trigger_fleet_sync = negotiated >= 2
                                        && kind == "update_settings"
                                        && payload.get("__fleetSettings").is_some();
                                    emit_remote_patch(&hub, generation, &core_id, &local_alias, seq, kind, entity_id, payload).await;
                                    if trigger_fleet_sync {
                                        let h = Arc::clone(&hub);
                                        let cid = core_id.clone();
                                        tokio::spawn(async move {
                                            h.sync_fleet_on_connect(&cid).await;
                                        });
                                    }
                                }
                            }
                        } else if ev_name == "session.upserted" {
                            if let Some(sess_val) = v.pointer("/data/session")
                                && let Ok(view) = serde_json::from_value::<SessionView>(sess_val.clone()) {
                                    let seq_opt = v
                                        .get("seq")
                                        .and_then(|x| x.as_i64())
                                        .or_else(|| v.pointer("/data/seq").and_then(|x| x.as_i64()));
                                    if !synced_initial {
                                        if buffered_events.len() >= MAX_BUFFERED_PATCHES {
                                            tracing::warn!(peer = %core_id, "buffered_events limit reached during sync; resetting");
                                            history.note_cursor(last_seq);
                                            last_seq = 0;
                                            break;
                                        }
                                        buffered_events.push(BufferedPeerEvent::SessionUpserted {
                                            seq: seq_opt,
                                            view: Box::new(view),
                                        });
                                    } else if let Some(seq) = seq_opt {
                                        if seq <= last_seq {
                                            continue;
                                        } else if seq > last_seq + 1 {
                                            tracing::debug!(peer = %core_id, expected = last_seq + 1, got = seq, "peer seq gap on session.upserted; requesting sync.since catch-up");
                                            buffered_events.push(BufferedPeerEvent::SessionUpserted {
                                                seq: seq_opt,
                                                view: Box::new(view),
                                            });
                                            synced_initial = false;
                                            sync_req_seq = sync_req_seq.wrapping_add(1);
                                            active_sync_req_id = format!("sync-init-{}", sync_req_seq);
                                            sync_acked = peer_acked_seq(&hub, &core_id).await;
                                            sync_started_at = Some(tokio::time::Instant::now());
                                            sync_timeout_sleep.as_mut().reset(tokio::time::Instant::now() + PEER_SYNC_TIMEOUT);
                                            let catchup_req = json!({
                                                "type": "req",
                                                "id": active_sync_req_id,
                                                "method": "sync.since",
                                                "params": { "after_seq": last_seq }
                                            });
                                            let mut catchup_line = serde_json::to_string(&catchup_req).unwrap_or_default();
                                            catchup_line.push('\n');
                                            if out_tx.send(catchup_line).await.is_err() {
                                                break;
                                            }
                                        } else {
                                            last_seq = seq;
                                            emit_remote_live_view(&hub, generation, &core_id, &local_alias, Some(seq), view).await;
                                        }
                                    } else {
                                        emit_remote_live_view(&hub, generation, &core_id, &local_alias, None, view).await;
                                    }
                                }
                        } else if ev_name == "session.removed" {
                            let tab_id = v
                                .pointer("/data/tab_id")
                                .and_then(|x| x.as_str())
                                .unwrap_or("")
                                .to_string();
                            if !tab_id.is_empty() {
                                let seq_opt = v
                                    .get("seq")
                                    .and_then(|x| x.as_i64())
                                    .or_else(|| v.pointer("/data/seq").and_then(|x| x.as_i64()));
                                // Every deletion has a seq. The peer repeats it without one later,
                                // when the tab id can already be in use again.
                                if let Some(seq) = seq_opt {
                                    if !synced_initial {
                                        if buffered_events.len() >= MAX_BUFFERED_PATCHES {
                                            tracing::warn!(peer = %core_id, "buffered_events limit reached during sync; resetting");
                                            history.note_cursor(last_seq);
                                            last_seq = 0;
                                            break;
                                        }
                                        buffered_events.push(BufferedPeerEvent::SessionRemoved { seq, tab_id });
                                    } else if seq <= last_seq {
                                        continue;
                                    } else if seq > last_seq + 1 {
                                        tracing::debug!(peer = %core_id, expected = last_seq + 1, got = seq, "peer seq gap on session.removed; requesting sync.since catch-up");
                                        buffered_events.push(BufferedPeerEvent::SessionRemoved { seq, tab_id });
                                        synced_initial = false;
                                        sync_req_seq = sync_req_seq.wrapping_add(1);
                                        active_sync_req_id = format!("sync-init-{}", sync_req_seq);
                                        sync_acked = peer_acked_seq(&hub, &core_id).await;
                                        sync_started_at = Some(tokio::time::Instant::now());
                                        sync_timeout_sleep.as_mut().reset(tokio::time::Instant::now() + PEER_SYNC_TIMEOUT);
                                        let catchup_req = json!({
                                            "type": "req",
                                            "id": active_sync_req_id,
                                            "method": "sync.since",
                                            "params": { "after_seq": last_seq }
                                        });
                                        let mut catchup_line = serde_json::to_string(&catchup_req).unwrap_or_default();
                                        catchup_line.push('\n');
                                        if out_tx.send(catchup_line).await.is_err() {
                                            break;
                                        }
                                    } else {
                                        last_seq = seq;
                                        emit_remote_session_removed(&hub, generation, &core_id, &local_alias, Some(seq), tab_id).await;
                                    }
                                }
                            }
                        } else if ev_name == "doc.synced" {
                            let ver = v
                                .get("data")
                                .and_then(|d| d.get("version"))
                                .and_then(|x| x.as_u64());
                            let _ = hub.events.send(DomainEvent::DocSynced {
                                core_id: core_id.clone(),
                                machine: Some(local_alias.clone()),
                                version: ver,
                            });
                        } else if ev_name == "handoff.updated" {
                            if let Some(transfer) = v
                                .pointer("/data/transfer")
                                .and_then(|t| serde_json::from_value::<HandoffTransferView>(t.clone()).ok())
                            {
                                if synced_initial {
                                    emit_remote_handoff(&hub, generation, &core_id, &local_alias, transfer).await;
                                } else {
                                    buffered_handoffs.retain(|held| held.id != transfer.id);
                                    buffered_handoffs.push(transfer);
                                }
                            }
                        } else if ev_name == "sync.reset_required" {
                            read_all = true;
                        }
                    }
                    if read_all {
                            synced_initial = false;
                            buffered_events.clear();
                            sync_req_seq = sync_req_seq.wrapping_add(1);
                            active_sync_req_id = format!("sync-init-{}", sync_req_seq);
                            sync_acked = peer_acked_seq(&hub, &core_id).await;
                            sync_started_at = Some(tokio::time::Instant::now());
                            sync_timeout_sleep.as_mut().reset(tokio::time::Instant::now() + PEER_SYNC_TIMEOUT);
                            let reset_req = json!({
                                "type": "req",
                                "id": active_sync_req_id,
                                "method": "state.snapshot",
                                "params": { "machine": "local" }
                            });
                            let mut reset_line = serde_json::to_string(&reset_req).unwrap_or_default();
                            reset_line.push('\n');
                            if out_tx.send(reset_line).await.is_err() {
                                break;
                            }
                    }
                }
            }
        }

        reader_task.abort();
        writer_task.abort();
        let msg = format!("Remote peer '{}' disconnected", local_alias);
        fail_pending_peer_requests(pending, &msg);
        drain_queued_peer_requests(&mut req_rx, "target_offline", &msg);
        let _ = child.kill().await;
        let _ = child.wait().await;
        if stop_requested {
            stderr_task.abort();
            break;
        }
        let stderr_msg = collect_stderr_snippet(stderr_task).await;
        update_peer_status_guarded(
            &hub,
            generation,
            Some(&stop_rx),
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
                ..Default::default()
            },
        )
        .await;
        if wait_retry_or_stop(
            Duration::from_millis(backoff_ms),
            &retry_notify,
            &mut stop_rx,
            &mut hub_shutdown,
        )
        .await
        {
            break;
        }
        backoff_ms = (backoff_ms * 2).min(30_000);
    }

    req_rx.close();
    while let Some(request) = req_rx.recv().await {
        let _ = request
            .reply
            .send(Err(RpcErr::peer_not_sent("Peer connection loop stopped")));
    }
    let mut conns = hub.peer_conns.lock().await;
    if conns
        .get(&core_id)
        .is_some_and(|p| p.generation == generation)
    {
        conns.remove(&core_id);
    }
}

/// One peer's sequence history as seen by this hub process. Seqs compare only within one
/// history, so clients scope their settings ACK watermarks to the token from `fresh_read`.
/// History numbers come from one process-wide counter, so a replacement worker for the same
/// peer never reuses a token its predecessor handed out.
struct PeerHistory {
    /// Highest seq seen in the current history, kept across the `last_seq = 0` resets that only
    /// force a full resync.
    observed: i64,
    epoch: u64,
}

fn next_peer_history() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

impl Default for PeerHistory {
    fn default() -> Self {
        Self {
            observed: 0,
            epoch: next_peer_history(),
        }
    }
}

impl PeerHistory {
    fn note_cursor(&mut self, last_seq: i64) {
        self.observed = self.observed.max(last_seq);
    }

    /// Lowest head this history can have: everything seen, or acknowledged to clients.
    fn floor(&self, last_seq: i64, acked: i64) -> i64 {
        self.observed.max(last_seq).max(acked)
    }

    /// A sync read of the peer's whole store. Events that arrive during the sync are buffered
    /// and do not move `last_seq`, and `acked` was read before the request, so everything below
    /// the floor was committed before this read: a lower head means the store started over
    /// (restored), which starts a new history.
    fn fresh_read(&mut self, last_seq: i64, head_seq: i64, acked: i64) -> String {
        if head_seq < self.floor(last_seq, acked) {
            self.epoch = next_peer_history();
        }
        self.observed = head_seq;
        peer_history_token(self.epoch)
    }

    /// A delta read whose head is below the floor came from a restored store; it cannot
    /// continue this history and needs a full read.
    fn delta_rewinds(&self, last_seq: i64, head_seq: i64, acked: i64) -> bool {
        head_seq < self.floor(last_seq, acked)
    }
}

async fn peer_acked_seq(hub: &Hub, core_id: &str) -> i64 {
    hub.peers_state
        .read()
        .await
        .get(core_id)
        .map_or(0, |e| e.acked_seq)
}

/// The boot part changes when the hub restarts; its first read follows every write it had
/// acknowledged, so a new hub may start a new history.
fn peer_history_token(epoch: u64) -> String {
    static BOOT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("{:x}-{:x}", std::process::id(), nanos)
    });
    format!("{}:{epoch}", *BOOT)
}

async fn update_peer_status_guarded(
    hub: &Hub,
    generation: u64,
    stop_rx: Option<&watch::Receiver<bool>>,
    status: PeerStatusInfo,
) {
    if stop_rx.is_some_and(|rx| *rx.borrow()) {
        return;
    }
    let cid = status.core_id.clone();
    {
        let mut pstate = hub.peers_state.write().await;
        let entry = pstate.entry(cid).or_default();
        if entry.generation > generation {
            return;
        }
        entry.generation = generation;
        entry.status = Some(status.clone());
    }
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
        let (local_core_id_tx, _) = watch::channel("core-local".to_string());
        let tab_locks = Arc::new(TabLockRegistry::new());
        let cid_holder = Arc::new(std::sync::RwLock::new("core-local".to_string()));
        let live_forest = Arc::new(RwLock::new(LiveTerminalForest::default()));
        let cid_fn = Arc::clone(&cid_holder);
        let coordinator = SessionCoordinator::new(
            "core-local",
            Arc::clone(&store),
            Arc::clone(&tab_locks),
            Arc::clone(&live_forest),
            Some(events.clone()),
        )
        .with_core_id_resolver(Arc::new(move || cid_fn.read().unwrap().clone()));
        Self {
            paths,
            store,
            core_client,
            git_pr,
            events,
            tab_locks,
            coordinator,
            handoff: Arc::new(HandoffManager::new()),
            local_core_id: RwLock::new("core-local".into()),
            local_core_id_tx,
            cid_holder,
            scheduler_notify: Arc::new(Notify::new()),
            peer_conns: Mutex::new(BTreeMap::new()),
            peers_state: RwLock::new(BTreeMap::new()),
            next_peer_gen: AtomicU64::new(0),
            alias_to_core: RwLock::new(BTreeMap::new()),
            core_to_alias: RwLock::new(BTreeMap::new()),
            last_cleanup: RwLock::new(json!({ "running": false })),
            next_fwd_id: AtomicU64::new(1),
            shutdown_tx,
            managed_by_app: AtomicBool::new(false),
            active_app_clients: AtomicUsize::new(0),
            saw_app_client: AtomicBool::new(false),
            app_client_notify: Arc::new(Notify::new()),
            live_forest,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            ui_bridge: crate::ui_bridge::UiBridgeHub::new(),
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
    use crate::workers::reconciler::{ReconcileState, reconcile_local_with_coordinator};

    #[test]
    fn peer_history_names_a_new_history_only_when_the_store_starts_over() {
        let mut h = PeerHistory::default();
        let first = h.fresh_read(0, 1000, 0);
        // Same history: a later read and a reconnect read at or above what was seen.
        assert_eq!(h.fresh_read(1000, 1000, 0), first);
        assert_eq!(h.fresh_read(1000, 1200, 0), first);
        // A store restored below what the hub had seen starts a new history.
        let restored = h.fresh_read(1200, 1, 0);
        assert_ne!(restored, first);
        assert_eq!(h.fresh_read(1, 5, 0), restored);
    }

    #[test]
    fn peer_history_survives_cursor_resets() {
        let mut h = PeerHistory::default();
        let first = h.fresh_read(0, 10, 0);
        // Events moved the cursor to 900, then a sync timeout reset it to 0 to force a full read.
        h.note_cursor(900);
        assert_eq!(
            h.fresh_read(0, 950, 0),
            first,
            "a full read above the old cursor is the same history"
        );
        h.note_cursor(990);
        assert_ne!(
            h.fresh_read(0, 3, 0),
            first,
            "a full read below the old cursor is a new history"
        );
    }

    #[test]
    fn replacement_peer_worker_starts_a_distinct_history() {
        // The old worker named a history and the client keeps an ACK under it. A replacement
        // worker reading a restored store must not hand out that same token again.
        let mut old = PeerHistory::default();
        let old_token = old.fresh_read(0, 1000, 0);
        let mut replacement = PeerHistory::default();
        assert_ne!(replacement.fresh_read(0, 1, 0), old_token);
        // A restart inside the old worker also gets a token neither worker used before.
        let restored = old.fresh_read(1000, 1, 0);
        assert_ne!(restored, old_token);
        assert_ne!(restored, replacement.fresh_read(1, 1, 0));
    }

    #[test]
    fn ack_is_recorded_only_for_the_worker_and_history_that_ran_the_write() {
        let snap = |history: &str| {
            Some(Arc::new(MachineStateSnapshot {
                history: Some(history.into()),
                ..Default::default()
            }))
        };
        // A worker accepts a write before its first snapshot; that snapshot then installs the
        // history the write ran under, so the ACK still counts.
        let mut entry = PeerStateEntry {
            generation: 1,
            ..Default::default()
        };
        let before_baseline = entry.origin_for(1);
        entry.snapshot = snap("old");
        assert!(entry.record_ack(&before_baseline, 500));
        assert_eq!(entry.acked_seq, 500);
        let under_old = entry.origin_for(1);
        // A replacement worker installs its restored snapshot while a write sent to the old
        // worker is still in flight; that reply must not move the new history's floor.
        entry.generation = 2;
        entry.snapshot = snap("replacement");
        assert!(!entry.record_ack(&under_old, 1000));
        assert!(
            !entry.record_ack(&before_baseline, 1000),
            "a replaced worker's write"
        );
        assert!(
            !entry.record_ack(&entry.origin_for(1), 1000),
            "the old sender paired with the new snapshot"
        );
        assert_eq!(entry.acked_seq, 500);
        // A restore inside the same worker replaces the history too.
        let under_replacement = entry.origin_for(2);
        entry.snapshot = snap("restored");
        assert!(!entry.record_ack(&under_replacement, 1000));
        assert!(entry.record_ack(&entry.origin_for(2), 11));
        assert_eq!(entry.acked_seq, 500, "the floor only rises");
        // The selected sender can be a newer worker than the cached entry. The cached history
        // is the old worker's, so the write belongs to whatever the new worker installs.
        let to_newer_sender = entry.origin_for(3);
        entry.generation = 3;
        entry.snapshot = snap("third");
        assert!(entry.record_ack(&to_newer_sender, 600));
        assert_eq!(entry.acked_seq, 600);
    }

    #[test]
    fn peer_restored_below_an_acked_write_is_a_new_history() {
        // The client holds ACK 1000 while the event cursor is still 900; the peer restores to 950.
        let mut h = PeerHistory::default();
        let first = h.fresh_read(0, 900, 0);
        assert!(
            h.delta_rewinds(900, 950, 1000),
            "a delta below the ACK needs a full read"
        );
        assert!(
            !h.delta_rewinds(900, 1000, 1000),
            "a delta that reaches the ACK continues the history"
        );
        assert_ne!(
            h.fresh_read(0, 950, 1000),
            first,
            "a full read below the ACK is a new history"
        );
        // An ACK that ran ahead of the cursor in the same history keeps the token.
        let mut same = PeerHistory::default();
        let token = same.fresh_read(0, 900, 0);
        assert_eq!(same.fresh_read(900, 1000, 1000), token);
    }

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
            sessions: BTreeMap::new(),
            settings: json!({}),
            settings_overrides: Map::new(),
            fleet_settings: Map::new(),
            git_cache: BTreeMap::new(),
            pr_cache: BTreeMap::new(),
            machines: Vec::new(),
            cleanup: json!({}),
            deleted_tabs: Vec::new(),
            deleted_projects: Vec::new(),
            history: None,
            ..Default::default()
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

        let session_payload = json!({
            "id": "tb-9",
            "spaceId": "sp-1",
            "title": "Fix bug",
            "titleSource": "manual",
            "shelf": "active",
            "residency": "live",
            "ownActivity": "idle",
            "effectiveActivity": "idle",
            "createdAt": 20,
            "updatedAt": 20,
            "lastActivityAt": 20,
            "children": { "total": 0, "working": 0, "attention": 0, "failed": 0, "done": 0, "idle": 0, "highestStatus": "idle", "hasActive": false, "hasCrossProject": false, "items": [] },
            "guards": { "canArchive": true, "canAutoUnload": false, "canAutoSettle": false, "settleNeedsCascadeConfirm": false, "activeChildCount": 0 },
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
            "upsert_session",
            "tb-9",
            &session_payload,
            "devbox",
        );
        assert_eq!(snap.head_seq, 3);
        assert_eq!(snap.sessions["tb-9"].machine.as_deref(), Some("devbox"));
        assert_eq!(
            snap.sessions["tb-9"]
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
        apply_remote_patch_to_snapshot(
            &mut snap,
            2,
            "remove_session",
            "tb-9",
            &json!({}),
            "devbox",
        );
        assert!(!snap.sessions.contains_key("tb-9"));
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
        assert!(
            snap.deleted_projects
                .contains(&"local::/srv/repo".to_string())
        );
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
    fn project_snapshot_caches_retains_open_and_active_entries_while_dropping_stale_entries() {
        let mut projects = BTreeMap::new();
        projects.insert(
            "local::/srv/proj".into(),
            ProjectRecord {
                key: "local::/srv/proj".into(),
                folder: "/srv/proj".into(),
                machine: None,
                name: "proj".into(),
                custom_name: false,
                color: None,
                custom_color: false,
                favicon_path: String::new(),
                favicon_checked_at: 0,
                icon: None,
                sort_order: 0,
                created_at: 0,
                updated_at: 0,
                archived_at: None,
            },
        );
        let mut sessions = BTreeMap::new();
        let mut active = SessionAggregate::new_default("tb-active", 100).project(
            &crate::domain::session::LiveRuntime::default(),
            None,
            100,
        );
        active.snapshot = Some(SessionSnapshot {
            cwd: "/srv/wt".into(),
            branch: Some("feat/cur".into()),
            ..Default::default()
        });
        sessions.insert("tb-active".into(), active);

        let mut archived = SessionAggregate::new_default("tb-arch", 100).project(
            &crate::domain::session::LiveRuntime::default(),
            None,
            100,
        );
        archived.shelf = "archived".into();
        archived.archived_at = Some(200);
        archived.snapshot = Some(SessionSnapshot {
            cwd: "/srv/arch-nongit".into(),
            branch: Some("feat/old".into()),
            ..Default::default()
        });
        sessions.insert("tb-arch".into(), archived);

        let mut git_cache = BTreeMap::new();
        git_cache.insert(
            "local::/srv/proj".into(),
            GitInfoRecord {
                cwd: "/srv/proj".into(),
                is_git: true,
                root: "/srv/proj".into(),
                ..Default::default()
            },
        );
        git_cache.insert(
            "local::/srv/wt".into(),
            GitInfoRecord {
                cwd: "/srv/wt".into(),
                is_git: false,
                ..Default::default()
            },
        );
        git_cache.insert(
            "local::/Users/peer/remote-only".into(),
            GitInfoRecord {
                cwd: "/Users/peer/remote-only".into(),
                is_git: false,
                ..Default::default()
            },
        );

        let mut pr_cache = BTreeMap::new();
        pr_cache.insert(
            "local::/srv/proj::open".into(),
            PrInfoRecord {
                root: "/srv/proj".into(),
                branch: "open-br".into(),
                machine: None,
                checked_at: 10,
                none: false,
                number: Some(1),
                title: Some("Open PR".into()),
                url: Some("https://github.com/o/r/pull/1".into()),
                state: Some("OPEN".into()),
                is_draft: Some(false),
                head_ref_name: None,
                base_ref_name: None,
                additions: None,
                deletions: None,
            },
        );
        pr_cache.insert(
            "local::/srv/wt::feat/cur".into(),
            PrInfoRecord {
                root: "/srv/wt".into(),
                branch: "feat/cur".into(),
                machine: None,
                checked_at: 10,
                none: true,
                number: None,
                title: None,
                url: None,
                state: None,
                is_draft: None,
                head_ref_name: None,
                base_ref_name: None,
                additions: None,
                deletions: None,
            },
        );
        pr_cache.insert(
            "local::/srv/proj::feat/old".into(),
            PrInfoRecord {
                root: "/srv/proj".into(),
                branch: "feat/old".into(),
                machine: None,
                checked_at: 10,
                none: false,
                number: Some(2),
                title: Some("Old Merged".into()),
                url: Some("https://github.com/o/r/pull/2".into()),
                state: Some("MERGED".into()),
                is_draft: Some(false),
                head_ref_name: None,
                base_ref_name: None,
                additions: None,
                deletions: None,
            },
        );

        let (pg, pp) = project_snapshot_caches(&projects, &sessions, &git_cache, &pr_cache);
        assert!(pg.contains_key("local::/srv/proj"));
        assert!(pg.contains_key("local::/srv/wt"));
        assert!(!pg.contains_key("local::/Users/peer/remote-only"));
        assert!(pp.contains_key("local::/srv/proj::open"));
        assert!(pp.contains_key("local::/srv/wt::feat/cur"));
        assert!(!pp.contains_key("local::/srv/proj::feat/old"));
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
        let mut row = SessionAggregate::new_default("tb-blk", now - 1000).to_persisted_row();
        row.space_id = "sp1".into();
        row.title = "Blocked Thread".into();
        row.title_source = "manual".into();
        row.seen_turn = 2;
        row.last_turn = 4;
        row.unread = true;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .expect("seed tb-blk");

        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec = codec_for(3).expect("codec v3");
        let res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionSettle {
                    target: TargetSpec::default(),
                    tab_id: "tb-blk".into(),
                    settled: true,
                    reason: Some("manual".into()),
                    resume_if_unloaded: None,
                    cascade: None,
                },
            )
            .await
            .expect("session.settle ok");

        let (stored, _) = store.get_session("tb-blk").unwrap().unwrap();
        assert!(stored.is_settled());
        assert!(stored.has_shelved_anchor());
        assert_eq!(stored.activity().as_wire_status(), "pending_approval");
        assert_eq!(stored.last_turn(), 7);
        assert_eq!(stored.seen_turn(), 7);
        assert!(!stored.is_unread());
        assert_eq!(res["session"]["settledWhileWorking"], json!(true));
        assert_eq!(res["session"]["unread"], json!(false));
    }

    #[tokio::test]
    async fn test_thread_mark_seen_preserves_timestamps_and_noops_when_seen() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let created_ts = 1_700_000_000_000i64;
        let orig_updated = 1_700_000_050_000i64;
        let orig_activity = 1_700_000_040_000i64;
        let mut row = SessionAggregate::new_default("tb-seen", created_ts).to_persisted_row();
        row.space_id = "sp-1".into();
        row.title = "Seen Thread".into();
        row.title_source = "manual".into();
        row.updated_at = orig_updated;
        row.last_activity_at = orig_activity;
        row.seen_turn = 2;
        row.last_turn = 5;
        row.unread = true;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .expect("seed tb-seen");

        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec = codec_for(3).expect("codec v3");
        let seq_before = store.head_seq().unwrap();

        // First mark_seen clears unread and advances seen_turn without bumping updated_at/last_activity_at
        let res1 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionMarkSeen {
                    target: TargetSpec::default(),
                    tab_id: "tb-seen".into(),
                    seen_turn: 3,
                },
            )
            .await
            .expect("first mark_seen ok");
        let seq_after_first = store.head_seq().unwrap();
        assert!(seq_after_first > seq_before);
        let (stored1, _) = store.get_session("tb-seen").unwrap().unwrap();
        assert!(!stored1.is_unread());
        assert_eq!(stored1.seen_turn(), 5);
        assert_eq!(stored1.updated_at(), orig_updated);
        assert_eq!(stored1.last_activity_at(), orig_activity);
        assert_eq!(res1["session"]["updatedAt"], json!(orig_updated));

        // Second mark_seen when already read is a strict no-op (no event emitted, timestamps untouched)
        let res2 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionMarkSeen {
                    target: TargetSpec::default(),
                    tab_id: "tb-seen".into(),
                    seen_turn: 5,
                },
            )
            .await
            .expect("second mark_seen ok");
        assert_eq!(store.head_seq().unwrap(), seq_after_first);
        assert_eq!(res2["seq"], json!(seq_after_first));
        let (stored2, _) = store.get_session("tb-seen").unwrap().unwrap();
        assert_eq!(stored2.updated_at(), orig_updated);
        assert_eq!(stored2.last_activity_at(), orig_activity);

        // No-op dismiss_woke and mark_seen on an untracked tab_id must NOT create a synthetic row
        let _ = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionDismissWoke {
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
                DomainRequest::SessionMarkSeen {
                    target: TargetSpec::default(),
                    tab_id: "tb-untracked".into(),
                    seen_turn: 0,
                },
            )
            .await
            .expect("mark_seen 0 untracked ok");
        assert!(store.get_session("tb-untracked").unwrap().is_none());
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
        let codec = codec_for(3).expect("codec v3");

        // Deleting an unpersisted session still persists tombstone via force_tombstone=true
        let del_res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionDelete {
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

    #[cfg(unix)]
    #[tokio::test]
    async fn project_upsert_reconciles_paths_that_become_aliases() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let hub = make_test_hub(
            Arc::clone(&store),
            CoreClient::new(root.join("no-core.sock")),
            EventBus::new(64),
            &root,
        );
        let codec = codec_for(3).unwrap();

        for (case, register_first, create_first, old_client) in [
            ("existing-link", false, false, false),
            ("moved-folder", true, true, false),
            ("missing-folder", true, false, false),
            ("old-client", true, true, true),
        ] {
            let parent = root.join(case);
            std::fs::create_dir(&parent).unwrap();
            let old = parent.join("old");
            let new = parent.join("new");
            let register = |path: &std::path::Path, name: Option<&str>, legacy_defaults| {
                hub.execute_local_json(
                    codec.as_ref(),
                    "core-local".into(),
                    DomainRequest::ProjectUpsert {
                        target: TargetSpec::default(),
                        folder: path.to_string_lossy().into_owned(),
                        name: name.map(str::to_string),
                        custom_name: name.map(|_| true).or(legacy_defaults),
                        color: name
                            .map(|_| "#abcdef".into())
                            .or_else(|| legacy_defaults.map(|_| "#123456".into())),
                        custom_color: name.map(|_| true).or(legacy_defaults),
                        allow_home_git: false,
                    },
                )
            };
            if create_first {
                std::fs::create_dir(&old).unwrap();
            }
            if register_first {
                register(&old, Some("Saved name"), None).await.unwrap();
            }
            if create_first {
                std::fs::rename(&old, &new).unwrap();
            } else {
                std::fs::create_dir(&new).unwrap();
            }
            std::os::unix::fs::symlink(&new, &old).unwrap();
            assert_eq!(old.canonicalize().unwrap(), new);
            let registered = register(&new, None, old_client.then_some(false))
                .await
                .unwrap();
            register(&old, None, old_client.then_some(false))
                .await
                .unwrap();

            let projects = store.list_projects().unwrap();
            let project_key = registered["project"]["key"].as_str().unwrap();
            assert_eq!(projects[project_key].folder, new.to_string_lossy());
            if register_first {
                assert_eq!(projects[project_key].name, "Saved name", "{case}");
                assert!(projects[project_key].custom_name, "{case}");
                assert!(projects[project_key].custom_color, "{case}");
                assert_eq!(
                    projects[project_key].color.as_deref(),
                    Some("#abcdef"),
                    "{case}"
                );
            }
            assert!(
                !projects
                    .values()
                    .any(|project| project.folder == old.to_string_lossy()),
                "{case}: the alias remains registered",
            );
            let (workspace, _) = hub
                .git_pr
                .refresh_git_info_detailed(
                    &store,
                    &hub.events,
                    "core-local",
                    old.to_str().unwrap(),
                    true,
                )
                .await
                .unwrap();
            assert!(!workspace.is_git);
            assert_eq!(workspace.root, new.to_string_lossy());
        }
        assert_eq!(store.list_projects().unwrap().len(), 4);
    }

    #[tokio::test]
    async fn project_upsert_respects_explicit_false_custom_flags() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_test_hub(
            Arc::new(Store::open_in_memory().unwrap()),
            CoreClient::new(tmp.path().join("no-core.sock")),
            EventBus::new(64),
            tmp.path(),
        );
        let codec = codec_for(3).unwrap();
        let upsert = |color: &str, custom| {
            hub.execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectUpsert {
                    target: TargetSpec::default(),
                    folder: tmp.path().to_string_lossy().into_owned(),
                    name: Some("Project".into()),
                    custom_name: Some(custom),
                    color: Some(color.into()),
                    custom_color: Some(custom),
                    allow_home_git: false,
                },
            )
        };
        upsert("#abcdef", true).await.unwrap();
        let updated = upsert("#123456", false).await.unwrap();
        assert_eq!(updated["project"]["color"], "#123456");
        assert_eq!(updated["project"]["customColor"], false);
        assert_eq!(updated["project"]["customName"], false);
    }

    #[tokio::test]
    async fn plan_waiting_thread_settles_but_blocks_archive_and_handoff_like_a_question() {
        for kind in ["plan", "question"] {
            let store = Arc::new(Store::open_in_memory().unwrap());
            let tmp = tempfile::tempdir().unwrap();
            let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
                tmp.path(),
                json!({ "spaces": [{
                    "id": "sp1", "name": "repo", "folder": tmp.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb-ask", "name": "ask",
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t-ask" } }
                    }]
                }] }),
                vec![json!({
                    "address": "t-ask",
                    "status": { "app": "claude", "state": "blocked", "kind": kind },
                    "state": "live",
                    "cwd": tmp.path().to_string_lossy()
                })],
            );
            core_client.refresh_all().await.unwrap();
            let hub = make_test_hub(
                Arc::clone(&store),
                Arc::clone(&core_client),
                EventBus::new(64),
                tmp.path(),
            );
            let codec = codec_for(3).unwrap();
            let call = |req| hub.execute_local_json(codec.as_ref(), "core-local".into(), req);

            let settled = call(DomainRequest::SessionSettle {
                target: TargetSpec::default(),
                tab_id: "tb-ask".into(),
                settled: true,
                reason: Some("manual".into()),
                resume_if_unloaded: None,
                cascade: None,
            })
            .await
            .unwrap();
            assert_eq!(settled["session"]["shelf"], "settled", "{kind}");
            assert_eq!(settled["session"]["settledWhileWorking"], true, "{kind}");

            let probe = call(DomainRequest::HandoffPeerProbe {
                target: TargetSpec::default(),
                payload: json!({ "tabId": "tb-ask", "includeGitignored": false }),
            })
            .await
            .unwrap();
            assert_eq!(probe["isBusy"], true, "{kind}");

            let err = call(DomainRequest::SessionArchive {
                target: TargetSpec::default(),
                tab_id: "tb-ask".into(),
                archived: true,
                resume_if_unloaded: None,
            })
            .await
            .expect_err("a waiting thread must not archive");
            assert_eq!(err.code, "session_busy", "{kind}");
            assert_eq!(
                mock.state.lock().unwrap().terminals["t-ask"]["state"],
                "live",
                "{kind}"
            );
        }
    }

    #[tokio::test]
    async fn failed_pane_does_not_hide_a_busy_one_from_archive_and_handoff() {
        let mut seen = Vec::new();
        for (busy, status) in [
            (
                "plan",
                json!({ "app": "claude", "state": "blocked", "kind": "plan" }),
            ),
            (
                "question",
                json!({ "app": "claude", "state": "blocked", "kind": "question" }),
            ),
            ("working", json!({ "app": "claude", "state": "working" })),
        ] {
            let store = Arc::new(Store::open_in_memory().unwrap());
            let tmp = tempfile::tempdir().unwrap();
            let cwd = tmp.path().to_string_lossy();
            let pane = |id: &str| json!({ "id": format!("p-{id}"), "type": "block", "content": { "terminal": id } });
            let term = |id: &str, status: Value| json!({ "address": id, "status": status, "state": "live", "cwd": cwd });
            let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
                tmp.path(),
                json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": cwd, "tabs": [{
                    "id": "tb", "name": "mixed",
                    "root": { "id": "row", "type": "row", "children": [pane("t-idle"), pane("t-fail"), pane("t-busy")] }
                }] }] }),
                vec![
                    term("t-idle", json!({ "app": "claude", "state": "idle" })),
                    term("t-fail", json!({ "app": "claude", "state": "error" })),
                    term("t-busy", status),
                ],
            );
            core_client.refresh_all().await.unwrap();
            let hub = make_test_hub(
                Arc::clone(&store),
                Arc::clone(&core_client),
                EventBus::new(64),
                tmp.path(),
            );
            let codec = codec_for(3).unwrap();
            let call = |req| hub.execute_local_json(codec.as_ref(), "core-local".into(), req);

            let probe = call(DomainRequest::HandoffPeerProbe {
                target: TargetSpec::default(),
                payload: json!({ "tabId": "tb", "includeGitignored": false }),
            })
            .await
            .unwrap();
            let archive = call(DomainRequest::SessionArchive {
                target: TargetSpec::default(),
                tab_id: "tb".into(),
                archived: true,
                resume_if_unloaded: None,
            })
            .await;
            seen.push((
                busy,
                probe["isBusy"].as_bool(),
                archive.err().map(|e| e.code.to_string()),
                mock.state.lock().unwrap().terminals.contains_key("t-busy"),
            ));
        }
        let kept = |busy| (busy, Some(true), Some("session_busy".to_string()), true);
        assert_eq!(seen, ["plan", "question", "working"].map(kept));
    }

    #[tokio::test]
    async fn test_thread_archive_rejects_busy_and_resume_unarchives_dormant() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().expect("tempdir");
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": tmp.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb-arch",
                        "name": "arch",
                        "index": 1,
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t-busy" } }
                    }]
                }],
                "focused_tab": "tb-arch"
            }),
            vec![json!({
                "address": "t-busy",
                "status": "working",
                "term_state": "live",
                "turn": 1,
                "agent": "claude",
                "cwd": tmp.path().to_string_lossy()
            })],
        );
        core_client.refresh_all().await.expect("refresh mock core");

        let hub = make_test_hub(
            Arc::clone(&store),
            Arc::clone(&core_client),
            events,
            tmp.path(),
        );
        let codec = codec_for(3).expect("codec v3");

        let err = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb-arch".into(),
                    archived: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect_err("busy session archive must fail");
        assert_eq!(err.code, "session_busy");

        // Switch live status to completed -> archive unloads cleanly -> compound resume unarchives & spawns
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.insert(
                "t-busy".into(),
                json!({
                    "address": "t-busy",
                    "status": "completed",
                    "term_state": "live",
                    "turn": 1,
                    "agent": "claude",
                    "cwd": tmp.path().to_string_lossy()
                }),
            );
        }
        core_client.refresh_all().await.expect("refresh completed");

        let _ = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb-arch".into(),
                    archived: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect("completed session archives");
        assert!(
            store
                .get_session("tb-arch")
                .unwrap()
                .unwrap()
                .0
                .archived_at()
                .is_some()
        );

        let resumed = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionResume {
                    target: TargetSpec::default(),
                    tab_id: "tb-arch".into(),
                    unsettle: false,
                    unarchive: true,
                    wake: false,
                    pin: false,
                    fallback_snapshot: Some(json!({
                        "agent": "codex",
                        "cwd": tmp.path().to_string_lossy(),
                        "secondaryPanes": [{ "agent": "shell", "cwd": tmp.path().to_string_lossy() }]
                    })),
                },
            )
            .await
            .expect("resume unarchives");
        assert!(resumed["session"]["archivedAt"].is_null());
        assert_eq!(resumed["session"]["residency"], json!("live"));
        let st = mock.state.lock().unwrap();
        let run_count = st.calls.iter().filter(|(m, _)| m == "terminal.run").count();
        assert!(
            run_count >= 2,
            "expected lead + secondary terminal.run calls, got {}",
            run_count
        );
    }

    fn peer_snapshot_request() -> DomainRequest {
        DomainRequest::StateSnapshot {
            target: TargetSpec::default(),
        }
    }

    #[tokio::test]
    async fn peer_request_not_written_reports_target_offline() {
        let (req_tx, mut req_rx) = mpsc::channel(1);
        let (result, ()) = tokio::join!(
            exchange_peer_request(
                &req_tx,
                "queued".into(),
                peer_snapshot_request(),
                Duration::from_secs(1)
            ),
            async {
                // Leave the frame in req_rx: it never reaches the writer.
                tokio::task::yield_now().await;
                drain_queued_peer_requests(&mut req_rx, "target_offline", "Peer disconnected");
            }
        );
        let err = result.unwrap_err();
        assert_eq!(err.code, "target_offline");
        assert_eq!(err.details, Some(json!({ "not_sent": true })));

        drop(req_rx);
        let err = exchange_peer_request(
            &req_tx,
            "rejected".into(),
            peer_snapshot_request(),
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "target_offline");
    }

    #[tokio::test]
    async fn peer_request_deadline_before_writer_is_not_sent() {
        let (req_tx, mut req_rx) = mpsc::channel(1);
        let err = exchange_peer_request(
            &req_tx,
            "queued".into(),
            peer_snapshot_request(),
            Duration::ZERO,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "target_offline");
        assert_eq!(err.details, Some(json!({ "not_sent": true })));
        let request = req_rx.try_recv().unwrap();
        let (out_tx, mut out_rx) = mpsc::channel(1);
        let mut pending = HashMap::new();
        assert!(hand_off_peer_request(request, &out_tx, "expired".into(), &mut pending).await);
        assert!(out_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn peer_request_cancelled_before_writer_is_not_written() {
        let (req_tx, mut req_rx) = mpsc::channel(1);
        let mut exchange = Box::pin(exchange_peer_request(
            &req_tx,
            "cancelled".into(),
            peer_snapshot_request(),
            Duration::from_secs(1),
        ));
        assert!(futures_util::poll!(&mut exchange).is_pending());
        let request = req_rx.try_recv().unwrap();
        drop(exchange);
        let (out_tx, mut out_rx) = mpsc::channel(1);
        let mut pending = HashMap::new();
        assert!(hand_off_peer_request(request, &out_tx, "cancelled".into(), &mut pending).await);
        assert!(out_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn peer_request_deadline_while_writer_is_full_is_not_sent() {
        let (req_tx, mut req_rx) = mpsc::channel(1);
        let (out_tx, mut out_rx) = mpsc::channel(1);
        out_tx.send("busy".to_string()).await.unwrap();
        let (result, ()) = tokio::join!(
            exchange_peer_request(
                &req_tx,
                "blocked".into(),
                peer_snapshot_request(),
                Duration::from_millis(30)
            ),
            async {
                let request = req_rx.recv().await.unwrap();
                let mut pending = HashMap::new();
                assert!(
                    hand_off_peer_request(request, &out_tx, "blocked".into(), &mut pending).await
                );
                assert_eq!(out_rx.try_recv().unwrap(), "busy");
                assert!(out_rx.try_recv().is_err());
            }
        );
        assert_eq!(result.unwrap_err().code, "target_offline");
    }

    #[tokio::test]
    async fn peer_request_handed_to_writer_reports_unknown_delivery() {
        for (fail, expected) in [
            ("timeout", "timeout"),
            ("drop", "disconnected"),
            ("disconnect", "disconnected"),
        ] {
            let (req_tx, mut req_rx) = mpsc::channel(1);
            let (result, ()) = tokio::join!(
                exchange_peer_request(
                    &req_tx,
                    "written".into(),
                    peer_snapshot_request(),
                    if fail == "timeout" {
                        Duration::from_millis(100)
                    } else {
                        Duration::from_secs(1)
                    }
                ),
                async {
                    let request = req_rx.recv().await.unwrap();
                    let (out_tx, mut out_rx) = mpsc::channel(1);
                    let mut pending = HashMap::new();
                    assert!(
                        hand_off_peer_request(request, &out_tx, "written".into(), &mut pending)
                            .await
                    );
                    assert_eq!(out_rx.try_recv().unwrap(), "written");
                    match fail {
                        "timeout" => pending.get_mut("written").unwrap().closed().await,
                        "disconnect" => fail_pending_peer_requests(pending, "Peer disconnected"),
                        _ => drop(pending),
                    }
                }
            );
            assert_eq!(result.unwrap_err().code, expected, "{fail}");
        }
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
        let codec = codec_for(3).expect("codec v3");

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

    #[tokio::test]
    async fn test_f07_hub_materializes_doc_tab_rejects_missing_and_tombstones() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().expect("tempdir");
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp-f07",
                    "name": "repo",
                    "folder": tmp.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb-doc",
                        "name": "Doc Thread",
                        "index": 1,
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } }
                    }]
                }],
                "focused_tab": "tb-doc"
            }),
            vec![json!({
                "address": "t1",
                "status": null,
                "term_state": "live",
                "cwd": tmp.path().to_string_lossy()
            })],
        );
        core_client.refresh_all().await.unwrap();
        let hub = make_test_hub(
            Arc::clone(&store),
            Arc::clone(&core_client),
            events,
            tmp.path(),
        );
        let codec = codec_for(3).expect("codec v3");

        let err_missing = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionPin {
                    target: TargetSpec::default(),
                    tab_id: "tb-absent".into(),
                    pinned: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect_err("absent tab must return not_found");
        assert_eq!(err_missing.code, "not_found");
        assert!(store.get_session("tb-absent").unwrap().is_none());

        let pinned = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionPin {
                    target: TargetSpec::default(),
                    tab_id: "tb-doc".into(),
                    pinned: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect("doc tab materializes on pin");
        assert!(pinned["session"]["pinnedAt"].as_i64().is_some());
        assert_eq!(pinned["session"]["spaceId"], json!("sp-f07"));

        let del = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionDelete {
                    target: TargetSpec::default(),
                    tab_id: "tb-doc".into(),
                },
            )
            .await
            .expect("delete ok");
        assert_eq!(del["deleted"], json!(true));

        let err_tomb = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionPin {
                    target: TargetSpec::default(),
                    tab_id: "tb-doc".into(),
                    pinned: false,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect_err("tombstoned tab must reject");
        assert_eq!(err_tomb.code, "session_deleted");
    }

    #[tokio::test]
    async fn test_compound_resume_flags_and_validation_errors() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().expect("tempdir");
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": tmp.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb-cmp",
                        "name": "Compound",
                        "index": 1,
                        "settled": true,
                        "settled_at": 1000,
                        "root": {
                            "id": "p1",
                            "type": "block",
                            "content": {
                                "mod": "keep-dormant",
                                "props": { "tabId": "tb-cmp" }
                            }
                        }
                    }]
                }],
                "focused_tab": "tb-cmp"
            }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();

        let mut row = SessionAggregate::new_default("tb-cmp", 1000).to_persisted_row();
        row.space_id = "sp1".into();
        row.title = "Compound".into();
        row.title_source = "manual".into();
        row.shelf_state = "archived".into();
        row.settled_at = Some(1000);
        row.snoozed_until = Some(now_ms() + 60_000);
        row.archived_at = Some(1000);
        row.dormant = true;
        row.snapshot = Some(SessionSnapshot {
            tab_id: "tb-cmp".into(),
            agent: "codex".into(),
            cwd: tmp.path().to_string_lossy().to_string(),
            ..Default::default()
        });
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();

        let hub = make_test_hub(
            Arc::clone(&store),
            Arc::clone(&core_client),
            events,
            tmp.path(),
        );
        let codec = codec_for(3).expect("codec v3");

        let bad_settle = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionSettle {
                    target: TargetSpec::default(),
                    tab_id: "tb-cmp".into(),
                    settled: true,
                    reason: None,
                    resume_if_unloaded: Some(true),
                    cascade: None,
                },
            )
            .await
            .expect_err("settle=true + resume_if_unloaded=true must fail");
        assert_eq!(bad_settle.code, "invalid_params");

        let bad_arch = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb-cmp".into(),
                    archived: true,
                    resume_if_unloaded: Some(true),
                },
            )
            .await
            .expect_err("archive=true + resume_if_unloaded=true must fail");
        assert_eq!(bad_arch.code, "invalid_params");

        let res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionResume {
                    target: TargetSpec::default(),
                    tab_id: "tb-cmp".into(),
                    unsettle: true,
                    unarchive: true,
                    wake: true,
                    pin: true,
                    fallback_snapshot: Some(json!({
                        "agent": "codex",
                        "cwd": tmp.path().to_string_lossy(),
                        "secondaryPanes": [{ "agent": "shell", "cwd": tmp.path().to_string_lossy() }]
                    })),
                },
            )
            .await
            .expect("compound resume succeeds");
        assert_eq!(res["resumed"], json!(true));
        assert_eq!(res["session"]["shelf"], json!("pinned"));
        assert!(res["session"]["pinnedAt"].as_i64().is_some());
        assert_eq!(res["session"]["residency"], json!("live"));
        assert!(res["session"]["snoozedUntil"].is_null());
        assert!(res["session"]["archivedAt"].is_null());

        let st = mock.state.lock().unwrap();
        assert!(st.calls.iter().filter(|(m, _)| m == "terminal.run").count() >= 2);
    }

    #[tokio::test]
    async fn test_thread_delete_refuses_unarchived_when_core_disconnected_but_allows_archived() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec = codec_for(3).expect("codec v3");

        let mut row_active = SessionAggregate::new_default("tb-active", 1000).to_persisted_row();
        row_active.space_id = "sp1".into();
        row_active.title = "Active".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row_active))
            .unwrap();
        let mut row_arch =
            SessionAggregate::new_default("tb-arch-offline", 1000).to_persisted_row();
        row_arch.space_id = "sp1".into();
        row_arch.title = "Archived".into();
        row_arch.shelf_state = "archived".into();
        row_arch.archived_at = Some(1234);
        row_arch.dormant = true;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row_arch))
            .unwrap();

        let err = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionDelete {
                    target: TargetSpec::default(),
                    tab_id: "tb-active".into(),
                },
            )
            .await
            .expect_err("unarchived delete while core disconnected must refuse");
        assert_eq!(err.code, "core_disconnected");
        assert!(store.get_session("tb-active").unwrap().is_some());

        let ok = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionDelete {
                    target: TargetSpec::default(),
                    tab_id: "tb-arch-offline".into(),
                },
            )
            .await
            .expect("archived delete offline succeeds");
        assert_eq!(ok["deleted"], json!(true));
        assert!(
            store
                .list_deleted_tabs()
                .unwrap()
                .contains("tb-arch-offline")
        );
    }

    #[tokio::test]
    async fn test_settings_update_rejects_unknown_keys_and_invalid_enums() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let tmp = tempfile::tempdir().expect("tempdir");
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec = codec_for(3).expect("codec v3");

        let mut bad_unknown = Map::new();
        bad_unknown.insert("theme".into(), json!("dark"));
        let e1 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SettingsUpdate {
                    target: TargetSpec::default(),
                    patch: bad_unknown,
                    scope: None,
                },
            )
            .await
            .expect_err("unknown setting key rejected");
        assert_eq!(e1.code, "invalid_params");

        let mut bad_enum = Map::new();
        bad_enum.insert(
            "worktreeCleanup".into(),
            json!({ "worktreeKeepWhen": "bad-enum" }),
        );
        let e2 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SettingsUpdate {
                    target: TargetSpec::default(),
                    patch: bad_enum,
                    scope: None,
                },
            )
            .await
            .expect_err("invalid worktreeKeepWhen rejected");
        assert_eq!(e2.code, "invalid_params");

        let mut bad_poll = Map::new();
        bad_poll.insert("prPollSeconds".into(), json!(1));
        let e3 = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SettingsUpdate {
                    target: TargetSpec::default(),
                    patch: bad_poll,
                    scope: None,
                },
            )
            .await
            .expect_err("prPollSeconds < 5 rejected");
        assert_eq!(e3.code, "invalid_params");

        let mut ok_patch = Map::new();
        ok_patch.insert("prPollSeconds".into(), json!(12));
        ok_patch.insert(
            "worktreeCleanup".into(),
            json!({ "mode": "custom", "worktreeKeepWhen": "tracked-changes" }),
        );
        let ok = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SettingsUpdate {
                    target: TargetSpec::default(),
                    patch: ok_patch,
                    scope: None,
                },
            )
            .await
            .expect("valid settings update succeeds");
        assert_eq!(ok["settings"]["prPollSeconds"], json!(12));
    }

    #[test]
    fn relayed_view_keeps_the_machine_of_a_child_that_runs_elsewhere() {
        let child =
            |address: &str, machine: Option<&str>| crate::protocol::domain::ChildAgentView {
                address: address.into(),
                machine: machine.map(str::to_string),
                ..Default::default()
            };
        let mut view = SessionView::default();
        view.children.items = vec![child("t5", None), child("gpu/t6", Some("gpu"))];
        view.recent_failed_children = vec![child("t8", None), child("gpu/t9", Some("gpu"))];
        let mut forwarded = json!({ "session": view.clone() });

        stamp_session_view_machine(&mut view, "mbp");
        stamp_forwarded_response(&mut forwarded, "mbp");
        let forwarded: SessionView =
            serde_json::from_value(forwarded["session"].take()).expect("view");
        for v in [&view, &forwarded] {
            let machines: Vec<_> = v
                .children
                .items
                .iter()
                .chain(&v.recent_failed_children)
                .map(|c| c.machine.as_deref())
                .collect();
            assert_eq!(
                machines,
                [Some("mbp"), Some("gpu"), Some("mbp"), Some("gpu")]
            );
        }
    }

    #[test]
    fn test_peer_alias_translation_for_project_cleanup_overrides() {
        let mut snap = MachineStateSnapshot {
            machine: Some("mbp".into()),
            core_id: "core-mbp".into(),
            ..Default::default()
        };
        let payload = json!({
            "projectCleanupOverrides": {
                "local::/Users/me/repo": { "mode": "custom" }
            },
            "__settingsOverrides": {
                "projectCleanupOverrides": {
                    "local::/Users/me/repo": { "mode": "off" }
                }
            }
        });
        apply_remote_patch_to_snapshot(
            &mut snap,
            5,
            "update_settings",
            "settings",
            &payload,
            "mbp",
        );
        assert!(snap.settings["projectCleanupOverrides"]["mbp::/Users/me/repo"].is_object());
        assert!(snap.settings["projectCleanupOverrides"]["local::/Users/me/repo"].is_null());
        assert!(
            snap.settings_overrides["projectCleanupOverrides"]["mbp::/Users/me/repo"].is_object()
        );

        let mut forwarded = json!({
            "snapshot": {
                "machine": "local",
                "settings": {
                    "projectCleanupOverrides": {
                        "local::/Users/me/repo": { "mode": "custom" }
                    }
                },
                "settingsOverrides": {
                    "projectCleanupOverrides": {
                        "local::/Users/me/repo": { "mode": "off" }
                    }
                }
            }
        });
        stamp_forwarded_response(&mut forwarded, "mbp");
        assert!(
            forwarded["snapshot"]["settings"]["projectCleanupOverrides"]["mbp::/Users/me/repo"]
                .is_object()
        );
        assert!(
            forwarded["snapshot"]["settingsOverrides"]["projectCleanupOverrides"]
                ["mbp::/Users/me/repo"]
                .is_object()
        );
    }

    #[test]
    fn test_peer_alias_translation_for_project_git_auto_fetch_overrides() {
        let mut snap = MachineStateSnapshot {
            machine: Some("mbp".into()),
            core_id: "core-mbp".into(),
            ..Default::default()
        };
        let local = json!({ "local::/Users/me/repo": { "mode": "custom", "minutes": 7 } });
        let aliased = json!({ "mbp::/Users/me/repo": { "mode": "custom", "minutes": 7 } });
        let key = "projectGitAutoFetchOverrides";
        let payload = json!({
            (key): local,
            "__settingsOverrides": { (key): local }
        });
        apply_remote_patch_to_snapshot(
            &mut snap,
            5,
            "update_settings",
            "settings",
            &payload,
            "mbp",
        );
        assert_eq!(snap.settings[key], aliased);
        assert_eq!(snap.settings_overrides[key], aliased);

        let mut forwarded = json!({
            "snapshot": {
                "machine": "local",
                "settings": { (key): local },
                "settingsOverrides": { (key): local }
            }
        });
        stamp_forwarded_response(&mut forwarded, "mbp");
        assert_eq!(forwarded["snapshot"]["settings"][key], aliased);
        assert_eq!(forwarded["snapshot"]["settingsOverrides"][key], aliased);

        let mut request = DomainRequest::SettingsUpdate {
            target: TargetSpec {
                machine: Some("mbp".into()),
                ..Default::default()
            },
            patch: snap.settings_overrides,
            scope: None,
        };
        request.strip_peer_alias("mbp");
        let DomainRequest::SettingsUpdate { target, patch, .. } = request else {
            unreachable!();
        };
        assert!(target.machine.is_none());
        assert_eq!(patch, *json!({ (key): local }).as_object().unwrap());
    }

    #[tokio::test]
    async fn test_hub_fleet_scope_update_reset_and_sync_fleet_convergence() {
        let store_a = Arc::new(Store::open_in_memory().expect("store a"));
        let store_b = Arc::new(Store::open_in_memory().expect("store b"));
        let tmp_a = tempfile::tempdir().expect("tmp a");
        let tmp_b = tempfile::tempdir().expect("tmp b");
        let hub_a = make_test_hub(
            Arc::clone(&store_a),
            CoreClient::new(tmp_a.path().join("no.sock")),
            EventBus::new(32),
            tmp_a.path(),
        );
        let hub_b = make_test_hub(
            Arc::clone(&store_b),
            CoreClient::new(tmp_b.path().join("no.sock")),
            EventBus::new(32),
            tmp_b.path(),
        );
        let codec = codec_for(3).expect("codec v3");

        // Fleet-scoped update on hub A keeps machine settings_overrides clean and updates fleet_settings
        let mut fleet_patch = Map::new();
        fleet_patch.insert("unloadGraceSeconds".into(), json!(75));
        let res_a = hub_a
            .execute_local_json(
                codec.as_ref(),
                "core-a".into(),
                DomainRequest::SettingsUpdate {
                    target: TargetSpec::default(),
                    patch: fleet_patch,
                    scope: Some("fleet".into()),
                },
            )
            .await
            .expect("fleet update succeeds");
        assert_eq!(res_a["settings"]["unloadGraceSeconds"], json!(75));
        assert_eq!(res_a["fleet_settings"]["unloadGraceSeconds"], json!(75));
        assert!(res_a["settings_overrides"].as_object().unwrap().is_empty());

        // Hub B holds an older machine override on unloadGraceSeconds; sync_fleet updates B's fleet layer
        let entries_a = store_a.list_fleet_setting_entries().unwrap();
        let sync_res = hub_b
            .execute_local_json(
                codec.as_ref(),
                "core-b".into(),
                DomainRequest::SettingsSyncFleet {
                    target: TargetSpec::default(),
                    entries: entries_a,
                },
            )
            .await
            .expect("settings.sync_fleet succeeds");
        assert_eq!(sync_res["changed"], json!(true));
        let snap_b = store_b.snapshot("core-b", vec![], json!({})).unwrap();
        assert_eq!(
            snap_b.fleet_settings.get("unloadGraceSeconds"),
            Some(&json!(75))
        );
        assert_eq!(snap_b.settings["unloadGraceSeconds"], json!(75));

        // Resetting on fleet scope tombstones the key and removes it from fleet_settings
        let reset_res = hub_a
            .execute_local_json(
                codec.as_ref(),
                "core-a".into(),
                DomainRequest::SettingsResetMachine {
                    target: TargetSpec::default(),
                    key: Some("unloadGraceSeconds".into()),
                    scope: Some("fleet".into()),
                },
            )
            .await
            .expect("fleet reset succeeds");
        assert_eq!(reset_res["settings"]["unloadGraceSeconds"], json!(10));
        assert!(
            reset_res["fleet_settings"]
                .get("unloadGraceSeconds")
                .is_none()
        );

        // Local wire snapshot serializes empty fleet_settings as "{}" rather than omitting it
        let local_wire_rpc = hub_a
            .execute_local(
                codec.as_ref(),
                DomainRequest::StateSnapshot {
                    target: TargetSpec::default(),
                },
            )
            .await
            .expect("local state.snapshot succeeds");
        let local_wire_snap: Value = match local_wire_rpc {
            RpcResult::Json(v) => v,
            RpcResult::Raw(raw) => serde_json::from_str(raw.get()).unwrap(),
        };
        let local_cid = hub_a.local_core_id().await;
        assert_eq!(
            local_wire_snap["machines"][&local_cid].get("fleet_settings"),
            Some(&json!({}))
        );

        // Machine scope Clear all (`scope: "machine"`, `key: None`) clears fleet-shadowing overrides too
        let mut shadow_patch = serde_json::Map::new();
        shadow_patch.insert("prPollSeconds".into(), json!(180));
        shadow_patch.insert("workingHysteresisMs".into(), json!(3500));
        shadow_patch.insert(
            "snoozePresets".into(),
            json!([{ "id": "p1", "kind": "after", "minutes": 45 }]),
        );
        hub_a
            .execute_local_json(
                codec.as_ref(),
                "core-a".into(),
                DomainRequest::SettingsUpdate {
                    target: TargetSpec::default(),
                    patch: shadow_patch,
                    scope: Some("machine".into()),
                },
            )
            .await
            .expect("machine override update succeeds");
        let after_shadow_reset = hub_a
            .execute_local_json(
                codec.as_ref(),
                "core-a".into(),
                DomainRequest::SettingsResetMachine {
                    target: TargetSpec::default(),
                    key: None,
                    scope: Some("machine".into()),
                },
            )
            .await
            .expect("machine clear-all succeeds");
        assert!(
            after_shadow_reset["settings_overrides"]
                .get("prPollSeconds")
                .is_none()
        );
        assert!(
            after_shadow_reset["settings_overrides"]
                .get("workingHysteresisMs")
                .is_none()
        );
        assert!(
            after_shadow_reset["settings_overrides"]
                .get("snoozePresets")
                .is_none()
        );
    }

    #[tokio::test]
    async fn test_hub_fleet_broadcast_transitive_three_daemons() {
        let store_a = Arc::new(Store::open_in_memory().expect("store a"));
        let store_b = Arc::new(Store::open_in_memory().expect("store b"));
        let store_c = Arc::new(Store::open_in_memory().expect("store c"));
        let tmp_a = tempfile::tempdir().expect("tmp a");
        let tmp_b = tempfile::tempdir().expect("tmp b");
        let tmp_c = tempfile::tempdir().expect("tmp c");
        let hub_a = make_test_hub(
            Arc::clone(&store_a),
            CoreClient::new(tmp_a.path().join("no.sock")),
            EventBus::new(32),
            tmp_a.path(),
        );
        let hub_b = make_test_hub(
            Arc::clone(&store_b),
            CoreClient::new(tmp_b.path().join("no.sock")),
            EventBus::new(32),
            tmp_b.path(),
        );
        let hub_c = make_test_hub(
            Arc::clone(&store_c),
            CoreClient::new(tmp_c.path().join("no.sock")),
            EventBus::new(32),
            tmp_c.path(),
        );

        let spawn_mock_peer = |peer_hub: Arc<Hub>, cid: &'static str, alias: &'static str| {
            let (tx, mut rx) = mpsc::channel::<PeerRpcRequest>(16);
            let (stop_tx, _stop_rx) = watch::channel(false);
            tokio::spawn(async move {
                let codec = codec_for(3).expect("codec v3");
                while let Some(req) = rx.recv().await {
                    let out = peer_hub
                        .execute_local_json(codec.as_ref(), cid.into(), req.req)
                        .await;
                    let _ = req.reply.send(out);
                }
            });
            PeerConnection {
                core_id: cid.into(),
                local_alias: alias.into(),
                target: format!("qa@{alias}"),
                via: false,
                session: None,
                generation: 1,
                req_tx: tx,
                stop_tx,
                retry_notify: Arc::new(Notify::new()),
            }
        };

        {
            let mut conns = hub_a.peer_conns.lock().await;
            conns.insert(
                "core-b".into(),
                spawn_mock_peer(Arc::clone(&hub_b), "core-b", "peer-b"),
            );
            conns.insert(
                "core-c".into(),
                spawn_mock_peer(Arc::clone(&hub_c), "core-c", "peer-c"),
            );
        }

        // Hub A gets an older fleet value (33s); Peer C gets a newer fleet value (88s).
        let mut old_patch = Map::new();
        old_patch.insert("unloadGraceSeconds".into(), json!(33));
        store_a
            .update_fleet_settings_patch_with_bus("core-a", &old_patch, None)
            .unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
        let mut new_patch = Map::new();
        new_patch.insert("unloadGraceSeconds".into(), json!(88));
        store_c
            .update_fleet_settings_patch_with_bus("core-c", &new_patch, None)
            .unwrap();

        // Single broadcast call must converge Hub A, Peer B, AND Peer C transitively to 88s.
        hub_a.broadcast_fleet_settings_to_peers(None).await;

        assert_eq!(
            store_a.get_fleet_settings_map().unwrap()["unloadGraceSeconds"],
            json!(88)
        );
        assert_eq!(
            store_b.get_fleet_settings_map().unwrap()["unloadGraceSeconds"],
            json!(88)
        );
        assert_eq!(
            store_c.get_fleet_settings_map().unwrap()["unloadGraceSeconds"],
            json!(88)
        );
    }

    #[tokio::test]
    async fn forwarded_machine_setting_meets_the_current_fleet_value() {
        let fleet = |value: i64| Map::from_iter([("unloadGraceSeconds".to_string(), json!(value))]);
        let tmp = tempfile::tempdir().unwrap();
        let hub = |store: &Arc<Store>| {
            make_test_hub(
                Arc::clone(store),
                CoreClient::new(tmp.path().join("no.sock")),
                EventBus::new(32),
                tmp.path(),
            )
        };
        let store_a = Arc::new(Store::open_in_memory().unwrap());
        let store_b = Arc::new(Store::open_in_memory().unwrap());
        let (hub_a, hub_b) = (hub(&store_a), hub(&store_b));

        let (req_tx, mut rx) = mpsc::channel::<PeerRpcRequest>(16);
        tokio::spawn(async move {
            let codec = codec_for(3).unwrap();
            while let Some(req) = rx.recv().await {
                let out = hub_b
                    .execute_local_json(codec.as_ref(), "core-b".into(), req.req)
                    .await;
                let _ = req.reply.send(out);
            }
        });
        hub_a.peer_conns.lock().await.insert(
            "core-b".into(),
            PeerConnection {
                core_id: "core-b".into(),
                local_alias: "peer-b".into(),
                target: "qa@peer-b".into(),
                via: false,
                session: None,
                generation: 1,
                req_tx,
                stop_tx: watch::channel(false).0,
                retry_notify: Arc::new(Notify::new()),
            },
        );
        hub_a.peers_state.write().await.insert(
            "core-b".into(),
            PeerStateEntry {
                status: Some(PeerStatusInfo {
                    core_id: "core-b".into(),
                    name: "peer-b".into(),
                    state: "connected".into(),
                    ..Default::default()
                }),
                snapshot: None,
                generation: 1,
                acked_seq: 0,
            },
        );

        store_a
            .update_fleet_settings_patch_with_bus("core-a", &fleet(30), None)
            .unwrap();
        // 'Never' is null, and it must not keep the rest from the peer.
        let never = Map::from_iter([("sidebarAutoSettleAfterDays".to_string(), Value::Null)]);
        store_a
            .update_fleet_settings_patch_with_bus("core-a", &never, None)
            .unwrap();
        hub_a
            .sync_fleet_with_peer("core-b", Duration::from_secs(1))
            .await
            .unwrap();
        // A newer Fleet Common value has not reached the peer yet, and the machine keeps the old one.
        store_a
            .update_fleet_settings_patch_with_bus("core-a", &fleet(45), None)
            .unwrap();
        let _ = hub_a
            .forward_to_peer(
                "core-b",
                &DomainRequest::SettingsUpdate {
                    target: TargetSpec::default(),
                    patch: fleet(30),
                    scope: None,
                },
            )
            .await;
        hub_a.broadcast_fleet_settings_to_peers(None).await;

        let settings = store_b.snapshot("core-b", vec![], json!({})).unwrap();
        assert_eq!(
            settings.fleet_settings.get("unloadGraceSeconds"),
            Some(&json!(45))
        );
        assert_eq!(settings.settings["unloadGraceSeconds"], json!(30));
        assert_eq!(
            settings.fleet_settings.get("sidebarAutoSettleAfterDays"),
            Some(&Value::Null)
        );
    }

    #[tokio::test]
    async fn machine_setting_is_not_sent_to_a_peer_whose_fleet_sync_fails() {
        // How the sync fails, and whether the setting is sent then.
        for (code, sent) in [
            ("timeout", false),
            ("internal_error", false),
            ("invalid_params", false),
            ("unknown_method", true),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let hub = make_test_hub(
                Arc::new(Store::open_in_memory().unwrap()),
                CoreClient::new(tmp.path().join("no.sock")),
                EventBus::new(32),
                tmp.path(),
            );
            let (req_tx, mut rx) = mpsc::channel::<PeerRpcRequest>(16);
            hub.peer_conns.lock().await.insert(
                "core-b".into(),
                PeerConnection {
                    core_id: "core-b".into(),
                    local_alias: "peer-b".into(),
                    target: "qa@peer-b".into(),
                    via: false,
                    session: None,
                    generation: 1,
                    req_tx,
                    stop_tx: watch::channel(false).0,
                    retry_notify: Arc::new(Notify::new()),
                },
            );
            let update = DomainRequest::SettingsUpdate {
                target: TargetSpec::default(),
                patch: Map::new(),
                scope: None,
            };
            let peer = async {
                let mut methods = Vec::new();
                while let Some(req) = rx.recv().await {
                    methods.push(req.req.method_name());
                    if methods.len() == 1 {
                        let _ = req.reply.send(Err(RpcErr::new(code, "no")));
                    } else {
                        let _ = req.reply.send(Ok(json!({})));
                    }
                }
                methods
            };
            let forward = async {
                let result = hub.forward_to_peer("core-b", &update).await;
                hub.peer_conns.lock().await.clear();
                result
            };
            let (result, methods) = tokio::join!(forward, peer);
            if sent {
                assert_eq!(methods, ["settings.sync_fleet", "settings.update"]);
            } else {
                assert_eq!(methods, ["settings.sync_fleet"]);
                assert_eq!(
                    result.unwrap_err().details,
                    Some(json!({ "not_sent": true }))
                );
            }
        }
    }

    #[tokio::test]
    async fn test_fs_branches_lists_local_and_remote_refs() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bare = tmp.path().join("origin.git");
        let work = tmp.path().join("work");
        let run_git = |cwd: &std::path::Path, args: &[&str]| {
            let mut full_args = vec!["-c", "commit.gpgsign=false"];
            full_args.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full_args)
                .current_dir(cwd)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .expect("run git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        std::fs::create_dir_all(&bare).unwrap();
        run_git(&bare, &["init", "--bare", "-b", "main"]);
        run_git(
            tmp.path(),
            &["clone", bare.to_str().unwrap(), work.to_str().unwrap()],
        );
        std::fs::write(work.join("README.md"), "hi\n").unwrap();
        run_git(&work, &["add", "README.md"]);
        run_git(&work, &["commit", "-m", "init"]);
        run_git(&work, &["push", "-u", "origin", "main"]);
        run_git(&work, &["checkout", "-b", "feat/remote"]);
        run_git(&work, &["push", "-u", "origin", "feat/remote"]);
        run_git(&work, &["checkout", "-b", "feat/local", "main"]);
        run_git(&work, &["branch", "-D", "feat/remote"]);

        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(16);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let hub = make_test_hub(store, core_client, events, tmp.path());
        let codec = codec_for(3).expect("codec v3");

        let res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::FsBranches {
                    target: TargetSpec::default(),
                    folder: work.to_string_lossy().to_string(),
                },
            )
            .await
            .expect("fs.branches ok");
        let list: Vec<String> = res["branches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.get("name").and_then(|n| n.as_str()).map(str::to_string))
            .collect();
        assert!(
            list.iter().any(|b| b == "main"),
            "missing main in {:?}",
            list
        );
        assert!(
            list.iter().any(|b| b == "feat/local"),
            "missing feat/local in {:?}",
            list
        );
        assert!(
            list.iter().any(|b| b == "origin/feat/remote"),
            "missing origin/feat/remote in {:?}",
            list
        );
    }

    #[tokio::test]
    async fn test_core_machines_changed_emits_machines_updated_event() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (mock, _client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        let mut paths = DaemonPaths::resolve(Some("test-machines"), Some(0));
        paths.app_home = tmp.path().to_path_buf();
        paths.state_dir = tmp.path().join("state");
        paths.db_path = paths.state_dir.join("state.db");
        paths.daemon_sock_path = tmp.path().join("daemon.sock");
        paths.daemon_lock_path = tmp.path().join("daemon.lock");
        paths.ws_json_path = tmp.path().join("ws.json");
        paths.pid_path = tmp.path().join("daemon.pid");
        paths.core_sock_path = mock.sock_path.clone();

        let hub = Hub::start(paths).await.expect("hub start");
        for _ in 0..200 {
            if hub.core_client.snapshot().await.connected {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(hub.core_client.snapshot().await.connected);

        let mut rx = hub.events.subscribe();
        {
            let mut st = mock.state.lock().unwrap();
            st.machines = vec![json!({ "name": "mbp", "layout": "ready" })];
        }
        let (_list, changed) = hub.core_client.refresh_machines().await.unwrap();
        assert!(changed);

        let got = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Ok(env) = rx.recv().await
                    && let DomainEvent::MachinesUpdated { ref machines, .. } = env.event
                    && machines.len() == 1
                    && machines[0]["name"] == json!("mbp")
                {
                    return true;
                }
            }
        })
        .await
        .expect("MachinesUpdated event received within 5s");
        assert!(got);

        let _ = hub.shutdown_tx.send(true);
    }

    #[tokio::test]
    async fn test_v2_snapshot_live_views_child_archive_guard_and_cascade_settle() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().expect("tempdir");
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": tmp.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb1",
                        "name": "Parent",
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t-lead" } }
                    }, {
                        "id": "tb-idle",
                        "name": "Idle Parent",
                        "root": { "id": "p-idle", "type": "block", "content": { "terminal": "t-idle-parent" } }
                    }]
                }]
            }),
            vec![
                json!({
                    "address": "t-lead",
                    "status": "idle",
                    "state": "live",
                    "cwd": tmp.path().to_string_lossy()
                }),
                json!({
                    "address": "t-child",
                    "parent": "t-lead",
                    "name": "Worker",
                    "status": "working",
                    "state": "live",
                    "cwd": tmp.path().to_string_lossy()
                }),
                json!({
                    "address": "t-idle-parent",
                    "status": "idle",
                    "state": "live",
                    "cwd": tmp.path().to_string_lossy()
                }),
                json!({
                    "address": "t-idle-child",
                    "parent": "t-idle-parent",
                    "status": "idle",
                    "state": "live",
                    "cwd": tmp.path().to_string_lossy()
                }),
            ],
        );
        core_client.refresh_all().await.expect("refresh mock core");
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let mut row1 = SessionAggregate::new_default("tb1", 1000).to_persisted_row();
        row1.space_id = "sp1".into();
        row1.title = "Parent".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row1))
            .unwrap();

        let codec3 = codec_for(3).expect("v3");

        let snap_v3 = match hub
            .execute_local(
                codec3.as_ref(),
                DomainRequest::StateSnapshot {
                    target: TargetSpec::default(),
                },
            )
            .await
            .unwrap()
        {
            RpcResult::Raw(r) => serde_json::from_str::<Value>(r.get()).unwrap(),
            RpcResult::Json(v) => v,
        };
        assert!(snap_v3["machines"]["core-local"].get("sessions").is_some());
        let view = &snap_v3["machines"]["core-local"]["sessions"]["tb1"];
        assert_eq!(view["effectiveActivity"], json!("working"));
        assert_eq!(view["children"]["total"], json!(1));
        assert_eq!(view["guards"]["canArchive"], json!(false));
        assert_eq!(view["guards"]["settleNeedsCascadeConfirm"], json!(true));

        // Archiving parent while child is working must fail with session_busy
        let arch_err = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    archived: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect_err("active child must block archive");
        assert_eq!(arch_err.code, "session_busy");

        let arch_err = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb-idle".into(),
                    archived: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect_err("idle live child must block archive");
        assert_eq!(arch_err.code, "session_busy");

        for force in [false, true] {
            let unload = hub
                .execute_local_json(
                    codec3.as_ref(),
                    "core-local".into(),
                    DomainRequest::SessionUnload {
                        target: TargetSpec::default(),
                        tab_id: "tb-idle".into(),
                        force,
                    },
                )
                .await
                .expect("unload refusal is a successful RPC");
            assert_eq!(unload["unloaded"], json!(false));
        }

        let settle_idle = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionSettle {
                    target: TargetSpec::default(),
                    tab_id: "tb-idle".into(),
                    settled: true,
                    reason: Some("manual".into()),
                    resume_if_unloaded: None,
                    cascade: None,
                },
            )
            .await
            .expect("idle live child needs no cascade confirmation");
        assert_eq!(settle_idle["session"]["shelf"], json!("settled"));

        // Cascade kill_children settle stops child terminal and settles parent
        let settle_res = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionSettle {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    settled: true,
                    reason: Some("manual".into()),
                    resume_if_unloaded: None,
                    cascade: Some("kill_children".into()),
                },
            )
            .await
            .expect("cascade settle");
        assert_eq!(settle_res["session"]["shelf"], json!("settled"));
        let st = mock.state.lock().unwrap();
        assert!(st.terminals.contains_key("t-idle-child"));
        assert!(
            !st.calls
                .iter()
                .any(|(m, p)| m == "terminal.kill" && p["terminal"] == json!("t-idle-child"))
        );
        assert!(
            st.calls
                .iter()
                .any(|(m, p)| m == "terminal.kill" && p["terminal"] == json!("t-child"))
        );
    }

    #[tokio::test]
    async fn test_reattach_child_rejects_orphaned_parent_and_succeeds_for_live_parent() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().expect("tempdir");
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": tmp.path().to_string_lossy(),
                    "tabs": [
                        {
                            "id": "tb-parent",
                            "name": "Parent",
                            "root": { "id": "p1", "type": "block", "content": { "terminal": "t-parent" } }
                        },
                        {
                            "id": "tb-orphan",
                            "name": "Orphan Detached",
                            "root": { "id": "p2", "type": "block", "content": { "terminal": "t-orphan" } }
                        },
                        {
                            "id": "tb-det",
                            "name": "Detached Child",
                            "root": { "id": "p3", "type": "block", "content": { "terminal": "t-det" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({ "address": "t-parent", "status": "idle", "state": "live", "cwd": tmp.path().to_string_lossy() }),
                json!({ "address": "t-orphan", "parent": "t-missing-parent", "status": "working", "state": "live", "cwd": tmp.path().to_string_lossy() }),
                json!({ "address": "t-det", "parent": "t-parent", "status": "working", "state": "live", "keep": true, "cwd": tmp.path().to_string_lossy() }),
            ],
        );
        core_client.refresh_all().await.expect("refresh mock core");
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        for (id, title) in [
            ("tb-orphan", "Orphan Detached"),
            ("tb-det", "Detached Child"),
        ] {
            let mut row = SessionAggregate::new_default(id, 1000).to_persisted_row();
            row.space_id = "sp1".into();
            row.title = title.into();
            row.last_status = "working".into();
            store
                .upsert_session(&SessionAggregate::from_persisted_row(row))
                .unwrap();
        }
        let codec3 = codec_for(3).expect("v3");

        // Rejects orphaned child whose parent does not resolve to a live tab; SQLite row stays intact.
        let orphan_err = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionReattachChild {
                    target: TargetSpec::default(),
                    tab_id: "tb-orphan".into(),
                },
            )
            .await
            .expect_err("reattaching child without live parent must fail");
        assert_eq!(orphan_err.code, "invalid_params");
        assert!(store.get_session("tb-orphan").unwrap().is_some());

        // Succeeds for detached child with live parent: clears keep=false, removes tab from docs.json & deletes session row.
        let ok_res = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionReattachChild {
                    target: TargetSpec::default(),
                    tab_id: "tb-det".into(),
                },
            )
            .await
            .expect("valid reattach succeeds");
        assert_eq!(ok_res["reattached"], json!(true));
        assert!(store.get_session("tb-det").unwrap().is_none());
        assert_eq!(
            mock.state.lock().unwrap().terminals["t-det"]["keep"],
            json!(false)
        );
        let doc_tabs = mock.state.lock().unwrap().doc["spaces"][0]["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["id"].as_str().map(str::to_string))
            .collect::<Vec<_>>();
        assert!(!doc_tabs.iter().any(|t| t == "tb-det"));
    }

    async fn reattach(hub: &Arc<Hub>, tab_id: &str) -> Result<Value, RpcErr> {
        hub.execute_local_json(
            codec_for(3).expect("v3").as_ref(),
            "core-local".into(),
            DomainRequest::SessionReattachChild {
                target: TargetSpec::default(),
                tab_id: tab_id.into(),
            },
        )
        .await
    }

    async fn pin(hub: &Arc<Hub>, tab_id: &str) -> Result<Value, RpcErr> {
        hub.execute_local_json(
            codec_for(3).expect("v3").as_ref(),
            "core-local".into(),
            DomainRequest::SessionPin {
                target: TargetSpec::default(),
                tab_id: tab_id.into(),
                pinned: true,
                resume_if_unloaded: None,
            },
        )
        .await
    }

    async fn reconcile(hub: &Arc<Hub>, state: &mut crate::workers::reconciler::ReconcileState) {
        crate::workers::reconciler::reconcile_local_with_coordinator(
            &hub.coordinator,
            &hub.core_client,
            &hub.git_pr,
            &hub.paths.app_home,
            false,
            state,
        )
        .await;
    }

    #[tokio::test]
    async fn reattach_from_split_tab_moves_only_the_child_pane() {
        // The child is the first pane in one tab and a nested, later pane in the other.
        let block = |id: &str, term: &str, weight: f64| {
            json!({
                "id": id, "type": "block", "size": { "weight": weight },
                "content": { "terminal": term }
            })
        };
        let child_first = json!({
            "id": "root", "type": "row",
            "children": [block("p-child", "t-child", 0.4), block("p-other", "t-other", 0.6)]
        });
        let child_nested = json!({
            "id": "root", "type": "row",
            "children": [
                block("p-other", "t-other", 0.6),
                {
                    "id": "col", "type": "column", "size": { "weight": 0.4 },
                    "children": [block("p-child", "t-child", 0.5), block("p-third", "t-third", 0.5)]
                }
            ]
        });
        let cases = [
            (child_first, json!([block("p-other", "t-other", 1.0)])),
            (
                child_nested,
                json!([
                    block("p-other", "t-other", 0.6),
                    block("p-third", "t-third", 0.4)
                ]),
            ),
        ];
        for (root, expected_children) in cases {
            let store = Arc::new(Store::open_in_memory().unwrap());
            let tmp = tempfile::tempdir().unwrap();
            let folder = tmp.path().to_string_lossy();
            let labels = json!({ "herdr.space": "sp1", "herdr.tab": "tb-det", "herdr.seen": "1" });
            let term = |address: &str, parent: Option<&str>| {
                json!({
                    "address": address, "parent": parent, "status": "idle", "state": "live",
                    "keep": true, "cwd": folder, "labels": labels
                })
            };
            let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
                tmp.path(),
                json!({ "spaces": [{
                    "id": "sp1", "name": "repo", "folder": folder,
                    "tabs": [
                        { "id": "tb-parent", "name": "Parent", "root": {
                            "id": "p1", "type": "block", "content": { "terminal": "t-parent" }
                        } },
                        { "id": "tb-det", "name": "Split", "root": root, "focused_pane": "p-child" }
                    ]
                }] }),
                vec![
                    json!({ "address": "t-parent", "status": "idle", "state": "live", "cwd": folder }),
                    term("t-child", Some("t-parent")),
                    term("t-other", None),
                    term("t-third", None),
                ],
            );
            core_client.refresh_all().await.unwrap();
            let hub = make_test_hub(
                Arc::clone(&store),
                core_client,
                EventBus::new(64),
                tmp.path(),
            );
            for (id, title) in [("tb-parent", "Parent"), ("tb-det", "Split")] {
                let mut row = SessionAggregate::new_default(id, 1000).to_persisted_row();
                row.space_id = "sp1".into();
                row.title = title.into();
                row.title_source = "manual".into();
                store
                    .upsert_session(&SessionAggregate::from_persisted_row(row))
                    .unwrap();
            }
            pin(&hub, "tb-det").await.expect("pin split tab");
            let before = store.get_session("tb-det").unwrap().unwrap().0;
            let views = hub.refresh_live_sessions().await;
            assert_eq!(
                views["tb-det"].detached_terminal.as_deref(),
                Some("t-child")
            );

            let res = reattach(&hub, "tb-det").await.expect("reattach");
            assert_eq!(res["terminal"], json!("t-child"));

            {
                let st = mock.state.lock().unwrap();
                let tab = &st.doc["spaces"][0]["tabs"][1];
                assert_eq!(tab["id"], json!("tb-det"));
                assert_eq!(tab["root"]["children"], expected_children);
                assert_eq!(tab["focused_pane"], json!("p-other"));
                assert_eq!(st.terminals["t-child"]["keep"], json!(false));
                assert_eq!(
                    st.terminals["t-child"]["labels"],
                    json!({ "herdr.seen": "1" })
                );
                assert_eq!(st.terminals["t-other"]["keep"], json!(true));
                assert_eq!(st.terminals["t-other"]["labels"], labels);
            }

            reconcile(&hub, &mut Default::default()).await;
            let after = store
                .get_session("tb-det")
                .unwrap()
                .expect("session stays")
                .0;
            assert_eq!(after.title(), "Split");
            assert_eq!(after.shelf_wire(), "pinned");
            assert_eq!(
                after.to_persisted_row().pinned_at,
                before.to_persisted_row().pinned_at
            );
            assert!(store.list_deleted_tabs().unwrap().is_empty());
            let views = hub.refresh_live_sessions().await;
            assert_eq!(views["tb-det"].detached_from_tab, None);
            assert_eq!(views["tb-parent"].children.total, 1);
        }
    }

    #[tokio::test]
    async fn detach_after_reattach_reopens_the_same_tab_id_with_a_session() {
        const TAB: &str = "adopt:tb:t-child";
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().to_string_lossy();
        let adopted = json!({ "id": TAB, "name": "", "root": {
            "id": "row", "type": "row", "children": [{
                "id": "adopt:p:t-child", "type": "block", "content": { "terminal": "t-child" }
            }]
        } });
        // The reconciler or the first RPC can be the one that sees the reopened tab.
        for reconcile_first in [true, false] {
            let store = Arc::new(Store::open_in_memory().unwrap());
            let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
                tempfile::tempdir_in(tmp.path()).unwrap().keep().as_path(),
                json!({ "spaces": [{
                    "id": "sp1", "name": "repo", "folder": folder,
                    "tabs": [
                        { "id": "tb-parent", "name": "Parent", "root": {
                            "id": "p1", "type": "block", "content": { "terminal": "t-parent" }
                        } },
                        adopted
                    ]
                }] }),
                vec![
                    json!({ "address": "t-parent", "status": "idle", "state": "live", "cwd": folder }),
                    json!({
                        "address": "t-child", "parent": "t-parent", "status": "idle",
                        "state": "live", "keep": true, "cwd": folder
                    }),
                ],
            );
            core_client.refresh_all().await.unwrap();
            let hub = make_test_hub(
                Arc::clone(&store),
                Arc::clone(&core_client),
                EventBus::new(64),
                tmp.path(),
            );
            let mut state = Default::default();
            reconcile(&hub, &mut state).await;
            assert!(store.get_session(TAB).unwrap().is_some());

            let stale = core_client.snapshot().await;
            reattach(&hub, TAB).await.expect("reattach");
            assert!(store.get_session(TAB).unwrap().is_none());
            let reattached = core_client.snapshot().await;

            // A document read before the reattach still lists the tab.
            core_client.set_snapshot_for_test((*stale).clone()).await;
            reconcile(&hub, &mut state).await;
            assert!(store.get_session(TAB).unwrap().is_none());
            assert_eq!(
                pin(&hub, TAB).await.expect_err("tab is gone").code,
                "session_deleted"
            );
            assert!(store.get_session(TAB).unwrap().is_none());
            core_client
                .set_snapshot_for_test((*reattached).clone())
                .await;

            // Detach: herdr-app opens a tab for the terminal under the same id.
            {
                let mut st = mock.state.lock().unwrap();
                st.doc["spaces"][0]["tabs"]
                    .as_array_mut()
                    .unwrap()
                    .push(adopted.clone());
                st.doc_version += 1;
            }
            if reconcile_first {
                core_client.refresh_all().await.unwrap();
                reconcile(&hub, &mut state).await;
                assert!(store.get_session(TAB).unwrap().is_some());
            }
            let pinned = pin(&hub, TAB).await.expect("reopened tab can be pinned");
            assert_eq!(pinned["session"]["shelf"], json!("pinned"));
            assert!(store.list_deleted_tabs().unwrap().is_empty());

            // A second reattach guards against the documents before it again.
            let stale = core_client.snapshot().await;
            reattach(&hub, TAB).await.expect("second reattach");
            core_client.set_snapshot_for_test((*stale).clone()).await;
            reconcile(&hub, &mut state).await;
            assert!(store.get_session(TAB).unwrap().is_none());

            // Core lost its state: a new id, and document versions start over.
            let mut switched = (*stale).clone();
            switched.core_id = Some("core-new".into());
            switched.doc_loaded = false;
            switched.doc_version = None;
            core_client.set_snapshot_for_test(switched).await;
            reconcile(&hub, &mut state).await;
            assert!(
                store.get_session(TAB).unwrap().is_none(),
                "the tabs of the old Core stay in the snapshot until the new document is read"
            );
            {
                let mut st = mock.state.lock().unwrap();
                st.hello_core_id = "core-new".into();
                st.doc["spaces"][0]["tabs"]
                    .as_array_mut()
                    .unwrap()
                    .push(adopted.clone());
                st.doc_version = 1;
            }
            core_client.refresh_all().await.unwrap();
            if reconcile_first {
                reconcile(&hub, &mut state).await;
                assert!(store.get_session(TAB).unwrap().is_some());
            }
            pin(&hub, TAB)
                .await
                .expect("tab of the new Core can be pinned");
        }
    }

    const REOPENED_TAB: &str = "adopt:tb:t-child";

    /// A hub whose document lists a shell tab, a parent and `REOPENED_TAB`, in that order.
    async fn hub_with_shell_tab_first(
        dir: &std::path::Path,
    ) -> (Arc<crate::core_client::test_mock::MockCore>, Arc<Hub>) {
        let folder = dir.to_string_lossy();
        let tab = |id: &str, term: &str| {
            json!({ "id": id, "name": id, "root": {
                "id": format!("p-{term}"), "type": "block", "content": { "terminal": term }
            } })
        };
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir,
            json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": folder, "tabs": [
                tab("tb-shell", "t-shell"),
                tab("tb-parent", "t-parent"),
                tab(REOPENED_TAB, "t-child"),
            ] }] }),
            vec![
                json!({
                    "address": "t-shell", "state": "live", "cwd": folder,
                    "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                    "foreground": { "name": "zsh", "argv": ["-zsh"] },
                    "labels": { "keep.session_id": "sid-old" }
                }),
                json!({ "address": "t-parent", "status": "idle", "state": "live", "cwd": folder }),
                json!({
                    "address": "t-child", "parent": "t-parent", "status": "idle",
                    "state": "live", "keep": true, "cwd": folder
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let hub = make_test_hub(store, core_client, EventBus::new(64), dir);
        (mock, hub)
    }

    /// Reconciles with `seen` as the snapshot the tick starts from, and makes `current` the
    /// snapshot while the tick waits for Core to clear the label of the first tab's terminal.
    async fn reconcile_across_snapshot_change(
        mock: &crate::core_client::test_mock::MockCore,
        hub: &Arc<Hub>,
        state: &mut crate::workers::reconciler::ReconcileState,
        seen: &CoreSnapshot,
        current: &CoreSnapshot,
    ) {
        hub.core_client.set_snapshot_for_test(seen.clone()).await;
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("t-shell").unwrap()["labels"] =
                json!({ "keep.session_id": "sid-old" });
            st.gate_next_terminal_label = Some((entered_tx, release_rx));
        }
        state
            .prior_agent_by_term
            .insert("t-shell".into(), "codex".into());
        tokio::join!(reconcile(hub, state), async {
            tokio::time::timeout(Duration::from_secs(5), entered_rx)
                .await
                .expect("the tick reaches the label write")
                .unwrap();
            hub.core_client.set_snapshot_for_test(current.clone()).await;
            release_tx.send(()).unwrap();
        });
    }

    fn without_tab(snap: &CoreSnapshot, tab_id: &str) -> CoreSnapshot {
        let mut out = snap.clone();
        for sp in &mut out.spaces {
            sp.tabs.retain(|t| t.id != tab_id);
        }
        out.panes.retain(|p| p.tab != tab_id);
        out.doc_version = snap.doc_version.map(|v| v + 1);
        out.raw_doc = None;
        out
    }

    #[tokio::test]
    async fn snapshot_of_a_previous_core_does_not_reopen_a_reattached_tab() {
        let tmp = tempfile::tempdir().unwrap();
        let (mock, hub) = hub_with_shell_tab_first(tmp.path()).await;
        let mut seen_in_a = (*hub.core_client.snapshot().await).clone();
        seen_in_a.core_id = Some("core-a".into());
        let mut state = Default::default();
        reconcile(&hub, &mut state).await;
        assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_some());
        reattach(&hub, REOPENED_TAB)
            .await
            .expect("reattach in core b");
        let current_b = (*hub.core_client.snapshot().await).clone();
        assert_ne!(current_b.core_id, seen_in_a.core_id);

        // Core b is current when the tick decides, or core a again after the tab closed there.
        for current in [current_b, without_tab(&seen_in_a, REOPENED_TAB)] {
            reconcile_across_snapshot_change(&mock, &hub, &mut state, &seen_in_a, &current).await;
            assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_none());
            assert!(
                hub.store
                    .list_deleted_tabs()
                    .unwrap()
                    .contains(REOPENED_TAB)
            );
        }

        // Core a is still current and has the tab open.
        hub.core_client.set_snapshot_for_test(seen_in_a).await;
        reconcile(&hub, &mut state).await;
        assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_some());
    }

    #[tokio::test]
    async fn tab_id_reused_after_the_missing_tab_cleanup_gets_a_session() {
        // The next document of the same Core, the first one after it lost the document, or another Core's.
        for (next_core, restarted) in [
            ("core-test", false),
            ("core-test", true),
            ("core-new", true),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let (_mock, hub) = hub_with_shell_tab_first(tmp.path()).await;
            let mut state = crate::workers::reconciler::ReconcileState::default();
            let mut open = (*hub.core_client.snapshot().await).clone();
            open.doc_version = Some(50);
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_some());

            let closed = without_tab(&open, REOPENED_TAB);
            hub.core_client.set_snapshot_for_test(closed.clone()).await;
            state
                .first_missing_at_by_tab
                .insert(REOPENED_TAB.into(), now_ms() - 60_000);
            reconcile(&hub, &mut state).await;
            assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_none());

            // The document that lacked the tab, or an older one, does not bring the session back.
            open.doc_version = closed.doc_version;
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_none());

            open.core_id = Some(next_core.into());
            open.doc_version = if restarted {
                Some(1)
            } else {
                closed.doc_version.map(|v| v + 1)
            };
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_some());
            pin(&hub, REOPENED_TAB).await.expect("pin");
        }
    }

    const AGENT_TABS: [&str; 4] = ["tb-awake", "tb-pinned", "tb-settled", "tb-snoozed"];
    /// The document version of [`hub_with_threads`].
    const THREADS_DOC_VERSION: u64 = 50;

    fn dormant_tab(id: &str, folder: &str) -> Value {
        json!({ "id": id, "name": id, "root": { "id": format!("p-{id}"), "type": "block", "content": {
            "mod": "keep-dormant",
            "props": { "tabId": id, "snapshot": {
                "tabId": id, "agent": "claude", "transcriptId": format!("sid-{id}"), "cwd": folder
            } }
        } } })
    }

    /// One thread per shelf that runs an agent, a sleeping one, and a plain shell.
    async fn hub_with_threads(
        dir: &std::path::Path,
    ) -> (Arc<crate::core_client::test_mock::MockCore>, Arc<Hub>) {
        let repo = dir.join("repo");
        std::fs::create_dir_all(repo.join("sub")).unwrap();
        let folder = repo.to_string_lossy().into_owned();
        let live_tab = |id: &str| {
            json!({ "id": id, "name": id, "root": {
                "id": format!("p-{id}"), "type": "block", "content": { "terminal": format!("t-{id}") }
            } })
        };
        let store = Arc::new(Store::open(&dir.join("state.db")).unwrap());
        let mut tabs = vec![live_tab("tb-shell"), dormant_tab("tb-asleep", &folder)];
        let mut terminals = vec![json!({
            "address": "t-tb-shell", "state": "live", "cwd": folder,
            "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
            "foreground": { "name": "zsh", "argv": ["-zsh"] }
        })];
        for id in AGENT_TABS.into_iter().chain(["tb-asleep"]) {
            let file = dir.join(format!("sid-{id}.jsonl"));
            let head = json!({ "type": "user", "cwd": repo.join("sub").to_string_lossy() });
            std::fs::write(&file, format!("{{}}\n{head}\n")).unwrap();
            let file = file.to_string_lossy().into_owned();
            let mut row = SessionAggregate::new_default(id, now_ms()).to_persisted_row();
            row.space_id = "sp1".into();
            row.title = format!("Title {id}");
            row.title_source = "manual".into();
            row.last_seen_tab_name = id.into();
            row.workspace_folder = folder.clone();
            row.last_known_agent = Some("claude".into());
            match id {
                "tb-pinned" => {
                    row.shelf_state = "pinned".into();
                    row.pinned_at = Some(now_ms());
                }
                "tb-settled" => {
                    row.shelf_state = "settled".into();
                    row.settled_at = Some(now_ms());
                    row.settled_reason = Some("manual".into());
                }
                "tb-snoozed" => {
                    row.shelf_state = "snoozed".into();
                    row.snoozed_at = Some(now_ms());
                    row.snoozed_until = Some(now_ms() + 86_400_000);
                }
                _ => {}
            }
            if id == "tb-asleep" {
                row.dormant = true;
                row.unloaded_at = Some(now_ms());
                row.snapshot = Some(SessionSnapshot {
                    tab_id: id.into(),
                    agent: "claude".into(),
                    transcript_id: format!("sid-{id}"),
                    transcript_file: file,
                    cwd: repo.join("sub").to_string_lossy().into_owned(),
                    ..Default::default()
                });
            } else {
                // Only the labels of the terminal name the conversation.
                tabs.push(live_tab(id));
                terminals.push(json!({
                    "address": format!("t-{id}"), "state": "live", "status": "idle", "cwd": folder,
                    "program": { "key": "claude", "name": "claude", "agent": true },
                    "foreground": { "name": "claude", "argv": ["claude"] },
                    "labels": {
                        "herdr.tab": id, "keep.agent": "claude",
                        "keep.session_id": format!("sid-{id}"), "keep.session_file": file
                    }
                }));
            }
            store
                .upsert_session(&SessionAggregate::from_persisted_row(row))
                .unwrap();
        }
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir,
            json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": folder, "tabs": tabs }] }),
            terminals,
        );
        mock.state.lock().unwrap().doc_version = THREADS_DOC_VERSION;
        core_client.refresh_all().await.unwrap();
        let hub = make_test_hub(store, core_client, EventBus::new(64), dir);
        (mock, hub)
    }

    /// Reads everything from Core again, as after a lost connection.
    async fn reconnect(hub: &Arc<Hub>) {
        let mut snap = (*hub.core_client.snapshot().await).clone();
        snap.doc_loaded = false;
        snap.doc_version = None;
        snap.raw_doc = None;
        hub.core_client.set_snapshot_for_test(snap).await;
        hub.core_client.refresh_all().await.unwrap();
    }

    /// Reconciles until the tabs that are missing now count as missing for good. Returns the
    /// worktrees that would be removed.
    async fn reconcile_past_missing_grace(
        hub: &Arc<Hub>,
        state: &mut crate::workers::reconciler::ReconcileState,
    ) -> Vec<String> {
        let mut candidates = Vec::new();
        for _ in 0..2 {
            for first_missing in state.first_missing_at_by_tab.values_mut() {
                *first_missing -= 60_000;
            }
            let out = crate::workers::reconciler::reconcile_local_with_coordinator(
                &hub.coordinator,
                &hub.core_client,
                &hub.git_pr,
                &hub.paths.app_home,
                false,
                state,
            )
            .await;
            candidates.extend(out.closed_worktree_candidates.into_iter().map(|c| c.tab_id));
        }
        candidates
    }

    async fn unarchive(hub: &Arc<Hub>, tab_id: &str, resume: bool) -> Result<Value, RpcErr> {
        hub.execute_local_json(
            codec_for(3).expect("v3").as_ref(),
            "core-local".into(),
            DomainRequest::SessionArchive {
                target: TargetSpec::default(),
                tab_id: tab_id.into(),
                archived: false,
                resume_if_unloaded: resume.then_some(true),
            },
        )
        .await
    }

    #[tokio::test]
    async fn threads_of_a_lost_layout_are_archived_and_can_be_restored() {
        let empty = || json!({ "spaces": [] });
        let tabs = |ids: &[&str]| {
            let tabs: Vec<Value> = ids.iter().map(|id| dormant_tab(id, "/tmp")).collect();
            json!({ "spaces": [{ "id": "sp9", "name": "other", "folder": "/tmp", "tabs": tabs }] })
        };
        // What was lost, the Core id after it, and the documents Core then has. `None` is the old one.
        let cases = [
            (
                "state dir, no tab yet",
                "core-new",
                vec![Some((empty(), 0))],
            ),
            ("state dir", "core-new", vec![Some((tabs(&["tb-new"]), 1))]),
            (
                "docs.json, no tab yet",
                "core-test",
                vec![Some((empty(), 0))],
            ),
            ("docs.json", "core-test", vec![Some((tabs(&["tb-new"]), 1))]),
            // The document outlives the terminals, then herdr-app drops the dead tabs.
            (
                "machine id",
                "core-new",
                vec![None, Some((tabs(&["tb-asleep"]), THREADS_DOC_VERSION + 1))],
            ),
        ];
        for (lost, core_id, documents) in cases {
            for daemon_was_down in [false, true] {
                let case = format!("{lost}, daemon down: {daemon_was_down}");
                let tmp = tempfile::tempdir().unwrap();
                let repo = tmp.path().join("repo");
                let sub = repo.join("sub").to_string_lossy().into_owned();
                let (mock, mut hub) = hub_with_threads(tmp.path()).await;
                let mut state = crate::workers::reconciler::ReconcileState::default();
                reconcile(&hub, &mut state).await;
                assert!(hub.store.get_session("tb-shell").unwrap().is_some());

                {
                    let mut st = mock.state.lock().unwrap();
                    st.hello_core_id = core_id.into();
                    st.terminals.clear();
                }
                if daemon_was_down {
                    let store = Arc::new(Store::open(&tmp.path().join("state.db")).unwrap());
                    let core_client = Arc::clone(&hub.core_client);
                    hub = make_test_hub(store, core_client, EventBus::new(64), tmp.path());
                    state = Default::default();
                }
                for document in documents.clone() {
                    if let Some((doc, version)) = document {
                        let mut st = mock.state.lock().unwrap();
                        st.doc = doc;
                        st.doc_version = version;
                    }
                    reconnect(&hub).await;
                    let removed = reconcile_past_missing_grace(&hub, &mut state).await;
                    assert!(removed.is_empty(), "{case}: {removed:?}");
                }

                assert!(
                    hub.store.get_session("tb-shell").unwrap().is_none(),
                    "{case}"
                );
                let asleep_is_listed = hub.core_client.snapshot().await.lists_tab("tb-asleep");
                for id in AGENT_TABS.into_iter().chain(["tb-asleep"]) {
                    if id == "tb-asleep" && asleep_is_listed {
                        let (sess, _) = hub.store.get_session(id).unwrap().expect(&case);
                        assert!(sess.is_dormant() && !sess.is_archived(), "{case}");
                        continue;
                    }
                    let (sess, _) = hub.store.get_session(id).unwrap().expect(&case);
                    assert!(sess.is_archived() && sess.is_dormant(), "{case}: {id}");
                    assert_eq!(sess.title(), format!("Title {id}"), "{case}");
                    assert_eq!(
                        sess.workspace_folder(),
                        repo.to_string_lossy(),
                        "{case}: {id}"
                    );

                    let dormant = unarchive(&hub, id, false).await.expect(&case);
                    assert_eq!(dormant["session"]["shelf"], json!("active"), "{case}: {id}");
                    let (sess, _) = hub.store.get_session(id).unwrap().unwrap();
                    let snapshot = sess.snapshot().unwrap();
                    assert_eq!(snapshot.agent, "claude", "{case}: {id}");
                    assert_eq!(snapshot.transcript_id, format!("sid-{id}"), "{case}");
                    assert_eq!(snapshot.cwd, sub, "{case}: {id}");
                    assert!(
                        hub.core_client.snapshot().await.lists_tab(id),
                        "{case}: {id}"
                    );
                }

                // Restored threads belong to the new layout: closing one removes it as usual.
                reconcile(&hub, &mut state).await;
                let without = without_tab(&*hub.core_client.snapshot().await, "tb-awake");
                hub.core_client.set_snapshot_for_test(without).await;
                let removed = reconcile_past_missing_grace(&hub, &mut state).await;
                assert_eq!(removed, ["tb-awake"], "{case}");
                assert!(
                    hub.store.get_session("tb-awake").unwrap().is_none(),
                    "{case}"
                );
            }
        }
    }

    type Mock = Arc<crate::core_client::test_mock::MockCore>;

    /// [`hub_with_threads`] with what Core says about the processes, after a first tick.
    async fn hub_with_running_agents(dir: &std::path::Path) -> (Mock, Arc<Hub>) {
        let (mock, hub) = hub_with_threads(dir).await;
        for (i, id) in AGENT_TABS.into_iter().enumerate() {
            edit_terminal(&mock, id, |t| {
                t["pid"] = json!(100 + i);
                t["foreground"]["pid"] = json!(500 + i);
                t["created_ms"] = json!(1);
                t["reported"] = json!(true);
                t["status"] = json!({ "app": "claude-code", "state": "idle" });
            });
            let mut st = mock.state.lock().unwrap();
            st.screens
                .insert(format!("t-{id}"), "[me@pc repo]$ ".into());
        }
        (mock, hub)
    }

    fn edit_terminal(mock: &Mock, tab: &str, edit: impl FnOnce(&mut Value)) {
        let mut st = mock.state.lock().unwrap();
        edit(st.terminals.get_mut(&format!("t-{tab}")).unwrap());
    }

    /// The agent is gone and a shell is in front: the one the agent was started from, or a new one
    /// that Core started because it lost the terminal.
    fn to_shell(t: &mut Value, lost_and_new_pid: Option<u32>) {
        t["program"] = json!({ "key": "shell", "name": "bash", "shell": true, "agent": false });
        t["status"] = Value::Null;
        if let Some(pid) = lost_and_new_pid {
            t["pid"] = json!(pid);
            t["reported"] = json!(false);
        }
        t["foreground"] =
            json!({ "name": "bash", "argv": ["/bin/bash"], "cwd": t["cwd"], "pid": t["pid"] });
    }

    async fn tick(hub: &Arc<Hub>, state: &mut crate::workers::reconciler::ReconcileState) {
        hub.core_client.refresh_all().await.unwrap();
        reconcile(hub, state).await;
    }

    fn session(hub: &Arc<Hub>, tab: &str) -> SessionAggregate {
        hub.store.get_session(tab).unwrap().unwrap().0
    }

    fn label(mock: &Mock, tab: &str, key: &str) -> Option<String> {
        let st = mock.state.lock().unwrap();
        let value = st.terminals[&format!("t-{tab}")]["labels"].get(key)?;
        Some(value.as_str()?.to_string())
    }

    #[tokio::test]
    async fn thread_sleeps_when_core_lost_the_terminal_of_its_agent() {
        // A new process can have the pid of the old one after a reboot.
        for same_pid in [false, true] {
            for daemon_was_down in [false, true] {
                let case = format!("same pid: {same_pid}, daemon down: {daemon_was_down}");
                let tmp = tempfile::tempdir().unwrap();
                let (mock, hub) = hub_with_running_agents(tmp.path()).await;
                let mut state = Default::default();
                tick(&hub, &mut state).await;
                for (i, id) in AGENT_TABS.into_iter().enumerate() {
                    let pid = if same_pid { 100 + i } else { 900 + i };
                    edit_terminal(&mock, id, |t| to_shell(t, Some(pid as u32)));
                }
                if daemon_was_down {
                    state = Default::default();
                }
                tick(&hub, &mut state).await;
                for (id, shelf) in [
                    ("tb-awake", "active"),
                    ("tb-pinned", "pinned"),
                    ("tb-settled", "settled"),
                    ("tb-snoozed", "snoozed"),
                ] {
                    let sess = session(&hub, id);
                    assert!(sess.is_dormant(), "{case}: {id}");
                    assert_eq!(sess.shelf_wire(), shelf, "{case}");
                    assert_eq!(sess.title(), format!("Title {id}"), "{case}");
                    let snapshot = sess.snapshot().unwrap();
                    assert_eq!(snapshot.agent, "claude", "{case}: {id}");
                    assert_eq!(snapshot.transcript_id, format!("sid-{id}"), "{case}");
                    let sub = tmp.path().join("repo").join("sub");
                    assert_eq!(snapshot.cwd, sub.to_string_lossy(), "{case}: {id}");
                }
            }
        }
    }

    #[tokio::test]
    async fn thread_whose_user_quit_the_agent_stays_a_shell() {
        let tmp = tempfile::tempdir().unwrap();
        let (mock, hub) = hub_with_running_agents(tmp.path()).await;
        let mut state = Default::default();
        tick(&hub, &mut state).await;
        assert_eq!(
            label(&mock, "tb-awake", "keep.agent_root").unwrap(),
            "claude:100:reported"
        );

        edit_terminal(&mock, "tb-awake", |t| to_shell(t, None));
        tick(&hub, &mut state).await;
        // Core loses the terminal later.
        for lost in [false, true] {
            if lost {
                edit_terminal(&mock, "tb-awake", |t| to_shell(t, Some(900)));
                state = Default::default();
                tick(&hub, &mut state).await;
            }
            let sess = session(&hub, "tb-awake");
            assert!(
                !sess.is_dormant() && sess.transcript_id().is_none(),
                "{lost}"
            );
            assert_eq!(label(&mock, "tb-awake", "keep.session_id"), None, "{lost}");
            assert_eq!(label(&mock, "tb-awake", "keep.agent_root"), None, "{lost}");
        }
    }

    #[tokio::test]
    async fn agent_that_core_starts_again_keeps_running() {
        for hookless in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_running_agents(tmp.path()).await;
            let mut state = Default::default();
            tick(&hub, &mut state).await;
            if hookless {
                edit_terminal(&mock, "tb-awake", |t| {
                    for key in ["keep.agent", "keep.session_id", "keep.session_file"] {
                        t["labels"].as_object_mut().unwrap().remove(key);
                    }
                });
            }
            // Core runs the resume command through a shell, whose startup files can take a while.
            edit_terminal(&mock, "tb-awake", |t| {
                to_shell(t, Some(900));
                t["foreground"]["argv"] = json!(["/bin/bash", "-lic", "\"$1\" __resume \"$2\""]);
            });
            tick(&hub, &mut state).await;
            tick(&hub, &mut state).await;
            assert!(!session(&hub, "tb-awake").is_dormant(), "{hookless}");
            edit_terminal(&mock, "tb-awake", |t| {
                t["program"] = json!({ "key": "claude", "name": "claude", "agent": true });
                t["foreground"] = json!({ "name": "claude", "argv": ["claude"], "pid": 901 });
            });
            tick(&hub, &mut state).await;
            let sess = session(&hub, "tb-awake");
            assert!(!sess.is_dormant(), "{hookless}");
            assert_eq!(sess.transcript_id(), Some("sid-tb-awake"), "{hookless}");
            assert_eq!(
                label(&mock, "tb-awake", "keep.agent_root").unwrap(),
                "claude:900"
            );
        }
    }

    #[tokio::test]
    async fn used_shell_of_a_lost_agent_stays_open_and_keeps_the_conversation() {
        for used in ["ran a command", "runs a command", "changed the folder"] {
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_running_agents(tmp.path()).await;
            let mut state = crate::workers::reconciler::ReconcileState::default();
            tick(&hub, &mut state).await;
            edit_terminal(&mock, "tb-awake", |t| {
                to_shell(t, Some(900));
                match used {
                    "runs a command" => {
                        // What the terminal was started with is not what runs.
                        t["argv"] = json!(["/bin/bash", "-ic", "claude"]);
                        t["program"] = json!({ "key": "sleep", "name": "sleep" });
                        t["foreground"] = json!({ "name": "sleep", "argv": ["sleep"], "pid": 901 });
                    }
                    "changed the folder" => t["foreground"]["cwd"] = json!("/tmp"),
                    _ => {}
                }
            });
            if used == "ran a command" {
                let screen = "[me@pc repo]$ ls\nsub\n[me@pc repo]$ ";
                let mut st = mock.state.lock().unwrap();
                st.screens.insert("t-tb-awake".into(), screen.into());
            }
            for _ in 0..2 {
                tick(&hub, &mut state).await;
                for shell in state.lost_shells.values_mut() {
                    shell.first_seen -= 60_000;
                }
            }
            // The command ends.
            edit_terminal(&mock, "tb-awake", |t| to_shell(t, Some(900)));
            tick(&hub, &mut state).await;
            let sess = session(&hub, "tb-awake");
            assert!(!sess.is_dormant(), "{used}");
            assert_eq!(sess.transcript_id(), Some("sid-tb-awake"), "{used}");
            let root = label(&mock, "tb-awake", "keep.agent_root").unwrap();
            assert_eq!(root, "claude:100:reported", "{used}");
            assert_eq!(
                label(&mock, "tb-awake", "keep.session_id").unwrap(),
                "sid-tb-awake"
            );

            if used == "ran a command" {
                // An agent that no hook names has its own conversation, also if it is the same one.
                for (agent, old_labels) in [("claude", false), ("codex", true)] {
                    edit_terminal(&mock, "tb-awake", |t| {
                        to_shell(t, Some(900));
                        t["labels"] =
                            json!({ "herdr.tab": "tb-awake", "keep.agent_root": "claude:800" });
                        if old_labels {
                            t["labels"]["keep.agent"] = json!("claude");
                            t["labels"]["keep.session_id"] = json!("sid-tb-awake");
                        }
                    });
                    let mut row = session(&hub, "tb-awake").to_persisted_row();
                    row.live_agent = Some("claude".into());
                    row.transcript_id = Some("sid-tb-awake".into());
                    hub.store
                        .upsert_session(&SessionAggregate::from_persisted_row(row))
                        .unwrap();
                    tick(&hub, &mut state).await;
                    let sess = session(&hub, "tb-awake");
                    assert_eq!(sess.transcript_id(), Some("sid-tb-awake"), "{agent}");

                    edit_terminal(&mock, "tb-awake", |t| {
                        t["program"] = json!({ "key": agent, "name": agent, "agent": true });
                        t["foreground"] = json!({ "name": agent, "argv": [agent], "pid": 902 });
                    });
                    tick(&hub, &mut state).await;
                    tick(&hub, &mut state).await;
                    let sess = session(&hub, "tb-awake");
                    assert_eq!(sess.transcript_id(), None, "{agent}");
                    let root = label(&mock, "tb-awake", "keep.agent_root").unwrap();
                    assert_eq!(root, format!("{agent}:900"));
                }
                continue;
            }
            // The user puts it to sleep: it wakes up with the conversation.
            let guard = hub.tab_locks.lock("tb-awake").await;
            let slept = unload_local_session_locked(
                &guard,
                &hub.coordinator,
                &hub.core_client,
                "tb-awake",
                true,
            )
            .await
            .unwrap()
            .expect("sleeps");
            let snapshot = slept.aggregate.snapshot().unwrap();
            assert_eq!(snapshot.agent, "claude", "{used}");
            assert_eq!(snapshot.transcript_id, "sid-tb-awake", "{used}");
        }
    }

    /// Runs `sleep` up to its document commit, lets `user` act there, and finishes it.
    async fn act_before_the_commit(
        mock: &Mock,
        sleep: impl Future<Output = ()>,
        user: impl FnOnce(&Mock),
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        mock.state.lock().unwrap().gate_next_doc_get = Some((entered_tx, release_rx));
        tokio::join!(sleep, async {
            entered_rx.await.unwrap();
            user(mock);
            release_tx.send(()).unwrap();
        });
    }

    fn doc_tab(mock: &Mock, tab: &str) -> Value {
        let st = mock.state.lock().unwrap();
        let tabs = st.doc["spaces"].as_array().unwrap().iter();
        tabs.flat_map(|s| s["tabs"].as_array().unwrap())
            .find(|t| t["id"] == tab)
            .unwrap()
            .clone()
    }

    fn split_with_new_terminal(mock: &Mock, tab: &str) {
        let mut st = mock.state.lock().unwrap();
        let mut term = st.terminals["t-tb-shell"].clone();
        term["address"] = json!("t-new");
        term["pid"] = json!(950);
        term["foreground"]["pid"] = json!(950);
        st.terminals.insert("t-new".into(), term);
        st.screens.insert("t-new".into(), "[me@pc repo]$ ".into());
        let spaces = st.doc["spaces"].as_array_mut().unwrap().iter_mut();
        let tab = spaces
            .flat_map(|s| s["tabs"].as_array_mut().unwrap())
            .find(|t| t["id"] == tab)
            .unwrap();
        tab["root"] = json!({ "id": "split", "type": "split", "direction": "right", "children": [
            tab["root"], { "id": "p-new", "type": "block", "content": { "terminal": "t-new" } }
        ] });
        st.doc_version += 1;
    }

    fn killed(mock: &Mock) -> Vec<String> {
        let st = mock.state.lock().unwrap();
        let kills = st.calls.iter().filter(|(m, _)| m == "terminal.kill");
        kills
            .map(|(_, p)| p["terminal"].as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn lost_tab_stays_open_when_the_user_acts_while_it_goes_to_sleep() {
        for action in ["runs a command", "ran a command", "splits"] {
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_running_agents(tmp.path()).await;
            let mut state = Default::default();
            tick(&hub, &mut state).await;
            edit_terminal(&mock, "tb-awake", |t| to_shell(t, Some(900)));
            hub.core_client.refresh_all().await.unwrap();
            let user = |mock: &Mock| match action {
                "runs a command" => edit_terminal(mock, "tb-awake", |t| {
                    t["foreground"] = json!({ "name": "sleep", "argv": ["sleep"], "pid": 901 });
                }),
                "ran a command" => {
                    let screen = "[me@pc repo]$ ls\nsub\n[me@pc repo]$ ";
                    let mut st = mock.state.lock().unwrap();
                    st.screens.insert("t-tb-awake".into(), screen.into());
                }
                _ => split_with_new_terminal(mock, "tb-awake"),
            };
            let sleep = async {
                reconcile(&hub, &mut state).await;
            };
            act_before_the_commit(&mock, sleep, user).await;
            assert_eq!(killed(&mock), Vec::<String>::new(), "{action}");
            assert!(!session(&hub, "tb-awake").is_dormant(), "{action}");
            let root = doc_tab(&mock, "tb-awake")["root"].to_string();
            assert!(root.contains("t-tb-awake"), "{action}: {root}");
            assert_eq!(root.contains("t-new"), action == "splits", "{action}");

            // It stays open, also with a split that was not used yet, and keeps the conversation.
            tick(&hub, &mut state).await;
            let sess = session(&hub, "tb-awake");
            assert!(!sess.is_dormant(), "{action}");
            assert_eq!(sess.transcript_id(), Some("sid-tb-awake"), "{action}");
        }
    }

    #[tokio::test]
    async fn automatic_sleep_never_kills_a_terminal_that_was_added_meanwhile() {
        let tmp = tempfile::tempdir().unwrap();
        let (mock, hub) = hub_with_running_agents(tmp.path()).await;
        tick(&hub, &mut Default::default()).await;
        let guard = hub.tab_locks.lock("tb-settled").await;
        let sleep = async {
            let (coordinator, core) = (&hub.coordinator, &hub.core_client);
            let slept =
                unload_local_session_locked(&guard, coordinator, core, "tb-settled", false).await;
            assert!(slept.unwrap().is_none());
        };
        act_before_the_commit(&mock, sleep, |m| split_with_new_terminal(m, "tb-settled")).await;
        assert_eq!(killed(&mock), Vec::<String>::new());
        let root = doc_tab(&mock, "tb-settled")["root"].to_string();
        assert!(root.contains("t-tb-settled") && root.contains("t-new"));
    }

    fn run_in_split(mock: &Mock, tab: &str) {
        split_with_new_terminal(mock, tab);
        let mut st = mock.state.lock().unwrap();
        let term = st.terminals.get_mut("t-new").unwrap();
        term["program"] = Value::Null;
        term["foreground"] = json!({ "name": "make", "argv": ["make"], "pid": 951 });
    }

    /// Makes the thread old enough to settle as inactive.
    fn age(hub: &Arc<Hub>, tab: &str) -> i64 {
        let old = now_ms() - 8 * 86_400_000;
        let mut row = session(hub, tab).to_persisted_row();
        row.last_activity_at = old;
        row.activated_at = row.activated_at.map(|_| old);
        let aged = SessionAggregate::from_persisted_row(row);
        hub.store.upsert_session(&aged).unwrap();
        old
    }

    async fn settle_due(hub: &Arc<Hub>, home: &std::path::Path) {
        let (coordinator, core) = (&hub.coordinator, &hub.core_client);
        crate::workers::scheduler::evaluate_deadlines_with_ctx(coordinator, core, home, None).await;
    }

    async fn report_in_front(hub: &Arc<Hub>, tab: &str) -> bool {
        let params = json!({ "tab_id": tab });
        let codec = codec_for(3).unwrap();
        let req = codec.decode_request("session.in_front", params).unwrap();
        let reply = hub.execute_local_json(codec.as_ref(), "core-local".into(), req);
        reply.await.unwrap()["renewed"] == true
    }

    #[tokio::test]
    async fn a_shell_in_front_does_not_settle_as_inactive() {
        for (tab, split, in_front, stays) in [
            ("tb-shell", false, true, true),
            ("tb-shell", false, false, false),
            ("tb-awake", true, true, true),
            // Only an agent: its turns tell whether it is in use.
            ("tb-awake", false, true, false),
        ] {
            let case = format!("{tab}, split: {split}, in front: {in_front}");
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_running_agents(tmp.path()).await;
            if split {
                split_with_new_terminal(&mock, tab);
            }
            tick(&hub, &mut Default::default()).await;
            let old = age(&hub, tab);
            if in_front {
                let before = session(&hub, tab);
                assert_eq!(report_in_front(&hub, tab).await, stays, "{case}");
                // The next report changes nothing.
                let seq = hub.store.head_seq().unwrap();
                assert!(!report_in_front(&hub, tab).await, "{case}");
                assert_eq!(hub.store.head_seq().unwrap(), seq, "{case}");
                let after = session(&hub, tab);
                assert_eq!(after.last_activity_at(), old, "{case}");
                assert_eq!(after.updated_at(), before.updated_at(), "{case}");
            }
            settle_due(&hub, tmp.path()).await;
            assert_eq!(session(&hub, tab).is_settled(), !stays, "{case}");
        }
    }

    #[tokio::test]
    async fn being_in_front_changes_no_other_shelf() {
        let tmp = tempfile::tempdir().unwrap();
        let (mock, hub) = hub_with_running_agents(tmp.path()).await;
        for tab in ["tb-pinned", "tb-settled", "tb-snoozed"] {
            edit_terminal(&mock, tab, |t| to_shell(t, None));
        }
        hub.core_client.refresh_all().await.unwrap();
        for tab in ["tb-pinned", "tb-settled", "tb-snoozed", "tb-asleep"] {
            age(&hub, tab);
            let before = session(&hub, tab);
            assert!(!report_in_front(&hub, tab).await, "{tab}");
            assert_eq!(session(&hub, tab).revision(), before.revision(), "{tab}");
        }
        assert!(!report_in_front(&hub, "tb-unknown").await);
    }

    /// The scheduler finds the thread due, and has to wait for the report that comes first.
    #[tokio::test]
    async fn a_report_that_comes_first_wins_against_the_settle() {
        let tmp = tempfile::tempdir().unwrap();
        let (_mock, hub) = hub_with_running_agents(tmp.path()).await;
        tick(&hub, &mut Default::default()).await;
        age(&hub, "tb-shell");
        let guard = hub.tab_locks.lock("tb-shell").await;
        let settle = {
            let (hub, home) = (Arc::clone(&hub), tmp.path().to_path_buf());
            tokio::spawn(async move { settle_due(&hub, &home).await })
        };
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!settle.is_finished());
        let ctx = hub.coordinator.transition_ctx(now_ms());
        let policy = MutationPolicy::ExistingOnly;
        let in_front = |_: Option<&SessionAggregate>| Ok((None, SessionEvent::InFront));
        let applied = hub
            .coordinator
            .apply_locked(&guard, "tb-shell", policy, &ctx, in_front);
        applied.await.unwrap();
        drop(guard);
        settle.await.unwrap();
        assert!(!session(&hub, "tb-shell").is_settled());
    }

    #[tokio::test]
    async fn only_sleep_that_the_user_asked_for_ends_a_command() {
        for asked in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_running_agents(tmp.path()).await;
            run_in_split(&mock, "tb-settled");
            tick(&hub, &mut Default::default()).await;
            let guard = hub.tab_locks.lock("tb-settled").await;
            let (coordinator, core) = (&hub.coordinator, &hub.core_client);
            let slept = if asked {
                unload_local_session_locked(&guard, coordinator, core, "tb-settled", false).await
            } else {
                unload_idle_session_locked(&guard, coordinator, core, "tb-settled").await
            };
            assert_eq!(slept.unwrap().is_some(), asked);
            assert_eq!(killed(&mock).contains(&"t-new".to_string()), asked);
        }
    }

    #[tokio::test]
    async fn automatic_sleep_spares_a_terminal_that_core_cannot_tell_about() {
        for (error, sleeps) in [("no terminal \"t-new\"", true), ("internal error", false)] {
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_running_agents(tmp.path()).await;
            split_with_new_terminal(&mock, "tb-settled");
            tick(&hub, &mut Default::default()).await;
            mock.state
                .lock()
                .unwrap()
                .terminals
                .get_mut("t-new")
                .unwrap()["get_error"] = json!(error);
            let guard = hub.tab_locks.lock("tb-settled").await;
            let (coordinator, core) = (&hub.coordinator, &hub.core_client);
            let slept = unload_idle_session_locked(&guard, coordinator, core, "tb-settled").await;
            assert_eq!(slept.unwrap().is_some(), sleeps, "{error}");
            assert_eq!(killed(&mock).is_empty(), !sleeps, "{error}");
        }
    }

    #[tokio::test]
    async fn automatic_sleep_spares_a_command_that_starts_meanwhile() {
        let tmp = tempfile::tempdir().unwrap();
        let (mock, hub) = hub_with_running_agents(tmp.path()).await;
        split_with_new_terminal(&mock, "tb-settled");
        tick(&hub, &mut Default::default()).await;
        let guard = hub.tab_locks.lock("tb-settled").await;
        let sleep = async {
            let (coordinator, core) = (&hub.coordinator, &hub.core_client);
            let slept = unload_idle_session_locked(&guard, coordinator, core, "tb-settled").await;
            assert!(slept.unwrap().is_none());
        };
        act_before_the_commit(&mock, sleep, |mock| {
            let mut st = mock.state.lock().unwrap();
            let term = st.terminals.get_mut("t-new").unwrap();
            term["program"] = Value::Null;
            term["foreground"] = json!({ "name": "make", "argv": ["make"], "pid": 951 });
        })
        .await;
        assert_eq!(killed(&mock), Vec::<String>::new());
        assert!(!session(&hub, "tb-settled").is_dormant());
        let root = doc_tab(&mock, "tb-settled")["root"].to_string();
        assert!(root.contains("t-tb-settled") && root.contains("t-new"));
    }

    #[tokio::test]
    async fn terminals_without_a_recorded_process_are_judged_by_their_reports() {
        // Labels of an older version. The daemon starts after the agent ended.
        for (lost, created_ms, sleeps) in [
            (true, 1, true),
            (false, 1, false),
            // Keep started the agent and it failed: that is not a lost terminal.
            (true, now_ms() + 60_000, false),
        ] {
            for in_labels in [true, false] {
                let case = format!("lost {lost}, created {created_ms}, labels {in_labels}");
                let tmp = tempfile::tempdir().unwrap();
                let (mock, hub) = hub_with_running_agents(tmp.path()).await;
                edit_terminal(&mock, "tb-awake", |t| {
                    to_shell(t, lost.then_some(900));
                    t["created_ms"] = json!(created_ms);
                    if !in_labels {
                        t["labels"] = json!({ "herdr.tab": "tb-awake" });
                    }
                });
                if !in_labels {
                    let mut row = session(&hub, "tb-awake").to_persisted_row();
                    row.live_agent = Some("claude".into());
                    row.transcript_id = Some("sid-tb-awake".into());
                    hub.store
                        .upsert_session(&SessionAggregate::from_persisted_row(row))
                        .unwrap();
                }
                let mut state = Default::default();
                tick(&hub, &mut state).await;
                tick(&hub, &mut state).await;
                let sess = session(&hub, "tb-awake");
                assert_eq!(sess.is_dormant(), sleeps, "{case}");
                let snapshot = sess.snapshot().map(|s| s.transcript_id.as_str());
                assert_eq!(snapshot, sleeps.then_some("sid-tb-awake"), "{case}");
                // The other agents run on.
                assert!(!session(&hub, "tb-pinned").is_dormant(), "{case}");
            }
        }
    }

    #[tokio::test]
    async fn split_tab_sleeps_with_every_lost_conversation_unless_an_agent_runs() {
        for other_runs in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_running_agents(tmp.path()).await;
            {
                let mut st = mock.state.lock().unwrap();
                let tabs = st.doc["spaces"][0]["tabs"].as_array_mut().unwrap();
                tabs.retain(|t| t["id"] != "tb-pinned");
                let awake = tabs.iter_mut().find(|t| t["id"] == "tb-awake").unwrap();
                let block = |id: &str| {
                    json!({ "id": format!("p-{id}"), "type": "block", "size": { "weight": 0.5 },
                        "content": { "terminal": format!("t-{id}") } })
                };
                awake["root"] = json!({ "id": "row", "type": "row",
                    "children": [block("tb-awake"), block("tb-pinned")] });
                st.doc_version += 1;
            }
            let mut state = Default::default();
            tick(&hub, &mut state).await;
            edit_terminal(&mock, "tb-awake", |t| to_shell(t, Some(900)));
            if !other_runs {
                edit_terminal(&mock, "tb-pinned", |t| to_shell(t, Some(901)));
            }
            tick(&hub, &mut state).await;
            let sess = session(&hub, "tb-awake");
            assert_eq!(sess.is_dormant(), !other_runs);
            if other_runs {
                assert_eq!(
                    label(&mock, "tb-awake", "keep.session_id").unwrap(),
                    "sid-tb-awake"
                );
                continue;
            }
            let snapshot = sess.snapshot().unwrap();
            assert_eq!(snapshot.transcript_id, "sid-tb-awake");
            assert_eq!(snapshot.secondary_panes[0].agent, "claude");
            assert_eq!(snapshot.secondary_panes[0].transcript_id, "sid-tb-pinned");
        }
    }

    #[tokio::test]
    async fn archived_thread_of_a_lost_layout_resumes_its_conversation() {
        let tmp = tempfile::tempdir().unwrap();
        let (mock, hub) = hub_with_threads(tmp.path()).await;
        let mut state = Default::default();
        reconcile(&hub, &mut state).await;
        {
            let mut st = mock.state.lock().unwrap();
            st.hello_core_id = "core-new".into();
            st.terminals.clear();
            st.doc = json!({ "spaces": [] });
            st.doc_version = 0;
        }
        reconnect(&hub).await;
        reconcile_past_missing_grace(&hub, &mut state).await;

        let resumed = unarchive(&hub, "tb-awake", true).await.expect("resume");
        assert_eq!(resumed["session"]["residency"], json!("live"));
        let st = mock.state.lock().unwrap();
        let (_, run) = st.calls.iter().find(|(m, _)| m == "terminal.run").unwrap();
        let sub = tmp.path().join("repo").join("sub");
        assert_eq!(run["cwd"], json!(sub.to_string_lossy()));
        assert!(run.to_string().contains("sid-tb-awake"), "{run}");
    }

    #[tokio::test]
    async fn threads_that_core_still_has_stay_when_its_id_or_document_changes() {
        // The document is kept, or herdr-app lists the running terminals in a new one a bit later.
        for (core_id, document_lost) in [
            ("core-test", false),
            ("core-new", false),
            ("core-test", true),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let (mock, hub) = hub_with_threads(tmp.path()).await;
            let mut state = Default::default();
            reconcile(&hub, &mut state).await;
            let doc = {
                let mut st = mock.state.lock().unwrap();
                st.hello_core_id = core_id.into();
                let doc = st.doc.clone();
                if document_lost {
                    st.doc = json!({ "spaces": [] });
                    st.doc_version = 0;
                }
                doc
            };
            reconnect(&hub).await;
            let mut removed = reconcile_past_missing_grace(&hub, &mut state).await;
            if document_lost {
                {
                    let mut st = mock.state.lock().unwrap();
                    st.doc = doc;
                    st.doc_version = 1;
                }
                reconnect(&hub).await;
                removed.extend(reconcile_past_missing_grace(&hub, &mut state).await);
            }
            assert!(removed.is_empty());
            for (id, shelf) in [
                ("tb-awake", "active"),
                ("tb-pinned", "pinned"),
                ("tb-settled", "settled"),
                ("tb-snoozed", "snoozed"),
            ] {
                let (sess, _) = hub.store.get_session(id).unwrap().unwrap();
                assert_eq!(sess.shelf_wire(), shelf, "{core_id} {document_lost}");
                assert!(!sess.is_dormant(), "{core_id} {document_lost}: {id}");
            }

            let closed = without_tab(&*hub.core_client.snapshot().await, "tb-pinned");
            hub.core_client.set_snapshot_for_test(closed).await;
            let removed = reconcile_past_missing_grace(&hub, &mut state).await;
            assert_eq!(removed, ["tb-pinned"], "{core_id} {document_lost}");
        }
    }

    #[tokio::test]
    async fn session_keeps_the_conversation_that_its_terminal_is_labelled_with() {
        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(tmp.path());
        // Another conversation in the same folder, which a search would find.
        let codex_dir = tmp.path().join(".codex/sessions/2026/12/01");
        std::fs::create_dir_all(&codex_dir).unwrap();
        let folder = tmp.path().to_string_lossy();
        let head =
            json!({ "type": "session_meta", "payload": { "id": "sid-found", "cwd": folder } });
        std::fs::write(codex_dir.join("rollout-sid-found.jsonl"), head.to_string()).unwrap();
        let (mock, hub) = hub_with_shell_tab_first(tmp.path()).await;
        let mut state = Default::default();
        let agent = |kind: &str, labels: Value| {
            let mut st = mock.state.lock().unwrap();
            let term = st.terminals.get_mut("t-child").unwrap();
            term["program"] = json!({ "key": kind, "name": kind, "agent": true });
            term["foreground"] = json!({ "name": kind, "argv": [kind] });
            term["labels"] = labels;
        };
        let conversation = || {
            let sess = hub.store.get_session(REOPENED_TAB).unwrap().unwrap().0;
            (
                sess.live_agent().map(str::to_string),
                sess.transcript_id().map(str::to_string),
                sess.transcript_file().map(str::to_string),
            )
        };
        let some = |s: &str| Some(s.to_string());

        // The agent starts, the user clears it, and then starts another agent in the same terminal.
        for (kind, id, file) in [
            ("claude", "sid-1", Some("/tmp/sid-1.jsonl")),
            ("claude", "sid-2", None),
            ("codex", "sid-3", Some("/tmp/sid-3.jsonl")),
            ("codex", "sid-4", None),
        ] {
            let mut labels = json!({ "keep.agent": kind, "keep.session_id": id });
            if let Some(file) = file {
                labels["keep.session_file"] = json!(file);
            }
            agent(kind, labels);
            hub.core_client.refresh_all().await.unwrap();
            reconcile(&hub, &mut state).await;
            assert_eq!(
                conversation(),
                (some(kind), some(id), file.map(str::to_string))
            );
        }

        // An agy label can name a sub-agent, so it is not taken as it is.
        agent(
            "agy",
            json!({ "keep.agent": "agy", "keep.session_id": "sid-sub" }),
        );
        hub.core_client.refresh_all().await.unwrap();
        reconcile(&hub, &mut state).await;
        assert_eq!(conversation().1, None);

        // The terminal leaves the tab while a tick that still saw it there runs.
        agent(
            "claude",
            json!({ "keep.agent": "claude", "keep.session_id": "sid-5" }),
        );
        hub.core_client.refresh_all().await.unwrap();
        let seen = (*hub.core_client.snapshot().await).clone();
        let mut current = seen.clone();
        for pane in current.panes.iter_mut().filter(|p| p.tab == REOPENED_TAB) {
            pane.terminal = Some("t-other".into());
        }
        reconcile_across_snapshot_change(&mock, &hub, &mut state, &seen, &current).await;
        assert_eq!(conversation().1, None);
    }

    #[tokio::test]
    async fn adopted_thread_stays_while_its_terminal_runs_under_a_new_core_id() {
        for core_id in ["core-test", "core-new"] {
            let tmp = tempfile::tempdir().unwrap();
            let (_mock, hub) = hub_with_shell_tab_first(tmp.path()).await;
            let mut state = Default::default();
            let mut open = (*hub.core_client.snapshot().await).clone();
            open.doc_version = Some(50);
            open.terminals.get_mut("t-child").unwrap().created_ms = Some(now_ms());
            open.terminals.get_mut("t-child").unwrap().labels.clear();
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            pin(&hub, REOPENED_TAB).await.expect("pin");
            let is_pinned = || {
                let sess = hub.store.get_session(REOPENED_TAB).unwrap();
                sess.is_some_and(|(s, _)| s.is_pinned())
            };

            // Core lost the document but not the terminals. herdr-app lists the tab again later.
            open.core_id = Some(core_id.into());
            let mut empty = open.clone();
            empty.spaces.clear();
            empty.panes.clear();
            empty.raw_doc = None;
            empty.doc_version = Some(0);
            hub.core_client.set_snapshot_for_test(empty).await;
            reconcile_past_missing_grace(&hub, &mut state).await;
            assert!(is_pinned(), "{core_id}");
            open.doc_version = Some(1);
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            assert!(is_pinned(), "{core_id}");

            // It belongs to the new layout now, also when the terminal ends.
            open.terminals.get_mut("t-child").unwrap().term_state = "finished".into();
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            assert!(is_pinned(), "{core_id}");
        }
    }

    #[tokio::test]
    async fn threads_missing_from_the_first_layout_after_the_upgrade_are_archived() {
        let tmp = tempfile::tempdir().unwrap();
        // Rows without a layout, as an older version leaves them.
        let (mock, hub) = hub_with_threads(tmp.path()).await;
        for id in AGENT_TABS {
            let mut row = hub
                .store
                .get_session(id)
                .unwrap()
                .unwrap()
                .0
                .to_persisted_row();
            row.live_agent = Some("claude".into());
            row.transcript_id = Some(format!("sid-{id}"));
            hub.store
                .upsert_session(&SessionAggregate::from_persisted_row(row))
                .unwrap();
        }
        {
            // Core lost its terminals, and herdr-app dropped their tabs but not the sleeping one.
            let mut st = mock.state.lock().unwrap();
            st.terminals.clear();
            st.doc = json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": "/tmp",
                "tabs": [dormant_tab("tb-asleep", "/tmp")] }] });
            st.doc_version += 1;
        }
        reconnect(&hub).await;
        let mut row = SessionAggregate::new_default(REOPENED_TAB, 1).to_persisted_row();
        row.title = "Adopted".into();
        row.transcript_id = Some("sid-adopted".into());
        hub.store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();
        let removed = reconcile_past_missing_grace(&hub, &mut Default::default()).await;
        assert!(removed.is_empty(), "{removed:?}");
        for id in AGENT_TABS {
            let (sess, _) = hub.store.get_session(id).unwrap().expect(id);
            assert!(sess.is_archived(), "{id}");
            assert_eq!(sess.snapshot().unwrap().transcript_id, format!("sid-{id}"));
        }
        assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_none());
        let sessions = hub.store.list_sessions().unwrap();
        let adopted = sessions.values().find(|s| s.title() == "Adopted");
        assert!(adopted.unwrap().is_archived());
        let (asleep, _) = hub.store.get_session("tb-asleep").unwrap().unwrap();
        assert!(!asleep.is_archived());
    }

    #[tokio::test]
    async fn terminal_tab_id_of_another_core_is_a_new_thread() {
        for archived in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let (_mock, hub) = hub_with_shell_tab_first(tmp.path()).await;
            let mut state = Default::default();
            let mut open = (*hub.core_client.snapshot().await).clone();
            open.doc_version = Some(50);
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            let old = hub.store.get_session(REOPENED_TAB).unwrap().unwrap().0;
            let mut row = old.to_persisted_row();
            row.title = "Old thread".into();
            row.title_source = "manual".into();
            row.transcript_id = Some("sid-old".into());
            row.live_agent = Some("claude".into());
            if archived {
                row.shelf_state = "archived".into();
                row.archived_at = Some(1);
                row.settled_at = Some(1);
            }
            hub.store
                .upsert_session(&SessionAggregate::from_persisted_row(row))
                .unwrap();
            let old_threads = || {
                let sessions = hub.store.list_sessions().unwrap();
                sessions
                    .into_values()
                    .filter(|s| s.title() == "Old thread")
                    .collect::<Vec<_>>()
            };

            // The id names the same terminal after a restart, and when only the Core id changed.
            for core_id in ["core-test", "core-same-terminals"] {
                open.core_id = Some(core_id.into());
                hub.core_client.set_snapshot_for_test(open.clone()).await;
                reconcile(&hub, &mut state).await;
                assert_eq!(old_threads()[0].id(), REOPENED_TAB, "{core_id}");
            }

            // This Core lost everything, and already has a new child with the same address.
            open.core_id = Some("core-new".into());
            open.doc_version = Some(2);
            open.terminals.get_mut("t-child").unwrap().created_ms = Some(now_ms() + 1);
            // Its terminals are not read yet, so the tab cannot be told from the old one.
            open.terminals_loaded = false;
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            reconcile(&hub, &mut state).await;
            assert_eq!(old_threads()[0].id(), REOPENED_TAB);
            open.terminals_loaded = true;
            hub.core_client.set_snapshot_for_test(open.clone()).await;
            for _ in 0..2 {
                reconcile_past_missing_grace(&hub, &mut state).await;
            }
            let new = hub.store.get_session(REOPENED_TAB).unwrap().unwrap().0;
            assert_ne!(new.title(), "Old thread");
            assert!(new.transcript_id().is_none() && !new.is_archived());
            pin(&hub, REOPENED_TAB).await.expect("pin");
            let old = old_threads();
            assert_eq!(old.len(), 1);
            assert!(old[0].is_archived());
            assert_ne!(old[0].id(), REOPENED_TAB);
        }
    }

    #[tokio::test]
    async fn reattach_from_split_tab_drops_what_the_session_took_from_the_child() {
        // The child is the first agent next to a shell or another agent, or it comes second.
        for (first, second, child_is_lead) in [
            ("t-child", "t-shell", true),
            ("t-child", "t-other", true),
            ("t-other", "t-child", false),
        ] {
            for manual in [false, true] {
                let case = format!("{first} {second} manual={manual}");
                let tmp = tempfile::tempdir().unwrap();
                let folder = tmp.path().to_string_lossy();
                let claude = |address: &str, parent: Option<&str>, status: &str, turn: i64| {
                    json!({
                        "address": address, "parent": parent, "status": status, "turn": turn,
                        "state": "live", "cwd": folder,
                        "program": { "key": "claude", "name": "claude", "agent": true },
                        "foreground": { "name": "claude", "argv": ["claude"] }
                    })
                };
                let mut child = claude("t-child", Some("t-parent"), "working", 4);
                child["labels"] = json!({ "keep.session_id": "sid-child" });
                let block = |term: &str| json!({ "id": format!("p-{term}"), "type": "block", "content": { "terminal": term } });
                let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
                    tmp.path(),
                    json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": folder, "tabs": [
                        { "id": "tb-parent", "name": "", "root": block("t-parent") },
                        { "id": "tb-det", "name": "", "root": {
                            "id": "root", "type": "row", "children": [block(first), block(second)]
                        } }
                    ] }] }),
                    vec![
                        claude("t-parent", None, "idle", 0),
                        child,
                        claude("t-other", None, "idle", 0),
                        json!({
                            "address": "t-shell", "state": "live", "cwd": folder,
                            "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                            "foreground": { "name": "zsh", "argv": ["-zsh"] }
                        }),
                    ],
                );
                core_client.refresh_all().await.unwrap();
                let store = Arc::new(Store::open_in_memory().unwrap());
                let hub = make_test_hub(
                    Arc::clone(&store),
                    core_client,
                    EventBus::new(64),
                    tmp.path(),
                );
                let sid = if child_is_lead {
                    "sid-child"
                } else {
                    "sid-other"
                };
                let mut row = SessionAggregate::new_default("tb-det", 1000).to_persisted_row();
                row.space_id = "sp1".into();
                row.title = "Row title".into();
                row.title_source = if manual { "manual" } else { "auto" }.into();
                row.jsonl_title = "Row title".into();
                row.shelf_state = "pinned".into();
                row.pinned_at = Some(1000);
                row.last_status = "working".into();
                row.working_since = Some(1000);
                row.last_known_agent = Some("claude".into());
                row.live_agent = Some("claude".into());
                row.transcript_id = Some(sid.into());
                row.last_turn = 4;
                row.unread = true;
                store
                    .upsert_session(&SessionAggregate::from_persisted_row(row))
                    .unwrap();

                reattach(&hub, "tb-det").await.expect("reattach");

                let row = store
                    .get_session("tb-det")
                    .unwrap()
                    .unwrap()
                    .0
                    .to_persisted_row();
                assert_eq!(row.shelf_state, "pinned", "{case}");
                assert_eq!(row.pinned_at, Some(1000), "{case}");
                assert_eq!(row.last_status, "idle", "{case}");
                assert_eq!(row.working_since, None, "{case}");
                assert_eq!(row.last_turn, 0, "{case}");
                let title = if manual || !child_is_lead {
                    "Row title"
                } else {
                    "repo"
                };
                assert_eq!(row.title, title, "{case}");
                assert_eq!(row.jsonl_title.is_empty(), child_is_lead, "{case}");
                assert_eq!(row.unread, !child_is_lead, "{case}");
                let kept_sid = (!child_is_lead).then(|| "sid-other".to_string());
                assert_eq!(row.transcript_id, kept_sid, "{case}");

                let guard = hub.tab_locks.lock("tb-det").await;
                let unloaded = unload_local_session_locked(
                    &guard,
                    &hub.coordinator,
                    &hub.core_client,
                    "tb-det",
                    true,
                )
                .await
                .unwrap()
                .expect("unloads");
                let snapshot = unloaded.aggregate.snapshot().expect("snapshot");
                let agent = if second == "t-shell" {
                    "shell"
                } else {
                    "claude"
                };
                assert_eq!(snapshot.agent, agent, "{case}");
                assert_eq!(
                    snapshot.transcript_id,
                    kept_sid.unwrap_or_default(),
                    "{case}"
                );
                assert!(snapshot.secondary_panes.is_empty(), "{case}");
            }
        }
    }

    #[tokio::test]
    async fn session_of_a_tab_that_opened_during_the_tick_is_not_pruned() {
        let tmp = tempfile::tempdir().unwrap();
        let (mock, hub) = hub_with_shell_tab_first(tmp.path()).await;
        let open = (*hub.core_client.snapshot().await).clone();
        pin(&hub, REOPENED_TAB).await.expect("pin");
        let closed = without_tab(&open, REOPENED_TAB);
        let mut state = crate::workers::reconciler::ReconcileState::default();
        let miss = |state: &mut crate::workers::reconciler::ReconcileState| {
            state
                .first_missing_at_by_tab
                .insert(REOPENED_TAB.into(), now_ms() - 60_000);
        };

        miss(&mut state);
        reconcile_across_snapshot_change(&mock, &hub, &mut state, &closed, &open).await;
        let kept = hub.store.get_session(REOPENED_TAB).unwrap();
        assert_eq!(kept.expect("session stays").0.shelf_wire(), "pinned");

        miss(&mut state);
        hub.core_client.set_snapshot_for_test(closed).await;
        reconcile(&hub, &mut state).await;
        assert!(hub.store.get_session(REOPENED_TAB).unwrap().is_none());
    }

    #[tokio::test]
    async fn thread_reattach_child_rejects_missing_or_malformed_layout_without_side_effects() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(16);
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "Root",
                    "tabs": [
                        {
                            "id": "tb-parent",
                            "name": "Parent",
                            "root": { "id": "p1", "type": "block", "content": { "terminal": "t-parent" } }
                        },
                        {
                            "id": "tb-det",
                            "name": "Detached Child",
                            "root": { "id": "p2", "type": "block", "content": { "terminal": "t-det" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({ "address": "t-parent", "status": "idle", "state": "live", "keep": true }),
                json!({ "address": "t-det", "parent": "t-parent", "status": "working", "state": "live", "keep": true }),
            ],
        );
        core_client.refresh_all().await.expect("refresh mock core");
        // Simulate doc becoming absent/malformed between snapshot read and doc.get CAS update.
        {
            let mut st = mock.state.lock().unwrap();
            st.doc = json!({ "unexpected": true });
        }
        let mut row_det = SessionAggregate::new_default("tb-det", 1000).to_persisted_row();
        row_det.space_id = "sp1".into();
        row_det.title = "Detached Child".into();
        row_det.last_status = "working".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row_det))
            .unwrap();
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec3 = codec_for(3).expect("v3");

        let err = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionReattachChild {
                    target: TargetSpec::default(),
                    tab_id: "tb-det".into(),
                },
            )
            .await
            .expect_err("malformed layout doc must reject reattach");
        assert_eq!(err.code, "internal_error");
        assert!(store.get_session("tb-det").unwrap().is_some());
        assert_eq!(
            mock.state.lock().unwrap().terminals["t-det"]["keep"],
            json!(true)
        );
    }

    #[tokio::test]
    async fn emit_remote_patch_updates_snapshot_and_peer_status_head_seq_atomically() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(16);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_test_hub(store, core_client, events, tmp.path());

        {
            let mut pstate = hub.peers_state.write().await;
            pstate.insert(
                "peer-1".into(),
                PeerStateEntry {
                    status: Some(PeerStatusInfo {
                        core_id: "peer-1".into(),
                        name: "mbp".into(),
                        target: "mbp".into(),
                        via: false,
                        state: "connected".into(),
                        daemon_version: Some("0.2.1".into()),
                        protocol_version: Some(2),
                        protocol_mismatch: false,
                        error_code: None,
                        message: None,
                        head_seq: 1,
                        ..Default::default()
                    }),
                    snapshot: Some(Arc::new(MachineStateSnapshot {
                        core_id: "peer-1".into(),
                        machine: Some("mbp".into()),
                        head_seq: 1,
                        ..Default::default()
                    })),
                    generation: 1,
                    acked_seq: 0,
                },
            );
        }

        emit_remote_patch(
            &hub,
            1,
            "peer-1",
            "mbp",
            5,
            "upsert_project".into(),
            "local::/repo".into(),
            json!({
                "key": "local::/repo",
                "folder": "/repo",
                "name": "repo"
            }),
        )
        .await;

        let pstate = hub.peers_state.read().await;
        let entry = pstate.get("peer-1").unwrap();
        assert_eq!(entry.status.as_ref().unwrap().head_seq, 5);
        assert_eq!(entry.snapshot.as_ref().unwrap().head_seq, 5);
    }

    #[tokio::test]
    async fn snooze_wake_and_dismiss_woke_publish_local_live_views() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().unwrap();
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "Root",
                    "tabs": [{
                        "id": "tb1",
                        "name": "Tab 1",
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } }
                    }]
                }]
            }),
            vec![json!({ "address": "t1", "status": "idle", "state": "live" })],
        );
        core_client.refresh_all().await.unwrap();
        let hub = make_test_hub(Arc::clone(&store), core_client, events.clone(), tmp.path());
        let codec3 = codec_for(3).expect("v3");
        let mut rx = events.subscribe();

        let drain_upserted =
            |rx: &mut tokio::sync::broadcast::Receiver<Arc<crate::protocol::BroadcastEnvelope>>| {
                let mut out = Vec::new();
                while let Ok(env) = rx.try_recv() {
                    if let DomainEvent::SessionUpserted { ref session, .. } = env.event {
                        out.push((**session).clone());
                    }
                }
                out
            };

        hub.execute_local_json(
            codec3.as_ref(),
            "core-local".into(),
            DomainRequest::SessionSnooze {
                target: TargetSpec::default(),
                tab_id: "tb1".into(),
                until_ms: now_ms() + 60_000,
                resume_if_unloaded: None,
            },
        )
        .await
        .expect("snooze ok");
        let snz_ev = drain_upserted(&mut rx);
        assert_eq!(snz_ev.len(), 1);
        assert_eq!(snz_ev[0].shelf, "snoozed");

        // Wake via SessionWake
        hub.execute_local_json(
            codec3.as_ref(),
            "core-local".into(),
            DomainRequest::SessionWake {
                target: TargetSpec::default(),
                tab_id: "tb1".into(),
                resume_if_unloaded: None,
            },
        )
        .await
        .expect("wake ok");
        let wake_ev = drain_upserted(&mut rx);
        assert_eq!(wake_ev.len(), 1);
        assert_eq!(wake_ev[0].shelf, "active");

        // Simulate expired snooze -> WakeSignal::TimerExpired, then dismiss_woke -> primary_attention=None
        let mut woke_row = SessionAggregate::new_default("tb1", 1000).to_persisted_row();
        woke_row.space_id = "sp1".into();
        woke_row.title = "Tab 1".into();
        woke_row.wake = Some(crate::domain::session::WakeSignal {
            seq: 1,
            origin: crate::protocol::domain::WakeOrigin::TimerExpired {
                snoozed_at: 900,
                until_ms: 1000,
            },
            woke_at_ms: 1000,
            awaiting_restore_settle: false,
            restore_grace_until_ms: None,
        });
        woke_row.next_wake_seq = 2;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(woke_row))
            .unwrap();
        let _ = drain_upserted(&mut rx);
        hub.execute_local_json(
            codec3.as_ref(),
            "core-local".into(),
            DomainRequest::SessionDismissWoke {
                target: TargetSpec::default(),
                tab_id: "tb1".into(),
            },
        )
        .await
        .expect("dismiss_woke ok");
        let dis_ev = drain_upserted(&mut rx);
        assert_eq!(dis_ev.len(), 1);
        assert!(dis_ev[0].wake.is_none());
        assert!(dis_ev[0].primary_attention.is_none());
        drop(mock);
    }

    #[tokio::test]
    async fn session_await_children_promotes_done_parent_with_working_child_and_clears_manually() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().unwrap();
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "Root",
                    "tabs": [{
                        "id": "tb1",
                        "name": "Tab 1",
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } }
                    }]
                }]
            }),
            vec![
                json!({ "address": "t1", "status": "done", "state": "live", "app": "claude" }),
                json!({
                    "address": "t2",
                    "parent": "t1",
                    "status": "working",
                    "state": "live",
                    "app": "codex"
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let hub = make_test_hub(Arc::clone(&store), core_client, events.clone(), tmp.path());
        let codec3 = codec_for(3).expect("v3");

        let res_on = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionAwaitChildren {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    awaiting: true,
                },
            )
            .await
            .expect("await_children on ok");
        assert!(
            res_on["session"]["awaitingChildrenSince"]
                .as_i64()
                .is_some()
        );
        assert_eq!(res_on["session"]["isWorkingEffective"], json!(true));
        assert_eq!(res_on["session"]["ownActivity"], json!("completed"));
        assert_eq!(res_on["session"]["effectiveActivity"], json!("working"));

        let res_off = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-local".into(),
                DomainRequest::SessionAwaitChildren {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    awaiting: false,
                },
            )
            .await
            .expect("await_children off ok");
        assert!(res_off["session"]["awaitingChildrenSince"].is_null());
        assert_eq!(res_off["session"]["isWorkingEffective"], json!(false));
        assert_eq!(res_off["session"]["ownActivity"], json!("completed"));
        assert_eq!(res_off["session"]["effectiveActivity"], json!("working"));
        drop(mock);
    }

    #[cfg(unix)]
    fn peer_session(id: &str, revision: i64, child_status: &str) -> SessionView {
        SessionView {
            id: id.into(),
            revision,
            children: crate::protocol::domain::ChildrenRollup {
                total: 1,
                highest_status: child_status.into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[cfg(unix)]
    fn peer_sync_result(result: Value) -> Value {
        json!({ "type": "res", "id": "sync-init-1", "ok": true, "result": result })
    }

    #[cfg(unix)]
    fn peer_full_read(head_seq: i64, sessions: &[SessionView]) -> Value {
        peer_sync_result(json!({
            "snapshot": MachineStateSnapshot {
                core_id: "peer-1".into(),
                head_seq,
                sessions: sessions.iter().map(|v| (v.id.clone(), v.clone())).collect(),
                ..Default::default()
            }
        }))
    }

    #[cfg(unix)]
    fn peer_delta(head_seq: i64, events: Value, sessions: &[SessionView]) -> Value {
        let sessions: BTreeMap<_, _> = sessions.iter().map(|v| (&v.id, v)).collect();
        peer_sync_result(json!({
            "mode": "delta",
            "core_id": "peer-1",
            "head_seq": head_seq,
            "events": events,
            "sessions": sessions,
        }))
    }

    /// Runs the SSH peer worker against a peer that answers the sync request of its n-th
    /// connection with the lines `connections[n]`, then drops every connection but the last.
    /// Returns the hub and, per connection, what was published until the peer was `connected`.
    #[cfg(unix)]
    async fn run_scripted_peer(connections: &[Vec<Value>]) -> (Arc<Hub>, Vec<Vec<DomainEvent>>) {
        let tmp = tempfile::tempdir().unwrap();
        let script = tmp.path().join("peer.sh");
        std::fs::write(
            &script,
            r#"cd "$(dirname "$0")" || exit 1
n=0
while [ -e "seen-$n" ]; do n=$((n + 1)); done
: > "seen-$n"
read -r hello
echo '{"type":"peer_welcome","ok":true,"schema_range":{"min":3,"max":3}}'
read -r sync_request
cat "reply-$n"
[ -e "reply-$((n + 1))" ] || exec cat > /dev/null
"#,
        )
        .unwrap();
        for (n, lines) in connections.iter().enumerate() {
            let reply: String = lines.iter().map(|line| format!("{line}\n")).collect();
            std::fs::write(tmp.path().join(format!("reply-{n}")), reply).unwrap();
        }

        let events = EventBus::new(256);
        let hub = make_test_hub(
            Arc::new(Store::open_in_memory().unwrap()),
            CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock")),
            events.clone(),
            tmp.path(),
        );
        let mut rx = events.subscribe();
        let (_req_tx, req_rx) = mpsc::channel(1);
        let (stop_tx, stop_rx) = watch::channel(false);
        let retry = Arc::new(Notify::new());
        let worker = tokio::spawn(run_ssh_peer_loop(
            Arc::clone(&hub),
            "peer-1".into(),
            "mbp".into(),
            format!("/bin/sh {}", script.display()),
            true,
            None,
            1,
            req_rx,
            stop_rx,
            Arc::clone(&retry),
        ));

        let mut published = vec![Vec::new()];
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                match &rx.recv().await.unwrap().event {
                    DomainEvent::PeerStatusChanged(status) => match status.state.as_str() {
                        "connected" if published.len() == connections.len() => break,
                        "connected" => published.push(Vec::new()),
                        "reconnecting" => retry.notify_one(),
                        _ => {}
                    },
                    event => published.last_mut().unwrap().push(event.clone()),
                }
            }
        })
        .await
        .expect("peer must connect once per scripted connection");
        stop_tx.send(true).unwrap();
        worker.await.unwrap();
        (hub, published)
    }

    /// Its Retry leaves the failure open, so that a second one copies the thread again.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_older_peer_gets_no_retry_of_a_handoff_until_it_is_updated() {
        let tmp = tempfile::tempdir().unwrap();
        let script = tmp.path().join("peer.sh");
        // The first connection has an older daemon and ends after one answer.
        std::fs::write(
            &script,
            r#"cd "$(dirname "$0")" || exit 1
caps=',"capabilities":["peer-handoffs"]'
[ -e updated ] || caps=
read -r hello
echo '{"type":"peer_welcome","ok":true,"schema_range":{"min":3,"max":3}'"$caps"'}'
read -r sync_request
cat reply
while read -r line; do
  echo "$line" >> got
  id=$(printf %s "$line" | sed 's/.*"id":"\([^"]*\)".*/\1/')
  echo '{"type":"res","id":"'"$id"'","ok":true,"result":{}}'
  [ -e updated ] || { : > updated; exit; }
done
"#,
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("reply"),
            format!("{}\n", peer_full_read(1, &[])),
        )
        .unwrap();
        let events = EventBus::new(256);
        let hub = make_test_hub(
            Arc::new(Store::open_in_memory().unwrap()),
            CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock")),
            events.clone(),
            tmp.path(),
        );
        let mut rx = events.subscribe();
        let (req_tx, req_rx) = mpsc::channel(4);
        let (stop_tx, stop_rx) = watch::channel(false);
        let retry = Arc::new(Notify::new());
        let worker = tokio::spawn(run_ssh_peer_loop(
            Arc::clone(&hub),
            "peer-1".into(),
            "mbp".into(),
            format!("/bin/sh {}", script.display()),
            true,
            None,
            1,
            req_rx,
            stop_rx,
            Arc::clone(&retry),
        ));
        let ask = |id: &str, req: DomainRequest| {
            exchange_peer_request(&req_tx, id.into(), req, Duration::from_secs(10))
        };
        let target = TargetSpec::default;
        let retry_req = || DomainRequest::SessionHandoffRetry {
            target: target(),
            transfer_id: "h".into(),
        };

        let err = ask("r1", retry_req()).await.expect_err("an older daemon");
        assert_eq!(err.code, "peer_version_incompatible");
        assert_eq!(err.message, "Update herdr-keepd on mbp, then retry");
        ask(
            "c1",
            DomainRequest::SessionHandoffCancel {
                target: target(),
                transfer_id: "h".into(),
            },
        )
        .await
        .expect("Cancel is safe");

        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let DomainEvent::PeerStatusChanged(status) = &rx.recv().await.unwrap().event
                    && status.state == "reconnecting"
                {
                    retry.notify_one();
                    break;
                }
            }
        })
        .await
        .expect("the old daemon stops");
        ask("r2", retry_req()).await.expect("the peer was updated");

        let got = std::fs::read_to_string(tmp.path().join("got")).unwrap();
        let methods: Vec<_> = got
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["method"].clone())
            .collect();
        assert_eq!(methods, ["session.handoff.cancel", "session.handoff.retry"]);
        stop_tx.send(true).unwrap();
        worker.await.unwrap();
    }

    /// `(seq, tab id, child status)` of each session event; the status is `None` for a removal.
    #[cfg(unix)]
    fn peer_session_events(events: &[DomainEvent]) -> Vec<(Option<i64>, &str, Option<&str>)> {
        events
            .iter()
            .map(|event| match event {
                DomainEvent::SessionUpserted {
                    machine,
                    seq,
                    session,
                    ..
                } => {
                    assert_eq!(machine.as_deref(), Some("mbp"));
                    assert_eq!(session.machine.as_deref(), Some("mbp"));
                    let status = session.children.highest_status.as_str();
                    (*seq, session.id.as_str(), Some(status))
                }
                DomainEvent::SessionRemoved {
                    machine,
                    seq,
                    tab_id,
                    ..
                } => {
                    assert_eq!(machine.as_deref(), Some("mbp"));
                    (*seq, tab_id.as_str(), None)
                }
                other => panic!("unexpected event {other:?}"),
            })
            .collect()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn peer_reconnect_publishes_views_that_changed_during_the_outage() {
        let child = |status| peer_session("tb-child", 1, status);
        let same = |live_epoch| SessionView {
            live_epoch,
            ..peer_session("tb-same", 1, "working")
        };
        let (_hub, published) = run_scripted_peer(&[
            vec![peer_full_read(5, &[child("working"), same(1)])],
            vec![peer_delta(
                5,
                json!([]),
                &[child("pending_approval"), same(2)],
            )],
            vec![peer_delta(
                5,
                json!([]),
                &[child("pending_approval"), same(3)],
            )],
        ])
        .await;

        assert_eq!(
            peer_session_events(&published[1]),
            [(None, "tb-child", Some("pending_approval"))]
        );
        assert_eq!(
            peer_session_events(&published[2]),
            [],
            "a reconnect without changes publishes no views"
        );
    }

    /// A subscriber ignores a removal without a seq, and a view without one of a deleted session.
    #[cfg(unix)]
    #[tokio::test]
    async fn peer_sessions_that_change_without_an_event_are_published_as_one_snapshot() {
        let idle = |id| peer_session(id, 1, "idle");
        let sync = |head_seq, events, sessions: &[SessionView]| {
            vec![peer_delta(head_seq, events, sessions)]
        };
        let after = [idle("tb-back"), peer_session("tb-child", 1, "working")];
        let (hub, published) = run_scripted_peer(&[
            vec![peer_full_read(
                5,
                &[
                    idle("tb-back"),
                    idle("tb-child"),
                    idle("tb-gone-1"),
                    idle("tb-gone-2"),
                ],
            )],
            sync(
                6,
                json!([{
                    "seq": 6,
                    "kind": "remove_session",
                    "entity_id": "tb-back",
                    "payload": { "id": "tb-back" },
                    "created_at": 0,
                }]),
                &[idle("tb-child"), idle("tb-gone-1"), idle("tb-gone-2")],
            ),
            sync(6, json!([]), &after),
            sync(6, json!([]), &after),
        ])
        .await;

        assert_eq!(
            peer_session_events(&published[1]),
            [(Some(6), "tb-back", None)]
        );
        let [DomainEvent::StateSnapshot { core_id, snapshot }] = published[2].as_slice() else {
            panic!("expected one snapshot, got {:?}", published[2]);
        };
        assert_eq!(core_id, "peer-1");
        assert_eq!(snapshot.machine.as_deref(), Some("mbp"));
        assert_eq!(snapshot.head_seq, 6);
        assert_eq!(
            snapshot.sessions.keys().collect::<Vec<_>>(),
            ["tb-back", "tb-child"]
        );
        let child = &snapshot.sessions["tb-child"];
        assert_eq!(child.children.highest_status, "working");
        assert_eq!(child.machine.as_deref(), Some("mbp"));
        assert_eq!(snapshot.deleted_tabs, ["tb-gone-1", "tb-gone-2"]);
        assert_eq!(peer_session_events(&published[3]), []);
        let peers = hub.peers_state.read().await;
        let cached = peers["peer-1"].snapshot.as_ref().unwrap();
        assert_eq!(cached.sessions, snapshot.sessions);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_end_of_a_peers_handoff_reaches_the_hubs_clients() {
        let handoff = |id: &str, status: &str, updated_at_ms| HandoffTransferView {
            id: id.into(),
            src_tab_id: "tb".into(),
            status: status.into(),
            updated_at_ms,
            ..Default::default()
        };
        let live = |transfer: HandoffTransferView| {
            json!({
                "type": "event", "event": "handoff.updated", "core_id": "peer-1",
                "data": { "transfer": transfer },
            })
        };
        let with = |mut answer: Value, handoffs: Value| {
            let result = &mut answer["result"];
            let target = if result.get("snapshot").is_some() {
                &mut result["snapshot"]
            } else {
                result
            };
            target["active_handoffs"] = handoffs;
            answer
        };
        let delta = || peer_delta(5, json!([]), &[]);
        let (hub, published) = run_scripted_peer(&[
            // It ended after the peer had built its answer, which the event overtook.
            vec![
                live(handoff("a", "completed", 9)),
                with(
                    peer_full_read(5, &[]),
                    json!([handoff("a", "running", 5), handoff("b", "running", 5)]),
                ),
            ],
            // One failed and one started while the link was down.
            vec![with(
                delta(),
                json!([handoff("b", "failed", 6), handoff("c", "running", 7)]),
            )],
            vec![with(
                delta(),
                json!([handoff("b", "failed", 6), handoff("c", "running", 7)]),
            )],
            // One ended while the link was down.
            vec![with(delta(), json!([handoff("b", "failed", 6)]))],
            // An older change does not replace a newer one.
            vec![
                live(handoff("b", "running", 5)),
                with(delta(), json!([handoff("b", "failed", 6)])),
            ],
        ])
        .await;

        let changes = |events: &[DomainEvent]| -> Vec<String> {
            events
                .iter()
                .filter_map(|event| match event {
                    DomainEvent::HandoffUpdated {
                        core_id,
                        machine,
                        transfer,
                    } => {
                        assert_eq!(
                            (core_id.as_str(), machine.as_deref()),
                            ("peer-1", Some("mbp"))
                        );
                        Some(format!("{} {}", transfer.id, transfer.status))
                    }
                    DomainEvent::StateSnapshot { snapshot, .. } => Some(
                        snapshot
                            .active_handoffs
                            .iter()
                            .fold("all:".into(), |all, tr| format!("{all} {}", tr.id)),
                    ),
                    _ => None,
                })
                .collect()
        };
        assert_eq!(changes(&published[0]), ["all: a b", "a completed"]);
        assert_eq!(changes(&published[1]), ["b failed", "c running"]);
        assert!(changes(&published[2]).is_empty());
        assert_eq!(changes(&published[3]), ["all: b"]);
        assert!(changes(&published[4]).is_empty());
        let peers = hub.peers_state.read().await;
        let cached = &peers["peer-1"].snapshot.as_ref().unwrap().active_handoffs;
        assert_eq!(cached, &[handoff("b", "failed", 6)]);
    }

    /// Its catch-up does not mention handoffs, so the hub asks for the whole state.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_older_peers_handoffs_are_read_again_after_a_delta() {
        let mut first = peer_full_read(5, &[]);
        first["result"]["snapshot"]["active_handoffs"] = json!([HandoffTransferView {
            id: "a".into(),
            status: "running".into(),
            ..Default::default()
        }]);
        let mut again = peer_full_read(5, &[]);
        again["id"] = json!("sync-init-2");
        let delta = || peer_delta(5, json!([]), &[]);
        let (hub, _) = run_scripted_peer(&[vec![first], vec![delta(), again], vec![delta()]]).await;
        assert!(!holds_remote_handoffs(&hub, "peer-1").await);
    }

    #[cfg(unix)]
    fn peer_upserted(seq: Option<i64>, session: SessionView) -> Value {
        json!({
            "type": "event",
            "event": "session.upserted",
            "core_id": "peer-1",
            "seq": seq,
            "data": { "session": session },
        })
    }

    #[cfg(unix)]
    fn peer_removed(seq: Option<i64>, tab_id: &str) -> Value {
        json!({
            "type": "event",
            "event": "session.removed",
            "core_id": "peer-1",
            "seq": seq,
            "data": { "tab_id": tab_id },
        })
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn live_events_older_than_the_peer_sync_answer_are_ignored() {
        let view = |id, live_epoch, status| SessionView {
            live_epoch,
            ..peer_session(id, 2, status)
        };
        let (hub, published) = run_scripted_peer(&[
            vec![peer_full_read(
                5,
                &[
                    view("tb-again", 1, "idle"),
                    view("tb-child", 1, "idle"),
                    view("tb-gone", 1, "idle"),
                    view("tb-seq", 1, "idle"),
                ],
            )],
            vec![
                peer_upserted(None, view("tb-child", 9, "working")),
                peer_upserted(None, view("tb-gone", 9, "working")),
                // Committed after the head the answer names, but its session is in the answer.
                peer_upserted(Some(7), view("tb-seq", 9, "working")),
                // Removed and created again before the answer.
                peer_removed(None, "tb-again"),
                peer_upserted(None, view("tb-again", 11, "working")),
                peer_delta(
                    6,
                    json!([{
                        "seq": 6,
                        "kind": "remove_session",
                        "entity_id": "tb-gone",
                        "payload": { "id": "tb-gone" },
                        "created_at": 0,
                    }]),
                    &[
                        view("tb-again", 10, "idle"),
                        view("tb-child", 10, "pending_approval"),
                        view("tb-seq", 10, "pending_approval"),
                    ],
                ),
                // The peer can also write its answer before events that precede it.
                peer_upserted(None, view("tb-child", 9, "working")),
                peer_upserted(None, view("tb-gone", 9, "working")),
                peer_removed(None, "tb-again"),
                peer_upserted(None, view("tb-child", 12, "done")),
            ],
            vec![peer_delta(
                7,
                json!([]),
                &[
                    view("tb-again", 13, "working"),
                    view("tb-child", 13, "done"),
                    view("tb-seq", 13, "pending_approval"),
                ],
            )],
        ])
        .await;

        assert_eq!(
            peer_session_events(&published[1]),
            [
                (Some(6), "tb-gone", None),
                (None, "tb-child", Some("pending_approval")),
                (None, "tb-seq", Some("pending_approval")),
                (Some(7), "tb-seq", Some("pending_approval")),
                (None, "tb-again", Some("working")),
            ]
        );
        assert_eq!(
            peer_session_events(&published[2]),
            [(None, "tb-child", Some("done"))]
        );
        let peers = hub.peers_state.read().await;
        let snap = peers["peer-1"].snapshot.as_ref().unwrap();
        assert_eq!(
            snap.sessions.keys().collect::<Vec<_>>(),
            ["tb-again", "tb-child", "tb-seq"]
        );
    }

    struct ChildFixture {
        _mock: Arc<crate::core_client::test_mock::MockCore>,
        core_client: Arc<CoreClient>,
        events: EventBus,
        hub: Arc<Hub>,
        /// Core states in which the child of `tb1` works, and waits for approval.
        working: CoreSnapshot,
        waiting: CoreSnapshot,
    }

    async fn child_fixture(tmp: &std::path::Path) -> ChildFixture {
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp,
            json!({ "spaces": [{
                "id": "sp1",
                "name": "repo",
                "tabs": [{
                    "id": "tb1",
                    "name": "Parent",
                    "root": { "id": "p1", "type": "block", "content": { "terminal": "t-lead" } }
                }]
            }] }),
            vec![
                json!({ "address": "t-lead", "status": "idle", "state": "live" }),
                json!({ "address": "t-child", "parent": "t-lead", "status": "working", "state": "live" }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let working = (*core_client.snapshot().await).clone();
        let mut waiting = working.clone();
        waiting.terminals.get_mut("t-child").unwrap().status = "pending_approval".into();
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_session(&SessionAggregate::new_default("tb1", 1000))
            .unwrap();
        let events = EventBus::new(64);
        let hub = make_test_hub(store, Arc::clone(&core_client), events.clone(), tmp);
        ChildFixture {
            _mock,
            core_client,
            events,
            hub,
            working,
            waiting,
        }
    }

    fn spawn_state_read(hub: &Arc<Hub>, request: DomainRequest) -> tokio::task::JoinHandle<Value> {
        let hub = Arc::clone(hub);
        tokio::spawn(async move {
            let codec = codec_for(3).unwrap();
            match hub.execute_local(codec.as_ref(), request).await {
                Ok(RpcResult::Raw(raw)) => serde_json::from_str(raw.get()).unwrap(),
                Ok(RpcResult::Json(value)) => value,
                Err(err) => panic!("{}", err.message),
            }
        })
    }

    #[tokio::test]
    async fn reconciler_does_not_publish_an_older_view_than_a_state_read_before_it() {
        let tmp = tempfile::tempdir().unwrap();
        let ChildFixture {
            _mock,
            core_client,
            events,
            hub,
            working,
            waiting,
        } = child_fixture(tmp.path()).await;
        let mut idle = working.clone();
        idle.terminals.get_mut("t-child").unwrap().status = "idle".into();
        core_client.set_snapshot_for_test(idle).await;
        let reconcile = |mut state: ReconcileState| {
            let (hub, home) = (Arc::clone(&hub), tmp.path().to_path_buf());
            async move {
                reconcile_local_with_coordinator(
                    &hub.coordinator,
                    &hub.core_client,
                    &hub.git_pr,
                    &home,
                    false,
                    &mut state,
                )
                .await;
                state
            }
        };
        // The tick under test must not write sessions, and must publish every view.
        let mut state = reconcile(ReconcileState::default()).await;
        state.last_live_views.clear();
        let mut rx = events.subscribe();
        let run_others = || async {
            for _ in 0..50 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };

        // Queue for the forest: the reconciler's first rebuild, this test, the state read. The
        // reconciler's last rebuild, which publishes, then waits behind the read.
        let first = hub.live_forest.write().await;
        let reconciler = tokio::spawn(reconcile(state));
        run_others().await;
        core_client.set_snapshot_for_test(working).await;
        let mut second = Box::pin(hub.live_forest.write());
        tokio::select! {
            biased;
            _ = &mut second => unreachable!("the forest is locked"),
            _ = tokio::task::yield_now() => {}
        }
        let read = spawn_state_read(
            &hub,
            DomainRequest::SyncSince {
                target: TargetSpec::default(),
                after_seq: hub.store.head_seq().unwrap(),
            },
        );
        run_others().await;
        drop(first);
        let second = second.await;
        run_others().await;
        core_client.set_snapshot_for_test(waiting).await;
        drop(second);

        let answer = read.await.unwrap();
        reconciler.await.unwrap();
        let view = &answer["sessions"]["tb1"];
        assert_eq!(
            view["children"]["highestStatus"],
            json!("pending_approval"),
            "{answer}"
        );
        let mut newer = Vec::new();
        while let Ok(env) = rx.try_recv() {
            if let DomainEvent::SessionUpserted { session, .. } = &env.event
                && session.live_epoch > view["liveEpoch"].as_u64().unwrap()
            {
                newer.push(session.children.highest_status.clone());
            }
        }
        assert_eq!(newer, ["pending_approval"]);
    }

    #[tokio::test]
    async fn state_reads_use_the_core_state_of_their_live_epoch() {
        let tmp = tempfile::tempdir().unwrap();
        let ChildFixture {
            _mock,
            core_client,
            hub,
            working,
            waiting,
            ..
        } = child_fixture(tmp.path()).await;
        let head = hub.store.head_seq().unwrap();
        let since = |after_seq| DomainRequest::SyncSince {
            target: TargetSpec::default(),
            after_seq,
        };
        for (request, sessions) in [
            (peer_snapshot_request(), "/machines/core-local/sessions"),
            (since(head), "/sessions"),
            (since(head + 1), "/snapshot/sessions"),
        ] {
            core_client.set_snapshot_for_test(working.clone()).await;
            let forest = hub.live_forest.write().await;
            let read = spawn_state_read(&hub, request);
            // Let the read run until it waits for the forest.
            for _ in 0..50 {
                tokio::task::yield_now().await;
            }
            core_client.set_snapshot_for_test(waiting.clone()).await;
            drop(forest);
            let result = read.await.unwrap();
            assert_eq!(
                result.pointer(&format!("{sessions}/tb1/children/highestStatus")),
                Some(&json!("pending_approval")),
                "{result}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn live_views_that_arrive_during_a_peer_sync_are_applied_after_it() {
        let (hub, published) = run_scripted_peer(&[
            vec![peer_full_read(
                5,
                &[
                    peer_session("tb-child", 1, "idle"),
                    peer_session("tb-gone", 1, "idle"),
                    peer_session("tb-other", 1, "idle"),
                ],
            )],
            vec![
                // Older than the revision 2 that the sync answer below holds.
                peer_upserted(None, peer_session("tb-other", 1, "working")),
                peer_upserted(Some(7), peer_session("tb-child", 3, "working")),
                peer_upserted(None, peer_session("tb-child", 3, "pending_approval")),
                peer_removed(Some(8), "tb-gone"),
                peer_delta(
                    6,
                    json!([{
                        "seq": 6,
                        "kind": "upsert_session",
                        "entity_id": "tb-other",
                        "payload": peer_session("tb-other", 2, "done"),
                        "created_at": 0,
                    }]),
                    &[
                        peer_session("tb-child", 2, "idle"),
                        peer_session("tb-gone", 1, "idle"),
                        peer_session("tb-other", 2, "done"),
                    ],
                ),
            ],
        ])
        .await;

        assert_eq!(
            peer_session_events(&published[1]),
            [
                (Some(6), "tb-other", Some("done")),
                (None, "tb-child", Some("idle")),
                (Some(7), "tb-child", Some("working")),
                (None, "tb-child", Some("pending_approval")),
                (Some(8), "tb-gone", None),
            ]
        );
        let peers = hub.peers_state.read().await;
        let snap = peers["peer-1"].snapshot.as_ref().unwrap();
        assert_eq!(snap.head_seq, 8);
        assert_eq!(
            snap.sessions["tb-child"].children.highest_status,
            "pending_approval"
        );
        assert_eq!(snap.sessions["tb-other"].children.highest_status, "done");
        assert!(!snap.sessions.contains_key("tb-gone"));
    }

    #[tokio::test]
    async fn emit_remote_patch_updates_peer_sessions_and_broadcasts_v3_events() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(32);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_test_hub(store, core_client, events.clone(), tmp.path());

        {
            let mut pstate = hub.peers_state.write().await;
            pstate.insert(
                "peer-v3".into(),
                PeerStateEntry {
                    status: Some(PeerStatusInfo {
                        core_id: "peer-v3".into(),
                        name: "remote".into(),
                        target: "remote".into(),
                        via: false,
                        state: "connected".into(),
                        daemon_version: Some("0.7.1".into()),
                        protocol_version: Some(3),
                        protocol_mismatch: false,
                        error_code: None,
                        message: None,
                        head_seq: 1,
                        ..Default::default()
                    }),
                    snapshot: Some(Arc::new(MachineStateSnapshot {
                        core_id: "peer-v3".into(),
                        machine: Some("remote".into()),
                        head_seq: 1,
                        ..Default::default()
                    })),
                    generation: 1,
                    acked_seq: 0,
                },
            );
        }

        let mut rx = events.subscribe();
        let session_payload = json!({
            "id": "tb-woke",
            "spaceId": "sp1",
            "title": "Woken",
            "titleSource": "auto",
            "shelf": "active",
            "residency": "live",
            "ownActivity": "idle",
            "effectiveActivity": "idle",
            "wake": {
                "seq": 1,
                "origin": { "kind": "timer_expired", "snoozedAt": 900, "untilMs": 1000 },
                "wokeAtMs": 1000
            },
            "primaryAttention": {
                "kind": "woke",
                "source": "timer",
                "urgencyRank": 2,
                "elevatesInActive": true,
                "sinceMs": 1000
            },
            "children": { "total": 0, "working": 0, "attention": 0, "failed": 0, "done": 0, "idle": 0, "highestStatus": "idle", "hasActive": false, "hasCrossProject": false, "items": [] },
            "guards": { "canArchive": true, "canAutoUnload": false, "canAutoSettle": false, "settleNeedsCascadeConfirm": false, "activeChildCount": 0 }
        });

        emit_remote_patch(
            &hub,
            1,
            "peer-v3",
            "remote",
            2,
            "upsert_session".into(),
            "tb-woke".into(),
            session_payload,
        )
        .await;

        let mut upserts = Vec::new();
        while let Ok(env) = rx.try_recv() {
            if let DomainEvent::SessionUpserted {
                ref machine,
                ref session,
                ..
            } = env.event
            {
                upserts.push((machine.clone(), session.clone()));
            }
        }
        assert_eq!(upserts.len(), 1);
        assert_eq!(upserts[0].0.as_deref(), Some("remote"));
        assert_eq!(upserts[0].1.machine.as_deref(), Some("remote"));
        assert_eq!(
            upserts[0]
                .1
                .primary_attention
                .as_ref()
                .map(|a| a.kind.as_str()),
            Some("woke")
        );

        let pstate = hub.peers_state.read().await;
        assert!(
            pstate["peer-v3"]
                .snapshot
                .as_ref()
                .unwrap()
                .sessions
                .contains_key("tb-woke")
        );
        drop(pstate);

        emit_remote_patch(
            &hub,
            1,
            "peer-v3",
            "remote",
            3,
            "remove_session".into(),
            "tb-woke".into(),
            json!({}),
        )
        .await;
        let pstate = hub.peers_state.read().await;
        let snap = pstate["peer-v3"].snapshot.as_ref().unwrap();
        assert!(!snap.sessions.contains_key("tb-woke"));
        assert!(snap.deleted_tabs.contains(&"tb-woke".to_string()));
    }

    #[tokio::test]
    async fn thread_settle_cascade_and_archive_refresh_stale_core_snapshot() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let events = EventBus::new(64);
        let tmp = tempfile::tempdir().expect("tempdir");
        // Start MockCore with empty/null doc so initial snapshot has doc_loaded=true, spaces=[].
        let (mock, core_client) =
            crate::core_client::test_mock::MockCore::start(tmp.path(), Value::Null, vec![]);
        let _ = core_client.refresh_all().await;
        let hub = make_test_hub(
            store.clone(),
            core_client.clone(),
            events.clone(),
            tmp.path(),
        );

        // Now Core receives a tab and live parent + working child + idle child while Keep's snapshot is still stale/empty.
        {
            let mut st = mock.state.lock().unwrap();
            st.doc = json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": tmp.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb1",
                        "name": "Parent",
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t-parent" } }
                    }]
                }]
            });
            st.doc_version = 1;
            st.terminals.insert(
                "t-parent".into(),
                json!({ "address": "t-parent", "status": "idle", "state": "live", "cwd": tmp.path().to_string_lossy() }),
            );
            st.terminals.insert(
                "t-busy-child".into(),
                json!({ "address": "t-busy-child", "parent": "t-parent", "status": "working", "state": "live", "cwd": tmp.path().to_string_lossy() }),
            );
            st.terminals.insert(
                "t-idle-child".into(),
                json!({ "address": "t-idle-child", "parent": "t-parent", "status": "idle", "state": "live", "cwd": tmp.path().to_string_lossy() }),
            );
        }

        let codec3 = codec_for(3).expect("v3");
        // Sibling SessionArchive must refresh stale snapshot and reject with session_busy.
        let arch_err = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-test".into(),
                DomainRequest::SessionArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    archived: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect_err(
                "stale snapshot archive must still see live child and fail with session_busy",
            );
        assert_eq!(arch_err.code, "session_busy");

        // Now test SessionSettle with cascade=kill_children when CoreSnapshot has stale spaces/terminals.
        {
            let mut st = mock.state.lock().unwrap();
            st.calls.clear();
        }
        // Reset CoreSnapshot back to empty while Core holds the live doc & terminals.
        core_client
            .set_snapshot_for_test(crate::core_client::CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                doc_loaded: false,
                ..Default::default()
            })
            .await;

        let settle_res = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-test".into(),
                DomainRequest::SessionSettle {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    settled: true,
                    reason: Some("manual".into()),
                    resume_if_unloaded: None,
                    cascade: Some("kill_children".into()),
                },
            )
            .await
            .expect("cascade settle succeeds after refreshing snapshot");
        assert_eq!(settle_res["session"]["shelf"], json!("settled"));

        {
            let st = mock.state.lock().unwrap();
            assert!(
                st.calls
                    .iter()
                    .any(|(m, p)| m == "terminal.kill" && p["terminal"] == json!("t-busy-child")),
                "cascade kill_children must kill live working child even when CoreSnapshot was stale"
            );
            assert!(
                !st.calls
                    .iter()
                    .any(|(m, p)| m == "terminal.kill" && p["terminal"] == json!("t-idle-child")),
                "cascade kill_children must leave idle child alive"
            );
        }

        // Also test the secondary kill_children refresh branch: doc_loaded=true & tb1 present,
        // but CoreSnapshot.terminals is stale/empty when a new live working child exists in Core.
        core_client
            .set_snapshot_for_test(crate::core_client::CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                doc_loaded: true,
                doc_version: Some(1),
                spaces: vec![crate::core_client::CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: tmp.path().to_string_lossy().into_owned(),
                    tabs: vec![crate::core_client::CoreTab {
                        id: "tb1".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        name: "Parent".into(),
                        active: true,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                panes: vec![crate::core_client::CorePane {
                    pane: "p1".into(),
                    tab: "tb1".into(),
                    space: "sp1".into(),
                    terminal: Some("t-parent".into()),
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await;
        {
            let mut st = mock.state.lock().unwrap();
            st.calls.clear();
            st.terminals.insert(
                "t-busy-child-2".into(),
                json!({ "address": "t-busy-child-2", "parent": "t-parent", "status": "working", "state": "live", "cwd": tmp.path().to_string_lossy() }),
            );
        }
        let settle_res2 = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-test".into(),
                DomainRequest::SessionSettle {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    settled: true,
                    reason: Some("manual".into()),
                    resume_if_unloaded: None,
                    cascade: Some("kill_children".into()),
                },
            )
            .await
            .expect("cascade settle succeeds after refreshing stale terminals");
        assert_eq!(settle_res2["session"]["shelf"], json!("settled"));
        let st2 = mock.state.lock().unwrap();
        assert!(
            st2.calls
                .iter()
                .any(|(m, p)| m == "terminal.kill" && p["terminal"] == json!("t-busy-child-2")),
            "secondary kill_children branch must refresh stale terminals even when doc_loaded=true"
        );
    }

    /// A populated but stale terminal map: Keep still believes `t-old` works while Core already reports it idle,
    /// and has not heard of `t-new`, which works now.
    #[tokio::test]
    async fn settle_cascade_and_archive_judge_children_by_live_core_state() {
        let store = Arc::new(Store::open_in_memory().expect("mem store"));
        let tmp = tempfile::tempdir().expect("tempdir");
        let cwd = tmp.path().to_string_lossy().into_owned();
        let term = |addr: &str, status: &str| json!({ "address": addr, "parent": "t-parent", "status": status, "state": "live", "cwd": cwd });
        let doc = json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": cwd, "tabs": [{
            "id": "tb1", "name": "Parent",
            "root": { "id": "p1", "type": "block", "content": { "terminal": "t-parent" } }
        }] }] });
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            doc,
            vec![
                json!({ "address": "t-parent", "status": "idle", "state": "live", "cwd": cwd }),
                term("t-old", "working"),
            ],
        );
        core_client.refresh_all().await.expect("refresh");
        let hub = make_test_hub(
            store.clone(),
            core_client.clone(),
            EventBus::new(64),
            tmp.path(),
        );
        let stale = (*core_client.snapshot().await).clone();
        assert_eq!(stale.terminals["t-old"].status, "working");
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.insert("t-old".into(), term("t-old", "idle"));
            st.terminals
                .insert("t-new".into(), term("t-new", "working"));
            st.calls.clear();
        }
        let codec3 = codec_for(3).expect("v3");
        let settle = || DomainRequest::SessionSettle {
            target: TargetSpec::default(),
            tab_id: "tb1".into(),
            settled: true,
            reason: Some("manual".into()),
            resume_if_unloaded: None,
            cascade: Some("kill_children".into()),
        };

        core_client.set_snapshot_for_test(stale.clone()).await;
        hub.execute_local_json(codec3.as_ref(), "core-test".into(), settle())
            .await
            .expect("cascade settle");
        {
            let st = mock.state.lock().unwrap();
            let killed: Vec<&str> = st
                .calls
                .iter()
                .filter(|(m, _)| m == "terminal.kill")
                .filter_map(|(_, p)| p["terminal"].as_str())
                .collect();
            assert_eq!(
                killed,
                vec!["t-new"],
                "only the child working now is stopped"
            );
        }

        // Core refuses to stop the child: the thread must not settle as if it had stopped.
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals
                .insert("t-new".into(), term("t-new", "working"));
            st.fail_kill_terminals = true;
        }
        let err = hub
            .execute_local_json(codec3.as_ref(), "core-test".into(), settle())
            .await
            .expect_err("a child that keeps running must fail the settle");
        assert_eq!(err.code, "session_busy");
        mock.state.lock().unwrap().fail_kill_terminals = false;

        // Core cannot tell which children run: nothing is stopped or settled on cached state.
        {
            let mut st = mock.state.lock().unwrap();
            st.fail_terminal_list = true;
            st.calls.clear();
        }
        let err = hub
            .execute_local_json(codec3.as_ref(), "core-test".into(), settle())
            .await
            .expect_err("an unreadable terminal list must fail the settle");
        assert_eq!(err.code, "core_disconnected");
        {
            let mut st = mock.state.lock().unwrap();
            assert!(!st.calls.iter().any(|(m, _)| m == "terminal.kill"));
            st.fail_terminal_list = false;
        }

        // Archive guard: the cached map has no child at all, Core has a live one.
        let mut childless = stale.clone();
        childless.terminals.remove("t-old");
        core_client.set_snapshot_for_test(childless).await;
        let err = hub
            .execute_local_json(
                codec3.as_ref(),
                "core-test".into(),
                DomainRequest::SessionArchive {
                    target: TargetSpec::default(),
                    tab_id: "tb1".into(),
                    archived: true,
                    resume_if_unloaded: None,
                },
            )
            .await
            .expect_err("archive must see the live child");
        assert_eq!(err.code, "session_busy");
    }

    #[tokio::test]
    async fn project_upsert_hydrates_git_cache_and_offline_peer_keeps_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("zero-space-repo");
        std::fs::create_dir_all(&repo).unwrap();
        let run_git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-c")
                .arg("commit.gpgsign=false")
                .args(args)
                .current_dir(&repo)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .expect("git");
            assert!(out.status.success(), "{:?}", args);
        };
        run_git(&["init", "-b", "main"]);
        std::fs::write(repo.join("README.md"), "hi\n").unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-m", "init"]);
        run_git(&[
            "remote",
            "add",
            "origin",
            "https://github.com/acme/hydrated.git",
        ]);

        let store = Arc::new(Store::open_in_memory().unwrap());
        let hub = make_test_hub(
            Arc::clone(&store),
            CoreClient::new(tmp.path().join("no-core.sock")),
            EventBus::new(16),
            tmp.path(),
        );
        let codec = codec_for(3).unwrap();

        let res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectUpsert {
                    target: TargetSpec::default(),
                    folder: repo.to_string_lossy().into_owned(),
                    name: Some("hydrated".into()),
                    custom_name: Some(true),
                    color: None,
                    custom_color: None,
                    allow_home_git: false,
                },
            )
            .await
            .expect("project upsert");
        assert!(res["project"]["key"].is_string());

        let mut hydrated_identity = None;
        for _ in 0..200 {
            let gc = store.list_git_cache().unwrap_or_default();
            if let Some(id) = gc.values().find_map(|g| g.repo_identity.clone()) {
                hydrated_identity = Some(id);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(
            hydrated_identity.as_deref(),
            Some("github.com/acme/hydrated")
        );

        // Verify offline/unreachable peer snapshot stays preserved in state.snapshot
        {
            let mut pstate = hub.peers_state.write().await;
            let mut peer_snap = MachineStateSnapshot {
                machine: Some("gpu-box".into()),
                ..Default::default()
            };
            peer_snap.projects.insert(
                "gpu-box::/srv/hydrated".into(),
                crate::protocol::domain::ProjectRecord {
                    key: "gpu-box::/srv/hydrated".into(),
                    folder: "/srv/hydrated".into(),
                    machine: Some("gpu-box".into()),
                    name: "hydrated".into(),
                    custom_name: true,
                    color: None,
                    custom_color: false,
                    favicon_path: String::new(),
                    favicon_checked_at: 0,
                    icon: None,
                    sort_order: 0,
                    created_at: 1,
                    updated_at: 1,
                    archived_at: None,
                },
            );
            pstate.insert(
                "core-remote".into(),
                PeerStateEntry {
                    generation: 1,
                    status: Some(PeerStatusInfo {
                        core_id: "core-remote".into(),
                        name: "gpu-box".into(),
                        target: "gpu".into(),
                        via: false,
                        state: "unreachable".into(),
                        daemon_version: None,
                        protocol_version: None,
                        protocol_mismatch: false,
                        error_code: Some("unreachable".into()),
                        message: None,
                        head_seq: 1,
                        ..Default::default()
                    }),
                    snapshot: Some(Arc::new(peer_snap)),
                    ..Default::default()
                },
            );
        }
        let full = match hub
            .execute_local(
                codec.as_ref(),
                DomainRequest::StateSnapshot {
                    target: TargetSpec::default(),
                },
            )
            .await
            .unwrap()
        {
            RpcResult::Raw(r) => serde_json::from_str::<Value>(r.get()).unwrap(),
            RpcResult::Json(v) => v,
        };
        assert!(
            full["machines"]["core-remote"]["projects"]["gpu-box::/srv/hydrated"].is_object(),
            "unreachable peer project snapshot remains visible in aggregated snapshot"
        );
    }

    #[tokio::test]
    async fn project_upsert_rejects_managed_worktree_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let wt_base = tmp.path().join("custom-worktrees");
        let existing_wt = wt_base.join("repo").join("wt-exists");
        std::fs::create_dir_all(&existing_wt).unwrap();
        let deleted_wt = wt_base.join("repo").join("wt-deleted");
        let default_wt = tmp.path().join(".keep-worktrees").join("repo").join("wt-1");

        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .update_settings_patch(
                json!({ "worktreeBaseDir": wt_base.to_string_lossy() })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();
        let hub = make_test_hub(
            Arc::clone(&store),
            CoreClient::new(tmp.path().join("no-core.sock")),
            EventBus::new(16),
            tmp.path(),
        );
        let codec = codec_for(3).unwrap();

        for path in [existing_wt, deleted_wt, default_wt] {
            let res = hub
                .execute_local_json(
                    codec.as_ref(),
                    "core-local".into(),
                    DomainRequest::ProjectUpsert {
                        target: TargetSpec::default(),
                        folder: path.to_string_lossy().into_owned(),
                        name: Some("repo".into()),
                        custom_name: None,
                        color: None,
                        custom_color: None,
                        allow_home_git: false,
                    },
                )
                .await
                .expect("project upsert returns skipped");
            assert_eq!(res["skipped"], json!(true));
        }
        assert!(store.list_projects().unwrap().is_empty());
    }

    #[tokio::test]
    async fn project_set_icon_and_read_favicon_rpc_handlers() {
        let tmp = tempfile::tempdir().unwrap();
        let proj_dir = tmp.path().join("acme");
        std::fs::create_dir_all(&proj_dir).unwrap();
        std::fs::write(
            proj_dir.join("favicon.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>"#,
        )
        .unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        let hub = make_test_hub(
            Arc::clone(&store),
            CoreClient::new(tmp.path().join("no-core.sock")),
            EventBus::new(16),
            tmp.path(),
        );
        let codec = codec_for(3).unwrap();

        let upserted = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectUpsert {
                    target: TargetSpec::default(),
                    folder: proj_dir.to_string_lossy().into_owned(),
                    name: Some("acme".into()),
                    custom_name: None,
                    color: None,
                    custom_color: None,
                    allow_home_git: false,
                },
            )
            .await
            .unwrap();
        let pkey = upserted["project"]["key"].as_str().unwrap().to_string();
        let fav_path = upserted["project"]["faviconPath"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(fav_path.starts_with("keep-favicons/"));

        let set_icon = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectSetIcon {
                    target: TargetSpec::default(),
                    key: pkey.clone(),
                    icon: Some("server".into()),
                },
            )
            .await
            .unwrap();
        assert_eq!(set_icon["project"]["icon"], json!("server"));

        let fav_read = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectReadFavicon {
                    target: TargetSpec::default(),
                    rel_path: fav_path,
                },
            )
            .await
            .unwrap();
        assert_eq!(fav_read["ok"], json!(true));
        let decoded =
            String::from_utf8(hex::decode(fav_read["hex"].as_str().unwrap()).unwrap()).unwrap();
        assert!(decoded.contains("viewBox=\"0 0 24 24\""));

        let cleared = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::ProjectSetIcon {
                    target: TargetSpec::default(),
                    key: pkey,
                    icon: None,
                },
            )
            .await
            .unwrap();
        assert!(cleared["project"].get("icon").is_none());
    }

    #[tokio::test]
    async fn workspace_prepare_thread_leases_existing_worktree_root() {
        let tmp = tempfile::tempdir().unwrap();
        let main_repo = tmp.path().join("repo");
        let existing_wt = tmp.path().join("wt-existing");
        std::fs::create_dir_all(&main_repo).unwrap();
        let git_run = |cwd: &std::path::Path, args: &[&str]| {
            let mut full = vec!["-c", "commit.gpgsign=false"];
            full.extend_from_slice(args);
            let out = std::process::Command::new("git")
                .args(&full)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", args);
        };
        git_run(&main_repo, &["init", "-q"]);
        git_run(&main_repo, &["config", "user.email", "qa@example.com"]);
        git_run(&main_repo, &["config", "user.name", "QA"]);
        std::fs::write(main_repo.join("README.md"), "hi\n").unwrap();
        git_run(&main_repo, &["add", "."]);
        git_run(&main_repo, &["commit", "--no-gpg-sign", "-q", "-m", "init"]);
        git_run(
            &main_repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "br-ex",
                &existing_wt.to_string_lossy(),
            ],
        );

        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(16);
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec = codec_for(3).unwrap();

        let res = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::WorkspacePrepareThread {
                    target: TargetSpec::default(),
                    folder: existing_wt.to_string_lossy().into_owned(),
                    worktree_mode: Some("local".into()),
                    branch_name: None,
                    base_ref: None,
                    expected_branch: None,
                    expected_repo: None,
                    is_scratch: false,
                    agent: Some("claude".into()),
                    name: Some("Reopen".into()),
                    prompt_text: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(res["ok"], json!(true));
        assert!(res.get("verifiedBranch").is_none());
        let canon = canonical_worktree_key(&existing_wt.to_string_lossy());
        assert!(hub.tab_locks.is_worktree_leased(&canon));
        hub.tab_locks.clear_worktree_lease(&canon);
        assert!(!hub.tab_locks.is_worktree_leased(&canon));
    }

    #[tokio::test]
    async fn workspace_prepare_thread_rejects_a_checkout_that_changed() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let other = tmp.path().join("other");
        // Inside the repository, so Git still finds a repository there once it is a plain folder.
        let wt = repo.join("wt");
        let git = |cwd: &std::path::Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .args([
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "user.name=QA",
                    "-c",
                    "user.email=qa@example.com",
                ])
                .args(args)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}: {out:?}");
        };
        for dir in [&repo, &other] {
            std::fs::create_dir_all(dir).unwrap();
            git(dir, &["init", "-q", "-b", "main"]);
            git(dir, &["commit", "-q", "--allow-empty", "-m", "init"]);
        }
        let wt_str = wt.to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-q", "-b", "feat/one", &wt_str]);

        let hub = make_test_hub(
            Arc::new(Store::open_in_memory().unwrap()),
            CoreClient::new(tmp.path().join("no-core.sock")),
            EventBus::new(16),
            tmp.path(),
        );
        let codec = codec_for(3).unwrap();
        let canon = canonical_worktree_key(&wt_str);
        let prepare = |branch: &str, expected_repo: &std::path::Path| {
            hub.execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::WorkspacePrepareThread {
                    target: TargetSpec::default(),
                    folder: wt_str.clone(),
                    worktree_mode: Some("local".into()),
                    branch_name: None,
                    base_ref: None,
                    expected_branch: Some(branch.into()),
                    expected_repo: Some(expected_repo.to_string_lossy().into_owned()),
                    is_scratch: false,
                    agent: None,
                    name: None,
                    prompt_text: None,
                },
            )
        };

        let res = prepare("feat/one", &repo).await.unwrap();
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["verifiedBranch"], json!("feat/one"));
        assert!(hub.tab_locks.is_worktree_leased(&canon));
        hub.tab_locks.clear_worktree_lease(&canon);

        // A project folder that is gone cannot tell which repository to expect.
        let res = prepare("feat/one", &tmp.path().join("gone")).await.unwrap();
        assert_eq!(res["ok"], json!(true));
        hub.tab_locks.clear_worktree_lease(&canon);

        let err = prepare("feat/one", &other).await.unwrap_err();
        assert_eq!(err.code, "worktree_changed", "another repository");

        git(&wt, &["switch", "-q", "-c", "feat/OTHER"]);
        let err = prepare("feat/one", &repo).await.unwrap_err();
        assert_eq!(err.code, "worktree_changed", "switched branch");

        git(&wt, &["switch", "-q", "--detach", "feat/one"]);
        let err = prepare("feat/one", &repo).await.unwrap_err();
        assert_eq!(err.code, "worktree_changed", "detached at the same commit");

        git(&wt, &["switch", "-q", "--orphan", "feat/unborn"]);
        let res = prepare("feat/unborn", &repo).await.unwrap();
        assert_eq!(res["ok"], json!(true), "a branch without commits");
        hub.tab_locks.clear_worktree_lease(&canon);

        git(&repo, &["worktree", "remove", "--force", &wt_str]);
        let err = prepare("feat/one", &repo).await.unwrap_err();
        assert_eq!(err.code, "worktree_changed", "missing folder");

        std::fs::create_dir_all(&wt).unwrap();
        let err = prepare("main", &repo).await.unwrap_err();
        assert_eq!(err.code, "worktree_changed", "plain folder in a checkout");
        assert!(!hub.tab_locks.is_worktree_leased(&canon));
    }

    #[tokio::test]
    async fn session_preview_rpc_and_100_session_snapshot_stress_test() {
        use crate::domain::session::{Dormancy, SessionAggregate};
        use crate::protocol::domain::SessionSnapshot;

        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(16);
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({ "spaces": [] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let hub = make_test_hub(Arc::clone(&store), core_client, events, tmp.path());
        let codec = codec_for(3).unwrap();

        // Seed 100 unloaded sessions, each carrying 40 x ~160-byte preview lines (~640 KB total raw previews).
        for i in 0..100 {
            let tab_id = format!("tb-stress-{i}");
            let lines: Vec<String> = (0..40)
                .map(|l| format!("tab-{i}-line-{l}: {}", "x".repeat(140)))
                .collect();
            let agg = SessionAggregate::new_default(&tab_id, 1_700_000_000_000 + i as i64)
                .with_snapshot_for_test(Some(SessionSnapshot {
                    cwd: format!("/tmp/proj-{}", i % 10),
                    title: format!("Stress Session {i}"),
                    preview_lines: lines,
                    captured_at: 1_700_000_005_000 + i as i64,
                    ..Default::default()
                }))
                .with_dormancy_for_test(Dormancy::Dormant {
                    unloaded_at: 1_700_000_005_000 + i as i64,
                });
            store.upsert_session(&agg).unwrap();
        }

        // 1. state.snapshot must strip previewLines/secondaryPanes/paneLayout from every session.
        let snap_res = hub
            .execute_local(
                codec.as_ref(),
                DomainRequest::StateSnapshot {
                    target: TargetSpec::default(),
                },
            )
            .await
            .unwrap();
        let snap_full: Value = match snap_res {
            crate::protocol::RpcResult::Json(v) => v,
            crate::protocol::RpcResult::Raw(raw) => serde_json::from_str(raw.get()).unwrap(),
        };
        let snap = snap_full["machines"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap();
        let sessions = snap["sessions"].as_object().unwrap();
        assert_eq!(sessions.len(), 100);
        for (id, sv) in sessions {
            if let Some(s) = sv.get("snapshot").and_then(|v| v.as_object()) {
                assert!(
                    !s.contains_key("previewLines"),
                    "{id} snapshot must omit previewLines from broadcast"
                );
                assert!(
                    !s.contains_key("secondaryPanes"),
                    "{id} snapshot must omit secondaryPanes from broadcast"
                );
                assert!(
                    !s.contains_key("paneLayout"),
                    "{id} snapshot must omit paneLayout from broadcast"
                );
            }
        }
        let snap_bytes = serde_json::to_vec(&snap).unwrap().len();
        assert!(
            snap_bytes < 120_000,
            "100-session state.snapshot should stay compact without previewLines (got {snap_bytes} bytes)"
        );

        // 2. session.preview RPC fetches only the requested tab's tail lines directly from SQLite.
        let preview = hub
            .execute_local_json(
                codec.as_ref(),
                "core-local".into(),
                DomainRequest::SessionPreview {
                    target: TargetSpec::default(),
                    tab_id: "tb-stress-42".into(),
                    tail: Some(14),
                },
            )
            .await
            .unwrap();
        assert_eq!(preview["tabId"], json!("tb-stress-42"));
        assert_eq!(preview["capturedAt"], json!(1_700_000_005_042i64));
        let lines = preview["lines"].as_array().unwrap();
        assert_eq!(lines.len(), 14);
        assert!(lines[0].as_str().unwrap().starts_with("tab-42-line-26:"));
        assert!(lines[13].as_str().unwrap().starts_with("tab-42-line-39:"));
        let preview_bytes = serde_json::to_vec(&preview).unwrap().len();
        assert!(
            preview_bytes < 4_096,
            "single-tab session.preview response should be small (got {preview_bytes} bytes)"
        );
    }
}
